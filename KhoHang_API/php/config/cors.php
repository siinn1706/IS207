<?php

use Dotenv\Dotenv;

$defaultOrigins = [
    'http://localhost:5173',
    'http://localhost:5174',
    'http://localhost:4173',
    'http://127.0.0.1:5173',
    'http://127.0.0.1:5174',
    'http://127.0.0.1:4173',
    'http://tauri.localhost',
    'tauri://localhost',
];

$rawOrigins = env('CORS_ALLOWED_ORIGINS');
if ($rawOrigins === null || $rawOrigins === '') {
    $legacyEnvFile = dirname(__DIR__, 2).'/.env';
    if (is_file($legacyEnvFile)) {
        try {
            $legacyEnv = Dotenv::parse((string) file_get_contents($legacyEnvFile));
            if (isset($legacyEnv['CORS_ALLOWED_ORIGINS']) && $legacyEnv['CORS_ALLOWED_ORIGINS'] !== '') {
                $rawOrigins = $legacyEnv['CORS_ALLOWED_ORIGINS'];
            }
        } catch (Throwable $e) {
            error_log('[KhoHang config/cors] Failed to parse shared env file ('.get_class($e).'); check file syntax.');
            $rawOrigins = '';
        }
    }
}

$origins = array_values(array_filter(
    array_map('trim', explode(',', (string) $rawOrigins)),
    static fn (string $origin): bool => $origin !== ''
));

return [
    'paths' => ['*'],
    'allowed_methods' => ['*'],
    'allowed_origins' => $origins ?: $defaultOrigins,
    'allowed_origins_patterns' => [],
    'allowed_headers' => ['*'],
    'exposed_headers' => ['Content-Disposition'],
    'max_age' => 600,
    'supports_credentials' => false,
];
