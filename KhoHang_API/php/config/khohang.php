<?php

use Dotenv\Dotenv;

/*
 * KhoHang runtime settings. Secrets keep living in KhoHang_API/.env (the file the
 * FastAPI backend already used) so both backends share JWT secret, SMTP and Gemini
 * credentials. php/.env values take precedence when set.
 */

$legacyEnv = [];
$legacyEnvFile = dirname(__DIR__, 2).'/.env';
if (is_file($legacyEnvFile)) {
    try {
        $legacyEnv = Dotenv::parse((string) file_get_contents($legacyEnvFile));
    } catch (Throwable $e) {
        error_log('[KhoHang config/khohang] Failed to parse shared env file ('.get_class($e).'); check file syntax.');
        $legacyEnv = [];
    }
}

$get = function (string $key, $default = null) use ($legacyEnv) {
    $v = env($key);
    if ($v !== null && $v !== '') {
        return $v;
    }

    if (isset($legacyEnv[$key]) && $legacyEnv[$key] !== '') {
        return $legacyEnv[$key];
    }

    return $default;
};

$envDataDir = env('KHOHANG_DATA_DIR');
if ($envDataDir !== null && trim((string) $envDataDir) !== '') {
    $dataDir = trim((string) $envDataDir);
} elseif (isset($legacyEnv['KHOHANG_DATA_DIR']) && trim((string) $legacyEnv['KHOHANG_DATA_DIR']) !== '') {
    $rawDataDir = trim((string) $legacyEnv['KHOHANG_DATA_DIR']);
    $isAbsolute = $rawDataDir === ':memory:'
        || str_starts_with($rawDataDir, '/')
        || str_starts_with($rawDataDir, '\\')
        || preg_match('/^[A-Za-z]:[\\\\\\/]/', $rawDataDir) === 1;
    $dataDir = $isAbsolute
        ? $rawDataDir
        : dirname(__DIR__, 2).'/'.preg_replace('/^\.[\\\\\\/]/', '', $rawDataDir);
} else {
    $dataDir = dirname(__DIR__, 2).'/data';
}
if ($dataDir !== ':memory:') {
    $dataDir = rtrim($dataDir, "/\\");
}

$defaultCorsOrigins = [
    'http://localhost:5173',
    'http://localhost:5174',
    'http://localhost:4173',
    'http://127.0.0.1:5173',
    'http://127.0.0.1:5174',
    'http://127.0.0.1:4173',
    'http://tauri.localhost',
    'tauri://localhost',
];
$rawCorsOrigins = (string) $get('CORS_ALLOWED_ORIGINS', '');
$parsedCorsOrigins = array_values(array_filter(
    array_map('trim', explode(',', $rawCorsOrigins)),
    static fn (string $o): bool => $o !== ''
));

return [
    'data_dir' => $dataDir,
    'uploads_dir' => $dataDir.'/uploads',
    'templates_dir' => $get('KHOHANG_TEMPLATES_DIR', dirname(__DIR__, 2).'/templates'),
    'cors_allowed_origins' => $parsedCorsOrigins ?: $defaultCorsOrigins,

    'jwt_secret' => (string) $get('JWT_SECRET', ''),
    'jwt_exp_days' => max(1, (int) $get('JWT_EXP_DAYS', 7)),

    'smtp' => [
        'host' => $get('SMTP_HOST', 'smtp.gmail.com'),
        'port' => (int) $get('SMTP_PORT', 587),
        'user' => (string) $get('SMTP_USER', ''),
        'pass' => (string) $get('SMTP_PASS', ''),
        'from' => (string) $get('FROM_EMAIL', (string) $get('SMTP_USER', '')),
    ],

    'gemini_api_key' => (string) $get('GEMINI_API_KEY', ''),
    'gemini_model' => 'gemini-2.5-pro',
    'gemini_fallback_model' => 'gemini-2.5-flash',

    // Realtime (Workerman) server
    'ws_host' => $get('RT_WS_HOST', '127.0.0.1'),
    'ws_port' => (int) $get('RT_WS_PORT', 8001),
    // Loopback-only port the HTTP app uses to push system events into the WS process
    'ws_internal_port' => (int) $get('RT_INTERNAL_PORT', 8002),
];
