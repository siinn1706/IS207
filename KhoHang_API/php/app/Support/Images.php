<?php

namespace App\Support;

/** GD helpers replacing Pillow usage in user_routes.upload_avatar. */
class Images
{
    private const MAX_DIMENSION = 8192;

    private const MAX_PIXELS = 25000000;

    /** Convert to RGB on white (alpha flattened), fit in $max px, write WebP (quality 85). */
    public static function toWebpAvatar(string $bytes, string $dest, int $max = 800, int $quality = 85): void
    {
        $info = @getimagesizefromstring($bytes);
        if ($info === false) {
            throw new \RuntimeException('cannot identify image file');
        }
        [$w, $h, $type] = $info;
        $allowedTypes = [IMAGETYPE_JPEG, IMAGETYPE_PNG, IMAGETYPE_GIF, IMAGETYPE_WEBP, IMAGETYPE_BMP];
        if (! in_array($type, $allowedTypes, true)) {
            throw new \RuntimeException('unsupported image format');
        }
        if ($w <= 0 || $h <= 0 || $w > self::MAX_DIMENSION || $h > self::MAX_DIMENSION || ($w * $h) > self::MAX_PIXELS) {
            throw new \RuntimeException('image dimensions exceed safety limits');
        }

        $src = @imagecreatefromstring($bytes);
        if ($src === false) {
            throw new \RuntimeException('cannot decode image file');
        }
        $w = imagesx($src);
        $h = imagesy($src);
        $nw = $w;
        $nh = $h;
        if ($w > $max || $h > $max) {
            $ratio = min($max / $w, $max / $h);
            $nw = max(1, (int) round($w * $ratio));
            $nh = max(1, (int) round($h * $ratio));
        }
        $dst = imagecreatetruecolor($nw, $nh);
        if ($dst === false) {
            throw new \RuntimeException('failed to allocate target image');
        }
        imagefill($dst, 0, 0, imagecolorallocate($dst, 255, 255, 255));
        imagealphablending($dst, true);
        imagecopyresampled($dst, $src, 0, 0, 0, 0, $nw, $nh, $w, $h);
        if (! imagewebp($dst, $dest, $quality)) {
            throw new \RuntimeException('WebP encoding failed');
        }
    }

    /** Safely unlink a local uploaded file only when path, filename pattern, and refCount == 0 match. */
    public static function safeUnlinkUpload(?string $url, string $folder, string $namePattern, int $refCount = 0): void
    {
        if (! $url || $refCount > 0) {
            return;
        }
        $prefix = "/uploads/$folder/";
        if (! str_starts_with($url, $prefix)) {
            return;
        }
        $name = substr($url, strlen($prefix));
        if ($name === '' || str_contains($name, '/') || str_contains($name, '\\') || ! preg_match($namePattern, $name)) {
            return;
        }
        $base = realpath(config('khohang.uploads_dir').'/'.$folder);
        if ($base === false) {
            return;
        }
        $target = $base.DIRECTORY_SEPARATOR.$name;
        if (is_link($target)) {
            return;
        }
        $full = realpath($target);
        if ($full !== false && dirname($full) === $base && is_file($full)) {
            @unlink($full);
        }
    }
}
