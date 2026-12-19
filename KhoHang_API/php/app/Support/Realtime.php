<?php

namespace App\Support;

use Illuminate\Support\Facades\Log;

/**
 * HTTP process -> WebSocket process bridge. The FastAPI backend broadcast
 * system events in-process; here the Workerman server listens on a loopback
 * port and relays every line it receives to all connected sockets.
 * Best effort: a stopped WS server must never fail an inventory write.
 */
class Realtime
{
    /** Domain-separated raw HMAC subkey for the 127.0.0.1 loopback bridge. */
    public static function bridgeKey(): string
    {
        return hash_hmac('sha256', 'rt-internal', Jwt::secret(), true);
    }

    public static function broadcastSystemEvent(string $type, array $data): void
    {
        $port = (int) config('khohang.ws_internal_port');
        if ($port <= 0) {
            return;
        }
        try {
            $payloadJson = json_encode(
                ['type' => $type, 'data' => $data, 'ts' => time()],
                JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR
            );
            $sig = hash_hmac('sha256', $payloadJson, self::bridgeKey());
            $envelope = json_encode(
                ['payload' => $payloadJson, 'sig' => $sig],
                JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR
            )."\n";
        } catch (\Throwable $e) {
            Log::warning('[RT bridge] Failed to sign internal event: '.$e->getMessage());

            return;
        }

        $errno = 0;
        $errstr = '';
        $fp = @stream_socket_client("tcp://127.0.0.1:$port", $errno, $errstr, 0.05);
        if (! $fp) {
            if ($type === 'user:kick') {
                Log::warning("[RT bridge] WS server unreachable for user:kick: $errstr");
            } else {
                Log::debug("[RT bridge] WS server unreachable: $errstr");
            }

            return;
        }
        stream_set_timeout($fp, 0, 50000);
        $len = strlen($envelope);
        $written = 0;
        while ($written < $len) {
            $n = @fwrite($fp, substr($envelope, $written));
            if ($n === false || $n === 0) {
                Log::warning("[RT bridge] Incomplete write for $type ($written/$len bytes sent)");
                break;
            }
            $written += $n;
        }
        @fclose($fp);
    }

    public static function kickUser(string $userId): void
    {
        self::broadcastSystemEvent('user:kick', ['userId' => $userId]);
    }
}
