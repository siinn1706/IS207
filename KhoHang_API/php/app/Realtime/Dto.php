<?php

namespace App\Realtime;

use App\Support\Legacy;
use Illuminate\Support\Facades\DB;

/** Message / conversation DTO builders shared by /rt HTTP routes and the /ws/rt server. */
class Dto
{
    /** @param callable(?string):?string $ts formatter for created/edited/deleted */
    public static function message(object $m, ?object $sender, callable $ts, bool $withReply = true): array
    {
        $isDeleted = $m->deleted_at !== null && $m->deleted_at !== '';
        $dto = [
            'id' => $m->id,
            'conversationId' => $m->conversation_id,
            'senderId' => $m->sender_id,
            'clientMessageId' => $m->client_message_id,
            'content' => $isDeleted ? 'Tin nhắn đã bị thu hồi' : $m->content,
            'contentType' => $isDeleted ? 'text' : $m->content_type,
            'attachments' => $isDeleted ? null : Legacy::json($m->attachments_json),
        ];
        if ($withReply) {
            $dto['replyToId'] = $m->reply_to_id;
        }

        return $dto + [
            'createdAt' => $ts($m->created_at),
            'editedAt' => $ts($m->edited_at),
            'deletedAt' => $ts($m->deleted_at),
            'senderEmail' => $sender?->email,
            'senderDisplayName' => $sender?->display_name,
            'senderAvatarUrl' => $sender?->avatar_url,
        ];
    }

    public static function users(array $ids): array
    {
        if (! $ids) {
            return [];
        }

        return DB::table('users')->whereIn('id', array_values(array_unique($ids)))->get()->keyBy('id')->all();
    }

    /** Members in table order with user info; joined_at kept as naive ISO (no ensure_utc in FastAPI). */
    public static function members(string $conversationId, callable $joinedFmt): array
    {
        $members = DB::table('rt_conversation_members')->where('conversation_id', $conversationId)->orderBy('user_id')->get()->all();
        $users = self::users(array_map(fn ($m) => $m->user_id, $members));

        return array_map(fn ($m) => [
            'userId' => $m->user_id,
            'role' => $m->role,
            'joinedAt' => $joinedFmt($m->joined_at),
            'isAccepted' => (bool) $m->is_accepted,
            'userEmail' => ($users[$m->user_id] ?? null)?->email,
            'userDisplayName' => ($users[$m->user_id] ?? null)?->display_name,
            'userAvatarUrl' => ($users[$m->user_id] ?? null)?->avatar_url,
        ], $members);
    }

    public static function lastMessage(string $conversationId): ?array
    {
        $m = DB::table('rt_messages')->where('conversation_id', $conversationId)->whereNull('deleted_at')
            ->orderByDesc('created_at')->first();

        return $m ? [
            'id' => $m->id, 'content' => $m->content, 'senderId' => $m->sender_id,
            'createdAt' => Legacy::isoOffset($m->created_at),
        ] : null;
    }

    /** Batch-load conversation members + user profiles for multiple conversations in 2 queries. */
    public static function membersByConversation(array $conversationIds, callable $joinedFmt): array
    {
        if (! $conversationIds) {
            return [];
        }
        $rows = DB::table('rt_conversation_members')
            ->whereIn('conversation_id', $conversationIds)
            ->orderBy('user_id')
            ->get()
            ->all();
        $users = self::users(array_map(fn ($m) => $m->user_id, $rows));
        $grouped = [];
        foreach ($rows as $m) {
            $u = $users[$m->user_id] ?? null;
            $grouped[$m->conversation_id][] = [
                'userId' => $m->user_id,
                'role' => $m->role,
                'joinedAt' => $joinedFmt($m->joined_at),
                'isAccepted' => (bool) $m->is_accepted,
                'userEmail' => $u?->email,
                'userDisplayName' => $u?->display_name,
                'userAvatarUrl' => $u?->avatar_url,
            ];
        }

        return $grouped;
    }

    /** Batch-load the latest non-deleted message per conversation in 1 query. */
    public static function lastMessagesByConversation(array $conversationIds): array
    {
        if (! $conversationIds) {
            return [];
        }
        $ids = array_values(array_unique($conversationIds));
        $placeholders = implode(',', array_fill(0, count($ids), '?'));
        $rows = DB::select(
            "SELECT id, conversation_id, content, sender_id, created_at
             FROM (
                 SELECT id, conversation_id, content, sender_id, created_at,
                        ROW_NUMBER() OVER (PARTITION BY conversation_id ORDER BY created_at DESC, rowid DESC) AS rn
                 FROM rt_messages
                 WHERE deleted_at IS NULL AND conversation_id IN ($placeholders)
             ) ranked
             WHERE rn = 1",
            $ids
        );
        $out = [];
        foreach ($rows as $m) {
            $out[$m->conversation_id] = [
                'id' => $m->id,
                'content' => $m->content,
                'senderId' => $m->sender_id,
                'createdAt' => Legacy::isoOffset($m->created_at),
            ];
        }

        return $out;
    }

    /**
     * Batch-count unread messages for $uid across $conversationIds in 1 query:
     * excludes self-authored messages and soft-deleted messages, and counts messages
     * with either no receipt row yet or a receipt whose read_at is NULL.
     *
     * @return array<string, int>
     */
    public static function unreadCountsByConversation(array $conversationIds, string $uid): array
    {
        if (! $conversationIds) {
            return [];
        }
        $rows = DB::table('rt_messages as m')
            ->leftJoin('rt_message_receipts as r', function ($join) use ($uid) {
                $join->on('r.message_id', '=', 'm.id')
                    ->where('r.user_id', '=', $uid);
            })
            ->whereIn('m.conversation_id', array_values(array_unique($conversationIds)))
            ->where('m.sender_id', '!=', $uid)
            ->whereNull('m.deleted_at')
            ->whereNull('r.read_at')
            ->groupBy('m.conversation_id')
            ->selectRaw('m.conversation_id, COUNT(*) AS unread_count')
            ->get();
        $counts = [];
        foreach ($rows as $row) {
            $counts[$row->conversation_id] = (int) $row->unread_count;
        }

        return $counts;
    }
}
