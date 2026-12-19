<?php

namespace App\Http\Controllers;

use App\Services\ExportService;
use App\Services\GeminiClient;
use App\Services\QuotaExceeded;
use App\Support\Auth;
use App\Support\Http;
use App\Support\Images;
use App\Support\Legacy;
use App\Support\Validate;
use App\Support\ValidationFailed;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Log;
use Illuminate\Support\Facades\RateLimiter;
use Symfony\Component\HttpFoundation\BinaryFileResponse;
use Symfony\Component\HttpFoundation\HeaderUtils;
use Symfony\Component\Mime\MimeTypes;

/** Root/debug, static uploads, downloads, chatbot config/files, AI chat, voucher export. */
class CoreController
{
    private const CHAT_FILE_EXTS = ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.txt', '.zip', '.rar'];

    private const PUBLIC_UPLOAD_FOLDERS = ['logos', 'chatbot', 'avatars', 'items'];

    private const PRIVATE_UPLOAD_FOLDERS = ['rt_files', 'chat_files'];

    public function root()
    {
        return Http::json(['message' => 'N3T KhoHang API is running with JWT Auth']);
    }

    public function debugPaths(Request $r)
    {
        if (! config('app.debug')) {
            Http::fail(404, 'Not Found');
        }
        Auth::requireRole($r, 'admin');
        $data = config('khohang.data_dir');
        $up = config('khohang.uploads_dir');
        $count = fn ($d) => is_dir($d) ? count(array_diff(scandir($d), ['.', '..'])) : 0;

        return Http::json([
            'DATA_DIR' => $data,
            'UPLOADS_DIR' => $up,
            'UPLOADS_DIR_exists' => is_dir($up),
            'rt_files' => "$up/rt_files",
            'rt_files_exists' => is_dir("$up/rt_files"),
            'chat_files' => "$up/chat_files",
            'chat_files_exists' => is_dir("$up/chat_files"),
            'rt_files_count' => $count("$up/rt_files"),
            'chat_files_count' => $count("$up/chat_files"),
        ]);
    }

    private static function mime(string $path): string
    {
        $ext = strtolower(pathinfo($path, PATHINFO_EXTENSION));
        $types = (new MimeTypes)->getMimeTypes($ext);

        return $types[0] ?? 'application/octet-stream';
    }

    private static function assertPrivateFileAccess(array $user, string $folder, string $filename): void
    {
        $uid = (string) $user['id'];
        $isOwner = DB::table('uploaded_files')
            ->where('folder', $folder)
            ->where('filename', $filename)
            ->where('owner_user_id', $uid)
            ->exists();
        if ($isOwner) {
            return;
        }
        if ($folder === 'rt_files') {
            $url = "/uploads/rt_files/$filename";
            $convIds = DB::table('rt_conversation_members')
                ->where('user_id', $uid)
                ->pluck('conversation_id')
                ->all();
            if ($convIds) {
                $candidates = DB::table('rt_messages')
                    ->whereIn('conversation_id', $convIds)
                    ->whereNull('deleted_at')
                    ->whereRaw("attachments_json LIKE ? ESCAPE '\\'", [Http::likeEscape($filename)])
                    ->get(['attachments_json']);
                foreach ($candidates as $row) {
                    $list = Legacy::json($row->attachments_json);
                    if (! is_array($list)) {
                        continue;
                    }
                    foreach ($list as $att) {
                        if (is_array($att) && ($att['url'] ?? null) === $url) {
                            return;
                        }
                    }
                }
            }
        }
        Http::fail(403, 'Access denied to this file');
    }

    /** Static uploads handler: GET /uploads/{path}. Public for logos/chatbot/avatars/items; private for rt_files/chat_files. */
    public function uploads(Request $r, string $path)
    {
        $norm = ltrim(str_replace('\\', '/', $path), '/');
        $parts = explode('/', $norm);
        if (count($parts) !== 2 || $parts[0] === '' || $parts[1] === '' || str_contains($norm, '..')) {
            Http::fail(404, 'Not Found');
        }
        [$folder, $filename] = $parts;
        $isPublic = in_array($folder, self::PUBLIC_UPLOAD_FOLDERS, true);
        $isPrivate = in_array($folder, self::PRIVATE_UPLOAD_FOLDERS, true);
        if (! $isPublic && ! $isPrivate) {
            Http::fail(404, 'Not Found');
        }
        if ($isPrivate) {
            $user = Auth::user($r);
            self::assertPrivateFileAccess($user, $folder, $filename);
        }
        $base = realpath(config('khohang.uploads_dir').'/'.$folder);
        $full = $base ? realpath($base.'/'.$filename) : false;
        if (! $full || dirname($full) !== $base || ! is_file($full)) {
            Http::fail(404, 'Not Found');
        }
        $res = new BinaryFileResponse($full);
        $res->headers->set('Content-Type', self::mime($full));
        $res->headers->set('X-Content-Type-Options', 'nosniff');
        $res->headers->set('Content-Security-Policy', "default-src 'none'; sandbox");

        return $res;
    }

    public function download(Request $r, string $folder, string $filename)
    {
        $user = Auth::user($r);
        if (! in_array($folder, ['rt_files', 'chat_files', 'chatbot', 'logos', 'avatars', 'items'], true)) {
            Http::fail(400, 'Invalid folder');
        }
        if (in_array($folder, self::PRIVATE_UPLOAD_FOLDERS, true)) {
            self::assertPrivateFileAccess($user, $folder, $filename);
        }
        $dir = realpath(config('khohang.uploads_dir').'/'.$folder);
        $full = $dir ? realpath($dir.'/'.$filename) : false;
        if (! $full || dirname($full) !== $dir || ! is_file($full)) {
            Http::fail(404, 'File not found');
        }
        $safeName = preg_replace('/[^A-Za-z0-9._-]/', '_', basename($full)) ?: 'download';
        $res = new BinaryFileResponse($full);
        $res->headers->set('Content-Type', self::mime($full));
        $res->headers->set('Content-Disposition', HeaderUtils::makeDisposition(HeaderUtils::DISPOSITION_ATTACHMENT, $safeName));
        $res->headers->set('Access-Control-Expose-Headers', 'Content-Disposition');
        $res->headers->set('X-Content-Type-Options', 'nosniff');
        $res->headers->set('Content-Security-Policy', "default-src 'none'; sandbox");

        return $res;
    }

    // ---------------- /api/chatbot ----------------

    private static function botConfig(): object
    {
        $c = DB::table('chatbot_config')->orderBy('id')->first();
        if (! $c) {
            $now = Legacy::now();
            DB::table('chatbot_config')->insert([
                'bot_name' => 'N3T Assistant', 'bot_description' => 'Trợ lý quản lý kho', 'avatar_url' => null,
                'created_at' => $now, 'updated_at' => $now,
            ]);
            $c = DB::table('chatbot_config')->orderBy('id')->first();
        }

        return $c;
    }

    public function chatbotConfig()
    {
        $c = self::botConfig();

        return Http::json(['avatar_url' => $c->avatar_url, 'bot_name' => $c->bot_name, 'bot_description' => $c->bot_description]);
    }

    public function chatbotAvatar(Request $r)
    {
        Auth::requireRole($r, 'admin');
        $file = $r->file('file');
        if (! $file) {
            throw new ValidationFailed([['type' => 'missing', 'loc' => ['body', 'file'], 'msg' => 'Field required', 'input' => null]]);
        }
        if (! $file->isValid()) {
            $err = $file->getError();
            if (in_array($err, [UPLOAD_ERR_INI_SIZE, UPLOAD_ERR_FORM_SIZE], true)) {
                Http::fail(413, 'File too large (max 10MB)');
            }
            Http::fail(400, 'Invalid uploaded file');
        }
        $size = (int) $file->getSize();
        if ($size > 10 * 1024 * 1024) {
            Http::fail(413, 'File too large (max 10MB)');
        }
        $realPath = $file->getRealPath();
        if (! is_string($realPath) || ! is_file($realPath)) {
            Http::fail(400, 'Invalid uploaded file');
        }
        $bytes = (string) file_get_contents($realPath);
        if (strlen($bytes) > 10 * 1024 * 1024) {
            Http::fail(413, 'File too large (max 10MB)');
        }

        $name = 'chatbot_avatar_'.bin2hex(random_bytes(16)).'.webp';
        $dir = config('khohang.uploads_dir').'/chatbot';
        @mkdir($dir, 0775, true);
        $target = "$dir/$name";
        try {
            Images::toWebpAvatar($bytes, $target);
        } catch (\Throwable) {
            @unlink($target);
            Http::fail(400, 'File must be a valid image');
        }

        $url = "/uploads/chatbot/$name";
        try {
            $c = self::botConfig();
            $oldUrl = $c->avatar_url;
            DB::table('chatbot_config')->where('id', $c->id)->update(['avatar_url' => $url, 'updated_at' => Legacy::now()]);
        } catch (\Throwable $e) {
            @unlink($target);
            Log::error('Failed to update chatbot avatar', ['exception' => $e]);
            Http::fail(500, config('app.debug') ? 'Error uploading avatar: '.$e->getMessage() : 'Error uploading avatar');
        }

        if ($oldUrl && $oldUrl !== $url) {
            $refs = DB::table('chatbot_config')->where('avatar_url', $oldUrl)->count();
            Images::safeUnlinkUpload($oldUrl, 'chatbot', '/^chatbot_avatar_[0-9a-f]{32}\.(?:webp|png|jpe?g|gif)$/i', $refs);
        }

        return Http::json(['success' => true, 'avatar_url' => $url, 'message' => 'Chatbot avatar updated successfully']);
    }

    /** bot_name / bot_description are query parameters in the legacy contract. */
    public function updateChatbotConfig(Request $r)
    {
        Auth::requireRole($r, 'admin');
        $q = Validate::query($r, ['bot_name' => ['?str', 'default' => null], 'bot_description' => ['?str', 'default' => null]]);
        $c = self::botConfig();
        $update = array_filter($q, fn ($v) => $v !== null);
        if ($update) {
            DB::table('chatbot_config')->where('id', $c->id)->update($update + ['updated_at' => Legacy::now()]);
        }
        $c = DB::table('chatbot_config')->find($c->id);

        return Http::json(['success' => true, 'bot_name' => $c->bot_name, 'bot_description' => $c->bot_description]);
    }

    /** Shared by /api/chatbot/files and /rt/files. */
    public static function storeChatFile(Request $r, string $folder, array $exts, string $allowedText)
    {
        $cu = Auth::user($r);
        $file = $r->file('file');
        if (! $file) {
            throw new ValidationFailed([['type' => 'missing', 'loc' => ['body', 'file'], 'msg' => 'Field required', 'input' => null]]);
        }
        if (! $file->isValid()) {
            $err = $file->getError();
            if (in_array($err, [UPLOAD_ERR_INI_SIZE, UPLOAD_ERR_FORM_SIZE], true)) {
                Http::fail(413, 'File too large (max 10MB)');
            }
            Http::fail(400, 'Invalid uploaded file');
        }
        $name = $file->getClientOriginalName();
        if ($name === '') {
            Http::fail(400, 'Filename required');
        }
        $ext = strtolower(pathinfo($name, PATHINFO_EXTENSION));
        $ext = $ext === '' ? '' : '.'.$ext;
        if (! in_array($ext, $exts, true)) {
            Http::fail(400, "File type not allowed. Allowed: $allowedText");
        }
        $size = (int) $file->getSize();
        if ($size > 10 * 1024 * 1024) {
            Http::fail(413, 'File too large (max 10MB)');
        }
        $id = Legacy::uuid4();
        $storedName = $id.$ext;
        $dir = config('khohang.uploads_dir').'/'.$folder;
        @mkdir($dir, 0775, true);
        $file->move($dir, $storedName);
        try {
            DB::table('uploaded_files')->insert([
                'folder' => $folder,
                'filename' => $storedName,
                'owner_user_id' => (string) $cu['id'],
                'created_at' => Legacy::now(),
            ]);
        } catch (\Throwable $e) {
            @unlink("$dir/$storedName");
            throw $e;
        }

        return Http::json([
            'file_id' => $id,
            'url' => "/uploads/$folder/$storedName",
            'name' => $name,
            'size' => $size,
            'mime_type' => $file->getClientMimeType() ?: 'application/octet-stream',
        ]);
    }

    public function chatbotFile(Request $r)
    {
        return self::storeChatFile($r, 'chat_files', self::CHAT_FILE_EXTS, implode(', ', self::CHAT_FILE_EXTS));
    }

    // ---------------- /ai ----------------

    /** @return array{0: string, 1: string} */
    private function aiReply(Request $r): array
    {
        $cu = Auth::user($r);
        $rateKey = 'ai:'.$cu['id'].':'.($r->ip() ?: 'unknown');
        if (RateLimiter::tooManyAttempts($rateKey, 10)) {
            $retry = max(1, RateLimiter::availableIn($rateKey));
            Http::fail(429, 'Quá nhiều yêu cầu AI, vui lòng thử lại sau', ['Retry-After' => (string) $retry]);
        }
        RateLimiter::hit($rateKey, 60);

        [$d] = Validate::body($r, [
            'prompt' => ['str', 'min' => 1, 'max' => 8000],
            'system_instruction' => ['?str', 'default' => null, 'max' => 2000],
        ]);
        if (! GeminiClient::configured()) {
            Http::fail(501, 'Gemini API chưa được cấu hình');
        }
        try {
            return GeminiClient::generateReply($d['prompt'], $d['system_instruction']);
        } catch (QuotaExceeded $e) {
            Http::fail(429, $e->getMessage(), $e->retryAfter ? ['Retry-After' => (string) (int) $e->retryAfter] : []);
        } catch (\Throwable $e) {
            Log::error('Gemini chat request failed', ['exception' => $e]);
            Http::fail(500, config('app.debug') ? 'Gemini error: '.$e->getMessage() : 'Gemini service error');
        }
    }

    public function aiChat(Request $r)
    {
        [$reply, $model] = $this->aiReply($r);

        return Http::json(['reply' => $reply, 'model' => $model]);
    }

    public function aiChatMarkdown(Request $r)
    {
        [$reply] = $this->aiReply($r);

        return response($reply, 200, ['Content-Type' => 'text/markdown; charset=utf-8']);
    }

    // ---------------- /export ----------------

    private const VOUCHER = [
        'voucher_type' => ['str', 'min' => 2, 'max' => 2],
        'voucher_no' => ['str', 'min' => 1, 'max' => 255],
        'voucher_date' => ['str', 'min' => 1, 'max' => 255],
        'partner_name' => ['str', 'max' => 255],
        'invoice_no' => ['?str', 'default' => null, 'max' => 255],
        'invoice_date' => ['?str', 'default' => null, 'max' => 255],
        'warehouse_code' => ['str', 'min' => 1, 'max' => 255],
        'warehouse_location' => ['?str', 'default' => null, 'max' => 255],
        'attachments' => ['?str', 'default' => null, 'max' => 255],
        'tax_rate' => ['?float', 'default' => 0.0, 'ge' => 0, 'le' => 100],
        'prepared_by' => ['?str', 'default' => null, 'max' => 255],
        'receiver' => ['?str', 'default' => null, 'max' => 255],
        'storekeeper' => ['?str', 'default' => null, 'max' => 255],
        'director' => ['?str', 'default' => null, 'max' => 255],
        'items' => ['list', 'item' => ['fields' => [
            'sku' => ['str', 'max' => 255],
            'name' => ['str', 'max' => 255],
            'unit' => ['str', 'max' => 255],
            'qty_doc' => ['float', 'ge' => 0],
            'qty_actual' => ['float', 'ge' => 0],
            'unit_price' => ['float', 'ge' => 0],
        ]]],
    ];

    private function exportResponse(string $content, string $filename, string $mime)
    {
        $safeName = preg_replace('/[^A-Za-z0-9._-]/', '_', $filename) ?: 'export';

        return response($content, 200, [
            'Content-Type' => $mime,
            'Content-Disposition' => HeaderUtils::makeDisposition(HeaderUtils::DISPOSITION_ATTACHMENT, $safeName),
            'Access-Control-Expose-Headers' => 'Content-Disposition',
            'X-Content-Type-Options' => 'nosniff',
        ]);
    }

    public function exportExcel(Request $r)
    {
        Auth::user($r);
        [$d] = Validate::body($r, self::VOUCHER);
        if (! in_array($d['voucher_type'], ['PN', 'PX'], true)) {
            Http::fail(400, "voucher_type phải là 'PN' hoặc 'PX'");
        }
        // FastAPI wrapped the 400 inside `except Exception` and re-raised it as 500.
        if (count($d['items']) > 18) {
            Http::fail(500, 'Export Excel error: 400: Template chỉ hỗ trợ tối đa 18 dòng hàng hóa');
        }
        try {
            [$content, $filename] = ExportService::excel($d);
        } catch (\Throwable $e) {
            Log::error('Export Excel failed', ['exception' => $e]);
            Http::fail(500, config('app.debug') ? 'Export Excel error: '.$e->getMessage() : 'Export Excel error');
        }

        return $this->exportResponse($content, $filename, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    }

    public function exportPdf(Request $r)
    {
        Auth::user($r);
        [$d] = Validate::body($r, self::VOUCHER);
        if (! in_array($d['voucher_type'], ['PN', 'PX'], true)) {
            Http::fail(400, "voucher_type phải là 'PN' hoặc 'PX'");
        }
        if (count($d['items']) > 18) {
            Http::fail(500, 'Export PDF error: 400: Template chỉ hỗ trợ tối đa 18 dòng hàng hóa');
        }
        try {
            [$content, $filename] = ExportService::pdf($d);
        } catch (\Throwable $e) {
            Log::error('Export PDF failed', ['exception' => $e]);
            Http::fail(500, config('app.debug') ? 'Export PDF error: '.$e->getMessage() : 'Export PDF error');
        }

        return $this->exportResponse($content, $filename, 'application/pdf');
    }
}
