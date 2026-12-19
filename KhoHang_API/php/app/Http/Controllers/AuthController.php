<?php

namespace App\Http\Controllers;

use App\Services\OtpMailer;
use App\Support\Auth;
use App\Support\Http;
use App\Support\Jwt;
use App\Support\Legacy;
use App\Support\Passwords;
use App\Support\Realtime;
use App\Support\Validate;
use App\Support\ValidationFailed;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\RateLimiter;

/** Port of auth_routes.py (/auth/*). */
class AuthController
{
    private const OTP_TTL_MINUTES = 10;

    private const RESEND_SECONDS = 60;

    // ---------- helpers ----------

    private static function normalizeUsername(string $u): string
    {
        return strtolower(trim($u));
    }

    private static function hashOtp(string $email, string $purpose, string $code): string
    {
        $otpKey = hash_hmac('sha256', 'otp-v1', Jwt::secret(), true);

        return hash_hmac('sha256', "$email|$purpose|$code", $otpKey);
    }

    private static function generateOtp(): string
    {
        $s = '';
        for ($i = 0; $i < 6; $i++) {
            $s .= (string) random_int(0, 9);
        }

        return $s;
    }

    private static function validOtp(string $email, string $purpose): ?object
    {
        $now = Legacy::now();
        DB::table('email_otps')->where('email', $email)->where('purpose', $purpose)->where('expires_at', '<', $now)->delete();

        return DB::table('email_otps')->where('email', $email)->where('purpose', $purpose)
            ->where('expires_at', '>', $now)->whereNull('consumed_at')
            ->orderByDesc('created_at')->first();
    }

    /**
     * 60 s resend window. (The FastAPI code subtracted a naive DB datetime from an
     * aware one and answered 500 here; the PHP port returns the intended 429.)
     */
    private static function resendWait(?object $otp): ?int
    {
        if (! $otp) {
            return null;
        }
        $created = Legacy::parse($otp->created_at);
        $elapsed = $created ? (microtime(true) - (float) $created->format('U.u')) : self::RESEND_SECONDS;

        return $elapsed < self::RESEND_SECONDS ? (int) (self::RESEND_SECONDS - $elapsed) : null;
    }

    /** @return array{0: string, 1: int} [plainCode, otpRowId] */
    private static function storeOtp(string $email, string $purpose): array
    {
        $code = self::generateOtp();
        $now = Legacy::nowDt();
        $nowStr = Legacy::toDb($now);
        $otpId = DB::transaction(function () use ($email, $purpose, $code, $now, $nowStr): int {
            DB::table('email_otps')
                ->where('email', $email)
                ->where('purpose', $purpose)
                ->whereNull('consumed_at')
                ->update(['consumed_at' => $nowStr]);

            return (int) DB::table('email_otps')->insertGetId([
                'email' => $email,
                'purpose' => $purpose,
                'code_hash' => self::hashOtp($email, $purpose, $code),
                'expires_at' => Legacy::toDb($now->modify('+'.self::OTP_TTL_MINUTES.' minutes')),
                'attempts_left' => 5,
                'created_at' => $nowStr,
            ]);
        });

        return [$code, $otpId];
    }

    /** Shared confirm flow: atomically verifies & consumes OTP or throws 400. */
    private static function consumeOtp(string $email, string $purpose, string $code): void
    {
        $result = DB::transaction(function () use ($email, $purpose, $code): array {
            $now = Legacy::now();
            DB::table('email_otps')
                ->where('email', $email)
                ->where('purpose', $purpose)
                ->where('expires_at', '<', $now)
                ->delete();

            $otp = DB::table('email_otps')
                ->where('email', $email)
                ->where('purpose', $purpose)
                ->where('expires_at', '>', $now)
                ->whereNull('consumed_at')
                ->orderByDesc('created_at')
                ->orderByDesc('id')
                ->first();

            if (! $otp) {
                return [false, 'OTP expired or not found'];
            }
            if ((int) $otp->attempts_left <= 0) {
                return [false, 'Too many failed attempts'];
            }
            if (! hash_equals((string) $otp->code_hash, self::hashOtp($email, $purpose, $code))) {
                $affected = DB::table('email_otps')
                    ->where('id', $otp->id)
                    ->whereNull('consumed_at')
                    ->where('attempts_left', '>', 0)
                    ->decrement('attempts_left');
                if ($affected !== 1) {
                    return [false, 'Too many failed attempts'];
                }
                $left = (int) (DB::table('email_otps')->where('id', $otp->id)->value('attempts_left') ?? 0);

                return [false, "Invalid OTP. $left attempts remaining"];
            }

            $affected = DB::table('email_otps')
                ->where('id', $otp->id)
                ->whereNull('consumed_at')
                ->where('attempts_left', '>', 0)
                ->where('expires_at', '>', $now)
                ->update(['consumed_at' => $now]);
            if ($affected !== 1) {
                return [false, 'OTP expired or not found'];
            }

            return [true, null];
        });

        if (! $result[0]) {
            Http::fail(400, (string) $result[1]);
        }
    }

    private static function ensureBcryptByteLimit(string $secret, string $label = 'Password'): void
    {
        if (strlen($secret) > 72) {
            Http::fail(400, "$label must not exceed 72 bytes");
        }
    }

    private static function findByLogin(string $usernameOrEmail): ?object
    {
        $trimmed = trim($usernameOrEmail);
        $normUser = self::normalizeUsername($trimmed);
        $normEmail = str_contains($trimmed, '@') ? (Validate::normalizeEmail($trimmed) ?? $trimmed) : $trimmed;

        return DB::table('users')
            ->where('username', $normUser)
            ->orWhere('email', $normEmail)
            ->orWhere('email', $trimmed)
            ->first();
    }

    private static function token(object $user): string
    {
        return Jwt::encode([
            'sub' => $user->id,
            'username' => $user->username,
            'tv' => isset($user->token_version) ? (int) $user->token_version : 1,
        ]);
    }

    private static function throttle(string $key, int $max, int $decay): void
    {
        if (RateLimiter::tooManyAttempts($key, $max)) {
            $wait = RateLimiter::availableIn($key);
            Http::fail(429, "Too many attempts. Please wait $wait seconds", ['Retry-After' => (string) $wait]);
        }
        RateLimiter::hit($key, $decay);
    }

    // ---------- register ----------

    public function registerRequestOtp(Request $r)
    {
        [$d] = Validate::body($r, [
            'username' => ['str', 'min' => 3, 'max' => 24],
            'email' => 'email',
            'display_name' => ['str', 'min' => 1, 'max' => 100],
            'password' => ['str', 'min' => 6, 'max' => 100],
            'avatar_url' => ['?str', 'default' => null],
        ]);
        self::throttle('otp:'.$r->ip(), 10, 600);
        $username = self::normalizeUsername($d['username']);
        if (! preg_match('/^[a-z0-9._-]{3,24}$/', $username)) {
            Http::fail(400, 'Username must be 3-24 characters, lowercase letters, numbers, dots, underscores, hyphens only');
        }
        self::ensureBcryptByteLimit($d['password'], 'Password');
        $avatarUrl = $d['avatar_url'];
        if ($avatarUrl !== null && $avatarUrl !== '') {
            if (! preg_match('#^https?://#i', $avatarUrl)) {
                Http::fail(400, 'Invalid avatar_url: only http(s) URLs are allowed');
            }
        } else {
            $avatarUrl = null;
        }
        // An unverified account with the same email is a previous, unfinished attempt:
        // let the person retry instead of locking the email forever.
        $pending = DB::table('users')->where('email', $d['email'])->where('is_verified', false)->first();
        $byName = DB::table('users')->where('username', $username)->first();
        if ($byName && (! $pending || $byName->id !== $pending->id)) {
            Http::fail(400, 'Username already exists');
        }
        if (! $pending && DB::table('users')->where('email', $d['email'])->exists()) {
            Http::fail(400, 'Email already exists');
        }
        if (($wait = self::resendWait(self::validOtp($d['email'], 'register'))) !== null) {
            Http::fail(429, "Please wait $wait seconds before requesting a new OTP");
        }
        [$code, $userId, $otpId] = DB::transaction(function () use ($d, $username, $avatarUrl, $pending) {
            $now = Legacy::now();
            $fields = [
                'username' => $username, 'display_name' => $d['display_name'], 'avatar_url' => $avatarUrl,
                'password_hash' => Passwords::hash($d['password']), 'updated_at' => $now,
            ];
            if ($pending) {
                DB::table('users')->where('id', $pending->id)->update($fields);
                $id = $pending->id;
            } else {
                $id = Legacy::uuid4();
                DB::table('users')->insert($fields + [
                    'id' => $id, 'email' => $d['email'], 'role' => 'staff', 'is_verified' => false, 'created_at' => $now,
                ]);
            }
            [$code, $otpId] = self::storeOtp($d['email'], 'register');

            return [$code, $id, $otpId];
        });
        if (! OtpMailer::sendOtp($d['email'], $code, 'register')) {
            // Undo this attempt so the same email/username can register again.
            DB::table('email_otps')->where('id', $otpId)->delete();
            if (! $pending) {
                DB::table('users')->where('id', $userId)->where('is_verified', false)->delete();
            }
            Http::fail(500, 'Failed to send OTP email');
        }

        return Http::json(['message' => 'OTP sent to email', 'email' => $d['email']]);
    }

    public function registerConfirm(Request $r)
    {
        [$d] = Validate::body($r, ['email' => 'email', 'otp' => ['str', 'min' => 6, 'max' => 6]]);
        $confirmKey = 'otp-confirm:register:'.$r->ip().'|'.strtolower($d['email']);
        self::throttle($confirmKey, 10, 600);
        $user = DB::table('users')->where('email', $d['email'])->first();
        if (! $user) {
            Http::fail(404, 'User not found');
        }
        if ($user->is_verified) {
            Http::fail(400, 'Account already verified');
        }
        self::consumeOtp($d['email'], 'register', $d['otp']);
        DB::table('users')->where('id', $user->id)->where('is_verified', false)->update([
            'is_verified' => true,
            'updated_at' => Legacy::now(),
        ]);
        RateLimiter::clear($confirmKey);
        $welcomeEmail = $d['email'];
        $welcomeUser = $user->username;
        app()->terminating(static function () use ($welcomeEmail, $welcomeUser): void {
            OtpMailer::sendWelcome($welcomeEmail, $welcomeUser);
        });

        return Http::json([
            'message' => 'Registration successful',
            'access_token' => self::token($user),
            'token_type' => 'bearer',
            'user' => [
                'id' => $user->id, 'username' => $user->username, 'email' => $user->email,
                'display_name' => $user->display_name, 'avatar_url' => $user->avatar_url, 'role' => Auth::normalizeRole($user->role ?? null),
            ],
        ]);
    }

    // ---------- login / me ----------

    public function login(Request $r)
    {
        [$d] = Validate::body($r, ['username_or_email' => 'str', 'password' => 'str']);
        $normId = self::normalizeUsername($d['username_or_email']);
        $loginKey = 'login:'.$r->ip().'|'.$normId;
        self::throttle('login-ip:'.$r->ip(), 30, 60);
        self::throttle($loginKey, 10, 60);
        $user = self::findByLogin($d['username_or_email']);
        if (! $user) {
            Http::fail(401, 'Invalid credentials');
        }
        if (! $user->is_verified) {
            Http::fail(403, 'Account not verified. Please check your email for OTP.');
        }
        if (strlen($d['password']) > 72 || ! Passwords::verify($d['password'], $user->password_hash)) {
            Http::fail(401, 'Invalid credentials');
        }
        RateLimiter::clear($loginKey);

        return Http::json([
            'access_token' => self::token($user),
            'token_type' => 'bearer',
            'user' => self::profile($user),
        ]);
    }

    public static function profile(object $u): array
    {
        return [
            'id' => $u->id, 'username' => $u->username, 'email' => $u->email,
            'display_name' => $u->display_name, 'avatar_url' => $u->avatar_url, 'role' => Auth::normalizeRole($u->role ?? null),
            'is_verified' => (bool) $u->is_verified, 'has_passkey' => (bool) $u->passkey_hash,
        ];
    }

    public function me(Request $r)
    {
        $cu = Auth::user($r);
        $user = DB::table('users')->find($cu['id']);
        if (! $user) {
            Http::fail(404, 'User not found');
        }

        return Http::json(self::profile($user));
    }

    // ---------- password reset ----------

    public function passwordRequestOtp(Request $r)
    {
        [$d] = Validate::body($r, ['username_or_email' => 'str']);
        self::throttle('otp:'.$r->ip(), 10, 600);
        $user = self::findByLogin($d['username_or_email']);
        if (! $user || ! $user->is_verified) {
            return Http::json(['message' => 'If the account exists, an OTP has been sent to the registered email']);
        }
        if (self::resendWait(self::validOtp($user->email, 'reset_password')) !== null) {
            return Http::json(['message' => 'If the account exists, an OTP has been sent to the registered email']);
        }
        [$code, $otpId] = self::storeOtp($user->email, 'reset_password');
        if (! OtpMailer::sendOtp($user->email, $code, 'reset_password')) {
            DB::table('email_otps')->where('id', $otpId)->delete();
            Http::fail(500, 'Failed to send OTP email');
        }

        return Http::json(['message' => 'If the account exists, an OTP has been sent to the registered email']);
    }

    public function passwordConfirm(Request $r)
    {
        [$d] = Validate::body($r, [
            'username_or_email' => ['?str', 'default' => null],
            'email' => ['?email', 'default' => null],
            'otp' => ['str', 'min' => 6, 'max' => 6],
            'new_password' => ['str', 'min' => 6, 'max' => 100],
        ]);
        $identifier = ($d['username_or_email'] !== null && trim($d['username_or_email']) !== '')
            ? trim($d['username_or_email'])
            : $d['email'];
        if ($identifier === null || $identifier === '') {
            throw new ValidationFailed([[
                'type' => 'missing', 'loc' => ['body', 'username_or_email'], 'msg' => 'Field required', 'input' => null,
            ]]);
        }
        self::ensureBcryptByteLimit($d['new_password'], 'Password');
        $confirmKey = 'otp-confirm:reset:'.$r->ip().'|'.strtolower($identifier);
        self::throttle($confirmKey, 10, 600);
        $user = self::findByLogin($identifier);
        if (! $user || ! $user->is_verified) {
            Http::fail(400, 'OTP expired or not found');
        }
        self::consumeOtp($user->email, 'reset_password', $d['otp']);
        DB::table('users')->where('id', $user->id)->update([
            'password_hash' => Passwords::hash($d['new_password']),
            'token_version' => DB::raw('COALESCE(token_version, 1) + 1'),
            'updated_at' => Legacy::now(),
        ]);
        Realtime::kickUser((string) $user->id);
        RateLimiter::clear($confirmKey);

        return Http::json(['message' => 'Password reset successfully']);
    }

    /**
     * POST /auth/change-password {email, old_password, new_password}. New route for the
     * existing client page. Requires the bearer token; email must be the caller's own.
     */
    public function changePassword(Request $r)
    {
        $cu = Auth::user($r);
        [$d] = Validate::body($r, [
            'email' => 'email', 'old_password' => 'str', 'new_password' => ['str', 'min' => 6, 'max' => 100],
        ]);
        self::ensureBcryptByteLimit($d['new_password'], 'Password');
        self::throttle('change-password:'.$cu['id'], 5, 300);
        $user = DB::table('users')->find($cu['id']);
        if (! $user || strcasecmp($user->email, $d['email']) !== 0) {
            Http::fail(400, 'Email không khớp với tài khoản đang đăng nhập');
        }
        if (strlen($d['old_password']) > 72 || ! Passwords::verify($d['old_password'], $user->password_hash)) {
            Http::fail(401, 'Mật khẩu cũ không đúng');
        }
        if ($d['old_password'] === $d['new_password']) {
            Http::fail(400, 'Mật khẩu mới phải khác mật khẩu cũ');
        }
        DB::table('users')->where('id', $user->id)->update([
            'password_hash' => Passwords::hash($d['new_password']),
            'token_version' => DB::raw('COALESCE(token_version, 1) + 1'),
            'updated_at' => Legacy::now(),
        ]);
        Realtime::kickUser((string) $user->id);
        RateLimiter::clear('change-password:'.$cu['id']);

        return Http::json(['message' => 'Password changed successfully']);
    }

    /** Revokes active tokens for the caller by incrementing users.token_version. */
    public function logout(Request $r)
    {
        if (Auth::bearer($r) !== null) {
            $cu = Auth::user($r);
            DB::table('users')->where('id', $cu['id'])->update([
                'token_version' => DB::raw('COALESCE(token_version, 1) + 1'),
            ]);
            Realtime::kickUser((string) $cu['id']);
        }

        return Http::json(['message' => 'Logged out']);
    }

    // ---------- passkey ----------

    public function passkeyRequestOtp(Request $r)
    {
        $cu = Auth::user($r);
        [$d] = Validate::body($r, ['password' => ['str', 'min' => 1]]);
        self::throttle('passkey-otp:'.$cu['id'], 5, 300);
        $user = DB::table('users')->find($cu['id']);
        if (! $user) {
            Http::fail(404, 'User not found');
        }
        if (strlen($d['password']) > 72 || ! Passwords::verify($d['password'], $user->password_hash)) {
            Http::fail(401, 'Mật khẩu không đúng');
        }
        if (self::resendWait(self::validOtp($user->email, 'change_passkey')) !== null) {
            Http::fail(429, 'Please wait before requesting a new OTP');
        }
        [$code, $otpId] = self::storeOtp($user->email, 'change_passkey');
        if (! OtpMailer::sendOtp($user->email, $code, 'change_passkey')) {
            DB::table('email_otps')->where('id', $otpId)->delete();
            Http::fail(500, 'Failed to send OTP email');
        }

        return Http::json(['message' => 'OTP sent to your email']);
    }

    public function passkeyConfirm(Request $r)
    {
        $cu = Auth::user($r);
        [$d] = Validate::body($r, ['otp' => ['str', 'min' => 6, 'max' => 6], 'new_passkey' => ['str', 'min' => 4, 'max' => 50]]);
        self::ensureBcryptByteLimit($d['new_passkey'], 'Passkey');
        $confirmKey = 'otp-confirm:passkey:'.$cu['id'];
        self::throttle($confirmKey, 10, 600);
        $user = DB::table('users')->find($cu['id']);
        if (! $user) {
            Http::fail(404, 'User not found');
        }
        self::consumeOtp($user->email, 'change_passkey', $d['otp']);
        DB::table('users')->where('id', $user->id)->update(['passkey_hash' => Passwords::hash($d['new_passkey']), 'updated_at' => Legacy::now()]);
        RateLimiter::clear($confirmKey);

        return Http::json(['message' => 'Passkey updated successfully']);
    }
}
