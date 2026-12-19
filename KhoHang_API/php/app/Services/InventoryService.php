<?php

namespace App\Services;

use App\Support\Http;
use App\Support\Legacy;
use App\Support\Realtime;
use Illuminate\Database\QueryException;
use Illuminate\Support\Facades\DB;

/**
 * Port of inventory_service.py. Behaviour is kept 1:1 except FIFO costing (fifoLayers()/fifoIssue()),
 * which now accounts for units already issued (the FastAPI version did not).
 */
class InventoryService
{
    // ---------- voucher ids ----------

    public static function nextId(string $table, string $kind, string $warehouseCode, string $date): string
    {
        if (! in_array($table, ['stock_in_records', 'stock_out_records'], true)) {
            throw new \InvalidArgumentException("Unsupported voucher table: $table");
        }
        $dt = Legacy::fromIso($date) ?? new \DateTimeImmutable('now');
        $prefix = "{$warehouseCode}_{$kind}_".$dt->format('my').'_';
        $prefixLen = mb_strlen($prefix, 'UTF-8');
        $upper = substr($prefix, 0, -1).chr(ord(substr($prefix, -1)) + 1);
        $startPos = $prefixLen + 1;

        $row = DB::selectOne(
            "SELECT MAX(CAST(substr(id, ?) AS INTEGER)) AS max_seq
             FROM $table
             WHERE id >= ? AND id < ? AND length(id) > ? AND substr(id, ?) NOT GLOB '*[^0-9]*'",
            [$startPos, $prefix, $upper, $prefixLen, $startPos]
        );
        $next = ($row && $row->max_seq !== null) ? ((int) $row->max_seq + 1) : 1;

        return $prefix.str_pad((string) $next, 4, '0', STR_PAD_LEFT);
    }

    private static function isRetryableIdError(QueryException $e): bool
    {
        $msg = strtolower($e->getMessage());

        return str_contains($msg, 'unique constraint failed')
            || str_contains($msg, 'primary key')
            || str_contains($msg, 'database is locked')
            || str_contains($msg, 'database table is locked')
            || str_contains($msg, 'busy');
    }

    /** Retry wrapper of main.create_stock_in / create_stock_out (SQLite lock/PK contention only). */
    public static function withIdRetry(callable $attempt, string $label): mixed
    {
        $max = 5;
        for ($i = 0; $i < $max; $i++) {
            try {
                return $attempt();
            } catch (QueryException $e) {
                if (! self::isRetryableIdError($e)) {
                    throw $e;
                }
                if ($i === $max - 1) {
                    Http::fail(409, "Không thể tạo $label sau $max lần thử. Vui lòng thử lại.");
                }
                usleep(($i + 1) * 100000);
            }
        }

        return null;
    }

    // ---------- helpers ----------

    private static function sortItems(array $items): array
    {
        $key = fn ($x) => (string) (($x['item_id'] ?? null) ?: (($x['item_code'] ?? null) ?: ''));
        usort($items, fn ($a, $b) => strcmp($key($a), $key($b)));

        return $items;
    }

    private static function pyRepr(mixed $v): string
    {
        return $v === null ? 'None' : (string) $v;
    }

    public static function resolveItem(mixed $itemId, mixed $itemCode): object
    {
        $candidate = null;
        if ($itemId !== null && $itemId !== '') {
            if (is_int($itemId) || (is_string($itemId) && preg_match('/^\s*[+-]?\d+\s*$/', $itemId))) {
                $candidate = DB::table('items')->where('id', (int) trim((string) $itemId))->first();
            }
        }
        if (! $candidate && $itemCode !== null && $itemCode !== '') {
            $candidate = DB::table('items')->where('sku', $itemCode)->first();
        }
        if (! $candidate) {
            Http::fail(400, 'Không tìm thấy hàng hoá (item_id='.self::pyRepr($itemId).', item_code='.self::pyRepr($itemCode).')');
        }

        return $candidate;
    }

    private static function payload(object $item, int $qty, string $unit, ?float $price = null, ?float $cost = null): array
    {
        return [
            'item_id' => (string) $item->id,
            'item_code' => $item->sku,
            'item_name' => $item->name,
            'quantity' => $qty,
            'unit' => $unit,
            'price' => $price ?? 0,
            'cost' => $cost ?? 0,
        ];
    }

    public static function ensureWarehouseExists(string $warehouseCode): void
    {
        if ($warehouseCode === '' || ! DB::table('warehouses')->where('code', $warehouseCode)->exists()) {
            Http::fail(400, "Không tìm thấy kho '$warehouseCode'");
        }
    }

    private static function sumLayerQty(array $layers): int
    {
        $sum = 0;
        foreach ($layers as $layer) {
            $sum += (int) ($layer['qty'] ?? 0);
        }

        return $sum;
    }

    /**
     * Unlayered voucher stock-out quantities per item for a warehouse, in chronological
     * order: [itemId => [[created_at, seq, qty], ...]].
     * Captures explicit 'fifo' parts whose layer is null (or absent) plus Pass-2 legacy
     * excess that could not be satisfied by prior stock-in layers.
     */
    private static function unlayeredVoucherOuts(string $warehouseCode, ?array $lines = null): array
    {
        $lines ??= self::fifoLines($warehouseCode);
        $out = [];
        foreach ($lines as $itemKey => $events) {
            $itemId = (int) $itemKey;
            $layers = [];
            foreach ($events as [$createdAt, $kind, $id, $line, $qty, $it]) {
                if ($kind === 0) {
                    $layers["$id#$line"] = [
                        'qty' => $qty,
                        'created_at' => $createdAt,
                    ];
                }
            }
            $seq = 0;
            $itemOuts = [];
            foreach ($events as [$outCreatedAt, $kind, , , , $it]) {
                if ($kind === 1 && is_array($it['fifo'] ?? null)) {
                    foreach ($it['fifo'] as $part) {
                        $key = $part['layer'] ?? null;
                        $partQty = (int) ($part['qty'] ?? 0);
                        if ($partQty <= 0) {
                            continue;
                        }
                        if ($key !== null && isset($layers[$key])) {
                            $layers[$key]['qty'] = max(0, $layers[$key]['qty'] - $partQty);
                        } else {
                            $itemOuts[] = [$outCreatedAt, $seq++, $partQty];
                        }
                    }
                }
            }
            foreach ($events as [$outCreatedAt, $kind, , , $qty, $it]) {
                if ($kind === 1 && ! is_array($it['fifo'] ?? null)) {
                    $remaining = $qty;
                    foreach ($layers as $key => $layer) {
                        if ($remaining <= 0) {
                            break;
                        }
                        if ($layer['created_at'] > $outCreatedAt || $layer['qty'] <= 0) {
                            continue;
                        }
                        $take = min($layer['qty'], $remaining);
                        $layers[$key]['qty'] -= $take;
                        $remaining -= $take;
                    }
                    if ($remaining > 0) {
                        $itemOuts[] = [$outCreatedAt, $seq++, $remaining];
                    }
                }
            }
            if ($itemOuts !== []) {
                $out[$itemId] = $itemOuts;
            }
        }

        return $out;
    }

    /**
     * Effective net manual warehouse-scoped stock adjustments (voucher_id IS NULL),
     * replayed chronologically with unlayered voucher stock-outs so manual stock-in
     * consumed by a stock-out voucher cannot be spent again against another warehouse:
     * keyed as $net[$warehouseCode][$itemId] = manualPool - layerDeficit.
     */
    public static function manualNetByWarehouse(?int $itemId = null, ?array &$linesByWarehouse = null): array
    {
        $query = DB::table('stock_transactions')
            ->whereNull('voucher_id')
            ->whereNotNull('warehouse_code')
            ->where('warehouse_code', '!=', '')
            ->orderBy('timestamp')
            ->orderBy('id');
        if ($itemId !== null) {
            $query->where('item_id', $itemId);
        }

        $manualEvents = [];
        foreach ($query->get(['id', 'warehouse_code', 'item_id', 'type', 'quantity', 'timestamp']) as $row) {
            $wh = (string) $row->warehouse_code;
            $iid = (int) $row->item_id;
            $qty = (int) $row->quantity;
            if ($qty <= 0) {
                continue;
            }
            $ts = (string) ($row->timestamp ?? '');
            if ($row->type === 'in') {
                $manualEvents[$wh][$iid][] = [$ts, 0, (int) $row->id, $qty];
            } elseif ($row->type === 'out') {
                $manualEvents[$wh][$iid][] = [$ts, 1, (int) $row->id, $qty];
            }
        }

        if ($manualEvents === []) {
            return [];
        }

        $localCache = [];
        $out = [];
        foreach ($manualEvents as $wh => $itemsMap) {
            if ($linesByWarehouse !== null) {
                if (! array_key_exists($wh, $linesByWarehouse)) {
                    $linesByWarehouse[$wh] = self::fifoLines($wh);
                }
                $whLines = $linesByWarehouse[$wh];
            } else {
                if (! array_key_exists($wh, $localCache)) {
                    $localCache[$wh] = self::fifoLines($wh);
                }
                $whLines = $localCache[$wh];
            }
            $unlayeredByItem = self::unlayeredVoucherOuts($wh, $whLines);

            foreach ($itemsMap as $iid => $events) {
                foreach ($unlayeredByItem[$iid] ?? [] as [$outTs, $seq, $outQty]) {
                    $events[] = [$outTs, 2, $seq, $outQty];
                }
                usort($events, static fn ($a, $b) => [$a[0], $a[1], $a[2]] <=> [$b[0], $b[1], $b[2]]);

                $manualPool = 0;
                $layerDeficit = 0;
                foreach ($events as [, $kind, , $qty]) {
                    if ($kind === 0) {
                        $manualPool += $qty;
                    } elseif ($kind === 1) {
                        $take = min($manualPool, $qty);
                        $manualPool -= $take;
                        $layerDeficit += ($qty - $take);
                    } else {
                        $manualPool = max(0, $manualPool - $qty);
                    }
                }
                $out[$wh][$iid] = $manualPool - $layerDeficit;
            }
        }

        return $out;
    }

    /** All warehouse codes holding non-cancelled stock-in vouchers or manual warehouse adjustments. */
    public static function allAllocatedWarehouseCodes(): array
    {
        $fromVouchers = DB::table('stock_in_records')
            ->where(fn ($q) => $q->whereNull('status')->orWhere('status', '!=', 'cancelled'))
            ->distinct()
            ->pluck('warehouse_code')
            ->all();
        $fromManual = DB::table('stock_transactions')
            ->whereNull('voucher_id')
            ->whereNotNull('warehouse_code')
            ->where('warehouse_code', '!=', '')
            ->distinct()
            ->pluck('warehouse_code')
            ->all();

        return array_values(array_unique(array_map('strval', array_merge($fromVouchers, $fromManual))));
    }

    private static function otherWarehousesRemaining(
        int $itemId,
        string $excludeWarehouse,
        array &$linesByWarehouse,
        array $manualNet,
        ?array $allWarehouseCodes = null
    ): int {
        $codes = $allWarehouseCodes ?? self::allAllocatedWarehouseCodes();
        $sum = 0;
        foreach ($codes as $code) {
            $codeStr = (string) $code;
            if ($codeStr === '' || $codeStr === $excludeWarehouse) {
                continue;
            }
            if (! array_key_exists($codeStr, $linesByWarehouse)) {
                $linesByWarehouse[$codeStr] = self::fifoLines($codeStr);
            }
            $rVoucher = self::sumLayerQty(self::fifoLayers($itemId, $codeStr, $linesByWarehouse[$codeStr]));
            $sum += max(0, $rVoucher + ($manualNet[$codeStr][$itemId] ?? 0));
        }

        return $sum;
    }

    /**
     * Leak-free per-warehouse available quantity compatible with unallocated opening stock
     * and warehouse-scoped manual adjustments (voucher_id IS NULL):
     * R'_w = max(0, sum remainingQty(fifoLayers(itemId, w)) + manualIn_w - manualOut_w)
     * U    = max(0, Q_global - sum_{w'} R'_{w'})
     * A_w  = min(R'_w + U, max(0, Q_global))
     */
    public static function availableStockInWarehouse(
        int $itemId,
        string $warehouseCode,
        ?int $qGlobal = null,
        ?array $currentLayers = null,
        array &$linesByWarehouse = [],
        ?array $manualNet = null,
        ?array $allWarehouseCodes = null
    ): int {
        $qGlobal ??= (int) (DB::table('items')->where('id', $itemId)->value('quantity') ?: 0);
        if ($currentLayers === null) {
            if (! array_key_exists($warehouseCode, $linesByWarehouse)) {
                $linesByWarehouse[$warehouseCode] = self::fifoLines($warehouseCode);
            }
            $currentLayers = self::fifoLayers($itemId, $warehouseCode, $linesByWarehouse[$warehouseCode]);
        }
        $manualNet ??= self::manualNetByWarehouse($itemId, $linesByWarehouse);
        $rW = max(0, self::sumLayerQty($currentLayers) + ($manualNet[$warehouseCode][$itemId] ?? 0));
        $rOther = self::otherWarehousesRemaining($itemId, $warehouseCode, $linesByWarehouse, $manualNet, $allWarehouseCodes);
        $u = max(0, $qGlobal - ($rW + $rOther));

        return min($rW + $u, max(0, $qGlobal));
    }

    /** @return array{0: float, 1: ?string} */
    public static function validateSellPrice(object $item, ?float $requested): array
    {
        $dbPrice = (float) ($item->price ?: 0);
        $name = (string) $item->name;
        if ($requested === null || $requested <= 0) {
            $shown = $requested === null ? 'None' : Legacy::pyFloat($requested);

            return [$dbPrice, "[SECURITY] Price override: Client provided $shown, using database price ".Legacy::f2($dbPrice)." for '$name'"];
        }
        if ($dbPrice <= 0) {
            return [$requested,
                "[AUDIT] Price set for '$name': "
                .'Client requested '.Legacy::f2($requested).' (database price is 0.00). '
                .'Using requested price.'];
        }
        $diff = abs($requested - $dbPrice) / $dbPrice * 100;
        if ($diff <= 5) {
            return [$requested, null];
        }
        if ($requested < $dbPrice * 0.95) {
            return [$dbPrice,
                "[SECURITY ALERT] Price reduction flagged for '$name': "
                .'Client requested '.Legacy::f2($requested).', database price '.Legacy::f2($dbPrice).' '
                .'(reduction: '.Legacy::f1(($dbPrice - $requested) / $dbPrice * 100).'%). '
                .'Using database price '.Legacy::f2($dbPrice).' to prevent fraud.'];
        }
        if ($requested > $dbPrice) {
            return [$requested,
                "[AUDIT] Price increase for '$name': "
                .'Client requested '.Legacy::f2($requested).', database price '.Legacy::f2($dbPrice).' '
                .'(increase: '.Legacy::f1(($requested - $dbPrice) / $dbPrice * 100).'%). '
                .'Using requested price.'];
        }

        return [$requested, null];
    }

    /**
     * Remaining FIFO layers of an item in a warehouse, oldest first, keyed "<stock-in id>#<line>":
     * each ['qty' => int, 'price' => float].
     *
     * Built by replaying completed vouchers in creation order:
     * - a stock-in line adds a layer (cancelled stock-ins add none);
     * - a stock-out line that stored its allocation ('fifo') removes exactly the units it took
     *   from those layers, so cancelling an earlier stock-out frees precisely what it used and
     *   later stock-outs keep theirs;
     * - an older stock-out line without an allocation is consumed FIFO from the layers that
     *   existed when it was created.
     * Units priced at list price (no layer left at the time) never consume a layer received later.
     *
     * The FastAPI version restarted from the oldest layer on every issue, so every
     * stock-out was costed at the first purchase price (see contract-matrix.md).
     */
    public static function fifoLayers(int $itemId, string $warehouseCode, ?array $lines = null): array
    {
        $lines ??= self::fifoLines($warehouseCode);
        $events = $lines[(string) $itemId] ?? [];

        // Pass 1: load every non-cancelled stock-in layer, then deduct all explicit 'fifo'
        // allocations regardless of created_at clock skew between stock-in and stock-out rows.
        $layers = [];
        foreach ($events as [$createdAt, $kind, $id, $line, $qty, $it]) {
            if ($kind === 0) {
                $layers["$id#$line"] = [
                    'qty' => $qty,
                    'price' => (float) ($it['price'] ?? 0),
                    'created_at' => $createdAt,
                ];
            }
        }
        foreach ($events as [, $kind, , , , $it]) {
            if ($kind === 1 && is_array($it['fifo'] ?? null)) {
                foreach ($it['fifo'] as $part) {
                    $key = $part['layer'] ?? null;
                    if ($key !== null && isset($layers[$key])) {
                        $layers[$key]['qty'] = max(0, $layers[$key]['qty'] - (int) ($part['qty'] ?? 0));
                    }
                }
            }
        }

        // Pass 2: replay legacy stock-outs without stored 'fifo' allocations chronologically
        // against remaining layers that already existed at or before the stock-out timestamp.
        foreach ($events as [$outCreatedAt, $kind, , , $qty, $it]) {
            if ($kind === 1 && ! is_array($it['fifo'] ?? null)) {
                $remaining = $qty;
                foreach ($layers as $key => $layer) {
                    if ($remaining <= 0) {
                        break;
                    }
                    if ($layer['created_at'] > $outCreatedAt || $layer['qty'] <= 0) {
                        continue;
                    }
                    $take = min($layer['qty'], $remaining);
                    $layers[$key]['qty'] -= $take;
                    $remaining -= $take;
                }
            }
        }

        $out = [];
        foreach ($layers as $key => $layer) {
            if ($layer['qty'] > 0) {
                $out[$key] = [
                    'qty' => $layer['qty'],
                    'price' => $layer['price'],
                    'created_at' => $layer['created_at'],
                ];
            }
        }

        return $out;
    }

    /**
     * Voucher lines of non-cancelled vouchers in a warehouse, grouped by item id, in creation
     * order (on a tie a stock-in comes before a stock-out). Each line:
     * [created_at, kind (0 = in, 1 = out), voucher id, line index, quantity, line].
     * Read once per stock-out voucher and shared by all of its lines.
     */
    private static function fifoLines(string $warehouseCode): array
    {
        $events = [];
        foreach (['stock_in_records' => 0, 'stock_out_records' => 1] as $table => $kind) {
            $records = DB::table($table)
                ->where('warehouse_code', $warehouseCode)
                ->where(fn ($q) => $q->whereNull('status')->orWhere('status', '!=', 'cancelled'))
                ->get(['id', 'created_at', 'items']);
            foreach ($records as $record) {
                foreach (Legacy::json($record->items) ?: [] as $line => $it) {
                    $qty = (int) ($it['quantity'] ?? 0);
                    if ($qty > 0) {
                        $events[] = [(string) $record->created_at, $kind, (string) $record->id, $line, $qty, $it];
                    }
                }
            }
        }
        usort($events, fn ($a, $b) => [$a[0], $a[1], $a[2], $a[3]] <=> [$b[0], $b[1], $b[2], $b[3]]);
        $byItem = [];
        foreach ($events as $e) {
            $byItem[(string) ($e[5]['item_id'] ?? '')][] = $e;
        }

        return $byItem;
    }

    /**
     * Take $quantity units from $layers (oldest first, updated in place). Units beyond the
     * layers are priced at $listPrice and recorded with layer null, so they consume nothing.
     *
     * @return array{0: float, 1: list<array{layer: ?string, qty: int, price: float}>} total cost, allocation
     */
    public static function fifoIssue(array &$layers, int $quantity, float $listPrice): array
    {
        $total = 0.0;
        $parts = [];
        $remaining = $quantity;
        foreach ($layers as $key => $layer) {
            if ($remaining <= 0) {
                break;
            }
            $take = min($layer['qty'], $remaining);
            if ($take <= 0) {
                continue;
            }
            $layers[$key]['qty'] -= $take;
            $total += $take * $layer['price'];
            $parts[] = ['layer' => (string) $key, 'qty' => $take, 'price' => $layer['price']];
            $remaining -= $take;
        }
        if ($remaining > 0) {
            $total += $remaining * $listPrice;
            $parts[] = ['layer' => null, 'qty' => $remaining, 'price' => $listPrice];
        }

        return [$total, $parts];
    }

    // ---------- create ----------

    public static function createStockIn(array $data, array $user): object
    {
        $now = Legacy::now();
        $record = DB::transaction(function () use ($data, $user, $now) {
            self::ensureWarehouseExists($data['warehouse_code']);
            $recordId = self::nextId('stock_in_records', 'PN', $data['warehouse_code'], $data['date']);
            $payload = [];
            foreach (self::sortItems($data['items']) as $it) {
                $item = self::resolveItem($it['item_id'], $it['item_code']);
                DB::table('items')->where('id', $item->id)->update([
                    'quantity' => (int) ($item->quantity ?: 0) + $it['quantity'], 'updated_at' => $now,
                ]);
                $payload[] = self::payload($item, $it['quantity'], $it['unit'], $it['price']);
                DB::table('stock_transactions')->insert([
                    'type' => 'in', 'item_id' => $item->id, 'quantity' => $it['quantity'], 'note' => $data['note'] ?: '',
                    'timestamp' => $now, 'warehouse_code' => $data['warehouse_code'], 'voucher_id' => $recordId,
                    'actor_user_id' => $user['id'],
                ]);
            }
            $totalQty = array_sum(array_column($payload, 'quantity'));
            $totalAmt = 0.0;
            foreach ($payload as $p) {
                $totalAmt += ($p['price'] ?: 0) * $p['quantity'];
            }
            DB::table('stock_in_records')->insert([
                'id' => $recordId,
                'warehouse_code' => $data['warehouse_code'],
                'supplier' => $data['supplier'],
                'date' => $data['date'],
                'note' => $data['note'] ?: '',
                'tax_rate' => $data['tax_rate'] ?: 0.0,
                'payment_method' => $data['payment_method'] ?: 'tiền_mặt',
                'payment_bank_account' => $data['payment_bank_account'] ?: '',
                'payment_bank_name' => $data['payment_bank_name'] ?: '',
                'items' => Legacy::toJson($payload),
                'total_quantity' => $totalQty,
                'total_amount' => $totalAmt,
                'status' => 'completed',
                'created_at' => $now,
            ]);

            return DB::table('stock_in_records')->find($recordId);
        });
        Realtime::broadcastSystemEvent('inventory:updated', ['type' => 'stock_in', 'record_id' => $record->id]);

        return $record;
    }

    public static function createStockOut(array $data, array $user): object
    {
        $normPurpose = (string) preg_replace('/\s+/u', ' ', trim((string) ($data['purpose'] ?? '')));
        if ($normPurpose === '') {
            Http::fail(400, 'Mục đích xuất kho không được để trống');
        }
        $canonicalPurpose = mb_strtolower($normPurpose, 'UTF-8') === 'bán hàng' ? 'Bán hàng' : $normPurpose;

        $now = Legacy::now();
        $record = DB::transaction(function () use ($data, $user, $now, $canonicalPurpose) {
            self::ensureWarehouseExists($data['warehouse_code']);
            $recordId = self::nextId('stock_out_records', 'PX', $data['warehouse_code'], $data['date']);
            $payload = [];
            $audit = [];
            $linesByWarehouse = []; // cached voucher lines per warehouse for this tx
            $layers = []; // FIFO layers per item in target warehouse, shared by the lines of this voucher
            $manualNet = self::manualNetByWarehouse(null, $linesByWarehouse);
            $allWhCodes = self::allAllocatedWarehouseCodes();
            foreach (self::sortItems($data['items']) as $it) {
                $item = self::resolveItem($it['item_id'], $it['item_code']);
                $itemId = (int) $item->id;
                $qGlobal = (int) ($item->quantity ?: 0);
                if (! array_key_exists($data['warehouse_code'], $linesByWarehouse)) {
                    $linesByWarehouse[$data['warehouse_code']] = self::fifoLines($data['warehouse_code']);
                }
                if (! array_key_exists($itemId, $layers)) {
                    $layers[$itemId] = self::fifoLayers($itemId, $data['warehouse_code'], $linesByWarehouse[$data['warehouse_code']]);
                }
                $available = self::availableStockInWarehouse(
                    $itemId,
                    $data['warehouse_code'],
                    $qGlobal,
                    $layers[$itemId],
                    $linesByWarehouse,
                    $manualNet,
                    $allWhCodes
                );
                if (! ($available >= $it['quantity'])) {
                    Http::fail(400, "Không đủ tồn kho cho hàng hoá {$item->name} (có $available, cần {$it['quantity']})");
                }
                DB::table('items')->where('id', $itemId)->update([
                    'quantity' => $qGlobal - $it['quantity'], 'updated_at' => $now,
                ]);
                if ($canonicalPurpose === 'Bán hàng') {
                    [$price, $note] = self::validateSellPrice($item, $it['sell_price']);
                    if ($note) {
                        $audit[] = $note;
                    }
                } else {
                    $price = $it['sell_price'] !== null ? (float) $it['sell_price'] : 0.0;
                }
                [$fifo, $allocation] = self::fifoIssue($layers[$itemId], $it['quantity'], (float) ($item->price ?: 0));
                $unlayeredTaken = 0;
                foreach ($allocation as $part) {
                    if (($part['layer'] ?? null) === null) {
                        $unlayeredTaken += (int) ($part['qty'] ?? 0);
                    }
                }
                if ($unlayeredTaken > 0 && (($manualNet[$data['warehouse_code']][$itemId] ?? 0) > 0)) {
                    $manualNet[$data['warehouse_code']][$itemId] = max(0, $manualNet[$data['warehouse_code']][$itemId] - $unlayeredTaken);
                }
                $avg = $it['quantity'] > 0 ? $fifo / $it['quantity'] : 0;
                // 'fifo' is stored only (Serializers::stockOut does not return it)
                $payload[] = self::payload($item, $it['quantity'], $it['unit'], $price, $avg) + ['fifo' => $allocation];
                DB::table('stock_transactions')->insert([
                    'type' => 'out', 'item_id' => $itemId, 'quantity' => $it['quantity'], 'note' => $data['note'] ?: '',
                    'timestamp' => $now, 'warehouse_code' => $data['warehouse_code'], 'voucher_id' => $recordId,
                    'actor_user_id' => $user['id'],
                ]);
            }
            $totalQty = array_sum(array_column($payload, 'quantity'));
            $totalAmt = null;
            if ($canonicalPurpose === 'Bán hàng') {
                $totalAmt = 0.0;
                foreach ($payload as $p) {
                    $totalAmt += ($p['price'] ?: 0) * $p['quantity'];
                }
            }
            $note = trim((string) ($data['note'] ?: ''));
            if ($audit) {
                $note .= "\n".implode("\n", $audit);
            }
            DB::table('stock_out_records')->insert([
                'id' => $recordId,
                'warehouse_code' => $data['warehouse_code'],
                'recipient' => $data['recipient'],
                'purpose' => $canonicalPurpose,
                'date' => $data['date'],
                'note' => $note,
                'tax_rate' => $data['tax_rate'] ?: 0.0,
                'payment_method' => $data['payment_method'] ?: 'tiền_mặt',
                'payment_bank_account' => $data['payment_bank_account'] ?: '',
                'payment_bank_name' => $data['payment_bank_name'] ?: '',
                'items' => Legacy::toJson($payload),
                'total_quantity' => $totalQty,
                'total_amount' => $totalAmt,
                'status' => 'completed',
                'created_at' => $now,
            ]);

            return DB::table('stock_out_records')->find($recordId);
        });
        Realtime::broadcastSystemEvent('inventory:updated', ['type' => 'stock_out', 'record_id' => $record->id]);

        return $record;
    }

    // ---------- cancel ----------

    private static function cancelNote(object $record, ?string $actor, \DateTimeImmutable $now): string
    {
        $entry = '[CANCELLED by '.($actor ?: 'system').' at '.Legacy::isoOffsetDt($now).']';

        return trim(trim((string) ($record->note ?: ''))."\n".$entry);
    }

    public static function cancelStockIn(string $recordId, ?string $actor): object
    {
        $nowDt = Legacy::nowDt();
        $now = Legacy::toDb($nowDt);
        $count = 0;
        $didCancel = false;
        $result = DB::transaction(function () use ($recordId, $actor, $nowDt, $now, &$count, &$didCancel) {
            $record = DB::table('stock_in_records')->find($recordId);
            if (! $record) {
                Http::fail(404, 'Không tìm thấy phiếu nhập kho');
            }
            if ((string) ($record->status ?? '') === 'cancelled') {
                return $record;
            }

            $rawItems = Legacy::json($record->items) ?: [];
            $whCode = (string) $record->warehouse_code;
            $linesByWarehouse = [$whCode => self::fifoLines($whCode)];
            $layersCache = [];

            // Check FIFO consumption using raw JSON line indices BEFORE sorting/dedup.
            $aggregated = [];
            foreach ($rawItems as $rawIdx => $it) {
                $qty = (int) ($it['quantity'] ?? 0);
                if ($qty <= 0) {
                    continue;
                }
                $name = (string) ($it['item_name'] ?? 'Unknown');
                $item = self::resolveItem($it['item_id'] ?? null, $it['item_code'] ?? null);
                $itemId = (int) $item->id;

                if (! array_key_exists($itemId, $layersCache)) {
                    $layersCache[$itemId] = self::fifoLayers($itemId, $whCode, $linesByWarehouse[$whCode]);
                }
                $layerKey = "{$record->id}#$rawIdx";
                $remaining = (int) ($layersCache[$itemId][$layerKey]['qty'] ?? 0);
                if ($remaining < $qty) {
                    Http::fail(409, "Không thể hủy phiếu nhập {$record->id}: lô hàng '$name' đã được tiêu thụ FIFO (còn $remaining/$qty)");
                }

                if (! isset($aggregated[$itemId])) {
                    $aggregated[$itemId] = ['item' => $item, 'name' => $name, 'total_qty' => 0, 'lines' => []];
                }
                $aggregated[$itemId]['total_qty'] += $qty;
                $aggregated[$itemId]['lines'][] = [$qty, (float) ($it['price'] ?? 0)];
            }

            ksort($aggregated, SORT_NUMERIC);
            foreach ($aggregated as $itemId => $entry) {
                $qGlobal = (int) ($entry['item']->quantity ?: 0);
                $available = self::availableStockInWarehouse($itemId, $whCode, $qGlobal, $layersCache[$itemId] ?? null, $linesByWarehouse);
                if ($available < $entry['total_qty']) {
                    Http::fail(400, "Không đủ tồn kho để hủy phiếu nhập {$record->id} cho hàng '{$entry['name']}': "
                        ."hiện có $available, cần trừ {$entry['total_qty']}. Tồn kho có thể đã bị thay đổi bởi phiếu khác.");
                }
            }

            // Acquire atomic cancel lock before mutating inventory or ledger rows.
            $affected = DB::table('stock_in_records')
                ->where('id', $record->id)
                ->where(fn ($q) => $q->whereNull('status')->orWhere('status', '!=', 'cancelled'))
                ->update([
                    'status' => 'cancelled',
                    'note' => self::cancelNote($record, $actor, $nowDt),
                ]);
            if ($affected !== 1) {
                return DB::table('stock_in_records')->find($record->id);
            }

            $txCount = 0;
            foreach ($aggregated as $itemId => $entry) {
                $current = (int) (DB::table('items')->where('id', $itemId)->value('quantity') ?: 0);
                DB::table('items')->where('id', $itemId)->update([
                    'quantity' => $current - $entry['total_qty'],
                    'updated_at' => $now,
                ]);
                foreach ($entry['lines'] as [$qty, $price]) {
                    DB::table('stock_transactions')->insert([
                        'type' => 'out', 'item_id' => $itemId, 'quantity' => $qty,
                        'note' => "Cancel stock-in {$record->id} | Original cost: ".Legacy::f2($price)."/unit × $qty = ".Legacy::f2($price * $qty),
                        'timestamp' => $now, 'warehouse_code' => $record->warehouse_code, 'voucher_id' => $record->id,
                        'actor_user_id' => $actor,
                    ]);
                    $txCount++;
                }
            }
            $count = $txCount;
            $didCancel = true;

            return DB::table('stock_in_records')->find($record->id);
        });
        if ($didCancel) {
            Realtime::broadcastSystemEvent('inventory:updated', [
                'type' => 'cancel_stock_in', 'record_id' => $recordId, 'total_items_removed' => $count,
            ]);
        }

        return $result;
    }

    public static function cancelStockOut(string $recordId, ?string $actor): object
    {
        $nowDt = Legacy::nowDt();
        $now = Legacy::toDb($nowDt);
        $count = 0;
        $didCancel = false;
        $result = DB::transaction(function () use ($recordId, $actor, $nowDt, $now, &$count, &$didCancel) {
            $record = DB::table('stock_out_records')->find($recordId);
            if (! $record) {
                Http::fail(404, 'Không tìm thấy phiếu xuất kho');
            }
            if ((string) ($record->status ?? '') === 'cancelled') {
                return $record;
            }

            $aggregated = [];
            foreach (self::sortItems(Legacy::json($record->items) ?: []) as $it) {
                $qty = (int) ($it['quantity'] ?? 0);
                if ($qty <= 0) {
                    continue;
                }
                $cost = (float) ($it['cost'] ?? 0);
                $name = (string) ($it['item_name'] ?? 'Unknown');
                $item = self::resolveItem($it['item_id'] ?? null, $it['item_code'] ?? null);
                $itemId = (int) $item->id;
                if (! isset($aggregated[$itemId])) {
                    $aggregated[$itemId] = ['item' => $item, 'name' => $name, 'total_qty' => 0, 'lines' => []];
                }
                $aggregated[$itemId]['total_qty'] += $qty;
                $aggregated[$itemId]['lines'][] = [$qty, $cost];
            }

            ksort($aggregated, SORT_NUMERIC);
            $max = 10000;
            foreach ($aggregated as $entry) {
                $current = (int) ($entry['item']->quantity ?: 0);
                $proposed = $current + $entry['total_qty'];
                if ($proposed > $max) {
                    Http::fail(400, "Dung lượng kho vượt giới hạn cho '{$entry['name']}': hiện có $current, "
                        ."hoàn lại {$entry['total_qty']} → tổng $proposed (tối đa $max). Vui lòng liên hệ quản lý kho.");
                }
            }

            // Acquire atomic cancel lock before restocking items or writing ledger rows.
            $affected = DB::table('stock_out_records')
                ->where('id', $record->id)
                ->where(fn ($q) => $q->whereNull('status')->orWhere('status', '!=', 'cancelled'))
                ->update([
                    'status' => 'cancelled',
                    'note' => self::cancelNote($record, $actor, $nowDt),
                ]);
            if ($affected !== 1) {
                return DB::table('stock_out_records')->find($record->id);
            }

            $txCount = 0;
            foreach ($aggregated as $itemId => $entry) {
                $current = (int) (DB::table('items')->where('id', $itemId)->value('quantity') ?: 0);
                DB::table('items')->where('id', $itemId)->update([
                    'quantity' => $current + $entry['total_qty'],
                    'updated_at' => $now,
                ]);
                foreach ($entry['lines'] as [$qty, $cost]) {
                    DB::table('stock_transactions')->insert([
                        'type' => 'in', 'item_id' => $itemId, 'quantity' => $qty,
                        'note' => "Restock from cancelled stock-out {$record->id} | Original COGS: ".Legacy::f2($cost)."/unit × $qty = ".Legacy::f2($cost * $qty),
                        'timestamp' => $now, 'warehouse_code' => $record->warehouse_code, 'voucher_id' => $record->id,
                        'actor_user_id' => $actor,
                    ]);
                    $txCount++;
                }
            }
            $count = $txCount;
            $didCancel = true;

            return DB::table('stock_out_records')->find($record->id);
        });
        if ($didCancel) {
            Realtime::broadcastSystemEvent('inventory:updated', [
                'type' => 'cancel_stock_out', 'record_id' => $recordId, 'total_items_restored' => $count,
            ]);
        }

        return $result;
    }

    // ---------- FIFO profit & valuation report ----------

    /**
     * Compute FIFO revenue, COGS, gross profit, margin, and live FIFO inventory valuation
     * across all warehouses (never filtering warehouses.is_active).
     */
    public static function profitAnalysis(?string $warehouseCode = null, ?string $dateFrom = null, ?string $dateTo = null): array
    {
        $whFilter = ($warehouseCode !== null && trim($warehouseCode) !== '') ? trim($warehouseCode) : null;

        $salesQuery = DB::table('stock_out_records')
            ->where(fn ($q) => $q->whereNull('status')->orWhere('status', '!=', 'cancelled'))
            ->where('purpose', 'Bán hàng');
        if ($whFilter !== null) {
            $salesQuery->where('warehouse_code', $whFilter);
        }
        if ($dateFrom !== null && $dateFrom !== '') {
            $salesQuery->where('date', '>=', $dateFrom);
        }
        if ($dateTo !== null && $dateTo !== '') {
            if (preg_match('/^\d{4}-\d{2}-\d{2}$/', $dateTo)) {
                $dtTo = Legacy::fromIso($dateTo);
                if ($dtTo) {
                    $salesQuery->where('date', '<', $dtTo->modify('+1 day')->format('Y-m-d'));
                } else {
                    $salesQuery->where('date', '<=', $dateTo);
                }
            } else {
                $salesQuery->where('date', '<=', $dateTo);
            }
        }

        $allWarehouses = DB::table('warehouses')->orderBy('id')->get(['id', 'code', 'name']);
        $warehouseNames = [];
        $byWarehouse = [];
        foreach ($allWarehouses as $w) {
            $code = (string) $w->code;
            $warehouseNames[$code] = (string) $w->name;
            if ($whFilter === null || $code === $whFilter) {
                $byWarehouse[$code] = [
                    'warehouse_code' => $code,
                    'warehouse_name' => (string) $w->name,
                    'revenue' => 0.0,
                    'cogs' => 0.0,
                    'profit' => 0.0,
                    'margin_percent' => 0.0,
                    'fifo_inventory_value' => 0.0,
                ];
            }
        }

        $totalRevenue = 0.0;
        $totalCogs = 0.0;
        $byItem = [];
        $monthly = [];

        foreach ($salesQuery->get(['warehouse_code', 'date', 'created_at', 'items']) as $rec) {
            $wh = (string) $rec->warehouse_code;
            if (! isset($byWarehouse[$wh])) {
                $byWarehouse[$wh] = [
                    'warehouse_code' => $wh,
                    'warehouse_name' => $warehouseNames[$wh] ?? $wh,
                    'revenue' => 0.0,
                    'cogs' => 0.0,
                    'profit' => 0.0,
                    'margin_percent' => 0.0,
                    'fifo_inventory_value' => 0.0,
                ];
            }
            $dt = Legacy::fromIso((string) $rec->date) ?? Legacy::parse($rec->created_at);
            $ym = $dt ? $dt->format('Y-m') : null;
            if ($ym !== null && ! isset($monthly[$ym])) {
                $monthly[$ym] = ['revenue' => 0.0, 'cogs' => 0.0, 'profit' => 0.0];
            }

            foreach (Legacy::json($rec->items) ?: [] as $it) {
                $qty = (int) ($it['quantity'] ?? 0);
                if ($qty <= 0) {
                    continue;
                }
                $sellPrice = isset($it['sell_price'])
                    ? (float) $it['sell_price']
                    : (float) ($it['price'] ?? 0.0);
                $unitCost = (float) ($it['cost'] ?? 0.0);
                $rev = $qty * $sellPrice;
                $cogs = $qty * $unitCost;
                $profit = $rev - $cogs;

                $totalRevenue += $rev;
                $totalCogs += $cogs;

                $byWarehouse[$wh]['revenue'] += $rev;
                $byWarehouse[$wh]['cogs'] += $cogs;
                $byWarehouse[$wh]['profit'] += $profit;

                if ($ym !== null) {
                    $monthly[$ym]['revenue'] += $rev;
                    $monthly[$ym]['cogs'] += $cogs;
                    $monthly[$ym]['profit'] += $profit;
                }

                $itemKey = (string) ($it['item_id'] ?? $it['item_code'] ?? '');
                if (! isset($byItem[$itemKey])) {
                    $byItem[$itemKey] = [
                        'item_id' => (string) ($it['item_id'] ?? ''),
                        'sku' => (string) ($it['item_code'] ?? ''),
                        'name' => (string) ($it['item_name'] ?? ''),
                        'unit' => (string) ($it['unit'] ?? ''),
                        'quantity_sold' => 0,
                        'revenue' => 0.0,
                        'cogs' => 0.0,
                        'profit' => 0.0,
                        'margin_percent' => 0.0,
                    ];
                }
                $byItem[$itemKey]['quantity_sold'] += $qty;
                $byItem[$itemKey]['revenue'] += $rev;
                $byItem[$itemKey]['cogs'] += $cogs;
                $byItem[$itemKey]['profit'] += $profit;
            }
        }

        // Compute remaining FIFO inventory valuation globally across all warehouses capped to physical stock,
        // then project to the requested warehouse filter so filtered and unfiltered totals agree 1:1.
        $manualOutByWh = [];
        foreach (DB::table('stock_transactions')
            ->selectRaw('warehouse_code, item_id, SUM(quantity) as total_out')
            ->whereNull('voucher_id')
            ->whereNotNull('warehouse_code')
            ->where('warehouse_code', '!=', '')
            ->where('type', 'out')
            ->groupBy('warehouse_code', 'item_id')
            ->get() as $txRow) {
            $manualOutByWh[(string) $txRow->warehouse_code][(int) $txRow->item_id] = (int) $txRow->total_out;
        }

        $pooledLayers = [];
        foreach ($allWarehouses as $w) {
            $wh = (string) $w->code;
            $whId = (int) $w->id;
            $whLines = self::fifoLines($wh);
            foreach (array_keys($whLines) as $itemIdKey) {
                if ($itemIdKey === '' || ! ctype_digit((string) $itemIdKey)) {
                    continue;
                }
                $itemId = (int) $itemIdKey;
                $layers = self::fifoLayers($itemId, $wh, $whLines);
                $manualOut = $manualOutByWh[$wh][$itemId] ?? 0;
                if ($manualOut > 0) {
                    $rem = $manualOut;
                    foreach ($layers as $k => &$layer) {
                        if ($rem <= 0) {
                            break;
                        }
                        $take = min((int) $layer['qty'], $rem);
                        $layer['qty'] -= $take;
                        $rem -= $take;
                    }
                    unset($layer);
                }
                foreach ($layers as $layerKey => $layer) {
                    $qty = (int) ($layer['qty'] ?? 0);
                    if ($qty <= 0) {
                        continue;
                    }
                    [$recId, $lineIdxStr] = array_pad(explode('#', (string) $layerKey, 2), 2, '0');
                    $pooledLayers[$itemId][] = [
                        'warehouse_code' => $wh,
                        'warehouse_id' => $whId,
                        'created_at' => (string) ($layer['created_at'] ?? ''),
                        'rec_id' => (string) $recId,
                        'line_idx' => (int) $lineIdxStr,
                        'qty' => $qty,
                        'price' => (float) ($layer['price'] ?? 0.0),
                    ];
                }
            }
        }

        $itemIds = array_keys($pooledLayers);
        $itemQtyMap = $itemIds ? DB::table('items')->whereIn('id', $itemIds)->pluck('quantity', 'id')->all() : [];
        $valuedByWarehouse = [];
        foreach ($pooledLayers as $itemId => $itemLayers) {
            $budget = max(0, (int) ($itemQtyMap[$itemId] ?? 0));
            if ($budget <= 0) {
                continue;
            }
            usort($itemLayers, static fn ($a, $b) => [
                $b['created_at'], $b['warehouse_id'], $b['rec_id'], $b['line_idx'],
            ] <=> [
                $a['created_at'], $a['warehouse_id'], $a['rec_id'], $a['line_idx'],
            ]);
            foreach ($itemLayers as $layer) {
                if ($budget <= 0) {
                    break;
                }
                $counted = min($layer['qty'], $budget);
                $whCode = $layer['warehouse_code'];
                $valuedByWarehouse[$whCode] = ($valuedByWarehouse[$whCode] ?? 0.0) + ($counted * $layer['price']);
                $budget -= $counted;
            }
        }

        $totalFifoValue = 0.0;
        foreach (array_keys($byWarehouse) as $wh) {
            $whValue = (float) ($valuedByWarehouse[$wh] ?? 0.0);
            $byWarehouse[$wh]['fifo_inventory_value'] = round($whValue, 2);
            $totalFifoValue += $whValue;
        }

        $margin = static fn (float $profit, float $rev): float => $rev > 0.0 ? round(($profit / $rev) * 100.0, 2) : 0.0;

        $itemRows = [];
        foreach ($byItem as $row) {
            $rev = round($row['revenue'], 2);
            $cogs = round($row['cogs'], 2);
            $profit = round($rev - $cogs, 2);
            $itemRows[] = [
                'item_id' => $row['item_id'],
                'sku' => $row['sku'],
                'name' => $row['name'],
                'unit' => $row['unit'],
                'quantity_sold' => (int) $row['quantity_sold'],
                'revenue' => $rev,
                'cogs' => $cogs,
                'profit' => $profit,
                'margin_percent' => $margin($profit, $rev),
            ];
        }
        usort($itemRows, static fn ($a, $b) => [$b['profit'], $b['revenue'], $a['sku']] <=> [$a['profit'], $a['revenue'], $b['sku']]);

        $warehouseRows = [];
        foreach ($byWarehouse as $row) {
            $rev = round($row['revenue'], 2);
            $cogs = round($row['cogs'], 2);
            $profit = round($rev - $cogs, 2);
            $warehouseRows[] = [
                'warehouse_code' => $row['warehouse_code'],
                'warehouse_name' => $row['warehouse_name'],
                'revenue' => $rev,
                'cogs' => $cogs,
                'profit' => $profit,
                'margin_percent' => $margin($profit, $rev),
                'fifo_inventory_value' => round((float) $row['fifo_inventory_value'], 2),
            ];
        }
        usort($warehouseRows, static fn ($a, $b) => [$b['profit'], $a['warehouse_code']] <=> [$a['profit'], $b['warehouse_code']]);

        ksort($monthly, SORT_STRING);
        $names = ['T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7', 'T8', 'T9', 'T10', 'T11', 'T12'];
        $monthlyRows = [];
        foreach ($monthly as $ym => $vals) {
            [$y, $mo] = explode('-', $ym);
            $rev = round($vals['revenue'], 2);
            $cogs = round($vals['cogs'], 2);
            $monthlyRows[] = [
                'month' => $names[(int) $mo - 1].' '.$y,
                'revenue' => $rev,
                'cogs' => $cogs,
                'profit' => round($rev - $cogs, 2),
            ];
        }
        $monthlyRows = array_slice($monthlyRows, -12);

        $sumRev = round($totalRevenue, 2);
        $sumCogs = round($totalCogs, 2);
        $sumProfit = round($sumRev - $sumCogs, 2);

        return [
            'summary' => [
                'total_revenue' => $sumRev,
                'total_cogs' => $sumCogs,
                'gross_profit' => $sumProfit,
                'margin_percent' => $margin($sumProfit, $sumRev),
                'fifo_inventory_value' => round($totalFifoValue, 2),
            ],
            'by_item' => $itemRows,
            'by_warehouse' => $warehouseRows,
            'monthly' => $monthlyRows,
        ];
    }
}
