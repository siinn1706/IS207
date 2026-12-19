<?php

namespace App\Http\Controllers;

use App\Services\InventoryService;
use App\Support\Auth;
use App\Support\Http;
use App\Support\Images;
use App\Support\Legacy;
use App\Support\Realtime;
use App\Support\Serializers as S;
use App\Support\Validate;
use App\Support\ValidationFailed;
use Illuminate\Database\QueryException;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;

/** Suppliers, items, global search, stock transactions, dashboard (main.py). */
class CatalogController
{
    private const SUPPLIER_FIELDS = ['name', 'tax_id', 'address', 'phone', 'email', 'bank_account', 'bank_name', 'notes'];

    private static function isUniqueViolation(QueryException $e): bool
    {
        return str_contains(strtolower($e->getMessage()), 'unique constraint failed');
    }

    private const ITEM_IMAGE_PATTERN = '/^[0-9a-f-]{36}\.webp$/i';

    private static function validateItemImageUrl(?string $raw): ?string
    {
        if ($raw === null || trim($raw) === '') {
            return null;
        }
        if (! preg_match('#^/uploads/items/[0-9a-f-]{36}\.webp$#i', $raw)) {
            Http::fail(400, 'Đường dẫn ảnh sản phẩm không hợp lệ');
        }

        return $raw;
    }

    private static function deleteItemImageFile(?string $url): void
    {
        if (! $url) {
            return;
        }
        $refs = DB::table('items')->where('image_url', $url)->count();
        Images::safeUnlinkUpload($url, 'items', self::ITEM_IMAGE_PATTERN, $refs);
    }

    private static function parseExpiryDate(?string $raw): ?string
    {
        if ($raw === null || trim($raw) === '') {
            return null;
        }
        $dt = Legacy::fromIso($raw);
        if (! $dt) {
            Http::fail(400, 'Ngày hết hạn không hợp lệ (định dạng YYYY-MM-DD)');
        }

        return Legacy::toDb($dt);
    }

    // ---------------- SUPPLIERS ----------------

    public function suppliers(Request $r)
    {
        Auth::user($r);
        $q = Validate::query($r, [
            'q' => ['?str', 'default' => null],
            'page' => ['?int', 'default' => null, 'ge' => 1],
            'page_size' => ['?int', 'default' => null, 'ge' => 1, 'le' => 200],
        ]);
        $query = DB::table('suppliers');
        if ($q['q'] !== null && $q['q'] !== '') {
            $term = $q['q'];
            $query->where(function ($w) use ($term) {
                Http::whereLike($w, 'name', $term);
                Http::orWhereLike($w, 'phone', $term);
                Http::orWhereLike($w, 'tax_id', $term);
            });
        }
        $query->orderByDesc('updated_at');

        return Http::json(Http::paginate($query, $q['page'], $q['page_size'], [S::class, 'supplier']));
    }

    public function createSupplier(Request $r)
    {
        Auth::requireRole($r, 'manager');
        $spec = ['name' => 'str'];
        foreach (array_slice(self::SUPPLIER_FIELDS, 1) as $f) {
            $spec[$f] = ['str', 'default' => ''];
        }
        [$data] = Validate::body($r, $spec);
        $data['name'] = trim($data['name']);
        if ($data['name'] === '') {
            Http::fail(400, 'Tên nhà cung cấp không được để trống');
        }
        if (DB::table('suppliers')->where('name', $data['name'])->exists()) {
            Http::fail(400, 'Nhà cung cấp đã tồn tại');
        }
        $now = Legacy::now();
        try {
            $id = DB::table('suppliers')->insertGetId($data + ['outstanding_debt' => 0.0, 'created_at' => $now, 'updated_at' => $now]);
        } catch (QueryException $e) {
            if (self::isUniqueViolation($e)) {
                Http::fail(400, 'Nhà cung cấp đã tồn tại');
            }
            throw $e;
        }

        return Http::json(S::supplier(DB::table('suppliers')->find($id)));
    }

    public function updateSupplier(Request $r, string $supplierId)
    {
        Auth::requireRole($r, 'manager');
        $spec = array_fill_keys(self::SUPPLIER_FIELDS, ['?str', 'default' => null]);
        [$data, $set] = Validate::body($r, $spec);
        $id = Http::pathInt($supplierId, 'supplier_id');
        $update = array_intersect_key($data, $set);
        if (array_key_exists('name', $update)) {
            if ($update['name'] === null || trim($update['name']) === '') {
                Http::fail(400, 'Tên nhà cung cấp không được để trống');
            }
            $update['name'] = trim($update['name']);
        }
        try {
            $updated = DB::transaction(function () use ($id, $update) {
                $row = DB::table('suppliers')->find($id);
                if (! $row) {
                    Http::fail(404, 'Không tìm thấy nhà cung cấp');
                }
                if (array_key_exists('name', $update) && $update['name'] !== $row->name) {
                    if (DB::table('suppliers')->where('name', $update['name'])->where('id', '!=', $id)->exists()) {
                        Http::fail(400, 'Nhà cung cấp đã tồn tại');
                    }
                }
                if ($update) {
                    $update['updated_at'] = Legacy::now();
                    DB::table('suppliers')->where('id', $id)->update($update);
                    if (array_key_exists('name', $update) && $update['name'] !== $row->name) {
                        DB::table('stock_in_records')->where('supplier', $row->name)->update(['supplier' => $update['name']]);
                    }
                }

                return DB::table('suppliers')->find($id);
            });
        } catch (QueryException $e) {
            if (self::isUniqueViolation($e)) {
                Http::fail(400, 'Nhà cung cấp đã tồn tại');
            }
            throw $e;
        }

        return Http::json(S::supplier($updated));
    }

    public function deleteSupplier(Request $r, string $supplierId)
    {
        Auth::passkey($r, 'manager');
        $id = Http::pathInt($supplierId, 'supplier_id');
        if (! DB::table('suppliers')->where('id', $id)->exists()) {
            Http::fail(404, 'Không tìm thấy nhà cung cấp');
        }
        DB::transaction(function () use ($id) {
            // SQLAlchemy backref behaviour: children lose the reference (items.supplier_id -> NULL)
            DB::table('items')->where('supplier_id', $id)->update(['supplier_id' => null, 'updated_at' => Legacy::now()]);
            DB::table('suppliers')->where('id', $id)->delete();
        });

        return Http::noContent();
    }

    public function supplierTransactions(Request $r, string $supplierId)
    {
        Auth::user($r);
        $id = Http::pathInt($supplierId, 'supplier_id');
        $supplier = DB::table('suppliers')->find($id);
        if (! $supplier) {
            Http::fail(404, 'Không tìm thấy nhà cung cấp');
        }
        $records = DB::table('stock_in_records')
            ->where('supplier', $supplier->name)
            ->where(fn ($q) => $q->whereNull('status')->orWhere('status', '!=', 'cancelled'))
            ->get()
            ->map([S::class, 'stockIn'])
            ->all();

        return Http::json([
            'stock_in' => $records,
            'stock_out' => [],
            'total_transactions' => count($records),
            'outstanding_debt' => $supplier->outstanding_debt === null ? 0.0 : (float) ($supplier->outstanding_debt ?: 0.0),
        ]);
    }

    // ---------------- ITEMS ----------------

    public function items(Request $r)
    {
        Auth::user($r);
        $q = Validate::query($r, [
            'q' => ['?str', 'default' => null],
            'category' => ['?str', 'default' => null],
            'supplier_id' => ['?int', 'default' => null],
            'low_stock' => ['?bool', 'default' => false],
            'page' => ['?int', 'default' => null, 'ge' => 1],
            'page_size' => ['?int', 'default' => null, 'ge' => 1, 'le' => 200],
            'sort' => ['?str', 'default' => null],
        ]);
        $query = DB::table('items');
        if ($q['q'] !== null && $q['q'] !== '') {
            $term = $q['q'];
            $query->where(function ($w) use ($term) {
                Http::whereLike($w, 'name', $term);
                Http::orWhereLike($w, 'sku', $term);
            });
        }
        if ($q['category'] !== null && $q['category'] !== '') {
            $query->where('category', $q['category']);
        }
        if ($q['supplier_id'] !== null) {
            $query->where('supplier_id', $q['supplier_id']);
        }
        if ($q['low_stock']) {
            $query->whereRaw('COALESCE(min_stock, 10) > 0 AND COALESCE(quantity, 0) < COALESCE(min_stock, 10)');
        }
        $sorts = [
            'name' => ['name', 'asc'], 'name_desc' => ['name', 'desc'],
            'quantity' => ['quantity', 'asc'], 'quantity_desc' => ['quantity', 'desc'],
            'created_at' => ['created_at', 'asc'], 'created_at_desc' => ['created_at', 'desc'],
        ];
        [$col, $dir] = $sorts[$q['sort'] ?? ''] ?? ['updated_at', 'desc'];
        $query->orderBy($col, $dir);

        return Http::json(Http::paginate($query, $q['page'], $q['page_size'], [S::class, 'item']));
    }

    public function createItem(Request $r)
    {
        Auth::requireRole($r, 'manager');
        [$data] = Validate::body($r, [
            'name' => 'str',
            'sku' => 'str',
            'unit' => 'str',
            'price' => ['float', 'ge' => 0],
            'category' => 'str',
            'supplier_id' => ['?int', 'default' => null],
            'min_stock' => ['int', 'default' => 10, 'ge' => 0],
            'description' => ['?str', 'default' => ''],
            'expiry_date' => ['?str', 'default' => null],
            'purchase_price' => ['?float', 'default' => null, 'ge' => 0],
            'image_url' => ['?str', 'default' => null],
        ]);
        if ($data['supplier_id'] !== null && ! DB::table('suppliers')->where('id', $data['supplier_id'])->exists()) {
            Http::fail(400, 'Không tìm thấy nhà cung cấp');
        }
        $expiryDb = self::parseExpiryDate($data['expiry_date']);
        $imageUrl = self::validateItemImageUrl($data['image_url']);
        if (DB::table('items')->where('sku', $data['sku'])->exists()) {
            Http::fail(400, 'SKU đã tồn tại');
        }
        $now = Legacy::now();
        try {
            $id = DB::table('items')->insertGetId([
                'name' => $data['name'],
                'sku' => $data['sku'],
                'unit' => $data['unit'],
                'price' => $data['price'],
                'category' => $data['category'],
                'supplier_id' => $data['supplier_id'],
                'min_stock' => $data['min_stock'],
                'quantity' => 0,
                'description' => $data['description'] ?? '',
                'expiry_date' => $expiryDb,
                'purchase_price' => $data['purchase_price'],
                'image_url' => $imageUrl,
                'created_at' => $now,
                'updated_at' => $now,
            ]);
        } catch (QueryException $e) {
            if (self::isUniqueViolation($e)) {
                Http::fail(400, 'SKU đã tồn tại');
            }
            throw $e;
        }

        return Http::json(S::item(DB::table('items')->find($id)));
    }

    public function updateItem(Request $r, string $itemId)
    {
        $actor = Auth::requireRole($r, 'manager');
        [$data, $set] = Validate::body($r, [
            'name' => ['?str', 'default' => null],
            'sku' => ['?str', 'default' => null],
            'quantity' => ['?int', 'default' => null, 'ge' => 0],
            'unit' => ['?str', 'default' => null],
            'price' => ['?float', 'default' => null, 'ge' => 0],
            'category' => ['?str', 'default' => null],
            'supplier_id' => ['?int', 'default' => null],
            'min_stock' => ['?int', 'default' => null, 'ge' => 0],
            'description' => ['?str', 'default' => null],
            'expiry_date' => ['?str', 'default' => null],
            'purchase_price' => ['?float', 'default' => null, 'ge' => 0],
            'image_url' => ['?str', 'default' => null],
        ]);
        $id = Http::pathInt($itemId, 'item_id');
        $update = array_intersect_key($data, $set);
        foreach (['name', 'sku', 'unit', 'price', 'category'] as $notNullCol) {
            if (array_key_exists($notNullCol, $update) && $update[$notNullCol] === null) {
                Http::fail(400, "Trường '$notNullCol' không được để trống");
            }
        }
        if (array_key_exists('supplier_id', $update) && $update['supplier_id'] !== null
            && ! DB::table('suppliers')->where('id', $update['supplier_id'])->exists()) {
            Http::fail(400, 'Không tìm thấy nhà cung cấp');
        }
        if (array_key_exists('expiry_date', $update)) {
            $update['expiry_date'] = self::parseExpiryDate($update['expiry_date']);
        }
        if (array_key_exists('image_url', $update)) {
            $update['image_url'] = self::validateItemImageUrl($update['image_url']);
        }
        $item = DB::table('items')->find($id);
        if (! $item) {
            Http::fail(404, 'Không tìm thấy hàng hoá');
        }
        if (array_key_exists('quantity', $update) && $update['quantity'] !== null
            && (int) $update['quantity'] !== (int) ($item->quantity ?? 0)
            && ! Auth::hasRole($actor['role'] ?? null, 'admin')) {
            Http::fail(403, 'Chỉ admin mới được điều chỉnh trực tiếp số lượng tồn kho');
        }
        $oldImageUrl = $item->image_url ?? null;
        if (array_key_exists('sku', $update) && $update['sku'] !== $item->sku
            && DB::table('items')->where('sku', $update['sku'])->exists()) {
            Http::fail(400, 'SKU đã tồn tại');
        }
        $update['updated_at'] = Legacy::now();
        try {
            DB::table('items')->where('id', $id)->update($update);
        } catch (QueryException $e) {
            if (self::isUniqueViolation($e)) {
                Http::fail(400, 'SKU đã tồn tại');
            }
            throw $e;
        }
        if (array_key_exists('image_url', $update) && $oldImageUrl !== $update['image_url']) {
            self::deleteItemImageFile($oldImageUrl);
        }

        return Http::json(S::item(DB::table('items')->find($id)));
    }

    public function uploadItemImage(Request $r, ?string $itemId = null)
    {
        Auth::requireRole($r, 'manager');
        $item = null;
        if ($itemId !== null) {
            $id = Http::pathInt($itemId, 'item_id');
            $item = DB::table('items')->find($id);
            if (! $item) {
                Http::fail(404, 'Không tìm thấy hàng hoá');
            }
        }
        $file = $r->file('file');
        if (! $file) {
            throw new ValidationFailed([['type' => 'missing', 'loc' => ['body', 'file'], 'msg' => 'Field required', 'input' => null]]);
        }
        if (! $file->isValid()) {
            $err = $file->getError();
            if (in_array($err, [UPLOAD_ERR_INI_SIZE, UPLOAD_ERR_FORM_SIZE], true)) {
                Http::fail(413, 'Kích thước ảnh vượt quá 10MB');
            }
            Http::fail(400, 'File tải lên không hợp lệ');
        }
        $size = (int) $file->getSize();
        if ($size <= 0 || $size > 10 * 1024 * 1024) {
            Http::fail($size > 10 * 1024 * 1024 ? 413 : 400, 'Kích thước ảnh vượt quá 10MB');
        }
        $realPath = $file->getRealPath();
        if (! is_string($realPath) || ! is_file($realPath)) {
            Http::fail(400, 'File tải lên không hợp lệ');
        }
        $bytes = (string) file_get_contents($realPath);
        if (strlen($bytes) > 10 * 1024 * 1024) {
            Http::fail(413, 'Kích thước ảnh vượt quá 10MB');
        }

        $dir = config('khohang.uploads_dir').'/items';
        @mkdir($dir, 0775, true);
        $filename = Legacy::uuid4().'.webp';
        $target = "$dir/$filename";
        try {
            Images::toWebpAvatar($bytes, $target);
        } catch (\Throwable) {
            @unlink($target);
            Http::fail(400, 'File không phải ảnh hợp lệ');
        }

        $url = "/uploads/items/$filename";
        if ($item !== null) {
            $oldUrl = $item->image_url ?? null;
            try {
                DB::table('items')->where('id', $item->id)->update([
                    'image_url' => $url,
                    'updated_at' => Legacy::now(),
                ]);
            } catch (\Throwable $e) {
                @unlink($target);
                throw $e;
            }
            if ($oldUrl !== $url) {
                self::deleteItemImageFile($oldUrl);
            }

            return Http::json([
                'image_url' => $url,
                'filename' => $filename,
                'item' => S::item(DB::table('items')->find($item->id)),
            ]);
        }

        return Http::json([
            'image_url' => $url,
            'filename' => $filename,
        ]);
    }

    public function deleteItem(Request $r, string $itemId)
    {
        Auth::passkey($r, 'manager');
        $id = Http::pathInt($itemId, 'item_id');
        $oldImageUrl = DB::transaction(function () use ($id): ?string {
            $item = DB::table('items')->find($id);
            if (! $item) {
                Http::fail(404, 'Không tìm thấy hàng hoá');
            }
            // FastAPI tried to NULL stock_transactions.item_id (NOT NULL) and crashed with 500,
            // leaving the item in place. Same outcome, explicit status and message.
            if (DB::table('stock_transactions')->where('item_id', $id)->exists()) {
                Http::fail(409, 'Không thể xóa hàng hoá đã có giao dịch kho');
            }
            DB::table('items')->where('id', $id)->delete();

            return $item->image_url ?? null;
        });
        self::deleteItemImageFile($oldImageUrl);

        return Http::noContent();
    }

    public function alerts(Request $r)
    {
        Auth::user($r);
        $alerts = [];
        foreach (DB::table('items')->get() as $item) {
            $current = (int) ($item->quantity ?: 0);
            $min = $item->min_stock !== null ? (int) $item->min_stock : 10;
            $max = max($min * 10, 100);
            if ($min === 0) {
                if ($current < 0) {
                    $status = 'critical';
                } elseif ($current > $max) {
                    $status = 'overstock';
                } else {
                    continue;
                }
            } elseif ($current <= 0 || $current < $min * 0.2) {
                $status = 'critical';
            } elseif ($current < $min * 0.5) {
                $status = 'warning';
            } elseif ($current < $min) {
                $status = 'low';
            } elseif ($current > $max) {
                $status = 'overstock';
            } else {
                continue;
            }
            $alerts[] = [
                'id' => (string) $item->id,
                'name' => $item->name,
                'sku' => $item->sku,
                'currentStock' => $current,
                'minStock' => $min,
                'maxStock' => $max,
                'category' => $item->category,
                'lastUpdate' => $item->updated_at ? Legacy::iso($item->updated_at) : Legacy::iso($item->created_at),
                'status' => $status,
            ];
        }

        return Http::json($alerts);
    }

    public function topItems(Request $r)
    {
        Auth::user($r);
        $rows = DB::table('items')->orderByDesc('quantity')->limit(10)->get();

        return Http::json($rows->map(fn ($i) => ['name' => $i->name, 'value' => (int) ($i->quantity ?: 0)])->all());
    }

    public function itemsMonthlyTrend(Request $r)
    {
        Auth::user($r);
        $months = ['T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7', 'T8', 'T9', 'T10', 'T11', 'T12'];
        $since = Legacy::nowDt()->modify('-365 days');
        $data = array_fill_keys($months, 0);
        $records = DB::table('stock_in_records')
            ->where(fn ($q) => $q->whereNull('status')->orWhere('status', '!=', 'cancelled'))
            ->get(['date', 'created_at', 'total_quantity']);
        foreach ($records as $rec) {
            $dt = Legacy::fromIso((string) $rec->date) ?? Legacy::parse($rec->created_at);
            if ($dt && $dt >= $since) {
                $data[$months[(int) $dt->format('n') - 1]] += (int) ($rec->total_quantity ?: 0);
            }
        }

        return Http::json(array_map(fn ($m) => ['month' => $m, 'value' => $data[$m]], $months));
    }

    public function categoryDistribution(Request $r)
    {
        Auth::user($r);
        $colors = ['#00BCD4', '#4CAF50', '#FF9800', '#F44336', '#9C27B0', '#2196F3', '#FFC107', '#795548', '#607D8B', '#E91E63'];
        $data = [];
        foreach (DB::table('items')->get() as $item) {
            $cat = $item->category ?: 'Khác';
            $data[$cat] = ($data[$cat] ?? 0) + (int) ($item->quantity ?: 0);
        }
        $pairs = [];
        foreach ($data as $k => $v) {
            $pairs[] = [(string) $k, $v];
        }
        usort($pairs, fn ($a, $b) => $b[1] <=> $a[1]);
        $out = [];
        foreach ($pairs as $idx => [$name, $value]) {
            $out[] = ['name' => $name, 'value' => $value, 'color' => $colors[$idx % count($colors)]];
        }

        return Http::json($out);
    }

    // ---------------- SEARCH ----------------

    public function globalSearch(Request $r)
    {
        Auth::user($r);
        $q = Validate::query($r, [
            'q' => ['str', 'min' => 1],
            'limit' => ['int', 'default' => 5, 'ge' => 1, 'le' => 50],
        ]);
        $term = $q['q'];
        $limit = $q['limit'];

        $items = DB::table('items')->where(function ($w) use ($term) {
            Http::whereLike($w, 'name', $term);
            Http::orWhereLike($w, 'sku', $term);
        })->orderByDesc('updated_at')->limit($limit)->get();
        $suppliers = DB::table('suppliers')->where(function ($w) use ($term) {
            Http::whereLike($w, 'name', $term);
            Http::orWhereLike($w, 'phone', $term);
            Http::orWhereLike($w, 'tax_id', $term);
        })->orderByDesc('updated_at')->limit($limit)->get();
        $in = DB::table('stock_in_records')
            ->where(fn ($q) => $q->whereNull('status')->orWhere('status', '!=', 'cancelled'))
            ->where(function ($w) use ($term) {
                Http::whereLike($w, 'id', $term);
                Http::orWhereLike($w, 'supplier', $term);
                Http::orWhereLike($w, 'note', $term);
            })->orderByDesc('created_at')->limit($limit)->get();
        $out = DB::table('stock_out_records')
            ->where(fn ($q) => $q->whereNull('status')->orWhere('status', '!=', 'cancelled'))
            ->where(function ($w) use ($term) {
                Http::whereLike($w, 'id', $term);
                Http::orWhereLike($w, 'recipient', $term);
                Http::orWhereLike($w, 'note', $term);
            })->orderByDesc('created_at')->limit($limit)->get();

        return Http::json([
            'items' => $items->map(fn ($i) => ['id' => (int) $i->id, 'sku' => $i->sku, 'name' => $i->name, 'unit' => $i->unit, 'quantity' => (int) ($i->quantity ?: 0)])->all(),
            'suppliers' => $suppliers->map(fn ($s) => ['id' => (int) $s->id, 'name' => $s->name, 'phone' => $s->phone ?: '', 'tax_id' => $s->tax_id ?: ''])->all(),
            'stock_in' => $in->map(fn ($x) => ['id' => $x->id, 'warehouse_code' => $x->warehouse_code, 'supplier' => $x->supplier, 'date' => $x->date])->all(),
            'stock_out' => $out->map(fn ($x) => ['id' => $x->id, 'warehouse_code' => $x->warehouse_code, 'recipient' => $x->recipient, 'date' => $x->date])->all(),
        ]);
    }

    // ---------------- STOCK TRANSACTIONS ----------------

    public function transactions(Request $r)
    {
        Auth::user($r);

        return Http::json(DB::table('stock_transactions')->orderByDesc('timestamp')->get()->map([S::class, 'transaction'])->all());
    }

    public function createTransaction(Request $r)
    {
        $user = Auth::requireRole($r, 'admin');
        [$tx] = Validate::body($r, [
            'type' => 'str', 'item_id' => 'int', 'quantity' => ['int', 'ge' => 1],
            'note' => ['?str', 'default' => null], 'warehouse_code' => ['?str', 'default' => null],
            'voucher_id' => ['?str', 'default' => null], 'actor_user_id' => ['?str', 'default' => null],
        ]);
        if ($tx['voucher_id'] !== null && $tx['voucher_id'] !== '') {
            Http::fail(400, 'voucher_id cannot be set manually');
        }

        $created = DB::transaction(function () use ($tx, $user) {
            if ($tx['warehouse_code'] !== null && $tx['warehouse_code'] !== '') {
                InventoryService::ensureWarehouseExists($tx['warehouse_code']);
            }
            $item = DB::table('items')->find($tx['item_id']);
            if (! $item) {
                Http::fail(404, 'Không tìm thấy hàng hoá');
            }
            $current = (int) ($item->quantity ?: 0);
            if ($tx['type'] === 'in') {
                $new = $current + $tx['quantity'];
            } elseif ($tx['type'] === 'out') {
                $available = ($tx['warehouse_code'] !== null && $tx['warehouse_code'] !== '')
                    ? InventoryService::availableStockInWarehouse((int) $item->id, $tx['warehouse_code'], $current)
                    : $current;
                if ($available < $tx['quantity']) {
                    Http::fail(400, 'Không đủ tồn kho để xuất');
                }
                $new = $current - $tx['quantity'];
            } else {
                Http::fail(400, "Loại giao dịch phải là 'in' hoặc 'out'");
            }
            $now = Legacy::now();
            DB::table('items')->where('id', $item->id)->update(['quantity' => $new, 'updated_at' => $now]);
            $id = DB::table('stock_transactions')->insertGetId([
                'type' => $tx['type'], 'item_id' => $tx['item_id'], 'quantity' => $tx['quantity'], 'note' => $tx['note'],
                'timestamp' => $now, 'warehouse_code' => $tx['warehouse_code'], 'voucher_id' => null,
                'actor_user_id' => $user['id'],
            ]);

            return DB::table('stock_transactions')->find($id);
        });
        Realtime::broadcastSystemEvent('inventory:updated', [
            'type' => 'stock_transaction', 'transaction_id' => (int) $created->id, 'item_id' => (int) $created->item_id,
        ]);

        return Http::json(S::transaction($created));
    }

    // ---------------- DASHBOARD ----------------

    public function dashboardStats(Request $r)
    {
        Auth::user($r);
        $items = DB::table('items')->get();
        $low = 0;
        $value = 0.0;
        foreach ($items as $i) {
            $min = $i->min_stock !== null ? (int) $i->min_stock : 10;
            if ((int) ($i->quantity ?: 0) < $min) {
                $low++;
            }
            $value += (int) ($i->quantity ?: 0) * (float) $i->price;
        }
        $recent = DB::table('stock_transactions')->orderByDesc('timestamp')->limit(10)->get();

        return Http::json([
            'total_items' => $items->count(),
            'low_stock_count' => $low,
            'total_value' => (float) $value,
            'recent_transactions' => $recent->map([S::class, 'transaction'])->all(),
        ]);
    }
}
