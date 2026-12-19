<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Support\Facades\DB;

return new class extends Migration
{
    public function up(): void
    {
        $cols = array_column(DB::select('PRAGMA table_info(items)'), 'name');
        if (! in_array('purchase_price', $cols, true)) {
            DB::statement('ALTER TABLE items ADD COLUMN purchase_price FLOAT');
        }
        if (! in_array('image_url', $cols, true)) {
            DB::statement('ALTER TABLE items ADD COLUMN image_url TEXT');
        }
    }

    public function down(): void
    {
        // Additive columns retained for backward compatibility.
    }
};
