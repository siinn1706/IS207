<?php

namespace Tests\Feature;

use App\Support\Jwt;
use App\Support\Legacy;
use App\Support\Passwords;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Http\UploadedFile;
use Illuminate\Support\Facades\DB;
use Tests\TestCase;

class CatalogAndProfitReportTest extends TestCase
{
    use RefreshDatabase;

    private array $adminHeaders;

    private array $managerHeaders;

    protected function setUp(): void
    {
        parent::setUp();
        $now = Legacy::now();
        DB::table('users')->insert([
            [
                'id' => 'u-admin', 'username' => 'admin', 'email' => 'admin@example.com',
                'password_hash' => Passwords::hash('admin123'), 'passkey_hash' => Passwords::hash('246810'),
                'role' => 'admin', 'is_verified' => 1, 'token_version' => 1,
                'created_at' => $now, 'updated_at' => $now,
            ],
            [
                'id' => 'u-manager', 'username' => 'manager', 'email' => 'manager@example.com',
                'password_hash' => Passwords::hash('manager123'), 'passkey_hash' => Passwords::hash('135790'),
                'role' => 'manager', 'is_verified' => 1, 'token_version' => 1,
                'created_at' => $now, 'updated_at' => $now,
            ],
        ]);
        DB::table('warehouses')->insert([
            [
                'id' => 1, 'name' => 'Kho Chính', 'code' => 'K1', 'managers' => '[]',
                'is_active' => 1, 'created_at' => $now, 'updated_at' => $now,
            ],
            [
                'id' => 2, 'name' => 'Kho Phụ', 'code' => 'K2', 'managers' => '[]',
                'is_active' => 0, 'created_at' => $now, 'updated_at' => $now,
            ],
        ]);
        $this->adminHeaders = [
            'Authorization' => 'Bearer '.Jwt::encode(['sub' => 'u-admin', 'username' => 'admin', 'tv' => 1]),
        ];
        $this->managerHeaders = [
            'Authorization' => 'Bearer '.Jwt::encode(['sub' => 'u-manager', 'username' => 'manager', 'tv' => 1]),
        ];
    }

    private function makePngBytes(int $width = 16, int $height = 16): string
    {
        $img = imagecreatetruecolor($width, $height);
        $color = imagecolorallocate($img, 40, 120, 220);
        imagefill($img, 0, 0, $color);
        ob_start();
        imagepng($img);

        return (string) ob_get_clean();
    }

    public function test_item_image_upload_reencodes_to_webp_and_rejects_malicious_payloads(): void
    {
        $htmlFile = UploadedFile::fake()->createWithContent('evil.html', '<script>alert(1)</script>');
        $this->post('/items/upload-image', ['file' => $htmlFile], $this->managerHeaders)
            ->assertStatus(400);

        $corruptPng = UploadedFile::fake()->createWithContent('fake.png', 'not-a-valid-png-stream');
        $this->post('/items/upload-image', ['file' => $corruptPng], $this->managerHeaders)
            ->assertStatus(400);

        $pngFile = UploadedFile::fake()->createWithContent('product.png', $this->makePngBytes());
        $res = $this->post('/items/upload-image', ['file' => $pngFile], $this->managerHeaders)->assertOk();
        $url = (string) $res->json('image_url');
        $this->assertMatchesRegularExpression('#^/uploads/items/[0-9a-f-]{36}\.webp$#i', $url);

        $diskPath = config('khohang.uploads_dir').'/items/'.basename($url);
        $this->assertFileExists($diskPath);

        // Reject traversal and non-WebP image_url values on item creation
        $baseItem = [
            'name' => 'Bút bi', 'sku' => 'PEN-01', 'unit' => 'cây',
            'price' => 5000, 'category' => 'VPP',
        ];
        foreach ([
            '/uploads/items/../../etc/passwd',
            '/uploads/items/evil.html',
            'https://attacker.example/pic.webp',
            '/uploads/avatars/'.Legacy::uuid4().'.webp',
        ] as $badUrl) {
            $this->postJson('/items', $baseItem + ['image_url' => $badUrl], $this->managerHeaders)
                ->assertStatus(400);
        }

        // Attach uploaded image and verify replacement safely unlinks previous file
        $created = $this->postJson('/items', $baseItem + ['image_url' => $url], $this->managerHeaders)
            ->assertOk()
            ->assertJsonPath('image_url', $url);
        $itemId = (int) $created->json('id');

        $secondPng = UploadedFile::fake()->createWithContent('product2.png', $this->makePngBytes(24, 24));
        $replaced = $this->post("/items/{$itemId}/image", ['file' => $secondPng], $this->managerHeaders)->assertOk();
        $secondUrl = (string) $replaced->json('image_url');
        $this->assertNotSame($url, $secondUrl);
        $this->assertFileDoesNotExist($diskPath);
        $this->assertFileExists(config('khohang.uploads_dir').'/items/'.basename($secondUrl));
        @unlink(config('khohang.uploads_dir').'/items/'.basename($secondUrl));
    }

    public function test_item_persists_purchase_price_description_and_utc_expiry_date(): void
    {
        $res = $this->postJson('/items', [
            'name' => 'Giấy A4 Double A',
            'sku' => 'A4-DA',
            'unit' => 'ram',
            'price' => 95000,
            'purchase_price' => 72000,
            'category' => 'VPP',
            'min_stock' => 15,
            'description' => 'Giấy in cao cấp 80gsm',
            'expiry_date' => '2027-08-15',
        ], $this->managerHeaders)->assertOk();

        $res->assertJsonPath('price', 95000.0)
            ->assertJsonPath('purchase_price', 72000.0)
            ->assertJsonPath('description', 'Giấy in cao cấp 80gsm')
            ->assertJsonPath('expiry_date', '2027-08-15')
            ->assertJsonPath('min_stock', 15);

        $itemId = (int) $res->json('id');
        $rawExpiry = DB::table('items')->where('id', $itemId)->value('expiry_date');
        $this->assertSame('2027-08-15 00:00:00.000000', $rawExpiry);

        $this->putJson("/items/{$itemId}", [
            'purchase_price' => 75000,
            'expiry_date' => '2028-01-31',
        ], $this->managerHeaders)
            ->assertOk()
            ->assertJsonPath('purchase_price', 75000.0)
            ->assertJsonPath('expiry_date', '2028-01-31');

        $this->putJson("/items/{$itemId}", ['purchase_price' => -10], $this->managerHeaders)
            ->assertStatus(422);
    }

    public function test_profit_analysis_computes_fifo_profit_and_multi_warehouse_valuation(): void
    {
        $itemId = (int) $this->postJson('/items', [
            'name' => 'Chuột không dây',
            'sku' => 'MOUSE-01',
            'unit' => 'cái',
            'price' => 200000,
            'purchase_price' => 100000,
            'category' => 'Thiết bị',
            'min_stock' => 5,
        ], $this->managerHeaders)->assertOk()->json('id');

        // Warehouse K1 (active): 10 @ 100k + 10 @ 150k, then sell 15 @ 200k
        $this->postJson('/stock/in', [
            'warehouse_code' => 'K1', 'supplier' => 'NCC A', 'date' => '2026-03-01',
            'items' => [[
                'item_id' => (string) $itemId, 'item_code' => 'MOUSE-01', 'item_name' => 'Chuột không dây',
                'quantity' => 10, 'unit' => 'cái', 'price' => 100000,
            ]],
        ], $this->managerHeaders)->assertCreated();

        $this->postJson('/stock/in', [
            'warehouse_code' => 'K1', 'supplier' => 'NCC A', 'date' => '2026-03-02',
            'items' => [[
                'item_id' => (string) $itemId, 'item_code' => 'MOUSE-01', 'item_name' => 'Chuột không dây',
                'quantity' => 10, 'unit' => 'cái', 'price' => 150000,
            ]],
        ], $this->managerHeaders)->assertCreated();

        // Warehouse K2 (inactive): 4 @ 125k = 500k inventory value must still be counted
        $this->postJson('/stock/in', [
            'warehouse_code' => 'K2', 'supplier' => 'NCC B', 'date' => '2026-03-02',
            'items' => [[
                'item_id' => (string) $itemId, 'item_code' => 'MOUSE-01', 'item_name' => 'Chuột không dây',
                'quantity' => 4, 'unit' => 'cái', 'price' => 125000,
            ]],
        ], $this->managerHeaders)->assertCreated();

        $outId = (string) $this->postJson('/stock/out', [
            'warehouse_code' => 'K1', 'recipient' => 'Khách lẻ', 'purpose' => 'Bán hàng', 'date' => '2026-03-05',
            'items' => [[
                'item_id' => (string) $itemId, 'item_code' => 'MOUSE-01', 'item_name' => 'Chuột không dây',
                'quantity' => 15, 'unit' => 'cái', 'sell_price' => 200000,
            ]],
        ], $this->managerHeaders)->assertCreated()->json('id');

        // Filtered to K1: Revenue = 3,000,000, COGS = 1,750,000, Profit = 1,250,000, Remaining FIFO = 750,000
        $k1 = $this->getJson('/reports/profit-analysis?warehouse_code=K1', $this->managerHeaders)->assertOk();
        $this->assertEquals(3000000.0, $k1->json('summary.total_revenue'));
        $this->assertEquals(1750000.0, $k1->json('summary.total_cogs'));
        $this->assertEquals(1250000.0, $k1->json('summary.gross_profit'));
        $this->assertEquals(41.67, $k1->json('summary.margin_percent'));
        $this->assertEquals(750000.0, $k1->json('summary.fifo_inventory_value'));
        $this->assertEquals(15, $k1->json('by_item.0.quantity_sold'));

        // All warehouses: includes inactive K2 FIFO value (750k + 500k = 1,250k)
        $all = $this->getJson('/reports/profit-analysis', $this->managerHeaders)->assertOk();
        $this->assertEquals(1250000.0, $all->json('summary.fifo_inventory_value'));
        $byWh = collect($all->json('by_warehouse'))->keyBy('warehouse_code');
        $this->assertEquals(750000.0, $byWh['K1']['fifo_inventory_value']);
        $this->assertEquals(500000.0, $byWh['K2']['fifo_inventory_value']);

        // Cancelling the sales stock-out restores FIFO valuation to 2,500,000 on K1 and zeroes sales profit
        $this->deleteJson("/stock/out/{$outId}", [], $this->managerHeaders + ['X-Passkey' => '135790'])->assertOk();
        $afterCancel = $this->getJson('/reports/profit-analysis?warehouse_code=K1', $this->managerHeaders)->assertOk();
        $this->assertEquals(0.0, $afterCancel->json('summary.total_revenue'));
        $this->assertEquals(0.0, $afterCancel->json('summary.total_cogs'));
        $this->assertEquals(0.0, $afterCancel->json('summary.gross_profit'));
        $this->assertEquals(0.0, $afterCancel->json('summary.margin_percent'));
        $this->assertEquals(2500000.0, $afterCancel->json('summary.fifo_inventory_value'));
    }

    public function test_non_sales_stock_out_consumes_fifo_layers_without_recording_sales_revenue(): void
    {
        $itemId = (int) $this->postJson('/items', [
            'name' => 'Cáp USB-C', 'sku' => 'USB-C', 'unit' => 'sợi',
            'price' => 150000, 'purchase_price' => 100000, 'category' => 'Phụ kiện',
        ], $this->adminHeaders)->assertOk()->json('id');

        $this->postJson('/stock/in', [
            'warehouse_code' => 'K1', 'supplier' => 'NCC A', 'date' => '2026-03-01',
            'items' => [[
                'item_id' => (string) $itemId, 'item_code' => 'USB-C', 'item_name' => 'Cáp USB-C',
                'quantity' => 10, 'unit' => 'sợi', 'price' => 100000,
            ]],
        ], $this->adminHeaders)->assertCreated();

        $this->postJson('/stock/out', [
            'warehouse_code' => 'K1', 'recipient' => 'Phòng KT', 'purpose' => 'Nội bộ', 'date' => '2026-03-03',
            'items' => [[
                'item_id' => (string) $itemId, 'item_code' => 'USB-C', 'item_name' => 'Cáp USB-C',
                'quantity' => 4, 'unit' => 'sợi',
            ]],
        ], $this->adminHeaders)->assertCreated();

        $res = $this->getJson('/reports/profit-analysis?warehouse_code=K1', $this->adminHeaders)->assertOk();
        $this->assertEquals(0.0, $res->json('summary.total_revenue'));
        $this->assertEquals(0.0, $res->json('summary.gross_profit'));
        $this->assertEquals(600000.0, $res->json('summary.fifo_inventory_value'));
    }

    public function test_profit_analysis_caps_fifo_inventory_value_when_admin_reduces_item_quantity(): void
    {
        $itemId = (int) $this->postJson('/items', [
            'name' => 'Màn hình 24 inch', 'sku' => 'MON-24', 'unit' => 'cái',
            'price' => 3000000, 'purchase_price' => 100000, 'category' => 'Thiết bị',
        ], $this->adminHeaders)->assertOk()->json('id');

        $inK1 = (string) $this->postJson('/stock/in', [
            'warehouse_code' => 'K1', 'supplier' => 'NCC A', 'date' => '2026-03-01',
            'items' => [[
                'item_id' => (string) $itemId, 'item_code' => 'MON-24', 'item_name' => 'Màn hình 24 inch',
                'quantity' => 10, 'unit' => 'cái', 'price' => 100000,
            ]],
        ], $this->adminHeaders)->assertCreated()->json('id');

        $inK2 = (string) $this->postJson('/stock/in', [
            'warehouse_code' => 'K2', 'supplier' => 'NCC B', 'date' => '2026-03-05',
            'items' => [[
                'item_id' => (string) $itemId, 'item_code' => 'MON-24', 'item_name' => 'Màn hình 24 inch',
                'quantity' => 5, 'unit' => 'cái', 'price' => 140000,
            ]],
        ], $this->adminHeaders)->assertCreated()->json('id');

        // Ensure deterministic strictly newer created_at on K2 receipt
        DB::table('stock_in_records')->where('id', $inK1)->update(['created_at' => '2026-03-01 08:00:00.000000']);
        DB::table('stock_in_records')->where('id', $inK2)->update(['created_at' => '2026-03-05 08:00:00.000000']);

        // Admin writes down physical quantity from 15 to 4 -> newest 4 units in K2 @ 140,000 = 560,000
        $this->putJson("/items/{$itemId}", ['quantity' => 4], $this->adminHeaders)->assertOk();

        $all = $this->getJson('/reports/profit-analysis', $this->adminHeaders)->assertOk();
        $this->assertEquals(560000.0, $all->json('summary.fifo_inventory_value'));
        $byWh = collect($all->json('by_warehouse'))->keyBy('warehouse_code');
        $this->assertEquals(0.0, $byWh['K1']['fifo_inventory_value']);
        $this->assertEquals(560000.0, $byWh['K2']['fifo_inventory_value']);

        // Filtered warehouse_code queries match unfiltered per-warehouse valuation 1:1
        $k2Only = $this->getJson('/reports/profit-analysis?warehouse_code=K2', $this->adminHeaders)->assertOk();
        $this->assertEquals(560000.0, $k2Only->json('summary.fifo_inventory_value'));
        $k1Only = $this->getJson('/reports/profit-analysis?warehouse_code=K1', $this->adminHeaders)->assertOk();
        $this->assertEquals(0.0, $k1Only->json('summary.fifo_inventory_value'));

        // Manual outbound write-off of remaining 4 units in K2 drives FIFO valuation to 0
        $this->postJson('/stock/transactions', [
            'type' => 'out',
            'item_id' => $itemId,
            'quantity' => 4,
            'warehouse_code' => 'K2',
            'note' => 'Write-off',
        ], $this->adminHeaders)->assertOk();

        $zeroAll = $this->getJson('/reports/profit-analysis', $this->adminHeaders)->assertOk();
        $this->assertEquals(0.0, $zeroAll->json('summary.fifo_inventory_value'));
    }
}
