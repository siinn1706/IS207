<?php

namespace App\Console\Commands;

use Illuminate\Console\Command;
use Illuminate\Support\Facades\DB;

/**
 * Verifies a backup against its manifest and restores it into a target data
 * directory. Refuses to overwrite an existing data.db unless --force.
 */
class Restore extends Command
{
    private const ALLOWED_UPLOAD_DIRS = ['avatars', 'chatbot', 'chat_files', 'items', 'logos', 'rt_files'];

    protected $signature = 'khohang:restore {backup : Backup directory} {target : Data directory to restore into} {--force}';

    protected $description = 'Verify and restore a khohang:backup snapshot';

    private static function isValidManifestPath(mixed $rel): bool
    {
        if (! is_string($rel) || $rel === '') {
            return false;
        }
        if (str_contains($rel, '\\') || str_contains($rel, '//') || str_contains($rel, '..')) {
            return false;
        }
        if (preg_match('/[\x00-\x1f\x7f]/', $rel)) {
            return false;
        }
        if ($rel === 'data.db') {
            return true;
        }
        $parts = explode('/', $rel);
        if (count($parts) !== 3 || $parts[0] !== 'uploads') {
            return false;
        }
        if (! in_array($parts[1], self::ALLOWED_UPLOAD_DIRS, true)) {
            return false;
        }
        $name = $parts[2];

        return $name !== '' && $name !== '.' && $name !== '..' && ! str_starts_with($name, '.');
    }

    private static function isLinkOrJunction(string $path, ?string $expectedParentReal = null): bool
    {
        $clean = rtrim($path, '/\\');
        if ($clean === '' || preg_match('/^[A-Za-z]:$/', $clean) === 1) {
            return false;
        }
        if (is_link($clean)) {
            return true;
        }
        if (DIRECTORY_SEPARATOR === '\\' && (file_exists($clean) || is_dir($clean))) {
            $base = basename($clean);
            if ($base === '.' || $base === '..') {
                return false;
            }
            $parentReal = $expectedParentReal ?? realpath(dirname($clean));
            $actualReal = realpath($clean);
            if ($parentReal === false || $actualReal === false) {
                return true;
            }
            $expectedReal = rtrim($parentReal, '/\\').DIRECTORY_SEPARATOR.$base;
            if (mb_strtolower($actualReal, 'UTF-8') !== mb_strtolower($expectedReal, 'UTF-8')) {
                $lst = @lstat($clean);
                $st = @stat($clean);
                $sameRealEntry = is_array($lst)
                    && is_array($st)
                    && (($lst['mode'] ?? 0) & 0170000) !== 0
                    && ($lst['ino'] ?? 0) !== 0
                    && ($lst['dev'] ?? null) === ($st['dev'] ?? null)
                    && ($lst['ino'] ?? null) === ($st['ino'] ?? null);
                if (! $sameRealEntry) {
                    return true;
                }
            }
        }

        return false;
    }

    private static function hasSymlinkComponent(string $baseDir, string $rel): bool
    {
        $cursor = rtrim($baseDir, '/\\');
        if (self::isLinkOrJunction($cursor)) {
            return true;
        }
        $parentReal = realpath($cursor);
        if ($parentReal === false) {
            return false;
        }
        foreach (explode('/', $rel) as $seg) {
            $cursor .= DIRECTORY_SEPARATOR.$seg;
            if (is_link($cursor)) {
                return true;
            }
            if (! file_exists($cursor) && ! is_dir($cursor)) {
                break;
            }
            if (self::isLinkOrJunction($cursor, $parentReal)) {
                return true;
            }
            $parentReal = rtrim($parentReal, '/\\').DIRECTORY_SEPARATOR.$seg;
        }

        return false;
    }

    private static function checkSqliteIntegrity(string $dbPath): string|false
    {
        $pdo = null;
        try {
            $pdo = new \PDO('sqlite:'.$dbPath);
            $stmt = $pdo->query('PRAGMA integrity_check');
            $result = $stmt ? $stmt->fetchColumn() : false;
            $stmt = null;

            return is_string($result) ? $result : false;
        } catch (\Throwable) {
            return false;
        } finally {
            $pdo = null;
        }
    }

    public function handle(): int
    {
        $srcRaw = rtrim((string) $this->argument('backup'), '/\\');
        $dstRaw = rtrim((string) $this->argument('target'), '/\\');
        if (self::isLinkOrJunction($srcRaw) || ! is_dir($srcRaw)) {
            $this->error('Backup directory missing or invalid');

            return self::FAILURE;
        }
        $src = realpath($srcRaw);
        if ($src === false) {
            $this->error('Cannot resolve backup directory');

            return self::FAILURE;
        }
        $manifestPath = "$src/manifest.json";
        if (self::isLinkOrJunction($manifestPath, $src) || ! is_file($manifestPath)) {
            $this->error('manifest.json missing or invalid');

            return self::FAILURE;
        }
        $manifest = json_decode((string) @file_get_contents($manifestPath), true);
        if (! is_array($manifest) || ! array_key_exists('data.db', $manifest)) {
            $this->error('manifest.json missing or invalid (must include data.db)');

            return self::FAILURE;
        }

        foreach ($manifest as $rel => $sha) {
            if (! self::isValidManifestPath($rel)) {
                $this->error("Disallowed manifest path: $rel");

                return self::FAILURE;
            }
            if (! is_string($sha) || ! preg_match('/^[0-9a-f]{64}$/i', $sha)) {
                $this->error("Invalid checksum format for: $rel");

                return self::FAILURE;
            }
            if (self::hasSymlinkComponent($src, $rel)) {
                $this->error("Symlink rejected in backup: $rel");

                return self::FAILURE;
            }
            $srcFile = "$src/$rel";
            $realSrcFile = realpath($srcFile);
            if ($realSrcFile === false || ! str_starts_with($realSrcFile, $src.DIRECTORY_SEPARATOR) || ! is_file($realSrcFile)) {
                $this->error("Backup file missing: $rel");

                return self::FAILURE;
            }
            $actualSha = @hash_file('sha256', $realSrcFile);
            if (! is_string($actualSha) || ! hash_equals(strtolower($sha), strtolower($actualSha))) {
                $this->error("Checksum mismatch: $rel");

                return self::FAILURE;
            }
        }

        if (self::isLinkOrJunction($dstRaw)) {
            $this->error('Target directory cannot be a symlink');

            return self::FAILURE;
        }
        if (! is_dir($dstRaw) && ! @mkdir($dstRaw, 0775, true) && ! is_dir($dstRaw)) {
            $this->error("Cannot create target directory: $dstRaw");

            return self::FAILURE;
        }
        $dst = realpath($dstRaw);
        if ($dst === false) {
            $this->error('Cannot resolve target directory');

            return self::FAILURE;
        }

        $targetDb = "$dst/data.db";
        if (self::isLinkOrJunction($targetDb, $dst)) {
            $this->error('Target data.db cannot be a symlink');

            return self::FAILURE;
        }
        if (is_file($targetDb) && ! $this->option('force')) {
            $this->error("$targetDb exists; pass --force to overwrite");

            return self::FAILURE;
        }
        foreach (array_keys($manifest) as $rel) {
            if (self::hasSymlinkComponent($dst, $rel)) {
                $this->error("Symlink rejected in target: $rel");

                return self::FAILURE;
            }
        }

        // Stage and verify data.db before mutating any live target file or WAL sidecar.
        $stagedDb = "$dst/data.db.restore.".bin2hex(random_bytes(8)).'.tmp';
        if (! @copy("$src/data.db", $stagedDb)) {
            @unlink($stagedDb);
            $this->error('Failed to stage data.db');

            return self::FAILURE;
        }
        $stagedSha = @hash_file('sha256', $stagedDb);
        if (! is_string($stagedSha) || ! hash_equals(strtolower($manifest['data.db']), strtolower($stagedSha))) {
            @unlink($stagedDb);
            $this->error('Staged data.db checksum mismatch');

            return self::FAILURE;
        }
        $integrity = self::checkSqliteIntegrity($stagedDb);
        if ($integrity !== 'ok') {
            @unlink($stagedDb);
            $this->error('Staged data.db failed SQLite integrity check');

            return self::FAILURE;
        }

        // Disconnect Laravel's handle and ensure no exclusive lock conflict on existing target DB.
        DB::disconnect();
        if (is_file($targetDb)) {
            $lockHandle = @fopen($targetDb, 'r+b');
            if ($lockHandle === false) {
                @unlink($stagedDb);
                $this->error('Target data.db is locked or not writable; stop active servers first');

                return self::FAILURE;
            }
            $locked = @flock($lockHandle, LOCK_EX | LOCK_NB);
            if ($locked) {
                @flock($lockHandle, LOCK_UN);
            }
            fclose($lockHandle);
            if (! $locked) {
                @unlink($stagedDb);
                $this->error('Target data.db is currently in use; stop active servers first');

                return self::FAILURE;
            }
        }

        // Clear stale WAL/SHM/journal sidecars only after staged DB passed all checks.
        foreach (['-wal', '-shm', '-journal'] as $suffix) {
            $sidecar = $targetDb.$suffix;
            if (self::isLinkOrJunction($sidecar, $dst)) {
                @unlink($stagedDb);
                $this->error("Refusing to remove symlink sidecar: $sidecar");

                return self::FAILURE;
            }
            if (is_file($sidecar) && ! @unlink($sidecar)) {
                @unlink($stagedDb);
                $this->error("Failed to remove stale sidecar $sidecar; stop active servers first");

                return self::FAILURE;
            }
        }

        if (! @rename($stagedDb, $targetDb)) {
            @unlink($stagedDb);
            $this->error('Failed to atomically swap staged data.db into place');

            return self::FAILURE;
        }

        foreach ($manifest as $rel => $sha) {
            if ($rel === 'data.db') {
                continue;
            }
            $outPath = "$dst/$rel";
            $outDir = dirname($outPath);
            if (! is_dir($outDir) && ! @mkdir($outDir, 0775, true) && ! is_dir($outDir)) {
                $this->error("Cannot create directory for $rel");

                return self::FAILURE;
            }
            if (self::hasSymlinkComponent($dst, $rel)) {
                $this->error("Symlink rejected in target: $rel");

                return self::FAILURE;
            }
            $tmpOut = $outPath.'.restore.'.bin2hex(random_bytes(6)).'.tmp';
            if (! @copy("$src/$rel", $tmpOut)) {
                @unlink($tmpOut);
                $this->error("Copy failed: $rel");

                return self::FAILURE;
            }
            $outSha = @hash_file('sha256', $tmpOut);
            if (! is_string($outSha) || ! hash_equals(strtolower($sha), strtolower($outSha))) {
                @unlink($tmpOut);
                $this->error("Copy verification failed: $rel");

                return self::FAILURE;
            }
            if (! @rename($tmpOut, $outPath)) {
                @unlink($tmpOut);
                $this->error("Atomic swap failed: $rel");

                return self::FAILURE;
            }
        }

        $this->info('Restored '.count($manifest)." files into $dst");

        return self::SUCCESS;
    }
}
