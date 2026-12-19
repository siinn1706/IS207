<?php

namespace Tests\Feature;

use App\Realtime\RtServer;
use App\Support\Jwt;
use App\Support\Legacy;
use App\Support\Passwords;
use App\Support\Realtime;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\DB;
use Tests\TestCase;
use Workerman\Connection\TcpConnection;
use Workerman\Protocols\Http\Request as WsRequest;

class RealtimeAndCliTest extends TestCase
{
    use RefreshDatabase;

    private int $nextConnId = 1;

    protected function setUp(): void
    {
        parent::setUp();
        $now = Legacy::now();
        DB::table('users')->insert([
            [
                'id' => 'u1', 'username' => 'alice', 'email' => 'alice@example.com', 'display_name' => 'Alice',
                'password_hash' => Passwords::hash('secret1'), 'role' => 'admin', 'is_verified' => 1, 'token_version' => 1,
                'created_at' => $now, 'updated_at' => $now,
            ],
            [
                'id' => 'u2', 'username' => 'bob', 'email' => 'bob@example.com', 'display_name' => 'Bob',
                'password_hash' => Passwords::hash('secret2'), 'role' => 'staff', 'is_verified' => 1, 'token_version' => 1,
                'created_at' => $now, 'updated_at' => $now,
            ],
            [
                'id' => 'u3', 'username' => 'eve', 'email' => 'eve@example.com', 'display_name' => 'Eve',
                'password_hash' => Passwords::hash('secret3'), 'role' => 'staff', 'is_verified' => 1, 'token_version' => 1,
                'created_at' => $now, 'updated_at' => $now,
            ],
        ]);
    }

    /**
     * Create a mocked Workerman TcpConnection that records outbound frames and lifecycle state.
     *
     * @return array{conn: TcpConnection, state: object}
     */
    private function fakeSocket(): array
    {
        $state = (object) [
            'status' => TcpConnection::STATUS_ESTABLISHED,
            'sent' => [],
            'closed' => false,
            'destroyed' => false,
        ];
        $conn = \Mockery::mock(TcpConnection::class);
        $conn->id = $this->nextConnId++;
        $conn->websocketType = "\x81";
        $conn->shouldReceive('getStatus')->andReturnUsing(static fn () => $state->status);
        $conn->shouldReceive('send')->andReturnUsing(static function ($data, bool $raw = false) use ($state) {
            $state->sent[] = ['data' => (string) $data, 'raw' => $raw];

            return true;
        });
        $conn->shouldReceive('close')->andReturnUsing(static function () use ($state): void {
            $state->closed = true;
            $state->status = -1;
        });
        $conn->shouldReceive('destroy')->andReturnUsing(static function () use ($state): void {
            $state->destroyed = true;
            $state->status = -1;
        });

        return ['conn' => $conn, 'state' => $state];
    }

    /** @return array{conn: TcpConnection, state: object} */
    private function connectUser(RtServer $server, string $userId, string $username, int $tv = 1): array
    {
        $sock = $this->fakeSocket();
        $token = Jwt::encode(['sub' => $userId, 'username' => $username, 'tv' => $tv]);
        $req = \Mockery::mock(WsRequest::class);
        $req->shouldReceive('path')->andReturn('/ws/rt');
        $req->shouldReceive('get')->with('token')->andReturn($token);

        $server->onHandshake($sock['conn'], $req);
        $this->assertFalse($sock['state']->destroyed, "Expected handshake to accept user {$userId}");

        return $sock;
    }

    /** @return list<array<string, mixed>> */
    private function decodedFrames(object $state): array
    {
        $out = [];
        foreach ($state->sent as $entry) {
            if ($entry['raw']) {
                continue;
            }
            $decoded = json_decode($entry['data'], true);
            if (is_array($decoded)) {
                $out[] = $decoded;
            }
        }

        return $out;
    }

    private function invokeInternal(RtServer $server, string $line): void
    {
        $m = new \ReflectionMethod(RtServer::class, 'handleInternalMessage');
        $m->setAccessible(true);
        $m->invoke($server, $line);
    }

    private function signedEnvelope(string $type, array $data, ?int $ts = null): string
    {
        $payload = json_encode(
            ['type' => $type, 'data' => $data, 'ts' => $ts ?? time()],
            JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR
        );
        $sig = hash_hmac('sha256', $payload, Realtime::bridgeKey());

        return json_encode(['payload' => $payload, 'sig' => $sig], JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR);
    }

    private function seedConversation(string $convId, array $memberIds): void
    {
        $now = Legacy::now();
        DB::table('rt_conversations')->insert([
            'id' => $convId, 'type' => 'direct', 'title' => null, 'created_at' => $now, 'updated_at' => $now,
        ]);
        foreach ($memberIds as $uid) {
            DB::table('rt_conversation_members')->insert([
                'conversation_id' => $convId, 'user_id' => $uid, 'role' => 'member', 'joined_at' => $now, 'is_accepted' => 1,
            ]);
        }
    }

    private static function removeDir(string $dir): void
    {
        if (! is_dir($dir)) {
            return;
        }
        $it = new \RecursiveIteratorIterator(
            new \RecursiveDirectoryIterator($dir, \FilesystemIterator::SKIP_DOTS),
            \RecursiveIteratorIterator::CHILD_FIRST
        );
        foreach ($it as $item) {
            $path = $item->getPathname();
            if ($item->isLink()) {
                if (! @unlink($path)) {
                    @rmdir($path);
                }
            } elseif ($item->isFile()) {
                @unlink($path);
            } elseif ($item->isDir()) {
                @rmdir($path);
            }
        }
        @rmdir($dir);
    }

    private static function createSampleSqliteDb(string $path, string $marker, bool $walMode = false): void
    {
        $pdo = new \PDO('sqlite:'.$path);
        $pdo->setAttribute(\PDO::ATTR_ERRMODE, \PDO::ERRMODE_EXCEPTION);
        if ($walMode) {
            $pdo->exec('PRAGMA journal_mode=WAL');
        }
        $pdo->exec('CREATE TABLE sample_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)');
        $stmt = $pdo->prepare('INSERT INTO sample_meta (k, v) VALUES (?, ?)');
        $stmt->execute(['marker', $marker]);
        $stmt = null;
        $pdo = null;
    }

    /** Run khohang:restore with a scratch default DB connection so RefreshDatabase's :memory: PDO stays intact. */
    private function runRestoreIsolated(array $parameters, int $expectedExitCode, ?string $expectedOutput = null): void
    {
        $origDefault = (string) config('database.default');
        config([
            'database.connections.khohang_cli_scratch' => [
                'driver' => 'sqlite',
                'database' => ':memory:',
                'prefix' => '',
            ],
        ]);
        DB::setDefaultConnection('khohang_cli_scratch');
        try {
            $pending = $this->artisan('khohang:restore', $parameters);
            if ($expectedOutput !== null) {
                $pending->expectsOutputToContain($expectedOutput);
            }
            $pending->assertExitCode($expectedExitCode)->execute();
        } finally {
            DB::purge('khohang_cli_scratch');
            DB::setDefaultConnection($origDefault);
        }
    }

    // ------------------------------------------------------------------ RtServer unit tests

    public function test_internal_bridge_enforces_hmac_replay_window_allowlist_and_kick_frame(): void
    {
        $server = new RtServer;
        $u1 = $this->connectUser($server, 'u1', 'alice');

        // 1. Unsigned message is rejected
        $this->invokeInternal($server, json_encode(['type' => 'inventory:updated', 'data' => ['type' => 'stock_in']]));
        $this->assertSame([], $u1['state']->sent);

        // 2. Forged HMAC signature is rejected
        $payload = json_encode(['type' => 'inventory:updated', 'data' => ['type' => 'stock_in'], 'ts' => time()]);
        $this->invokeInternal($server, json_encode(['payload' => $payload, 'sig' => str_repeat('a', 64)]));
        $this->assertSame([], $u1['state']->sent);

        // 3. Stale (>30s past) and future (>30s ahead) timestamps are rejected
        $this->invokeInternal($server, $this->signedEnvelope('inventory:updated', ['type' => 'stock_in'], time() - 60));
        $this->invokeInternal($server, $this->signedEnvelope('inventory:updated', ['type' => 'stock_in'], time() + 60));
        $this->assertSame([], $u1['state']->sent);

        // 4. Disallowed event type is rejected even with valid HMAC
        $this->invokeInternal($server, $this->signedEnvelope('admin:exec', ['cmd' => 'noop']));
        $this->assertSame([], $u1['state']->sent);

        // 5. Valid signed inventory:updated is broadcast
        $this->invokeInternal($server, $this->signedEnvelope('inventory:updated', ['type' => 'stock_in', 'record_id' => 'K1_PN_0326_0001']));
        $frames = $this->decodedFrames($u1['state']);
        $this->assertCount(1, $frames);
        $this->assertSame('inventory:updated', $frames[0]['type']);
        $this->assertSame('K1_PN_0326_0001', $frames[0]['data']['record_id']);

        // 6. Valid signed user:kick sends RFC 6455 close frame 4401 and closes socket
        $u1['state']->sent = [];
        $this->invokeInternal($server, $this->signedEnvelope('user:kick', ['userId' => 'u1']));
        $this->assertTrue($u1['state']->closed);
        $rawFrames = array_values(array_filter($u1['state']->sent, static fn (array $e) => $e['raw']));
        $this->assertCount(1, $rawFrames);
        $this->assertSame("\x88\x02".pack('n', 4401), $rawFrames[0]['data']);

        // Revoked token is also rejected on handshake with HTTP 403
        DB::table('users')->where('id', 'u1')->update(['token_version' => 2]);
        $badSock = $this->fakeSocket();
        $staleToken = Jwt::encode(['sub' => 'u1', 'username' => 'alice', 'tv' => 1]);
        $req = \Mockery::mock(WsRequest::class);
        $req->shouldReceive('path')->andReturn('/ws/rt');
        $req->shouldReceive('get')->with('token')->andReturn($staleToken);
        $server->onHandshake($badSock['conn'], $req);
        $this->assertTrue($badSock['state']->destroyed);
        $this->assertStringContainsString('403 Forbidden', $badSock['state']->sent[0]['data'] ?? '');
    }

    public function test_malformed_ws_event_type_array_returns_unknown_event_without_crashing(): void
    {
        $server = new RtServer;
        $u1 = $this->connectUser($server, 'u1', 'alice');

        $server->onMessage($u1['conn'], json_encode(['type' => ['x'], 'reqId' => 'req-arr']));
        $frames = $this->decodedFrames($u1['state']);
        $this->assertCount(1, $frames);
        $this->assertSame('error', $frames[0]['type']);
        $this->assertSame('req-arr', $frames[0]['reqId']);
        $this->assertSame('UNKNOWN_EVENT', $frames[0]['data']['code']);
        $this->assertFalse($u1['state']->closed);

        $u1['state']->sent = [];
        $server->onMessage($u1['conn'], '{not-json');
        $badJson = $this->decodedFrames($u1['state']);
        $this->assertSame('INVALID_JSON', $badJson[0]['data']['code']);
    }

    public function test_non_member_is_blocked_from_typing_read_edit_and_delete(): void
    {
        $this->seedConversation('conv-1', ['u1', 'u2']);
        $now = Legacy::now();
        DB::table('rt_messages')->insert([
            'id' => 'msg-1', 'conversation_id' => 'conv-1', 'sender_id' => 'u1',
            'client_message_id' => 'cm-1', 'content' => 'original', 'content_type' => 'text',
            'created_at' => $now,
        ]);
        DB::table('rt_message_receipts')->insert([
            ['message_id' => 'msg-1', 'user_id' => 'u1', 'delivered_at' => $now, 'read_at' => null],
            ['message_id' => 'msg-1', 'user_id' => 'u2', 'delivered_at' => $now, 'read_at' => null],
        ]);

        $server = new RtServer;
        $u1 = $this->connectUser($server, 'u1', 'alice');
        $u2 = $this->connectUser($server, 'u2', 'bob');
        $u3 = $this->connectUser($server, 'u3', 'eve');

        $server->onMessage($u1['conn'], json_encode(['type' => 'conv:join', 'data' => ['conversationId' => 'conv-1']]));
        $server->onMessage($u2['conn'], json_encode(['type' => 'conv:join', 'data' => ['conversationId' => 'conv-1']]));
        $u1['state']->sent = [];
        $u2['state']->sent = [];

        // Non-member typing must not reach room members
        $server->onMessage($u3['conn'], json_encode([
            'type' => 'typing',
            'data' => ['conversationId' => 'conv-1', 'isTyping' => true],
        ]));
        $this->assertSame([], $u1['state']->sent);
        $this->assertSame([], $u2['state']->sent);

        // Non-member conv:join -> FORBIDDEN preserving top-level reqId
        $u3['state']->sent = [];
        $server->onMessage($u3['conn'], json_encode([
            'type' => 'conv:join',
            'reqId' => 'r-join',
            'data' => ['conversationId' => 'conv-1'],
        ]));
        $joinErr = $this->decodedFrames($u3['state']);
        $this->assertSame('FORBIDDEN', $joinErr[0]['data']['code']);
        $this->assertSame('r-join', $joinErr[0]['reqId']);

        // Non-member msg:read -> FORBIDDEN (inner reqId fallback and top-level precedence)
        $u3['state']->sent = [];
        $server->onMessage($u3['conn'], json_encode([
            'type' => 'msg:read',
            'data' => ['conversationId' => 'conv-1', 'lastReadMessageId' => 'msg-1', 'reqId' => 'r-read'],
        ]));
        $readErr = $this->decodedFrames($u3['state']);
        $this->assertSame('FORBIDDEN', $readErr[0]['data']['code']);
        $this->assertSame('r-read', $readErr[0]['reqId']);
        $this->assertSame([], $u1['state']->sent);

        $u3['state']->sent = [];
        $server->onMessage($u3['conn'], json_encode([
            'type' => 'msg:read',
            'reqId' => 'r-read-top',
            'data' => ['reqId' => 'r-read-inner'],
        ]));
        $readInvalidErr = $this->decodedFrames($u3['state']);
        $this->assertSame('INVALID_REQUEST', $readInvalidErr[0]['data']['code']);
        $this->assertSame('r-read-top', $readInvalidErr[0]['reqId']);

        // Non-member msg:edit -> FORBIDDEN and content intact
        $u3['state']->sent = [];
        $server->onMessage($u3['conn'], json_encode([
            'type' => 'msg:edit',
            'reqId' => 'r-edit',
            'data' => ['conversationId' => 'conv-1', 'messageId' => 'msg-1', 'content' => 'tampered'],
        ]));
        $editErr = $this->decodedFrames($u3['state']);
        $this->assertSame('FORBIDDEN', $editErr[0]['data']['code']);
        $this->assertSame('original', DB::table('rt_messages')->where('id', 'msg-1')->value('content'));

        // Non-member msg:delete -> FORBIDDEN and not deleted
        $u3['state']->sent = [];
        $server->onMessage($u3['conn'], json_encode([
            'type' => 'msg:delete',
            'reqId' => 'r-del',
            'data' => ['conversationId' => 'conv-1', 'messageId' => 'msg-1', 'deleteForEveryone' => true],
        ]));
        $delErr = $this->decodedFrames($u3['state']);
        $this->assertSame('FORBIDDEN', $delErr[0]['data']['code']);
        $this->assertNull(DB::table('rt_messages')->where('id', 'msg-1')->value('deleted_at'));
    }

    public function test_conv_sync_clamps_limit_between_1_and_100(): void
    {
        $this->seedConversation('conv-sync', ['u1', 'u2']);
        $rows = [];
        $base = new \DateTimeImmutable('2026-03-01 00:00:00', new \DateTimeZone('UTC'));
        for ($i = 0; $i < 105; $i++) {
            $rows[] = [
                'id' => sprintf('sync-m-%03d', $i),
                'conversation_id' => 'conv-sync',
                'sender_id' => 'u1',
                'client_message_id' => "cm-sync-$i",
                'content' => "Message $i",
                'content_type' => 'text',
                'created_at' => Legacy::toDb($base->modify("+$i seconds")),
            ];
        }
        DB::table('rt_messages')->insert($rows);

        $server = new RtServer;
        $u1 = $this->connectUser($server, 'u1', 'alice');

        // Upper clamp to 100
        $server->onMessage($u1['conn'], json_encode([
            'type' => 'conv:sync',
            'data' => ['conversationId' => 'conv-sync', 'limit' => 5000, 'reqId' => 'sync-high'],
        ]));
        $high = $this->decodedFrames($u1['state']);
        $this->assertSame('conv:sync:result', $high[0]['type']);
        $this->assertSame('sync-high', $high[0]['reqId']);
        $this->assertCount(100, $high[0]['data']['messages']);
        $this->assertTrue($high[0]['data']['hasMore']);

        // Lower clamp to 1 (and top-level reqId propagation)
        $u1['state']->sent = [];
        $server->onMessage($u1['conn'], json_encode([
            'type' => 'conv:sync',
            'reqId' => 'sync-low-top',
            'data' => ['conversationId' => 'conv-sync', 'limit' => 0],
        ]));
        $low = $this->decodedFrames($u1['state']);
        $this->assertSame('sync-low-top', $low[0]['reqId']);
        $this->assertCount(1, $low[0]['data']['messages']);
        $this->assertTrue($low[0]['data']['hasMore']);
    }

    public function test_ws_attachments_reject_data_urls_and_unauthorized_rt_files(): void
    {
        $this->seedConversation('conv-att', ['u1', 'u2']);
        $now = Legacy::now();
        $ownFile = Legacy::uuid4().'.png';
        $foreignFile = Legacy::uuid4().'.png';
        DB::table('uploaded_files')->insert([
            ['folder' => 'rt_files', 'filename' => $ownFile, 'owner_user_id' => 'u1', 'created_at' => $now],
            ['folder' => 'rt_files', 'filename' => $foreignFile, 'owner_user_id' => 'u3', 'created_at' => $now],
        ]);

        $server = new RtServer;
        $u1 = $this->connectUser($server, 'u1', 'alice');

        foreach ([
            ['req' => 'bad-missing', 'cid' => 'cm-missing', 'att' => ['name' => 'f.png'], 'code' => 'INVALID_REQUEST'],
            ['req' => 'bad-data', 'cid' => 'cm-data', 'att' => ['url' => 'data:text/html,<script>alert(1)</script>', 'name' => 'f.png'], 'code' => 'INVALID_REQUEST'],
            ['req' => 'bad-foreign', 'cid' => 'cm-foreign', 'att' => ['url' => "/uploads/rt_files/{$foreignFile}", 'name' => 'f.png'], 'code' => 'FORBIDDEN'],
            ['req' => 'bad-ext', 'cid' => 'cm-ext', 'att' => ['url' => 'https://attacker.example/pic.png', 'name' => 'f.png'], 'code' => 'INVALID_REQUEST'],
        ] as $case) {
            $u1['state']->sent = [];
            $server->onMessage($u1['conn'], json_encode([
                'type' => 'msg:send',
                'reqId' => $case['req'],
                'data' => [
                    'conversationId' => 'conv-att',
                    'clientMessageId' => $case['cid'],
                    'content' => 'attachment',
                    'contentType' => 'file',
                    'attachments' => [$case['att']],
                ],
            ]));
            $frames = $this->decodedFrames($u1['state']);
            $this->assertSame('error', $frames[0]['type']);
            $this->assertSame($case['code'], $frames[0]['data']['code']);
        }
        $this->assertSame(0, DB::table('rt_messages')->count());

        // Owned rt_files attachment is allowed
        $u1['state']->sent = [];
        $server->onMessage($u1['conn'], json_encode([
            'type' => 'msg:send',
            'reqId' => 'ok-att',
            'data' => [
                'conversationId' => 'conv-att',
                'clientMessageId' => 'cm-ok',
                'content' => 'valid file',
                'contentType' => 'file',
                'attachments' => [['url' => "/uploads/rt_files/{$ownFile}", 'name' => 'ok.png']],
            ],
        ]));
        $okFrames = $this->decodedFrames($u1['state']);
        $this->assertSame('msg:ack', $okFrames[0]['type']);
        $this->assertSame(1, DB::table('rt_messages')->count());
    }

    public function test_unread_count_excludes_sender_own_messages_and_deleted_messages(): void
    {
        $this->seedConversation('conv-unread', ['u1', 'u2']);
        $server = new RtServer;
        $u1 = $this->connectUser($server, 'u1', 'alice');
        $u2 = $this->connectUser($server, 'u2', 'bob');

        // u1 sends m1 and m2
        $server->onMessage($u1['conn'], json_encode([
            'type' => 'msg:send', 'reqId' => 'r1',
            'data' => ['conversationId' => 'conv-unread', 'clientMessageId' => 'cm-1', 'content' => 'hello 1'],
        ]));
        $server->onMessage($u1['conn'], json_encode([
            'type' => 'msg:send', 'reqId' => 'r2',
            'data' => ['conversationId' => 'conv-unread', 'clientMessageId' => 'cm-2', 'content' => 'hello 2'],
        ]));
        $m2Id = (string) DB::table('rt_messages')->where('client_message_id', 'cm-2')->value('id');

        // u1 deletes m2 for everyone
        $server->onMessage($u1['conn'], json_encode([
            'type' => 'msg:delete', 'reqId' => 'r-del',
            'data' => ['conversationId' => 'conv-unread', 'messageId' => $m2Id, 'deleteForEveryone' => true],
        ]));

        // u2 sends m3 (u2's own message must not count toward u2's unreadCount)
        $u1['state']->sent = [];
        $u2['state']->sent = [];
        $server->onMessage($u2['conn'], json_encode([
            'type' => 'msg:send', 'reqId' => 'r3',
            'data' => ['conversationId' => 'conv-unread', 'clientMessageId' => 'cm-3', 'content' => 'reply from bob'],
        ]));

        $u1Upsert = array_values(array_filter($this->decodedFrames($u1['state']), static fn (array $f) => $f['type'] === 'conv:upsert'));
        $u2Upsert = array_values(array_filter($this->decodedFrames($u2['state']), static fn (array $f) => $f['type'] === 'conv:upsert'));
        $this->assertCount(1, $u1Upsert);
        $this->assertCount(1, $u2Upsert);
        // u1 has 1 unread (m3 from u2; u1's own m1/m2 are excluded)
        $this->assertSame(1, $u1Upsert[0]['data']['conversation']['unreadCount']);
        // u2 is the sender of m3 -> 0 on sender's conv:upsert
        $this->assertSame(0, $u2Upsert[0]['data']['conversation']['unreadCount']);

        // u1 sends m4 -> u2's unread count must be 2 (m1 + m4; excludes u2's own m3 and deleted m2)
        $u2['state']->sent = [];
        $server->onMessage($u1['conn'], json_encode([
            'type' => 'msg:send', 'reqId' => 'r4',
            'data' => ['conversationId' => 'conv-unread', 'clientMessageId' => 'cm-4', 'content' => 'hello 4'],
        ]));
        $u2After = array_values(array_filter($this->decodedFrames($u2['state']), static fn (array $f) => $f['type'] === 'conv:upsert'));
        $this->assertCount(1, $u2After);
        $this->assertSame(2, $u2After[0]['data']['conversation']['unreadCount']);
    }

    // ------------------------------------------------------------------ khohang:backup / restore CLI tests

    public function test_backup_and_restore_roundtrip_allows_valid_unicode_filenames(): void
    {
        $work = sys_get_temp_dir().'/khohang_cli_unicode_'.bin2hex(random_bytes(4));
        $srcDir = "$work/src";
        $backupDir = "$work/backup";
        $restoreDir = "$work/restored";
        @mkdir("$srcDir/uploads/rt_files", 0775, true);

        $origDataDir = config('khohang.data_dir');
        $origUploadsDir = config('khohang.uploads_dir');
        $origDb = config('database.connections.sqlite.database');

        try {
            self::createSampleSqliteDb("$srcDir/data.db", 'unicode-roundtrip');
            $unicodeName = 'báo_cáo_tồn_kho_2026.txt';
            file_put_contents("$srcDir/uploads/rt_files/$unicodeName", 'nội dung hợp lệ');

            config([
                'khohang.data_dir' => $srcDir,
                'khohang.uploads_dir' => "$srcDir/uploads",
                'database.connections.sqlite.database' => "$srcDir/data.db",
            ]);

            $this->artisan('khohang:backup', ['--dest' => $backupDir])->assertExitCode(0);
            $manifest = json_decode((string) file_get_contents("$backupDir/manifest.json"), true);
            $this->assertIsArray($manifest);
            $this->assertArrayHasKey('data.db', $manifest);
            $this->assertArrayHasKey("uploads/rt_files/$unicodeName", $manifest);

            $this->runRestoreIsolated(['backup' => $backupDir, 'target' => $restoreDir], 0);
            $this->assertFileExists("$restoreDir/uploads/rt_files/$unicodeName");
            $this->assertSame('nội dung hợp lệ', file_get_contents("$restoreDir/uploads/rt_files/$unicodeName"));

            $pdo = new \PDO('sqlite:'.$restoreDir.'/data.db');
            $this->assertSame('ok', $pdo->query('PRAGMA integrity_check')->fetchColumn());
            $this->assertSame('unicode-roundtrip', $pdo->query("SELECT v FROM sample_meta WHERE k='marker'")->fetchColumn());
            $pdo = null;
        } finally {
            config([
                'khohang.data_dir' => $origDataDir,
                'khohang.uploads_dir' => $origUploadsDir,
                'database.connections.sqlite.database' => $origDb,
            ]);
            self::removeDir($work);
        }
    }

    public function test_restore_rejects_traversal_dotfiles_and_preserves_wal_on_corrupt_backup(): void
    {
        $work = sys_get_temp_dir().'/khohang_cli_sec_'.bin2hex(random_bytes(4));
        $targetDir = "$work/live";
        @mkdir("$targetDir/uploads/rt_files", 0775, true);

        try {
            // Prepare live DB with WAL sidecar
            self::createSampleSqliteDb("$targetDir/data.db", 'live-precious-data', walMode: true);
            $walPath = "$targetDir/data.db-wal";
            if (! is_file($walPath)) {
                file_put_contents($walPath, 'simulated-live-wal-bytes');
            }
            $origDbHash = hash_file('sha256', "$targetDir/data.db");
            $origWalHash = hash_file('sha256', $walPath);

            // 1. Path traversal in manifest.json (../)
            $travBackup = "$work/bad_traversal";
            @mkdir($travBackup, 0775, true);
            self::createSampleSqliteDb("$travBackup/data.db", 'valid-db');
            file_put_contents("$work/escape.txt", 'outside');
            file_put_contents("$travBackup/manifest.json", json_encode([
                'data.db' => hash_file('sha256', "$travBackup/data.db"),
                '../escape.txt' => hash_file('sha256', "$work/escape.txt"),
            ]));
            $this->runRestoreIsolated(['backup' => $travBackup, 'target' => $targetDir, '--force' => true], 1);

            // 2. Dotfile (.htaccess) in uploads directory
            $htBackup = "$work/bad_htaccess";
            @mkdir("$htBackup/uploads/logos", 0775, true);
            self::createSampleSqliteDb("$htBackup/data.db", 'valid-db');
            file_put_contents("$htBackup/uploads/logos/.htaccess", 'AddHandler application/x-httpd-php .txt');
            file_put_contents("$htBackup/manifest.json", json_encode([
                'data.db' => hash_file('sha256', "$htBackup/data.db"),
                'uploads/logos/.htaccess' => hash_file('sha256', "$htBackup/uploads/logos/.htaccess"),
            ]));
            $this->runRestoreIsolated(['backup' => $htBackup, 'target' => $targetDir, '--force' => true], 1);
            $this->assertFileDoesNotExist("$targetDir/uploads/logos/.htaccess");

            // 3. Corrupt backup DB (valid SHA-256 in manifest, fails SQLite integrity_check)
            //    must NOT delete live data.db or live data.db-wal
            $corruptBackup = "$work/bad_corrupt";
            @mkdir($corruptBackup, 0775, true);
            file_put_contents("$corruptBackup/data.db", 'NOT-A-VALID-SQLITE-DATABASE-BYTES');
            file_put_contents("$corruptBackup/manifest.json", json_encode([
                'data.db' => hash_file('sha256', "$corruptBackup/data.db"),
            ]));
            $this->runRestoreIsolated(['backup' => $corruptBackup, 'target' => $targetDir, '--force' => true], 1);

            $this->assertSame($origDbHash, hash_file('sha256', "$targetDir/data.db"));
            $this->assertFileExists($walPath);
            $this->assertSame($origWalHash, hash_file('sha256', $walPath));
            $this->assertSame([], glob("$targetDir/data.db.restore.*.tmp") ?: []);
        } finally {
            self::removeDir($work);
        }
    }

    public function test_restore_rejects_symlinks_in_backup(): void
    {
        $work = sys_get_temp_dir().'/khohang_cli_sym_'.bin2hex(random_bytes(4));
        $backupDir = "$work/bad_symlink";
        $targetDir = "$work/target";
        $goodBackup = "$work/good_backup";
        $badTarget = "$work/bad_target";
        $outsideTargetDir = "$work/outside_dst";
        @mkdir("$backupDir/uploads/rt_files", 0775, true);
        @mkdir($targetDir, 0775, true);
        @mkdir("$goodBackup/uploads/rt_files", 0775, true);
        @mkdir("$badTarget/uploads", 0775, true);
        @mkdir($outsideTargetDir, 0775, true);
        $junctions = [];
        $ranAny = false;

        try {
            self::createSampleSqliteDb("$backupDir/data.db", 'valid-db');
            self::createSampleSqliteDb("$goodBackup/data.db", 'good-db');
            file_put_contents("$goodBackup/uploads/rt_files/ok.txt", 'valid-upload');
            file_put_contents("$goodBackup/manifest.json", json_encode([
                'data.db' => hash_file('sha256', "$goodBackup/data.db"),
                'uploads/rt_files/ok.txt' => hash_file('sha256', "$goodBackup/uploads/rt_files/ok.txt"),
            ]));

            // Relative path segments (e.g. sub/..) must still restore cleanly on all OSes.
            $relTarget = "$work/rel_target";
            @mkdir("$work/sub_anchor", 0775, true);
            $this->runRestoreIsolated([
                'backup' => "$work/sub_anchor/../good_backup",
                'target' => $relTarget,
            ], 0);
            $this->assertFileExists("$relTarget/data.db");
            $this->assertSame('valid-upload', file_get_contents("$relTarget/uploads/rt_files/ok.txt"));

            $outside = "$work/secret_outside.txt";
            file_put_contents($outside, 'secret-content');
            $linkPath = "$backupDir/uploads/rt_files/linked.txt";

            if (@symlink($outside, $linkPath)) {
                $ranAny = true;
                file_put_contents("$backupDir/manifest.json", json_encode([
                    'data.db' => hash_file('sha256', "$backupDir/data.db"),
                    'uploads/rt_files/linked.txt' => hash_file('sha256', $outside),
                ]));

                $this->runRestoreIsolated(
                    ['backup' => $backupDir, 'target' => $targetDir, '--force' => true],
                    1,
                    'Symlink rejected in backup'
                );
                $this->assertFileDoesNotExist("$targetDir/data.db");
                $this->assertFileDoesNotExist("$targetDir/uploads/rt_files/linked.txt");

                $this->assertTrue(@symlink($outsideTargetDir, "$badTarget/uploads/rt_files"));
                $this->runRestoreIsolated(
                    ['backup' => $goodBackup, 'target' => $badTarget, '--force' => true],
                    1,
                    'Symlink rejected in target'
                );
                $this->assertFileDoesNotExist("$badTarget/data.db");
                $this->assertFileDoesNotExist("$outsideTargetDir/ok.txt");
            }

            if (PHP_OS_FAMILY === 'Windows') {
                $jBackupDir = "$work/j_backup";
                $jTargetDir = "$work/j_target";
                $jBadTarget = "$work/j_bad_target";
                $jOutsideSrc = "$work/j_outside_src";
                $jOutsideDst = "$work/j_outside_dst";
                @mkdir("$jBackupDir/uploads", 0775, true);
                @mkdir($jTargetDir, 0775, true);
                @mkdir("$jBadTarget/uploads", 0775, true);
                @mkdir($jOutsideSrc, 0775, true);
                @mkdir($jOutsideDst, 0775, true);

                self::createSampleSqliteDb("$jBackupDir/data.db", 'valid-db');
                $outsideFile = "$jOutsideSrc/linked.txt";
                file_put_contents($outsideFile, 'secret-content');

                $jSrc = str_replace('/', DIRECTORY_SEPARATOR, "$jBackupDir/uploads/rt_files");
                $jSrcTarget = str_replace('/', DIRECTORY_SEPARATOR, $jOutsideSrc);
                exec('cmd /c mklink /J '.escapeshellarg($jSrc).' '.escapeshellarg($jSrcTarget).' 2>NUL', $o1, $rc1);
                if ($rc1 === 0) {
                    $ranAny = true;
                    $junctions[] = $jSrc;

                    file_put_contents("$jBackupDir/manifest.json", json_encode([
                        'data.db' => hash_file('sha256', "$jBackupDir/data.db"),
                        'uploads/rt_files/linked.txt' => hash_file('sha256', $outsideFile),
                    ]));

                    $this->runRestoreIsolated(
                        ['backup' => $jBackupDir, 'target' => $jTargetDir, '--force' => true],
                        1,
                        'Symlink rejected in backup'
                    );
                    $this->assertFileDoesNotExist("$jTargetDir/data.db");
                    $this->assertFileDoesNotExist("$jTargetDir/uploads/rt_files/linked.txt");
                    $this->assertFileExists($outsideFile);

                    $jDst = str_replace('/', DIRECTORY_SEPARATOR, "$jBadTarget/uploads/rt_files");
                    $jDstTarget = str_replace('/', DIRECTORY_SEPARATOR, $jOutsideDst);
                    exec('cmd /c mklink /J '.escapeshellarg($jDst).' '.escapeshellarg($jDstTarget).' 2>NUL', $o2, $rc2);
                    $this->assertSame(0, $rc2, 'Expected unprivileged Windows directory junction creation to succeed');
                    $junctions[] = $jDst;

                    $this->runRestoreIsolated(
                        ['backup' => $goodBackup, 'target' => $jBadTarget, '--force' => true],
                        1,
                        'Symlink rejected in target'
                    );
                    $this->assertFileDoesNotExist("$jBadTarget/data.db");
                    $this->assertFileDoesNotExist("$jOutsideDst/ok.txt");

                    // Dangling junction in backup root must also be rejected fail-closed.
                    $danglingTarget = "$work/will_vanish";
                    @mkdir($danglingTarget, 0775, true);
                    $jDangling = str_replace('/', DIRECTORY_SEPARATOR, "$work/dangling_backup");
                    exec('cmd /c mklink /J '.escapeshellarg($jDangling).' '.escapeshellarg(str_replace('/', DIRECTORY_SEPARATOR, $danglingTarget)).' 2>NUL', $o3, $rc3);
                    $this->assertSame(0, $rc3);
                    $junctions[] = $jDangling;
                    @rmdir($danglingTarget);
                    $this->runRestoreIsolated(['backup' => $jDangling, 'target' => "$work/dangling_dst", '--force' => true], 1);
                }
            }

            if (! $ranAny) {
                $this->markTestSkipped('Symlink and directory junction creation unavailable on this OS');
            }
        } finally {
            foreach ($junctions as $j) {
                if (PHP_OS_FAMILY === 'Windows') {
                    exec('cmd /c rmdir '.escapeshellarg($j).' 2>NUL');
                } else {
                    @unlink($j);
                }
            }
            self::removeDir($work);
        }
    }

    public function test_ws_evicts_revoked_sessions_validates_scalar_fields_and_scrubs_recalled_attachments_and_pins(): void
    {
        $server = new RtServer;
        $convId = 'conv-rt-security';
        $this->seedConversation($convId, ['u1', 'u2']);

        // 1. Revoked token_version evicts active WS on onMessage with raw 4401 close frame
        $s1 = $this->connectUser($server, 'u1', 'alice', 1);
        DB::table('users')->where('id', 'u1')->update(['token_version' => 2]);
        $server->onMessage($s1['conn'], json_encode(['type' => 'client:hello', 'data' => ['reqId' => 'r-revoked']]));
        $this->assertTrue($s1['state']->closed);
        $this->assertTrue(
            collect($s1['state']->sent)->contains(static fn ($f) => $f['raw'] && $f['data'] === "\x88\x02".pack('n', 4401))
        );

        // 2. Unverified account is evicted during batched heartbeat()
        $s2 = $this->connectUser($server, 'u2', 'bob', 1);
        DB::table('users')->where('id', 'u2')->update(['is_verified' => 0]);
        $hb = new \ReflectionMethod(RtServer::class, 'heartbeat');
        $hb->setAccessible(true);
        $hb->invoke($server);
        $this->assertTrue($s2['state']->closed);
        $this->assertTrue(
            collect($s2['state']->sent)->contains(static fn ($f) => $f['raw'] && $f['data'] === "\x88\x02".pack('n', 4401))
        );
        DB::table('users')->where('id', 'u2')->update(['is_verified' => 1]);

        // 3. Reconnect u1 with tv=2 and verify scalar validation preserves reqId
        $s1Fresh = $this->connectUser($server, 'u1', 'alice', 2);
        $server->onMessage($s1Fresh['conn'], json_encode([
            'type' => 'msg:send', 'reqId' => 'req-bad-content',
            'data' => ['conversationId' => $convId, 'clientMessageId' => 'cm-1', 'content' => ['bad']],
        ]));
        $server->onMessage($s1Fresh['conn'], json_encode([
            'type' => 'msg:send', 'reqId' => 'req-bad-reply',
            'data' => ['conversationId' => $convId, 'clientMessageId' => 'cm-2', 'content' => 'hi', 'replyToId' => ''],
        ]));
        $server->onMessage($s1Fresh['conn'], json_encode([
            'type' => 'msg:edit', 'reqId' => 'req-bad-edit',
            'data' => ['conversationId' => $convId, 'messageId' => 'm1', 'content' => ['bad']],
        ]));
        $server->onMessage($s1Fresh['conn'], json_encode([
            'type' => 'msg:react', 'reqId' => 'req-bad-react',
            'data' => ['conversationId' => $convId, 'messageId' => 'm1', 'emoji' => 123],
        ]));
        $frames = collect($this->decodedFrames($s1Fresh['state']))->keyBy('reqId');
        $this->assertSame('INVALID_REQUEST', $frames['req-bad-content']['data']['code'] ?? null);
        $this->assertSame('INVALID_REQUEST', $frames['req-bad-reply']['data']['code'] ?? null);
        $this->assertSame('INVALID_REQUEST', $frames['req-bad-edit']['data']['code'] ?? null);
        $this->assertSame('INVALID_REQUEST', $frames['req-bad-react']['data']['code'] ?? null);

        // 4. Recall clears attachments_json, content_type, pins, uploaded_files, disk file, and blocks re-pin
        $fileName = '11111111-2222-4333-8444-555555555555.txt';
        $rtDir = config('khohang.uploads_dir').'/rt_files';
        @mkdir($rtDir, 0775, true);
        $diskPath = "$rtDir/$fileName";
        file_put_contents($diskPath, 'secret attachment body');
        $attUrl = "/uploads/rt_files/$fileName";

        try {
            DB::table('uploaded_files')->insert([
                'folder' => 'rt_files',
                'filename' => $fileName,
                'owner_user_id' => 'u1',
                'created_at' => Legacy::now(),
            ]);

            $s1Fresh['state']->sent = [];
            $server->onMessage($s1Fresh['conn'], json_encode([
                'type' => 'msg:send', 'reqId' => 'req-send-att',
                'data' => [
                    'conversationId' => $convId,
                    'clientMessageId' => 'cm-att-1',
                    'content' => 'File đính kèm',
                    'contentType' => 'file',
                    'attachments' => [['file_id' => 'f1', 'url' => $attUrl, 'name' => 'doc.txt', 'size' => 22, 'mime_type' => 'text/plain']],
                ],
            ]));
            $ack = collect($this->decodedFrames($s1Fresh['state']))->firstWhere('type', 'msg:ack');
            $this->assertNotNull($ack);
            $msgId = (string) $ack['data']['serverMessageId'];

            $server->onMessage($s1Fresh['conn'], json_encode([
                'type' => 'msg:pin', 'reqId' => 'req-pin-1',
                'data' => ['conversationId' => $convId, 'messageId' => $msgId],
            ]));
            $this->assertSame(1, DB::table('rt_pinned_messages')->where('message_id', $msgId)->count());

            $s1Fresh['state']->sent = [];
            $server->onMessage($s1Fresh['conn'], json_encode([
                'type' => 'msg:delete', 'reqId' => 'req-del-1',
                'data' => ['conversationId' => $convId, 'messageId' => $msgId, 'deleteForEveryone' => true],
            ]));

            $row = DB::table('rt_messages')->find($msgId);
            $this->assertNull($row->attachments_json);
            $this->assertSame('text', $row->content_type);
            $this->assertSame(0, DB::table('rt_pinned_messages')->where('message_id', $msgId)->count());
            $this->assertSame(0, DB::table('uploaded_files')->where('folder', 'rt_files')->where('filename', $fileName)->count());
            $this->assertFileDoesNotExist($diskPath);

            $delFrame = collect($this->decodedFrames($s1Fresh['state']))->firstWhere('type', 'msg:delete');
            $this->assertNotNull($delFrame);
            $this->assertNull($delFrame['data']['message']['attachments']);
            $this->assertSame('text', $delFrame['data']['message']['contentType']);

            // Re-pinning soft-deleted message fails via both WS and REST
            $s1Fresh['state']->sent = [];
            $server->onMessage($s1Fresh['conn'], json_encode([
                'type' => 'msg:pin', 'reqId' => 'req-repin',
                'data' => ['conversationId' => $convId, 'messageId' => $msgId],
            ]));
            $repinErr = collect($this->decodedFrames($s1Fresh['state']))->firstWhere('reqId', 'req-repin');
            $this->assertSame('NOT_FOUND', $repinErr['data']['code'] ?? null);

            $u1Token = ['Authorization' => 'Bearer '.Jwt::encode(['sub' => 'u1', 'username' => 'alice', 'tv' => 2])];
            $this->postJson("/rt/conversations/{$convId}/pin/{$msgId}", [], $u1Token)->assertStatus(404);
        } finally {
            @unlink($diskPath);
        }
    }
}
