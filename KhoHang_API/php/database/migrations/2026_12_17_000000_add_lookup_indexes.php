<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Support\Facades\DB;

/**
 * Indexes for lookups the legacy schema leaves to full-table scans. Indexes only:
 * no table or row changes, so the FastAPI backend keeps reading the same database.
 */
return new class extends Migration
{
    private const INDEXES = [
        // /rt/conversations, /rt/conversations/pending: members of one user (PK starts with conversation_id)
        'ix_rt_conversation_members_user_id' => 'rt_conversation_members (user_id)',
        // unread counts: receipts of one user (PK starts with message_id)
        'ix_rt_message_receipts_user_id' => 'rt_message_receipts (user_id)',
        // last message / message pages of one conversation, newest first
        'ix_rt_messages_conversation_created' => 'rt_messages (conversation_id, created_at)',
        // DELETE /items/{id}: does the item have stock transactions?
        'ix_stock_transactions_item_id' => 'stock_transactions (item_id)',
    ];

    public function up(): void
    {
        foreach (self::INDEXES as $name => $target) {
            DB::statement("CREATE INDEX IF NOT EXISTS $name ON $target");
        }
    }

    public function down(): void
    {
        foreach (array_keys(self::INDEXES) as $name) {
            DB::statement("DROP INDEX IF EXISTS $name");
        }
    }
};
