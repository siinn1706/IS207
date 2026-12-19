<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Support\Facades\DB;

return new class extends Migration
{
    public function up(): void
    {
        DB::statement(
            'CREATE TABLE IF NOT EXISTS uploaded_files (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                folder VARCHAR(32) NOT NULL,
                filename VARCHAR(255) NOT NULL,
                owner_user_id VARCHAR(36) NOT NULL,
                created_at DATETIME NOT NULL
            )'
        );
        DB::statement(
            'CREATE UNIQUE INDEX IF NOT EXISTS ix_uploaded_files_folder_filename ON uploaded_files (folder, filename)'
        );
    }

    public function down(): void
    {
        // Additive ownership table retained for file authorization.
    }
};
