<?php

namespace App\Realtime;

use App\Support\Http;
use App\Support\Images;
use App\Support\Jwt;
use App\Support\Legacy;
use App\Support\Realtime;
use Illuminate\Database\QueryException;
use Illuminate\Support\Facades\DB;
use Workerman\Connection\TcpConnection;
use Workerman\Protocols\Http\Request;
use Workerman\Timer;
use Workerman\Worker;

/**
 * Port of rt_chat_ws.py: WebSocket endpoint /ws/rt?token=<JWT> speaking the same
 * JSON frames {type, reqId, data}. Runs as ONE Workerman process so the in-memory
 * connection registry is shared, exactly like the single uvicorn process before.
 *
 * reqId quirks of the Python handlers are preserved on purpose (client contract):
 *  - client:hello / msg:read errors / conv:sync:result take reqId from data.reqId
 *  - conv:join errors carry reqId = null
 *  - msg:send/edit/delete/react/pin/unpin use the frame's top-level reqId
 */
class RtServer
{
    private const INTERNAL_EVENT_ALLOWLIST = ['inventory:updated', 'user:kick'];

    private const INTERNAL_REPLAY_WINDOW_SECONDS = 30;

    /** @var array<string, array<int, TcpConnection>> */
    private array $userConnections = [];

    /** @var array<string, array<int, TcpConnection>> */
    private array $roomConnections = [];

    /** @var array<int, string> */
    private array $connUser = [];

    /** @var array<int, array<string, true>> */
    private array $connRooms = [];

    private array $sendTimestamps = [];

    /** @var array<int, int> */
    private array $connExp = [];

    /** @var array<int, int> */
    private array $connTv = [];

    /** @var array<int, int> */
    private array $lastPong = [];

    private static function isUniqueError(QueryException $e): bool
    {
        $msg = strtolower($e->getMessage());

        return str_contains($msg, 'unique constraint failed') || str_contains($msg, 'primary key');
    }

    private static function isStalePdoError(\Throwable $e): bool
    {
        if (! ($e instanceof QueryException || $e instanceof \PDOException)) {
            return false;
        }
        $msg = strtolower($e->getMessage());

        return str_contains($msg, 'readonly database')
            || str_contains($msg, 'unable to open database')
            || str_contains($msg, 'disk i/o error')
            || str_contains($msg, 'database schema has changed')
            || str_contains($msg, 'no such table')
            || str_contains($msg, 'server has gone away');
    }

    private static function withDbReconnect(callable $fn): mixed
    {
        try {
            return $fn();
        } catch (\Throwable $e) {
            if (! self::isStalePdoError($e)) {
                throw $e;
            }
            Worker::safeEcho('[WS] Stale PDO handle detected, reconnecting SQLite: '.$e->getMessage()."\n");
            DB::purge();
            DB::reconnect();

            return $fn();
        }
    }

    public static function boot(string $host, int $port, int $internalPort): Worker
    {
        $self = new self;
        $worker = new Worker("websocket://$host:$port");
        $worker->name = 'khohang-rt';
        $worker->count = 1;
        $worker->onConnect = static function (TcpConnection $c): void {
            $c->maxPackageSize = 262144;
        };
        $worker->onWebSocketConnect = fn ($c, $r) => $self->onHandshake($c, $r);
        $worker->onMessage = fn ($c, $data) => $self->onMessage($c, (string) $data);
        $worker->onClose = fn ($c) => $self->disconnect($c);
        $worker->onWorkerStart = function () use ($self, $internalPort) {
            // HTTP app -> WS bridge (loopback only), same process => same registry.
            $inner = new Worker("text://127.0.0.1:$internalPort");
            $inner->onConnect = static function (TcpConnection $c): void {
                $c->maxPackageSize = 65536;
            };
            $inner->onMessage = function (TcpConnection $c, $line) use ($self): void {
                try {
                    $self->handleInternalMessage((string) $line);
                } catch (\Throwable $e) {
                    Worker::safeEcho('[WS] internal bridge error: '.$e->getMessage()."\n");
                } finally {
                    $c->close();
                }
            };
            $inner->listen();
            Timer::add(30, function () use ($self): void {
                try {
                    $self->heartbeat();
                } catch (\Throwable $e) {
                    Worker::safeEcho('[WS] heartbeat error: '.$e->getMessage()."\n");
                }
            });
        };

        return $worker;
    }

    private function handleInternalMessage(string $line): void
    {
        $outer = json_decode($line, true);
        if (! is_array($outer) || ! is_string($outer['payload'] ?? null) || ! is_string($outer['sig'] ?? null)) {
            Worker::safeEcho("[WS] Rejected internal bridge frame: invalid envelope\n");

            return;
        }
        $expected = hash_hmac('sha256', $outer['payload'], Realtime::bridgeKey());
        if (! hash_equals($expected, $outer['sig'])) {
            Worker::safeEcho("[WS] Rejected internal bridge frame: invalid HMAC signature\n");

            return;
        }
        $msg = json_decode($outer['payload'], true);
        if (! is_array($msg)) {
            Worker::safeEcho("[WS] Rejected internal bridge frame: invalid payload JSON\n");

            return;
        }
        $ts = $msg['ts'] ?? null;
        if (! is_int($ts) || abs(time() - $ts) > self::INTERNAL_REPLAY_WINDOW_SECONDS) {
            Worker::safeEcho("[WS] Rejected internal bridge frame: timestamp outside replay window\n");

            return;
        }
        $type = $msg['type'] ?? null;
        $data = $msg['data'] ?? null;
        if (! is_string($type) || ! is_array($data) || ! in_array($type, self::INTERNAL_EVENT_ALLOWLIST, true)) {
            Worker::safeEcho("[WS] Rejected internal bridge frame: disallowed event type\n");

            return;
        }
        if ($type === 'user:kick') {
            $uid = $data['userId'] ?? null;
            if (is_string($uid) && $uid !== '') {
                $this->kickUser($uid);
            }

            return;
        }
        $this->broadcastSystemEvent($type, $data);
    }

    private function closeUnauthorized(TcpConnection $c): void
    {
        $this->disconnect($c);
        if ($c->getStatus() === TcpConnection::STATUS_ESTABLISHED) {
            $c->send("\x88\x02".pack('n', 4401), true);
        }
        $c->close();
    }

    public function kickUser(string $userId): void
    {
        foreach (array_values($this->userConnections[$userId] ?? []) as $c) {
            $this->closeUnauthorized($c);
        }
    }

    // ------------------------------------------------------------------ connection

    public function onHandshake(TcpConnection $conn, Request $request): void
    {
        try {
            if ($request->path() !== '/ws/rt') {
                $conn->send("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n", true);
                $conn->destroy();

                return;
            }
            $token = $request->get('token');
            $payload = is_string($token) && $token !== '' ? Jwt::decode($token) : null;
            $userId = is_array($payload) && is_string($payload['sub'] ?? null) ? $payload['sub'] : null;
            $exp = is_array($payload) && isset($payload['exp']) && is_numeric($payload['exp']) ? (int) $payload['exp'] : 0;
            $tv = is_array($payload) && array_key_exists('tv', $payload) && is_int($payload['tv']) ? $payload['tv'] : -1;
            $user = ($userId !== null && $userId !== '')
                ? self::withDbReconnect(static fn () => DB::table('users')->where('id', $userId)->first())
                : null;
            $userTv = ($user && isset($user->token_version) && $user->token_version !== null) ? (int) $user->token_version : 1;
            if (! $user || ! $user->is_verified || $tv !== $userTv || $exp <= time()) {
                // Starlette rejected the handshake (HTTP 403) when the token was invalid.
                $conn->send("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n", true);
                $conn->destroy();

                return;
            }
            $conn->websocketType = "\x81"; // text frames
            $this->userConnections[$userId][$conn->id] = $conn;
            $this->connUser[$conn->id] = $userId;
            $this->connRooms[$conn->id] = [];
            $this->connExp[$conn->id] = $exp;
            $this->connTv[$conn->id] = $tv;
            $this->lastPong[$conn->id] = time();
        } catch (\Throwable $e) {
            Worker::safeEcho('[WS] handshake error: '.$e->getMessage()."\n");
            $conn->destroy();
        }
    }

    public function disconnect(TcpConnection $conn): void
    {
        try {
            unset($this->connExp[$conn->id], $this->connTv[$conn->id], $this->lastPong[$conn->id]);
            $uid = $this->connUser[$conn->id] ?? null;
            if ($uid === null) {
                return;
            }
            unset($this->userConnections[$uid][$conn->id]);
            if (empty($this->userConnections[$uid])) {
                unset(
                    $this->userConnections[$uid],
                    $this->sendTimestamps[$uid],
                    $this->sendTimestamps["typing:$uid"]
                );
            }
            foreach (array_keys($this->connRooms[$conn->id] ?? []) as $room) {
                unset($this->roomConnections[$room][$conn->id]);
                if (empty($this->roomConnections[$room])) {
                    unset($this->roomConnections[$room]);
                }
            }
            unset($this->connUser[$conn->id], $this->connRooms[$conn->id]);
        } catch (\Throwable $e) {
            Worker::safeEcho('[WS] disconnect error: '.$e->getMessage()."\n");
        }
    }

    private function isSessionValid(TcpConnection $c, ?object $user, int $now): bool
    {
        if ($now >= ($this->connExp[$c->id] ?? 0)) {
            return false;
        }
        if ($user === null || ! $user->is_verified) {
            return false;
        }
        $userTv = (isset($user->token_version) && $user->token_version !== null) ? (int) $user->token_version : 1;

        return $userTv === ($this->connTv[$c->id] ?? -1);
    }

    private function heartbeat(): void
    {
        try {
            $now = time();
            $activeUserIds = array_map('strval', array_keys($this->userConnections));
            $usersById = $activeUserIds
                ? self::withDbReconnect(static fn () => DB::table('users')
                    ->whereIn('id', $activeUserIds)
                    ->get(['id', 'is_verified', 'token_version'])
                    ->keyBy('id')
                    ->all())
                : [];
            foreach ($this->userConnections as $uid => $conns) {
                $userRow = $usersById[(string) $uid] ?? null;
                foreach (array_values($conns) as $c) {
                    if (! $this->isSessionValid($c, $userRow, $now)) {
                        $this->closeUnauthorized($c);

                        continue;
                    }
                    $last = $this->lastPong[$c->id] ?? $now;
                    if ($now - $last > 65) {
                        $this->disconnect($c);
                        if ($c->getStatus() === TcpConnection::STATUS_ESTABLISHED) {
                            $c->send("\x88\x02".pack('n', 1001), true);
                        }
                        $c->close();

                        continue;
                    }
                    $this->toSocket($c, ['type' => 'ping']);
                }
            }
            $nowFloat = microtime(true);
            foreach ($this->sendTimestamps as $bucket => $timestamps) {
                $window = str_starts_with((string) $bucket, 'typing:') ? 2.0 : 1.0;
                $fresh = array_values(array_filter($timestamps, static fn ($t) => ($nowFloat - $t) < $window));
                if ($fresh) {
                    $this->sendTimestamps[$bucket] = $fresh;
                } else {
                    unset($this->sendTimestamps[$bucket]);
                }
            }
        } catch (\Throwable $e) {
            Worker::safeEcho('[WS] heartbeat error: '.$e->getMessage()."\n");
        }
    }

    // ------------------------------------------------------------------ sending

    private static function encode(array $msg): ?string
    {
        $json = json_encode($msg, JSON_PRESERVE_ZERO_FRACTION);
        if ($json === false) {
            Worker::safeEcho('[WS] JSON encode error: '.json_last_error_msg()."\n");

            return null;
        }

        return $json;
    }

    private function toSocket(TcpConnection $c, array $msg): void
    {
        if ($c->getStatus() !== TcpConnection::STATUS_ESTABLISHED) {
            $this->disconnect($c);

            return;
        }
        $encoded = self::encode($msg);
        if ($encoded !== null) {
            $c->send($encoded);
        }
    }

    private function toUser(string $userId, array $msg): void
    {
        foreach ($this->userConnections[$userId] ?? [] as $c) {
            $this->toSocket($c, $msg);
        }
    }

    private function toRoom(string $room, array $msg, ?TcpConnection $exclude = null): void
    {
        foreach ($this->roomConnections[$room] ?? [] as $c) {
            if ($exclude && $c->id === $exclude->id) {
                continue;
            }
            $this->toSocket($c, $msg);
        }
    }

    public function broadcastSystemEvent(string $type, array $data): void
    {
        foreach ($this->userConnections as $conns) {
            foreach ($conns as $c) {
                $this->toSocket($c, ['type' => $type, 'data' => $data]);
            }
        }
    }

    private function error(TcpConnection $c, mixed $reqId, string $code, string $message): void
    {
        $this->toSocket($c, ['type' => 'error', 'reqId' => $reqId, 'data' => ['code' => $code, 'message' => $message]]);
    }

    private function rateOk(string $uid, int $limit = 5, float $window = 1.0): bool
    {
        $now = microtime(true);
        $ts = array_values(array_filter($this->sendTimestamps[$uid] ?? [], fn ($t) => $now - $t < $window));
        if (count($ts) >= $limit) {
            $this->sendTimestamps[$uid] = $ts;

            return false;
        }
        $ts[] = $now;
        $this->sendTimestamps[$uid] = $ts;

        return true;
    }

    // ------------------------------------------------------------------ dispatch

    public function onMessage(TcpConnection $c, string $raw): void
    {
        $uid = $this->connUser[$c->id] ?? null;
        if ($uid === null) {
            return;
        }
        $now = time();
        $userRow = self::withDbReconnect(static fn () => DB::table('users')
            ->where('id', $uid)
            ->first(['id', 'is_verified', 'token_version']));
        if (! $this->isSessionValid($c, $userRow, $now)) {
            $this->closeUnauthorized($c);

            return;
        }
        $frame = json_decode($raw, true);
        if (json_last_error() !== JSON_ERROR_NONE) {
            $this->toSocket($c, ['type' => 'error', 'data' => ['code' => 'INVALID_JSON', 'message' => 'Invalid JSON']]);

            return;
        }
        $this->lastPong[$c->id] = $now;
        $reqId = is_array($frame) ? ($frame['reqId'] ?? null) : null;
        try {
            if (! is_array($frame) || array_is_list($frame) && $frame !== []) {
                throw new \RuntimeException("'".get_debug_type($frame)."' object has no attribute 'get'");
            }
            $type = $frame['type'] ?? null;
            $data = array_key_exists('data', $frame) ? $frame['data'] : [];
            if (! is_array($data)) {
                throw new \RuntimeException("'".get_debug_type($data)."' object does not support item assignment");
            }
            $withReq = $data + [];
            $withReq['_reqId'] = $reqId;
            self::withDbReconnect(function () use ($type, $c, $uid, $data, $withReq, $reqId): void {
                match ($type) {
                    'client:hello' => $this->hello($c, $uid, $data),
                    'conv:join' => $this->join($c, $uid, $withReq),
                    'msg:send' => $this->send($c, $uid, $withReq),
                    'msg:edit' => $this->edit($c, $uid, $withReq),
                    'msg:delete' => $this->delete($c, $uid, $withReq),
                    'msg:react' => $this->react($c, $uid, $withReq),
                    'msg:pin' => $this->pin($c, $uid, $withReq),
                    'msg:unpin' => $this->unpin($c, $uid, $withReq),
                    'msg:read' => $this->read($c, $uid, $withReq),
                    'typing' => $this->typing($c, $uid, $data),
                    'conv:sync' => $this->sync($c, $uid, $withReq),
                    'pong' => null,
                    default => $this->error($c, $reqId, 'UNKNOWN_EVENT', 'Unknown event type: '.(is_string($type) ? $type : json_encode($type))),
                };
            });
        } catch (\Throwable $e) {
            Worker::safeEcho('[WS] Error handling event: '.$e->getMessage()."\n");
            $this->toSocket($c, ['type' => 'error', 'reqId' => $reqId, 'data' => ['code' => 'INTERNAL_ERROR', 'message' => 'Internal server error']]);
        }
    }

    private static function member(string $cid, string $uid): bool
    {
        return DB::table('rt_conversation_members')->where('conversation_id', $cid)->where('user_id', $uid)->exists();
    }

    private static function truthy(mixed ...$vals): bool
    {
        foreach ($vals as $v) {
            if ($v === null || $v === '' || $v === false || $v === 0 || $v === 0.0 || $v === []) {
                return false;
            }
        }

        return true;
    }

    private static function strlenPy(mixed $s): int
    {
        if (is_string($s)) {
            return mb_strlen($s);
        }
        if (is_array($s)) {
            return count($s);
        }
        throw new \RuntimeException("object of type '".get_debug_type($s)."' has no len()");
    }

    private function memberIds(string $cid): array
    {
        return DB::table('rt_conversation_members')->where('conversation_id', $cid)->orderBy('user_id')->pluck('user_id')->all();
    }

    // ------------------------------------------------------------------ handlers

    private function hello(TcpConnection $c, string $uid, array $d): void
    {
        $this->toSocket($c, ['type' => 'server:hello', 'reqId' => $d['reqId'] ?? null, 'data' => [
            'userId' => $uid, 'serverTime' => Legacy::isoOffsetDt(Legacy::nowDt()), 'heartbeatIntervalMs' => 30000,
        ]]);
    }

    private function join(TcpConnection $c, string $uid, array $d): void
    {
        $cid = $d['conversationId'] ?? null;
        if (! $cid) {
            $this->error($c, $d['_reqId'] ?? null, 'INVALID_REQUEST', 'conversationId required');

            return;
        }
        if (! self::member((string) $cid, $uid)) {
            $this->error($c, $d['_reqId'] ?? null, 'FORBIDDEN', 'Not a member');

            return;
        }
        $this->roomConnections[$cid][$c->id] = $c;
        $this->connRooms[$c->id][$cid] = true;
    }

    private function userCanUseAttachment(string $uid, string $url, string $filename): bool
    {
        $isOwner = DB::table('uploaded_files')
            ->where('folder', 'rt_files')
            ->where('filename', $filename)
            ->where('owner_user_id', $uid)
            ->exists();
        if ($isOwner) {
            return true;
        }
        $convIds = DB::table('rt_conversation_members')
            ->where('user_id', $uid)
            ->pluck('conversation_id')
            ->all();
        if (! $convIds) {
            return false;
        }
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
                    return true;
                }
            }
        }

        return false;
    }

    /** @return array{0: string, 1: string}|null */
    private function validateAttachments(mixed $attachments, string $uid): ?array
    {
        if ($attachments === null) {
            return null;
        }
        if (! is_array($attachments) || ! array_is_list($attachments) || count($attachments) > 10) {
            return ['INVALID_REQUEST', 'Invalid attachments list'];
        }
        foreach ($attachments as $att) {
            if (! is_array($att) || ! is_string($att['url'] ?? null)) {
                return ['INVALID_REQUEST', 'Each attachment must include a valid url'];
            }
            $url = $att['url'];
            if (! preg_match('#^/uploads/rt_files/([0-9a-f-]{36}\.[A-Za-z0-9]+)$#i', $url, $m)) {
                return ['INVALID_REQUEST', 'Invalid attachment URL'];
            }
            if (! $this->userCanUseAttachment($uid, $url, $m[1])) {
                return ['FORBIDDEN', 'Access denied to attachment'];
            }
        }

        return null;
    }

    private function send(TcpConnection $c, string $uid, array $d): void
    {
        $cid = $d['conversationId'] ?? null;
        $clientId = $d['clientMessageId'] ?? null;
        $content = array_key_exists('content', $d) ? $d['content'] : '';
        $contentType = array_key_exists('contentType', $d) ? $d['contentType'] : 'text';
        $attachments = $d['attachments'] ?? null;
        $replyTo = $d['replyToId'] ?? null;
        $req = $d['_reqId'] ?? null;

        if (! self::truthy($cid, $clientId)) {
            $this->error($c, $req, 'INVALID_REQUEST', 'conversationId and clientMessageId required');

            return;
        }
        if (! $this->rateOk($uid)) {
            $this->error($c, $req, 'RATE_LIMIT', 'Too many messages');

            return;
        }
        if (! self::member((string) $cid, $uid)) {
            $this->error($c, $req, 'FORBIDDEN', 'Not a member');

            return;
        }
        if (! is_string($content) || mb_strlen($content) > 4000) {
            $this->error($c, $req, 'INVALID_REQUEST', 'Content must be a string up to 4000 chars');

            return;
        }
        if ($replyTo !== null) {
            if (! is_string($replyTo) || $replyTo === '') {
                $this->error($c, $req, 'INVALID_REQUEST', 'Invalid replyToId');

                return;
            }
            if (! DB::table('rt_messages')->where('id', $replyTo)->where('conversation_id', $cid)->exists()) {
                $this->error($c, $req, 'INVALID_REQUEST', 'Reply target not found in this conversation');

                return;
            }
        }
        $attErr = $this->validateAttachments($attachments, $uid);
        if ($attErr !== null) {
            $this->error($c, $req, $attErr[0], $attErr[1]);

            return;
        }
        $existing = DB::table('rt_messages')->where('sender_id', $uid)->where('client_message_id', $clientId)->first();
        if ($existing) {
            $this->toSocket($c, ['type' => 'msg:ack', 'reqId' => $req, 'data' => [
                'conversationId' => $cid, 'clientMessageId' => $clientId,
                'serverMessageId' => $existing->id, 'createdAtServer' => Legacy::isoOffset($existing->created_at),
            ]]);

            return;
        }

        $mid = Legacy::uuid4();
        $now = Legacy::now();
        $memberIds = $this->memberIds($cid);
        try {
            DB::transaction(function () use ($mid, $cid, $uid, $clientId, $content, $contentType, $attachments, $replyTo, $now, $memberIds) {
                DB::table('rt_messages')->insert([
                    'id' => $mid, 'conversation_id' => $cid, 'sender_id' => $uid, 'client_message_id' => $clientId,
                    'content' => $content, 'content_type' => $contentType,
                    'attachments_json' => $attachments === null ? null : Legacy::toJson($attachments),
                    'reply_to_id' => $replyTo, 'created_at' => $now,
                ]);
                if ($memberIds) {
                    $receiptRows = array_map(static fn (string $m) => [
                        'message_id' => $mid,
                        'user_id' => $m,
                        'delivered_at' => $m === $uid ? $now : null,
                        'read_at' => null,
                    ], $memberIds);
                    DB::table('rt_message_receipts')->insert($receiptRows);
                }
                DB::table('rt_conversations')->where('id', $cid)->update(['updated_at' => $now]);
            });
        } catch (QueryException $e) {
            if (self::isUniqueError($e)) {
                $existing = DB::table('rt_messages')->where('sender_id', $uid)->where('client_message_id', $clientId)->first();
                if ($existing) {
                    $this->toSocket($c, ['type' => 'msg:ack', 'reqId' => $req, 'data' => [
                        'conversationId' => $cid, 'clientMessageId' => $clientId,
                        'serverMessageId' => $existing->id, 'createdAtServer' => Legacy::isoOffset($existing->created_at),
                    ]]);

                    return;
                }
            }
            throw $e;
        }

        $sender = DB::table('users')->find($uid);
        $this->toSocket($c, ['type' => 'msg:ack', 'reqId' => $req, 'data' => [
            'conversationId' => $cid, 'clientMessageId' => $clientId,
            'serverMessageId' => $mid, 'createdAtServer' => Legacy::isoOffset($now),
        ]]);

        $msgDto = [
            'id' => $mid, 'conversationId' => $cid, 'senderId' => $uid, 'clientMessageId' => $clientId,
            'content' => $content, 'contentType' => $contentType, 'attachments' => $attachments, 'replyToId' => $replyTo,
            'createdAt' => Legacy::isoOffset($now), 'editedAt' => null, 'deletedAt' => null,
            'senderEmail' => $sender?->email, 'senderDisplayName' => $sender?->display_name, 'senderAvatarUrl' => $sender?->avatar_url,
        ];
        foreach ($memberIds as $m) {
            $this->toUser($m, ['type' => 'msg:new', 'data' => ['message' => $msgDto]]);
        }

        $conv = DB::table('rt_conversations')->find($cid);
        if (! $conv) {
            throw new \RuntimeException('Conversation not found');
        }
        $membersDto = Dto::members($cid, [Legacy::class, 'isoOffset']);
        $last = ['id' => $mid, 'content' => $content, 'senderId' => $uid, 'createdAt' => Legacy::isoOffset($now)];
        $otherMembers = array_values(array_filter($memberIds, static fn (string $m) => $m !== $uid));
        $unreadByUser = [];
        if ($otherMembers) {
            $placeholders = implode(',', array_fill(0, count($otherMembers), '?'));
            $unreadRows = DB::select(
                "SELECT mem.user_id, COUNT(m.id) AS unread_count
                 FROM rt_conversation_members mem
                 JOIN rt_messages m ON m.conversation_id = mem.conversation_id
                     AND m.sender_id != mem.user_id
                     AND m.deleted_at IS NULL
                 LEFT JOIN rt_message_receipts r ON r.message_id = m.id AND r.user_id = mem.user_id
                 WHERE mem.conversation_id = ?
                   AND mem.user_id IN ($placeholders)
                   AND r.read_at IS NULL
                 GROUP BY mem.user_id",
                array_merge([$cid], $otherMembers)
            );
            foreach ($unreadRows as $row) {
                $unreadByUser[$row->user_id] = (int) $row->unread_count;
            }
        }
        foreach ($memberIds as $m) {
            $unread = $m === $uid ? 0 : ($unreadByUser[$m] ?? 0);
            $this->toUser($m, ['type' => 'conv:upsert', 'data' => ['conversation' => [
                'id' => $conv->id, 'type' => $conv->type, 'title' => $conv->title,
                'relatedEntityType' => $conv->related_entity_type, 'relatedEntityId' => $conv->related_entity_id,
                'createdAt' => Legacy::isoOffset($conv->created_at), 'updatedAt' => Legacy::isoOffset($conv->updated_at),
                'members' => $membersDto, 'lastMessage' => $last, 'unreadCount' => $unread,
            ]]]);
        }

        $onlineOthers = array_values(array_filter($otherMembers, fn (string $m) => ! empty($this->userConnections[$m])));
        if ($onlineOthers) {
            $at = Legacy::now();
            $updated = DB::table('rt_message_receipts')
                ->where('message_id', $mid)
                ->whereIn('user_id', $onlineOthers)
                ->update(['delivered_at' => $at]);
            if ($updated > 0) {
                $deliveredIso = Legacy::isoOffset($at);
                foreach ($onlineOthers as $m) {
                    $this->toUser($uid, ['type' => 'msg:delivered', 'data' => [
                        'conversationId' => $cid, 'messageId' => $mid, 'userId' => $m, 'deliveredAt' => $deliveredIso,
                    ]]);
                }
            }
        }
    }

    private function read(TcpConnection $c, string $uid, array $d): void
    {
        $cid = $d['conversationId'] ?? null;
        $lastId = $d['lastReadMessageId'] ?? null;
        $req = $d['_reqId'] ?? $d['reqId'] ?? null;
        if (! self::truthy($cid, $lastId)) {
            $this->error($c, $req, 'INVALID_REQUEST', 'conversationId and lastReadMessageId required');

            return;
        }
        if (! self::member((string) $cid, $uid)) {
            $this->error($c, $req, 'FORBIDDEN', 'Not a member');

            return;
        }
        $last = DB::table('rt_messages')->where('id', $lastId)->where('conversation_id', $cid)->first();
        if (! $last) {
            return;
        }
        $readAt = Legacy::now();
        $notify = DB::transaction(function () use ($cid, $last, $uid, $readAt): array {
            $unreadMsgs = DB::table('rt_messages as m')
                ->join('rt_message_receipts as r', function ($join) use ($uid) {
                    $join->on('r.message_id', '=', 'm.id')
                        ->where('r.user_id', '=', $uid);
                })
                ->where('m.conversation_id', $cid)
                ->where('m.created_at', '<=', $last->created_at)
                ->where('m.sender_id', '!=', $uid)
                ->whereNull('m.deleted_at')
                ->whereNull('r.read_at')
                ->get(['m.id', 'm.sender_id'])
                ->all();
            if (! $unreadMsgs) {
                return [];
            }
            $msgIds = array_map(static fn ($m) => $m->id, $unreadMsgs);
            foreach (array_chunk($msgIds, 500) as $chunk) {
                DB::table('rt_message_receipts')
                    ->where('user_id', $uid)
                    ->whereNull('read_at')
                    ->whereIn('message_id', $chunk)
                    ->update(['read_at' => $readAt]);
            }

            return $unreadMsgs;
        });
        $readIso = Legacy::isoOffset($readAt);
        foreach ($notify as $m) {
            $this->toUser($m->sender_id, ['type' => 'msg:read', 'data' => [
                'conversationId' => $cid, 'messageId' => $m->id, 'userId' => $uid, 'readAt' => $readIso,
            ]]);
        }
    }

    private function typing(TcpConnection $c, string $uid, array $d): void
    {
        $cid = $d['conversationId'] ?? null;
        if (! is_string($cid) || $cid === '') {
            return;
        }
        if (! self::member($cid, $uid)) {
            return;
        }
        if (! $this->rateOk("typing:$uid", 10, 2.0)) {
            return;
        }
        $this->toRoom($cid, ['type' => 'typing', 'data' => [
            'conversationId' => $cid, 'userId' => $uid, 'isTyping' => (bool) ($d['isTyping'] ?? false),
        ]], $c);
    }

    private function pin(TcpConnection $c, string $uid, array $d): void
    {
        $cid = $d['conversationId'] ?? null;
        $mid = $d['messageId'] ?? null;
        $req = $d['_reqId'] ?? null;
        if (! self::truthy($cid, $mid)) {
            $this->error($c, $req, 'INVALID_REQUEST', 'conversationId and messageId required');

            return;
        }
        if (! self::member($cid, $uid)) {
            $this->error($c, $req, 'FORBIDDEN', 'Not a conversation member');

            return;
        }
        if (! DB::table('rt_messages')->where('id', $mid)->where('conversation_id', $cid)->whereNull('deleted_at')->exists()) {
            $this->error($c, $req, 'NOT_FOUND', 'Message not found');

            return;
        }
        $at = Legacy::now();
        $inserted = DB::table('rt_pinned_messages')->insertOrIgnore([
            'conversation_id' => $cid, 'message_id' => $mid, 'pinned_by' => $uid, 'pinned_at' => $at,
        ]);
        if ($inserted === 0) {
            $this->toSocket($c, ['type' => 'msg:pin:ack', 'reqId' => $req, 'data' => ['success' => true, 'alreadyPinned' => true]]);

            return;
        }
        $this->toSocket($c, ['type' => 'msg:pin:ack', 'reqId' => $req, 'data' => ['success' => true, 'pinnedAt' => Legacy::isoOffset($at)]]);
        foreach ($this->memberIds($cid) as $m) {
            $this->toUser($m, ['type' => 'msg:pinned', 'data' => [
                'conversationId' => $cid, 'messageId' => $mid, 'pinnedBy' => $uid, 'pinnedAt' => Legacy::isoOffset($at),
            ]]);
        }
    }

    private function unpin(TcpConnection $c, string $uid, array $d): void
    {
        $cid = $d['conversationId'] ?? null;
        $mid = $d['messageId'] ?? null;
        $req = $d['_reqId'] ?? null;
        if (! self::truthy($cid, $mid)) {
            $this->error($c, $req, 'INVALID_REQUEST', 'conversationId and messageId required');

            return;
        }
        if (! self::member($cid, $uid)) {
            $this->error($c, $req, 'FORBIDDEN', 'Not a conversation member');

            return;
        }
        $q = DB::table('rt_pinned_messages')->where('conversation_id', $cid)->where('message_id', $mid);
        if (! $q->exists()) {
            $this->toSocket($c, ['type' => 'msg:unpin:ack', 'reqId' => $req, 'data' => ['success' => true, 'wasNotPinned' => true]]);

            return;
        }
        $q->delete();
        $this->toSocket($c, ['type' => 'msg:unpin:ack', 'reqId' => $req, 'data' => ['success' => true]]);
        foreach ($this->memberIds($cid) as $m) {
            $this->toUser($m, ['type' => 'msg:unpinned', 'data' => ['conversationId' => $cid, 'messageId' => $mid, 'unpinnedBy' => $uid]]);
        }
    }

    private function edit(TcpConnection $c, string $uid, array $d): void
    {
        $cid = $d['conversationId'] ?? null;
        $mid = $d['messageId'] ?? null;
        $content = array_key_exists('content', $d) ? $d['content'] : '';
        $req = $d['_reqId'] ?? null;
        if (! self::truthy($cid, $mid, $content)) {
            $this->error($c, $req, 'INVALID_REQUEST', 'conversationId, messageId, and content required');

            return;
        }
        if (! is_string($content) || mb_strlen($content) > 4000) {
            $this->error($c, $req, 'INVALID_REQUEST', 'Content must be a string up to 4000 chars');

            return;
        }
        if (! self::member((string) $cid, $uid)) {
            $this->error($c, $req, 'FORBIDDEN', 'Not a member');

            return;
        }
        $msg = DB::table('rt_messages')->where('id', $mid)->where('conversation_id', $cid)->first();
        if (! $msg) {
            $this->error($c, $req, 'NOT_FOUND', 'Message not found');

            return;
        }
        if ($msg->sender_id !== $uid) {
            $this->error($c, $req, 'FORBIDDEN', 'Can only edit your own messages');

            return;
        }
        if ($msg->deleted_at) {
            $this->error($c, $req, 'FORBIDDEN', 'Cannot edit deleted message');

            return;
        }
        DB::table('rt_messages')->where('id', $mid)->update(['content' => $content, 'edited_at' => Legacy::now()]);
        $msg = DB::table('rt_messages')->find($mid);
        $dto = Dto::message($msg, DB::table('users')->find($uid), [Legacy::class, 'isoOffset'], withReply: false);
        $dto['deletedAt'] = null;
        $this->toSocket($c, ['type' => 'msg:edit:ack', 'reqId' => $req, 'data' => [
            'conversationId' => $cid, 'messageId' => $mid, 'editedAt' => Legacy::isoOffset($msg->edited_at),
        ]]);
        foreach ($this->memberIds($cid) as $m) {
            $this->toUser($m, ['type' => 'msg:edit', 'data' => ['message' => $dto]]);
        }
    }

    private function delete(TcpConnection $c, string $uid, array $d): void
    {
        $cid = $d['conversationId'] ?? null;
        $mid = $d['messageId'] ?? null;
        $everyone = $d['deleteForEveryone'] ?? false;
        $req = $d['_reqId'] ?? null;
        if (! self::truthy($cid, $mid)) {
            $this->error($c, $req, 'INVALID_REQUEST', 'conversationId and messageId required');

            return;
        }
        if (! self::member((string) $cid, $uid)) {
            $this->error($c, $req, 'FORBIDDEN', 'Not a member');

            return;
        }
        $msg = DB::table('rt_messages')->where('id', $mid)->where('conversation_id', $cid)->first();
        if (! $msg) {
            $this->error($c, $req, 'NOT_FOUND', 'Message not found');

            return;
        }
        if (! self::truthy($everyone)) {
            $this->toSocket($c, ['type' => 'msg:delete:ack', 'reqId' => $req, 'data' => [
                'conversationId' => $cid, 'messageId' => $mid, 'deleteForEveryone' => false,
            ]]);

            return;
        }
        if ($msg->sender_id !== $uid) {
            $this->error($c, $req, 'FORBIDDEN', 'Can only delete your own messages for everyone');

            return;
        }
        $urlsToUnlink = [];
        $updated = DB::transaction(function () use ($cid, $mid, &$urlsToUnlink): object {
            $row = DB::table('rt_messages')->where('id', $mid)->where('conversation_id', $cid)->first();
            $oldAttachments = $row ? Legacy::json($row->attachments_json) : null;
            DB::table('rt_messages')->where('id', $mid)->update([
                'deleted_at' => Legacy::now(),
                'content' => 'Tin nhắn đã bị thu hồi',
                'content_type' => 'text',
                'attachments_json' => null,
            ]);
            DB::table('rt_pinned_messages')
                ->where('conversation_id', $cid)
                ->where('message_id', $mid)
                ->delete();

            if (is_array($oldAttachments)) {
                $seenUrls = [];
                foreach ($oldAttachments as $att) {
                    if (! is_array($att) || ! is_string($att['url'] ?? null)) {
                        continue;
                    }
                    $url = $att['url'];
                    if (isset($seenUrls[$url])) {
                        continue;
                    }
                    $seenUrls[$url] = true;
                    if (! preg_match('#^/uploads/rt_files/([0-9a-f-]{36}\.[A-Za-z0-9]+)$#i', $url, $m)) {
                        continue;
                    }
                    $filename = $m[1];
                    $stillReferenced = false;
                    $candidates = DB::table('rt_messages')
                        ->whereNull('deleted_at')
                        ->whereRaw("attachments_json LIKE ? ESCAPE '\\'", [Http::likeEscape($filename)])
                        ->get(['attachments_json']);
                    foreach ($candidates as $cand) {
                        $list = Legacy::json($cand->attachments_json);
                        if (! is_array($list)) {
                            continue;
                        }
                        foreach ($list as $item) {
                            if (is_array($item) && ($item['url'] ?? null) === $url) {
                                $stillReferenced = true;
                                break 2;
                            }
                        }
                    }
                    if (! $stillReferenced) {
                        DB::table('uploaded_files')
                            ->where('folder', 'rt_files')
                            ->where('filename', $filename)
                            ->delete();
                        $urlsToUnlink[] = $url;
                    }
                }
            }

            return DB::table('rt_messages')->find($mid);
        });
        foreach ($urlsToUnlink as $url) {
            Images::safeUnlinkUpload($url, 'rt_files', '/^[0-9a-f-]{36}\.[A-Za-z0-9]+$/i', 0);
        }
        $dto = Dto::message($updated, DB::table('users')->find($uid), [Legacy::class, 'isoOffset'], withReply: false);
        $this->toSocket($c, ['type' => 'msg:delete:ack', 'reqId' => $req, 'data' => [
            'conversationId' => $cid, 'messageId' => $mid, 'deletedAt' => Legacy::isoOffset($updated->deleted_at),
        ]]);
        foreach ($this->memberIds($cid) as $m) {
            $this->toUser($m, ['type' => 'msg:delete', 'data' => ['message' => $dto]]);
        }
    }

    private function react(TcpConnection $c, string $uid, array $d): void
    {
        $cid = $d['conversationId'] ?? null;
        $mid = $d['messageId'] ?? null;
        $emoji = $d['emoji'] ?? null;
        $req = $d['_reqId'] ?? null;
        if (! self::truthy($cid, $mid, $emoji)) {
            $this->error($c, $req, 'INVALID_REQUEST', 'conversationId, messageId, and emoji required');

            return;
        }
        if (! is_string($emoji) || mb_strlen($emoji) > 10) {
            $this->error($c, $req, 'INVALID_REQUEST', 'Emoji must be a string up to 10 chars');

            return;
        }
        if (! self::member((string) $cid, $uid)) {
            $this->error($c, $req, 'FORBIDDEN', 'Not a member');

            return;
        }
        if (! DB::table('rt_messages')->where('id', $mid)->where('conversation_id', $cid)->whereNull('deleted_at')->exists()) {
            $this->error($c, $req, 'NOT_FOUND', 'Message not found');

            return;
        }
        $q = DB::table('rt_message_reactions')->where('message_id', $mid)->where('user_id', $uid)->where('emoji', $emoji);
        if ($q->delete() > 0) {
            $action = 'removed';
        } else {
            DB::table('rt_message_reactions')->insertOrIgnore([
                'message_id' => $mid, 'user_id' => $uid, 'emoji' => $emoji, 'created_at' => Legacy::now(),
            ]);
            $action = 'added';
        }
        $this->toSocket($c, ['type' => 'msg:react:ack', 'reqId' => $req, 'data' => [
            'conversationId' => $cid, 'messageId' => $mid, 'emoji' => $emoji, 'action' => $action, 'userId' => $uid,
        ]]);
        foreach ($this->memberIds($cid) as $m) {
            $this->toUser($m, ['type' => 'msg:react', 'data' => [
                'conversationId' => $cid, 'messageId' => $mid, 'emoji' => $emoji, 'userId' => $uid,
                'action' => $action, 'createdAt' => Legacy::isoOffsetDt(Legacy::nowDt()),
            ]]);
        }
    }

    private function sync(TcpConnection $c, string $uid, array $d): void
    {
        $cid = $d['conversationId'] ?? null;
        $after = $d['afterMessageId'] ?? null;
        $limit = array_key_exists('limit', $d) ? $d['limit'] : 50;
        $req = $d['_reqId'] ?? $d['reqId'] ?? null;
        if (! $cid) {
            $this->error($c, $req, 'INVALID_REQUEST', 'conversationId required');

            return;
        }
        if (! self::member($cid, $uid)) {
            $this->error($c, $req, 'FORBIDDEN', 'Not a member');

            return;
        }
        if (! is_int($limit) && ! is_float($limit)) {
            $this->error($c, $req, 'INVALID_REQUEST', 'limit must be a number');

            return;
        }
        $limit = max(1, min(100, (int) $limit));
        $q = DB::table('rt_messages')->where('conversation_id', $cid)->whereNull('deleted_at');
        if ($after) {
            $ref = DB::table('rt_messages')->where('id', $after)->where('conversation_id', $cid)->value('created_at');
            if ($ref) {
                $q->where('created_at', '>', $ref);
            }
        }
        $rows = $q->orderBy('created_at')->limit($limit + 1)->get()->all();
        $hasMore = count($rows) > $limit;
        if ($hasMore) {
            $rows = array_slice($rows, 0, $limit);
        }
        $users = Dto::users(array_map(fn ($m) => $m->sender_id, $rows));
        $this->toSocket($c, ['type' => 'conv:sync:result', 'reqId' => $req, 'data' => [
            'conversationId' => $cid,
            'messages' => array_map(fn ($m) => Dto::message($m, $users[$m->sender_id] ?? null, [Legacy::class, 'isoOffset'], withReply: false), $rows),
            'hasMore' => $hasMore,
        ]]);
    }
}
