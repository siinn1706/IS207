<?php

namespace Tests\Feature;

use App\Services\InventoryService;
use App\Services\NumberToWordsVi;
use App\Support\Jwt;
use App\Support\Legacy;
use App\Support\Passwords;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Http\UploadedFile;
use Illuminate\Support\Facades\DB;
use PhpOffice\PhpSpreadsheet\Cell\DataType;
use PhpOffice\PhpSpreadsheet\IOFactory;
use Tests\TestCase;

class InventoryAndFixesTest extends TestCase
{
    use RefreshDatabase;

    private array $h;

    protected function setUp(): void
    {
        parent::setUp();
        $now = Legacy::now();
        DB::table('users')->insert([
            ['id' => 'u1', 'username' => 'admin', 'email' => 'admin@example.com', 'password_hash' => Passwords::hash('admin123'),
                'passkey_hash' => Passwords::hash('246810'), 'role' => 'admin', 'is_verified' => 1, 'created_at' => $now, 'updated_at' => $now],
            ['id' => 'u2', 'username' => 'other', 'email' => 'other@example.com', 'password_hash' => Passwords::hash('secret1'),
                'passkey_hash' => null, 'role' => 'staff', 'is_verified' => 1, 'created_at' => $now, 'updated_at' => $now],
        ]);
        DB::table('warehouses')->insert(['id' => 1, 'name' => 'K', 'code' => 'K1', 'managers' => '[]', 'is_active' => 1,
            'created_at' => $now, 'updated_at' => $now]);
        DB::table('items')->insert(['id' => 1, 'name' => 'Giấy', 'sku' => 'A4', 'unit' => 'ram', 'price' => 999.0,
            'category' => 'VPP', 'min_stock' => 5, 'quantity' => 0, 'created_at' => $now, 'updated_at' => $now]);
        $this->h = ['Authorization' => 'Bearer '.Jwt::encode(['sub' => 'u1', 'username' => 'admin'])];
    }

    private function stockIn(int $qty, float $price): string
    {
        return $this->postJson('/stock/in', ['warehouse_code' => 'K1', 'supplier' => 'NCC', 'date' => '2026-03-01',
            'items' => [['item_id' => '1', 'item_code' => 'A4', 'item_name' => 'Giấy', 'quantity' => $qty, 'unit' => 'ram', 'price' => $price]]],
            $this->h)->assertCreated()->json('id');
    }

    private function stockOut(array $qtys): array
    {
        $id = $this->postJson('/stock/out', ['warehouse_code' => 'K1', 'recipient' => 'KH', 'purpose' => 'Nội bộ', 'date' => '2026-03-02',
            'items' => array_map(fn ($q) => ['item_id' => '1', 'item_code' => 'A4', 'item_name' => 'Giấy', 'quantity' => $q, 'unit' => 'ram'], $qtys)],
            $this->h)->assertCreated()->json('id');

        return array_column(Legacy::json(DB::table('stock_out_records')->find($id)->items), 'cost');
    }

    public function test_fifo_consumes_earlier_layers(): void
    {
        $this->stockIn(10, 100);
        $this->stockIn(10, 150);
        $this->assertEquals([100.0], $this->stockOut([5]));          // 5 of layer 1
        $this->assertEquals([125.0], $this->stockOut([10]));         // 5@100 + 5@150
        $this->assertEquals([150.0], $this->stockOut([5]));          // rest of layer 2
    }

    public function test_fifo_counts_earlier_lines_of_same_voucher_and_ignores_cancelled(): void
    {
        $this->stockIn(4, 100);
        $this->stockIn(10, 200);
        $this->assertEquals([100.0, 200.0], $this->stockOut([4, 3]));
        $id = DB::table('stock_out_records')->value('id');
        $this->deleteJson("/stock/out/$id", [], $this->h + ['X-Passkey' => '246810'])->assertOk();
        // the cancelled voucher no longer consumes layer 1
        $this->assertEquals([100.0], $this->stockOut([4]));
    }

    public function test_fifo_falls_back_to_list_price_beyond_vouchers(): void
    {
        $this->stockIn(2, 100);
        DB::table('items')->where('id', 1)->update(['quantity' => 10]); // stock added outside vouchers
        $this->assertEquals([(2 * 100 + 2 * 999) / 4], $this->stockOut([4]));
    }

    public function test_fifo_cancelling_an_earlier_issue_frees_only_its_own_layers(): void
    {
        $this->stockIn(10, 100);
        $this->stockIn(10, 150);
        $this->assertEquals([100.0], $this->stockOut([10]));         // A takes layer 1
        $first = DB::table('stock_out_records')->orderBy('created_at')->value('id');
        $this->assertEquals([150.0], $this->stockOut([10]));         // B takes layer 2
        $this->deleteJson("/stock/out/$first", [], $this->h + ['X-Passkey' => '246810'])->assertOk();
        // layer 1 is back; B still holds layer 2
        $this->assertEquals([100.0], $this->stockOut([10]));
    }

    public function test_fifo_list_priced_units_do_not_consume_later_receipts(): void
    {
        DB::table('items')->where('id', 1)->update(['quantity' => 10]); // stock added outside vouchers
        $this->assertEquals([999.0], $this->stockOut([10]));         // no layer yet: list price
        $this->stockIn(10, 100);
        $this->assertEquals([100.0], $this->stockOut([5]));
    }

    public function test_fifo_replays_stock_outs_saved_without_an_allocation(): void
    {
        DB::table('items')->where('id', 1)->update(['quantity' => 10]);
        $this->stockOut([10]);
        // a voucher written before allocations were stored
        $legacy = DB::table('stock_out_records')->first();
        $items = array_map(function ($i) {
            unset($i['fifo']);

            return $i;
        }, Legacy::json($legacy->items));
        DB::table('stock_out_records')->where('id', $legacy->id)->update(['items' => Legacy::toJson($items)]);

        $this->stockIn(10, 100);
        $this->assertEquals([100.0], $this->stockOut([5]));
    }

    public function test_items_include_quantity(): void
    {
        $this->stockIn(7, 100);
        $this->getJson('/items', $this->h)->assertOk()->assertJsonPath('0.quantity', 7);
    }

    public function test_bot_chat_is_isolated_per_user(): void
    {
        $this->postJson('/chat/messages', ['id' => 'm1', 'conversation_id' => 'bot_u1', 'sender' => 'user', 'text' => 'hi'], $this->h)->assertCreated();
        $other = ['Authorization' => 'Bearer '.Jwt::encode(['sub' => 'u2'])];
        $this->getJson('/chat/messages/bot_u1', $other)->assertForbidden();
        $this->deleteJson('/chat/messages/bot_u1', [], $other)->assertForbidden();
        $this->putJson('/chat/messages/m1/reactions', ['reactions' => ['x']], $other)->assertForbidden();
        $this->getJson('/chat/messages/bot_u1', $this->h)->assertOk()->assertJsonCount(1);
    }

    public function test_inventory_uses_each_items_min_stock(): void
    {
        $now = Legacy::now();
        DB::table('warehouses')->insert([
            'id' => 2, 'name' => 'Kho Phụ', 'code' => 'K2', 'managers' => '[]', 'is_active' => 0,
            'created_at' => $now, 'updated_at' => $now,
        ]);
        // warehouse_id = 2 intentionally differs from item_id = 1
        $this->postJson('/stock/in', [
            'warehouse_code' => 'K2', 'supplier' => 'NCC', 'date' => '2026-03-01',
            'items' => [['item_id' => '1', 'item_code' => 'A4', 'item_name' => 'Giấy', 'quantity' => 3, 'unit' => 'ram', 'price' => 100]],
        ], $this->h)->assertCreated();

        $this->getJson('/warehouses/2/inventory', $this->h)->assertOk()
            ->assertJsonPath('warehouse_id', 2)
            ->assertJsonPath('warehouse_code', 'K2')
            ->assertJsonPath('items.0.item_id', '1')
            ->assertJsonPath('items.0.min_stock', 5)
            ->assertJsonPath('items.0.status', 'low_stock')
            ->assertJsonPath('items.0.missing', 2);
    }

    public function test_inventory_ignores_cancelled_vouchers(): void
    {
        $keep = $this->stockIn(3, 100);
        $drop = $this->stockIn(5, 100);
        $this->deleteJson("/stock/in/$drop", [], $this->h + ['X-Passkey' => '246810'])->assertOk();
        $this->getJson('/warehouses/1/inventory', $this->h)->assertOk()->assertJsonPath('items.0.total_in', 3);
        $this->assertNotSame($keep, $drop);
    }

    public function test_passkey_locks_after_repeated_failures(): void
    {
        $first = $this->stockIn(5, 100);
        $second = $this->stockIn(5, 100);
        $wrong = $this->h + ['X-Passkey' => '000000'];
        $right = $this->h + ['X-Passkey' => '246810'];
        // a correct passkey resets the count
        for ($i = 0; $i < 4; $i++) {
            $this->deleteJson("/stock/in/$first", [], $wrong)->assertForbidden();
        }
        $this->deleteJson("/stock/in/$first", [], $right)->assertOk();
        for ($i = 0; $i < 5; $i++) {
            $this->deleteJson("/stock/in/$second", [], $wrong)->assertForbidden();
        }
        // after 5 failures in a row even the correct passkey has to wait
        $this->deleteJson("/stock/in/$second", [], $right)->assertStatus(429)->assertHeader('Retry-After');
        $this->assertSame('completed', DB::table('stock_in_records')->where('id', $second)->value('status'));
    }

    public function test_change_password(): void
    {
        $body = ['email' => 'admin@example.com', 'old_password' => 'admin123', 'new_password' => 'newpass1'];
        $this->postJson('/auth/change-password', $body)->assertUnauthorized();
        $this->postJson('/auth/change-password', ['old_password' => 'bad'] + $body, $this->h)->assertUnauthorized();
        $this->postJson('/auth/change-password', ['email' => 'other@example.com'] + $body, $this->h)->assertStatus(400);
        $this->postJson('/auth/change-password', $body, $this->h)->assertOk();
        $this->postJson('/auth/login', ['username_or_email' => 'admin', 'password' => 'newpass1'])->assertOk();
    }

    public function test_logout_allows_anonymous_and_revokes_authenticated_token(): void
    {
        $this->postJson('/auth/logout')->assertOk()->assertExactJson(['message' => 'Logged out']);
        $this->postJson('/auth/logout', [], $this->h)->assertOk()->assertExactJson(['message' => 'Logged out']);
        $this->getJson('/auth/me', $this->h)->assertUnauthorized();
    }

    public function test_register_can_be_retried_after_mail_failure(): void
    {
        // SMTP is not configured in tests: sending fails -> 500, but nothing is left behind
        $body = ['username' => 'newbie', 'email' => 'new@example.com', 'display_name' => 'N', 'password' => 'secret1'];
        $this->postJson('/auth/register/request-otp', $body)->assertStatus(500)->assertExactJson(['detail' => 'Failed to send OTP email']);
        $this->assertFalse(DB::table('users')->where('email', 'new@example.com')->exists());
        $this->assertSame(0, DB::table('email_otps')->count());
        $this->postJson('/auth/register/request-otp', $body)->assertStatus(500);
        // an unverified leftover from the old backend no longer blocks the email
        DB::table('users')->insert(['id' => 'old', 'username' => 'stale', 'email' => 'new@example.com', 'password_hash' => 'x', 'is_verified' => 0]);
        $this->postJson('/auth/register/request-otp', $body)->assertStatus(500);
        $pending = DB::table('users')->find('old');
        $this->assertSame('newbie', $pending->username);   // the retry's details replace the stale attempt
        $this->assertSame(0, (int) $pending->is_verified);
        $this->assertSame(1, DB::table('users')->where('email', 'new@example.com')->count());
    }

    public function test_cancel_stock_in_after_fifo_consumption_returns_409_even_with_unsorted_multi_line_voucher(): void
    {
        // Single-line receipt consumed by stock-out cannot be cancelled
        $singleIn = $this->stockIn(10, 100);
        $this->stockOut([4]);
        $this->deleteJson("/stock/in/{$singleIn}", [], $this->h + ['X-Passkey' => '246810'])
            ->assertStatus(409);
        $this->assertSame('completed', DB::table('stock_in_records')->where('id', $singleIn)->value('status'));
        $this->assertSame(6, (int) DB::table('items')->where('id', 1)->value('quantity'));

        // Multi-line voucher whose raw JSON order ('2' before '10') differs from lexicographic sort ('10' < '2')
        $now = Legacy::now();
        DB::table('items')->insert([
            ['id' => 2, 'name' => 'Bút', 'sku' => 'PEN', 'unit' => 'cây', 'price' => 5000.0, 'category' => 'VPP', 'min_stock' => 2, 'quantity' => 5, 'created_at' => $now, 'updated_at' => $now],
            ['id' => 10, 'name' => 'Sổ', 'sku' => 'NB10', 'unit' => 'quyển', 'price' => 20000.0, 'category' => 'VPP', 'min_stock' => 2, 'quantity' => 5, 'created_at' => $now, 'updated_at' => $now],
        ]);
        $multiId = 'K1_PN_0326_0500';
        DB::table('stock_in_records')->insert([
            'id' => $multiId,
            'warehouse_code' => 'K1',
            'supplier' => 'NCC',
            'date' => '2026-03-01',
            'note' => '',
            'tax_rate' => 0.0,
            'payment_method' => 'tiền_mặt',
            'payment_bank_account' => '',
            'payment_bank_name' => '',
            'items' => Legacy::toJson([
                ['item_id' => '2', 'item_code' => 'PEN', 'item_name' => 'Bút', 'quantity' => 5, 'unit' => 'cây', 'price' => 3000, 'cost' => 0],
                ['item_id' => '10', 'item_code' => 'NB10', 'item_name' => 'Sổ', 'quantity' => 5, 'unit' => 'quyển', 'price' => 15000, 'cost' => 0],
            ]),
            'total_quantity' => 10,
            'total_amount' => 90000.0,
            'status' => 'completed',
            'created_at' => '2026-03-01 01:00:00.000000',
        ]);

        // Consume 1 unit of item 2 from raw index #0 (K1_PN_0326_0500#0)
        $this->postJson('/stock/out', [
            'warehouse_code' => 'K1', 'recipient' => 'KH', 'purpose' => 'Bán hàng', 'date' => '2026-03-03',
            'items' => [['item_id' => '2', 'item_code' => 'PEN', 'item_name' => 'Bút', 'quantity' => 1, 'unit' => 'cây']],
        ], $this->h)->assertCreated();

        $this->deleteJson("/stock/in/{$multiId}", [], $this->h + ['X-Passkey' => '246810'])
            ->assertStatus(409);
        $this->assertSame('completed', DB::table('stock_in_records')->where('id', $multiId)->value('status'));
    }

    public function test_double_cancel_is_idempotent_and_does_not_double_adjust_stock(): void
    {
        $inId = $this->stockIn(10, 100);
        $this->deleteJson("/stock/in/{$inId}", [], $this->h + ['X-Passkey' => '246810'])->assertOk();
        $this->assertSame(0, (int) DB::table('items')->where('id', 1)->value('quantity'));
        $txCountAfterFirst = DB::table('stock_transactions')->where('voucher_id', $inId)->count();

        // Second cancel must be a no-op
        $this->deleteJson("/stock/in/{$inId}", [], $this->h + ['X-Passkey' => '246810'])->assertOk();
        $this->assertSame(0, (int) DB::table('items')->where('id', 1)->value('quantity'));
        $this->assertSame($txCountAfterFirst, DB::table('stock_transactions')->where('voucher_id', $inId)->count());

        // Same idempotency for stock-out cancel
        $this->stockIn(10, 100);
        $outId = (string) $this->postJson('/stock/out', [
            'warehouse_code' => 'K1', 'recipient' => 'KH', 'purpose' => 'Nội bộ', 'date' => '2026-03-02',
            'items' => [['item_id' => '1', 'item_code' => 'A4', 'item_name' => 'Giấy', 'quantity' => 4, 'unit' => 'ram']],
        ], $this->h)->assertCreated()->json('id');

        $this->deleteJson("/stock/out/{$outId}", [], $this->h + ['X-Passkey' => '246810'])->assertOk();
        $this->assertSame(10, (int) DB::table('items')->where('id', 1)->value('quantity'));
        $outTxAfterFirst = DB::table('stock_transactions')->where('voucher_id', $outId)->count();

        $this->deleteJson("/stock/out/{$outId}", [], $this->h + ['X-Passkey' => '246810'])->assertOk();
        $this->assertSame(10, (int) DB::table('items')->where('id', 1)->value('quantity'));
        $this->assertSame($outTxAfterFirst, DB::table('stock_transactions')->where('voucher_id', $outId)->count());
    }

    public function test_duplicate_item_lines_in_stock_out_cannot_drive_negative_stock(): void
    {
        $this->stockIn(5, 100);
        $this->postJson('/stock/out', [
            'warehouse_code' => 'K1', 'recipient' => 'KH', 'purpose' => 'Nội bộ', 'date' => '2026-03-02',
            'items' => [
                ['item_id' => '1', 'item_code' => 'A4', 'item_name' => 'Giấy', 'quantity' => 3, 'unit' => 'ram'],
                ['item_id' => '1', 'item_code' => 'A4', 'item_name' => 'Giấy', 'quantity' => 3, 'unit' => 'ram'],
            ],
        ], $this->h)->assertStatus(400);

        $this->assertSame(5, (int) DB::table('items')->where('id', 1)->value('quantity'));
        $this->assertSame(0, DB::table('stock_out_records')->count());
    }

    public function test_negative_and_zero_quantities_return_422(): void
    {
        foreach ([-5, 0] as $badQty) {
            $this->postJson('/stock/in', [
                'warehouse_code' => 'K1', 'supplier' => 'NCC', 'date' => '2026-03-01',
                'items' => [['item_id' => '1', 'item_code' => 'A4', 'item_name' => 'Giấy', 'quantity' => $badQty, 'unit' => 'ram', 'price' => 100]],
            ], $this->h)->assertStatus(422);

            $this->postJson('/stock/out', [
                'warehouse_code' => 'K1', 'recipient' => 'KH', 'purpose' => 'Nội bộ', 'date' => '2026-03-02',
                'items' => [['item_id' => '1', 'item_code' => 'A4', 'item_name' => 'Giấy', 'quantity' => $badQty, 'unit' => 'ram']],
            ], $this->h)->assertStatus(422);

            $this->postJson('/stock/transactions', [
                'type' => 'in', 'item_id' => 1, 'quantity' => $badQty,
            ], $this->h)->assertStatus(422);
        }
    }

    public function test_opening_stock_out_and_receipt_in_k1_does_not_leak_availability_to_k2(): void
    {
        $now = Legacy::now();
        DB::table('warehouses')->insert([
            'id' => 2, 'name' => 'Kho 2', 'code' => 'K2', 'managers' => '[]', 'is_active' => 0,
            'created_at' => $now, 'updated_at' => $now,
        ]);

        // Unallocated opening stock = 10, consumed from K1, then 10 received into K1
        DB::table('items')->where('id', 1)->update(['quantity' => 10]);
        $this->stockOut([10]);
        $this->stockIn(10, 120);

        $this->assertSame(10, InventoryService::availableStockInWarehouse(1, 'K1'));
        $this->assertSame(0, InventoryService::availableStockInWarehouse(1, 'K2'));

        // K2 must not be able to issue stock belonging to K1
        $this->postJson('/stock/out', [
            'warehouse_code' => 'K2', 'recipient' => 'KH', 'purpose' => 'Nội bộ', 'date' => '2026-03-03',
            'items' => [['item_id' => '1', 'item_code' => 'A4', 'item_name' => 'Giấy', 'quantity' => 1, 'unit' => 'ram']],
        ], $this->h)->assertStatus(400);
        $this->assertSame(10, (int) DB::table('items')->where('id', 1)->value('quantity'));
    }

    public function test_validate_sell_price_handles_zero_database_price_without_division_by_zero(): void
    {
        $item = (object) ['name' => 'Hàng mẫu', 'price' => 0.0];

        [$price, $note] = InventoryService::validateSellPrice($item, 25000.0);
        $this->assertSame(25000.0, $price);
        $this->assertNotNull($note);
        $this->assertStringContainsString('[AUDIT]', $note);

        [$fallbackPrice, $fallbackNote] = InventoryService::validateSellPrice($item, null);
        $this->assertSame(0.0, $fallbackPrice);
        $this->assertNotNull($fallbackNote);
        $this->assertStringContainsString('[SECURITY]', $fallbackNote);
    }

    public function test_next_id_handles_sequences_past_9999(): void
    {
        $now = Legacy::now();
        DB::table('stock_in_records')->insert([
            [
                'id' => 'K1_PN_0326_0010', 'warehouse_code' => 'K1', 'supplier' => 'NCC', 'date' => '2026-03-01',
                'note' => '', 'tax_rate' => 0.0, 'payment_method' => 'tiền_mặt', 'payment_bank_account' => '',
                'payment_bank_name' => '', 'items' => '[]', 'total_quantity' => 0, 'total_amount' => 0.0,
                'status' => 'completed', 'created_at' => $now,
            ],
            [
                'id' => 'K1_PN_0326_9999', 'warehouse_code' => 'K1', 'supplier' => 'NCC', 'date' => '2026-03-01',
                'note' => '', 'tax_rate' => 0.0, 'payment_method' => 'tiền_mặt', 'payment_bank_account' => '',
                'payment_bank_name' => '', 'items' => '[]', 'total_quantity' => 0, 'total_amount' => 0.0,
                'status' => 'completed', 'created_at' => $now,
            ],
        ]);

        $next = InventoryService::nextId('stock_in_records', 'PN', 'K1', '2026-03-15');
        $this->assertSame('K1_PN_0326_10000', $next);

        DB::table('stock_in_records')->insert([
            'id' => 'K1_PN_0326_10000', 'warehouse_code' => 'K1', 'supplier' => 'NCC', 'date' => '2026-03-15',
            'note' => '', 'tax_rate' => 0.0, 'payment_method' => 'tiền_mặt', 'payment_bank_account' => '',
            'payment_bank_name' => '', 'items' => '[]', 'total_quantity' => 0, 'total_amount' => 0.0,
            'status' => 'completed', 'created_at' => $now,
        ]);

        $after10000 = InventoryService::nextId('stock_in_records', 'PN', 'K1', '2026-03-15');
        $this->assertSame('K1_PN_0326_10001', $after10000);
    }

    public function test_item_expiry_date_stores_utc_format_and_serializes_as_ymd(): void
    {
        $res = $this->postJson('/items', [
            'name' => 'Sữa hộp', 'sku' => 'MILK-01', 'unit' => 'hộp',
            'price' => 15000, 'category' => 'Thực phẩm', 'expiry_date' => '2027-06-30',
        ], $this->h)->assertOk();
        $res->assertJsonPath('expiry_date', '2027-06-30');
        $id = (int) $res->json('id');
        $this->assertSame('2027-06-30 00:00:00.000000', DB::table('items')->where('id', $id)->value('expiry_date'));

        // Timezone-aware ISO input is normalized to UTC in SQLite and YYYY-MM-DD in JSON
        $res2 = $this->putJson("/items/{$id}", [
            'expiry_date' => '2027-07-01T02:00:00+07:00',
        ], $this->h)->assertOk();
        $this->assertSame('2027-06-30 19:00:00.000000', DB::table('items')->where('id', $id)->value('expiry_date'));
        $res2->assertJsonPath('expiry_date', '2027-06-30');

        $this->putJson("/items/{$id}", ['expiry_date' => 'invalid-date'], $this->h)->assertStatus(400);
    }

    public function test_excel_export_neutralizes_formula_cells_as_text(): void
    {
        $res = $this->postJson('/export/excel', [
            'voucher_type' => 'PN',
            'voucher_no' => 'K1_PN_0326_0001',
            'voucher_date' => '2026-03-01',
            'partner_name' => '=1+1',
            'warehouse_code' => 'K1',
            'prepared_by' => '@evil',
            'items' => [[
                'sku' => '+CMD',
                'name' => '=SUM(A1:A2)',
                'unit' => '-kg',
                'qty_doc' => 2,
                'qty_actual' => 2,
                'unit_price' => 1000,
            ]],
        ], $this->h)->assertOk();

        $bytes = (string) $res->getContent();
        $this->assertStringStartsWith("PK\x03\x04", $bytes);

        $tmp = tempnam(sys_get_temp_dir(), 'kh_xlsx_');
        $this->assertIsString($tmp);
        file_put_contents($tmp, $bytes);
        try {
            $book = IOFactory::load($tmp);
            $ws = $book->getActiveSheet();

            $this->assertSame(DataType::TYPE_STRING, $ws->getCell('C9')->getDataType());
            $this->assertSame("'=1+1", $ws->getCell('C9')->getValue());

            $this->assertSame(DataType::TYPE_STRING, $ws->getCell('B16')->getDataType());
            $this->assertSame("'=SUM(A1:A2)", $ws->getCell('B16')->getValue());

            $this->assertSame(DataType::TYPE_STRING, $ws->getCell('D16')->getDataType());
            $this->assertSame("'+CMD", $ws->getCell('D16')->getValue());

            $this->assertSame(DataType::TYPE_STRING, $ws->getCell('E16')->getDataType());
            $this->assertSame("'-kg", $ws->getCell('E16')->getValue());

            $this->assertSame(DataType::TYPE_STRING, $ws->getCell('B43')->getDataType());
            $this->assertSame("'@evil", $ws->getCell('B43')->getValue());
        } finally {
            @unlink($tmp);
        }
    }

    public function test_number_to_words_vi_handles_zero_hundreds_and_bounds(): void
    {
        $this->assertSame('Một nghìn không trăm lẻ năm đồng', NumberToWordsVi::amount(1005));
        $this->assertSame('Một nghìn đồng chẵn', NumberToWordsVi::amount(1000));
        $this->assertSame('Không đồng', NumberToWordsVi::amount(0));
        $this->assertSame('Một triệu không trăm lẻ năm đồng', NumberToWordsVi::amount(1000005));

        $this->expectException(\InvalidArgumentException::class);
        NumberToWordsVi::amount(NAN);
    }

    public function test_warehouse_and_supplier_reject_blank_or_null_identifiers_and_cascade_trimmed_values(): void
    {
        $pk = $this->h + ['X-Passkey' => '246810'];

        $this->postJson('/warehouses', ['name' => '   ', 'code' => 'K9'], $this->h)->assertStatus(400);
        $this->postJson('/warehouses', ['name' => 'Kho 9', 'code' => '   '], $this->h)->assertStatus(400);
        $this->putJson('/warehouses/1', ['name' => null], $pk)->assertStatus(400);
        $this->putJson('/warehouses/1', ['code' => null], $pk)->assertStatus(400);
        $this->putJson('/warehouses/1', ['code' => '   '], $pk)->assertStatus(400);

        $this->postJson('/suppliers', ['name' => '   '], $this->h)->assertStatus(400);
        $supId = (int) $this->postJson('/suppliers', ['name' => '  NCC A  '], $this->h)
            ->assertOk()
            ->assertJsonPath('name', 'NCC A')
            ->json('id');
        $this->putJson("/suppliers/{$supId}", ['name' => null], $this->h)->assertStatus(400);
        $this->putJson("/suppliers/{$supId}", ['name' => '  '], $this->h)->assertStatus(400);

        $this->stockIn(3, 100);
        $this->putJson('/warehouses/1', ['code' => '  K1-TRIM  ', 'name' => '  Kho Mot  '], $pk)
            ->assertOk()
            ->assertJsonPath('code', 'K1-TRIM')
            ->assertJsonPath('name', 'Kho Mot');

        $this->assertSame('K1-TRIM', DB::table('warehouses')->where('id', 1)->value('code'));
        $this->assertSame('K1-TRIM', DB::table('stock_in_records')->value('warehouse_code'));
        $this->assertSame('K1-TRIM', DB::table('stock_transactions')->value('warehouse_code'));
    }

    public function test_non_sale_stock_out_omits_price_override_notes_and_enforces_batch_item_limit(): void
    {
        $now = Legacy::now();
        DB::table('items')->insert([
            ['id' => 2, 'name' => 'Bút', 'sku' => 'BB', 'unit' => 'cây', 'price' => 5000.0, 'category' => 'VPP', 'min_stock' => 5, 'quantity' => 5, 'created_at' => $now, 'updated_at' => $now],
            ['id' => 3, 'name' => 'Chuột', 'sku' => 'MS', 'unit' => 'cái', 'price' => 150000.0, 'category' => 'TB', 'min_stock' => 5, 'quantity' => 5, 'created_at' => $now, 'updated_at' => $now],
        ]);
        $this->stockIn(5, 100);

        $nonSale = $this->postJson('/stock/out', [
            'warehouse_code' => 'K1',
            'recipient' => 'Kho 2',
            'purpose' => 'Chuyển kho',
            'date' => '2026-03-02',
            'items' => [
                ['item_id' => '1', 'item_code' => 'A4', 'item_name' => 'Giấy', 'quantity' => 1, 'unit' => 'ram'],
                ['item_id' => '2', 'item_code' => 'BB', 'item_name' => 'Bút', 'quantity' => 1, 'unit' => 'cây'],
                ['item_id' => '3', 'item_code' => 'MS', 'item_name' => 'Chuột', 'quantity' => 1, 'unit' => 'cái'],
            ],
        ], $this->h)->assertCreated();
        $this->assertSame('', (string) $nonSale->json('note'));

        $saleVariant = $this->postJson('/stock/out', [
            'warehouse_code' => 'K1',
            'recipient' => 'Khách A',
            'purpose' => '  BÁN   HÀNG  ',
            'date' => '2026-03-03',
            'items' => [
                ['item_id' => '1', 'item_code' => 'A4', 'item_name' => 'Giấy', 'quantity' => 1, 'unit' => 'ram', 'sell_price' => 100],
            ],
        ], $this->h)->assertCreated();
        $this->assertSame('Bán hàng', $saleVariant->json('purpose'));
        $this->assertStringContainsString('[SECURITY ALERT]', (string) $saleVariant->json('note'));

        $tooManyIn = array_fill(0, 201, ['item_id' => '1', 'item_code' => 'A4', 'item_name' => 'Giấy', 'quantity' => 1, 'unit' => 'ram', 'price' => 10]);
        $this->postJson('/stock/in', ['warehouse_code' => 'K1', 'supplier' => 'NCC', 'date' => '2026-03-04', 'items' => $tooManyIn], $this->h)
            ->assertStatus(422)
            ->assertJsonPath('detail.0.type', 'too_long');

        $tooManyOut = array_fill(0, 201, ['item_id' => '1', 'item_code' => 'A4', 'item_name' => 'Giấy', 'quantity' => 1, 'unit' => 'ram']);
        $this->postJson('/stock/out', ['warehouse_code' => 'K1', 'recipient' => 'KH', 'purpose' => 'Nội bộ', 'date' => '2026-03-04', 'items' => $tooManyOut], $this->h)
            ->assertStatus(422)
            ->assertJsonPath('detail.0.type', 'too_long');
    }

    public function test_warehouse_inventory_includes_manual_transactions_and_preserves_zero_min_stock(): void
    {
        // Keep seeded item 1 above its min_stock so low-stock checks strictly isolate the new min_stock=0 item
        DB::table('items')->where('id', 1)->update(['quantity' => 50]);

        $itemId = (int) $this->postJson('/items', [
            'name' => 'Hàng không đặt mức tối thiểu',
            'sku' => 'ZERO-MIN',
            'unit' => 'cái',
            'price' => 50000,
            'category' => 'Khác',
            'min_stock' => 0,
        ], $this->h)->assertOk()->assertJsonPath('min_stock', 0)->json('id');

        $this->getJson('/items?low_stock=true', $this->h)->assertOk()->assertExactJson([]);
        $this->getJson('/items/alerts', $this->h)->assertOk()->assertExactJson([]);
        $this->getJson('/reports/low-stock-items', $this->h)->assertOk()->assertExactJson([]);
        $this->getJson('/dashboard/stats', $this->h)->assertOk()->assertJsonPath('low_stock_count', 0);

        $this->postJson('/stock/transactions', [
            'type' => 'in',
            'item_id' => $itemId,
            'quantity' => 4,
            'warehouse_code' => 'K1',
            'note' => 'Manual adjustment',
        ], $this->h)->assertOk();

        $inv = $this->getJson('/warehouses/1/inventory', $this->h)->assertOk();
        $inv->assertJsonPath("available_by_item.{$itemId}", 4);
        $row = collect($inv->json('items'))->firstWhere('item_id', (string) $itemId);
        $this->assertNotNull($row);
        $this->assertSame(4, $row['total_in']);
        $this->assertSame(4, $row['current_stock']);
        $this->assertSame(4, $row['available_stock']);
        $this->assertSame(0, $row['min_stock']);
        $this->assertSame('normal', $row['status']);
    }

    public function test_company_logo_over_10mb_returns_413_and_export_over_18_items_returns_400(): void
    {
        $tmp = tempnam(sys_get_temp_dir(), 'kh_big_logo_');
        $this->assertIsString($tmp);
        try {
            $fh = fopen($tmp, 'wb');
            $this->assertNotFalse($fh);
            ftruncate($fh, 10 * 1024 * 1024 + 16);
            fclose($fh);
            $bigFile = new UploadedFile($tmp, 'big.png', 'image/png', null, true);
            $this->post('/company/upload-logo', ['file' => $bigFile], $this->h)->assertStatus(413);
        } finally {
            @unlink($tmp);
        }

        $items19 = [];
        for ($i = 1; $i <= 19; $i++) {
            $items19[] = [
                'sku' => "SKU-$i",
                'name' => "Item $i",
                'unit' => 'cái',
                'qty_doc' => 1,
                'qty_actual' => 1,
                'unit_price' => 1000,
            ];
        }
        $payload = [
            'voucher_type' => 'PN',
            'voucher_no' => 'K1_PN_0326_0099',
            'voucher_date' => '2026-03-01',
            'partner_name' => 'NCC A',
            'warehouse_code' => 'K1',
            'items' => $items19,
        ];
        $expected = ['detail' => 'Template chỉ hỗ trợ tối đa 18 dòng hàng hóa'];
        $this->postJson('/export/excel', $payload, $this->h)->assertStatus(400)->assertExactJson($expected);
        $this->postJson('/export/pdf', $payload, $this->h)->assertStatus(400)->assertExactJson($expected);
    }

    public function test_manual_warehouse_stock_in_consumed_by_voucher_stock_out_cannot_steal_other_warehouse_stock(): void
    {
        $wh2 = $this->postJson('/warehouses', ['name' => 'Kho 2', 'code' => 'K2'], $this->h)->assertOk();
        $wh2Id = (int) $wh2->json('id');

        $itemRes = $this->postJson('/items', [
            'name' => 'Giấy in A3',
            'sku' => 'A3-ISO',
            'unit' => 'ram',
            'price' => 100000,
            'category' => 'VPP',
        ], $this->h)->assertOk();
        $itemId = (int) $itemRes->json('id');

        // K2 receives 10 via stock-in voucher; K1 receives 5 via warehouse-scoped manual stock_transaction
        $this->postJson('/stock/in', [
            'warehouse_code' => 'K2',
            'supplier' => 'NCC A',
            'date' => '2026-04-01',
            'items' => [[
                'item_id' => (string) $itemId,
                'item_code' => 'A3-ISO',
                'item_name' => 'Giấy in A3',
                'quantity' => 10,
                'unit' => 'ram',
                'price' => 80000,
            ]],
        ], $this->h)->assertStatus(201);

        $this->postJson('/stock/transactions', [
            'type' => 'in',
            'item_id' => $itemId,
            'quantity' => 5,
            'warehouse_code' => 'K1',
            'note' => 'manual opening K1',
        ], $this->h)->assertOk();

        // Duplicate lines in one K1 stock-out exceeding K1's 5 manual units must fail atomically
        $this->postJson('/stock/out', [
            'warehouse_code' => 'K1',
            'recipient' => 'Phòng A',
            'purpose' => 'Chuyển kho',
            'date' => '2026-04-02',
            'items' => [
                ['item_id' => (string) $itemId, 'item_code' => 'A3-ISO', 'item_name' => 'Giấy in A3', 'quantity' => 5, 'unit' => 'ram'],
                ['item_id' => (string) $itemId, 'item_code' => 'A3-ISO', 'item_name' => 'Giấy in A3', 'quantity' => 5, 'unit' => 'ram'],
            ],
        ], $this->h)->assertStatus(400);

        // Issuing K1's 5 manual units succeeds once
        $out1 = $this->postJson('/stock/out', [
            'warehouse_code' => 'K1',
            'recipient' => 'Phòng A',
            'purpose' => 'Chuyển kho',
            'date' => '2026-04-02',
            'items' => [[
                'item_id' => (string) $itemId,
                'item_code' => 'A3-ISO',
                'item_name' => 'Giấy in A3',
                'quantity' => 5,
                'unit' => 'ram',
            ]],
        ], $this->h)->assertStatus(201);
        $out1Id = (string) $out1->json('id');

        // A second stock-out from K1 must be rejected and cannot drain K2's 10 units
        $this->postJson('/stock/out', [
            'warehouse_code' => 'K1',
            'recipient' => 'Phòng B',
            'purpose' => 'Chuyển kho',
            'date' => '2026-04-03',
            'items' => [[
                'item_id' => (string) $itemId,
                'item_code' => 'A3-ISO',
                'item_name' => 'Giấy in A3',
                'quantity' => 5,
                'unit' => 'ram',
            ]],
        ], $this->h)->assertStatus(400);

        $invK1 = $this->getJson('/warehouses/1/inventory', $this->h)->assertOk();
        $invK1->assertJsonPath("available_by_item.{$itemId}", 0);
        $k1Row = collect($invK1->json('items'))->firstWhere('item_id', (string) $itemId);
        $this->assertNotNull($k1Row);
        $this->assertSame(0, $k1Row['current_stock']);
        $this->assertSame(0, $k1Row['available_stock']);

        $invK2 = $this->getJson("/warehouses/{$wh2Id}/inventory", $this->h)->assertOk();
        $invK2->assertJsonPath("available_by_item.{$itemId}", 10);
        $k2Row = collect($invK2->json('items'))->firstWhere('item_id', (string) $itemId);
        $this->assertNotNull($k2Row);
        $this->assertSame(10, $k2Row['current_stock']);
        $this->assertSame(10, $k2Row['available_stock']);

        // Cancelling the K1 stock-out restores K1's 5-unit availability cleanly
        $this->deleteJson("/stock/out/{$out1Id}", [], $this->h + ['X-Passkey' => '246810'])->assertOk();
        $invK1After = $this->getJson('/warehouses/1/inventory', $this->h)->assertOk();
        $invK1After->assertJsonPath("available_by_item.{$itemId}", 5);
    }
}
