<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Support\Facades\DB;

return new class extends Migration
{
    public function up(): void
    {
        $cols = array_column(DB::select('PRAGMA table_info(users)'), 'name');
        if (! in_array('token_version', $cols, true)) {
            DB::statement('ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 1');
        }
    }

    public function down(): void
    {
        // Additive column retained for backward compatibility.
    }
};
