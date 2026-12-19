<?php

namespace App\Console\Commands;

use Illuminate\Console\Command;

/**
 * Copies data.db (consistent snapshot via SQLite VACUUM INTO) and the uploads
 * folder into data/backups/<timestamp>/ with a SHA-256 manifest.
 * Run before every migration / cutover.
 */
class Backup extends Command
{
    protected $signature = 'khohang:backup {--dest= : Destination directory (default data/backups/<UTC timestamp>)}';

    protected $description = 'Back up the SQLite database and uploads with checksums';

    private static function checkIntegrity(string $dbPath): string|false
    {
        $pdo = new \PDO('sqlite:'.$dbPath);
        try {
            $stmt = $pdo->query('PRAGMA integrity_check');
            $result = $stmt ? $stmt->fetchColumn() : false;
            $stmt = null;

            return is_string($result) ? $result : false;
        } finally {
            $pdo = null;
        }
    }

    public function handle(): int
    {
        $dataDir = rtrim(config('khohang.data_dir'), '/\\');
        $db = config('database.connections.sqlite.database');
        $dest = $this->option('dest') ?: $dataDir.'/backups/'.gmdate('Ymd_His');
        if (! is_file($db)) {
            $this->warn("No database at $db yet - nothing to back up.");

            return self::SUCCESS;
        }
        if (! @mkdir($dest, 0775, true) && ! is_dir($dest)) {
            $this->error("Cannot create $dest");

            return self::FAILURE;
        }
        $target = rtrim($dest, '/\\').'/data.db';
        try {
            $pdo = new \PDO('sqlite:'.$db);
            $pdo->setAttribute(\PDO::ATTR_ERRMODE, \PDO::ERRMODE_EXCEPTION);
            $pdo->exec('PRAGMA busy_timeout = 5000');
            $pdo->exec('VACUUM INTO '.$pdo->quote($target));
            $pdo = null;
        } catch (\Throwable $e) {
            $this->error('Database snapshot failed: '.$e->getMessage());

            return self::FAILURE;
        }
        $check = self::checkIntegrity($target);
        if ($check !== 'ok') {
            $this->error('Integrity check failed on backup: '.($check === false ? 'unknown error' : $check));

            return self::FAILURE;
        }

        $dbSha = @hash_file('sha256', $target);
        if (! is_string($dbSha)) {
            $this->error("Failed to hash $target");

            return self::FAILURE;
        }
        $manifest = ['data.db' => $dbSha];
        $uploadsRaw = config('khohang.uploads_dir');
        $uploads = is_string($uploadsRaw) ? realpath($uploadsRaw) : false;
        if ($uploads !== false && is_dir($uploads) && ! is_link($uploadsRaw)) {
            $it = new \RecursiveIteratorIterator(
                new \RecursiveDirectoryIterator($uploads, \FilesystemIterator::SKIP_DOTS)
            );
            foreach ($it as $file) {
                if ($file->isLink() || ! $file->isFile()) {
                    continue;
                }
                $realFile = realpath($file->getPathname());
                if ($realFile === false || ! str_starts_with($realFile, $uploads.DIRECTORY_SEPARATOR)) {
                    continue;
                }
                $sub = str_replace('\\', '/', ltrim(substr($realFile, strlen($uploads)), '/\\'));
                $rel = 'uploads/'.$sub;
                $outPath = rtrim($dest, '/\\').'/'.$rel;
                $outDir = dirname($outPath);
                if (! is_dir($outDir) && ! @mkdir($outDir, 0775, true) && ! is_dir($outDir)) {
                    $this->error("Cannot create directory $outDir");

                    return self::FAILURE;
                }
                if (! @copy($realFile, $outPath)) {
                    $this->error("Failed to copy $rel");

                    return self::FAILURE;
                }
                $sha = @hash_file('sha256', $outPath);
                if (! is_string($sha)) {
                    $this->error("Failed to hash $rel");

                    return self::FAILURE;
                }
                $manifest[$rel] = $sha;
            }
        }
        $json = json_encode($manifest, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES);
        if (! is_string($json) || @file_put_contents(rtrim($dest, '/\\').'/manifest.json', $json) === false) {
            $this->error('Failed to write manifest.json');

            return self::FAILURE;
        }
        $this->info('Backup written to '.$dest.' ('.count($manifest).' files)');

        return self::SUCCESS;
    }
}
