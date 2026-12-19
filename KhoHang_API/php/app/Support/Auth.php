<?php

namespace App\Support;

use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Log;
use Illuminate\Support\Facades\RateLimiter;

/** Port of auth_middleware.get_current_user and main.require_passkey. */
class Auth
{
    public const ROLE_LEVEL = [
        'staff' => 1,
        'manager' => 2,
        'admin' => 3,
    ];

    /** Wrong passkeys allowed per user before a lock of PASSKEY_LOCK_SECONDS. */
    private const PASSKEY_MAX_FAILURES = 5;

    private const PASSKEY_LOCK_SECONDS = 300;

    public static function hasRole(?string $role, string $minRole): bool
    {
        $have = self::ROLE_LEVEL[strtolower((string) $role)] ?? 0;
        $need = self::ROLE_LEVEL[strtolower($minRole)] ?? PHP_INT_MAX;

        return $have >= $need;
    }

    /** @return array{id:string,username:string,email:string,role:?string} */
    public static function requireRole(Request $request, string $minRole): array
    {
        $user = self::user($request);
        if (! self::hasRole($user['role'] ?? null, $minRole)) {
            Http::fail(403, "Không có quyền truy cập (yêu cầu vai trò $minRole trở lên)");
        }

        return $user;
    }

    /** @return array{id:string,username:string,email:string,role:?string} */
    public static function user(Request $request): array
    {
        $cached = $request->attributes->get('khohang.user');
        if ($cached) {
            return $cached;
        }
        $token = self::bearer($request);
        if ($token === null) {
            Http::fail(401, 'Authentication required', ['WWW-Authenticate' => 'Bearer']);
        }
        $payload = Jwt::decode($token);
        if (! $payload) {
            Http::fail(401, 'Invalid or expired token', ['WWW-Authenticate' => 'Bearer']);
        }
        $userId = $payload['sub'] ?? null;
        if (! $userId) {
            Http::fail(401, 'Invalid token payload');
        }
        $user = DB::table('users')->where('id', $userId)->first();
        if (! $user) {
            Log::info('[Auth] User not found for token subject');
            Http::fail(401, 'User not found');
        }
        if (! $user->is_verified) {
            Http::fail(403, 'Account not verified');
        }
        $tokenVersion = isset($user->token_version) ? (int) $user->token_version : 1;
        if (! isset($payload['tv']) || ! is_numeric($payload['tv']) || (int) $payload['tv'] !== $tokenVersion) {
            Http::fail(401, 'Token has been revoked', ['WWW-Authenticate' => 'Bearer']);
        }
        $u = ['id' => $user->id, 'username' => $user->username, 'email' => $user->email, 'role' => $user->role];
        $request->attributes->set('khohang.user', $u);

        return $u;
    }

    /** HTTPBearer(auto_error=False): only a well-formed "Bearer <token>" header counts. */
    public static function bearer(Request $request): ?string
    {
        $header = (string) $request->headers->get('Authorization', '');
        if ($header === '') {
            return null;
        }
        $parts = preg_split('/\s+/', trim($header), 2);
        if (count($parts) !== 2 || strtolower($parts[0]) !== 'bearer' || $parts[1] === '') {
            return null;
        }

        return $parts[1];
    }

    /**
     * Destructive operations: header X-Passkey (or legacy ?passkey=) must match
     * the authenticated user's bcrypt passkey hash. The value is never logged.
     */
    public static function passkey(Request $request, ?string $minRole = null, bool $allowQuery = true): array
    {
        $user = $minRole !== null ? self::requireRole($request, $minRole) : self::user($request);
        $provided = $request->headers->get('X-Passkey');
        if ((! is_string($provided) || $provided === '') && $allowQuery) {
            $provided = $request->query('passkey');
        }
        if (! is_string($provided) || $provided === '') {
            Http::fail(400, $allowQuery ? 'Thiếu passkey (X-Passkey hoặc ?passkey=)' : 'Thiếu passkey (X-Passkey)');
        }
        $hash = DB::table('users')->where('id', $user['id'])->value('passkey_hash');
        if (! $hash) {
            Http::fail(403, 'User chưa thiết lập passkey');
        }
        // A passkey can be as short as 4 digits: without a limit, a stolen token could try them all.
        $key = 'passkey:'.$user['id'];
        if (RateLimiter::tooManyAttempts($key, self::PASSKEY_MAX_FAILURES)) {
            $wait = RateLimiter::availableIn($key);
            Http::fail(429, "Too many attempts. Please wait $wait seconds", ['Retry-After' => (string) $wait]);
        }
        if (strlen($provided) > 72 || ! Passwords::verify($provided, $hash)) {
            RateLimiter::hit($key, self::PASSKEY_LOCK_SECONDS);
            Http::fail(403, 'Passkey không hợp lệ');
        }
        RateLimiter::clear($key);

        return $user;
    }
}
