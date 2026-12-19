<?php

namespace App\Support;

use Illuminate\Http\JsonResponse;
use Illuminate\Http\Response;
use Symfony\Component\HttpKernel\Exception\HttpException;

class Http
{
    /** raise HTTPException(status, detail) */
    public static function fail(int $status, string $detail, array $headers = []): never
    {
        throw new HttpException($status, $detail, null, $headers);
    }

    public static function json(mixed $data, int $status = 200, array $headers = []): JsonResponse
    {
        if ($data === null) {
            return JsonResponse::fromJsonString('null', $status, $headers);
        }

        return new JsonResponse($data, $status, $headers, JSON_UNESCAPED_UNICODE | JSON_PRESERVE_ZERO_FRACTION);
    }

    public static function noContent(): Response
    {
        return response('', 204, ['Content-Type' => 'application/json']);
    }

    /** FastAPI path parameter declared as int. */
    public static function pathInt(string $value, string $name): int
    {
        $trimmed = trim($value);
        $parsed = false;
        if (preg_match('/^[+-]?\d+$/', $trimmed)) {
            $norm = preg_replace('/^([+-]?)0+(?=\d)/', '$1', $trimmed);
            if ($norm === '-0' || $norm === '+0') {
                $norm = '0';
            }
            $parsed = filter_var($norm, FILTER_VALIDATE_INT);
        }
        if ($parsed === false) {
            throw new ValidationFailed([[
                'type' => 'int_parsing', 'loc' => ['path', $name],
                'msg' => 'Input should be a valid integer, unable to parse string as an integer', 'input' => $value,
            ]]);
        }

        return $parsed;
    }

    /** Paginate like search_service.paginate_query. */
    public static function paginate($query, ?int $page, ?int $pageSize, callable $map): mixed
    {
        if ($page === null && $pageSize === null) {
            return array_map($map, $query->get()->all());
        }
        $page = $page ?: 1;
        $pageSize = min($pageSize ?: 20, 200);
        $total = (clone $query)->count();
        $rows = $query->offset(($page - 1) * $pageSize)->limit($pageSize)->get()->all();

        return ['data' => array_map($map, $rows), 'page' => $page, 'page_size' => $pageSize, 'total' => $total];
    }

    /** Register Unicode-aware SQLite UDFs once per PDO connection instance. */
    public static function registerSqliteFunctions(?\PDO $pdo = null): void
    {
        if (! $pdo instanceof \PDO) {
            return;
        }
        try {
            if ($pdo->getAttribute(\PDO::ATTR_DRIVER_NAME) !== 'sqlite') {
                return;
            }
        } catch (\Throwable) {
            return;
        }

        static $registered = null;
        if ($registered === null) {
            $registered = new \WeakMap;
        }
        if (isset($registered[$pdo])) {
            return;
        }

        $pdo->sqliteCreateFunction(
            'UNICODE_LOWER',
            static fn ($v) => $v === null ? null : mb_strtolower((string) $v, 'UTF-8'),
            1
        );
        $registered[$pdo] = true;
    }

    public static function likeEscape(string $q): string
    {
        return '%'.str_replace(['\\', '%', '_'], ['\\\\', '\\%', '\\_'], $q).'%';
    }

    /** Apply a Unicode case-insensitive LIKE condition with backslash escaping for literal %, _, and \. */
    public static function whereLike($query, string $column, string $term, bool $or = false)
    {
        self::registerSqliteFunctions($query->getConnection()->getPdo());
        $method = $or ? 'orWhereRaw' : 'whereRaw';

        return $query->{$method}("UNICODE_LOWER($column) LIKE ? ESCAPE '\\'", [self::likeEscape(mb_strtolower($term, 'UTF-8'))]);
    }

    public static function orWhereLike($query, string $column, string $term)
    {
        return self::whereLike($query, $column, $term, true);
    }
}
