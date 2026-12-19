<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Support\Facades\DB;

return new class extends Migration
{
    public function up(): void
    {
        $statements = [
            'CREATE INDEX IF NOT EXISTS ix_stock_in_records_wh_status ON stock_in_records (warehouse_code, status)',
            'CREATE INDEX IF NOT EXISTS ix_stock_out_records_wh_status ON stock_out_records (warehouse_code, status)',
            'CREATE INDEX IF NOT EXISTS ix_stock_in_records_supplier ON stock_in_records (supplier)',
            'CREATE INDEX IF NOT EXISTS ix_stock_transactions_type_timestamp ON stock_transactions (type, timestamp)',
        ];
        foreach ($statements as $sql) {
            DB::statement($sql);
        }
    }

    public function down(): void
    {
        // Composite query indexes retained for performance.
    }
};
