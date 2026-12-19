<?php

namespace Tests\Feature;

use App\Support\Jwt;
use App\Support\Legacy;
use App\Support\Passwords;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Http\UploadedFile;
use Illuminate\Support\Facades\DB;
use Tests\TestCase;

class RbacAuthorizationTest extends TestCase
{
    use RefreshDatabase;

    private array $adminH;

    private array $managerH;

    private array $staffH;

    private array $outsiderH;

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
            [
                'id' => 'u-staff', 'username' => 'staff', 'email' => 'staff@example.com',
                'password_hash' => Passwords::hash('staff123'), 'passkey_hash' => Passwords::hash('112233'),
                'role' => 'staff', 'is_verified' => 1, 'token_version' => 1,
                'created_at' => $now, 'updated_at' => $now,
            ],
            [
                'id' => 'u-outsider', 'username' => 'outsider', 'email' => 'outsider@example.com',
                'password_hash' => Passwords::hash('out123'), 'passkey_hash' => null,
                'role' => 'staff', 'is_verified' => 1, 'token_version' => 1,
                'created_at' => $now, 'updated_at' => $now,
            ],
            [
                'id' => 'u-pending', 'username' => 'pending', 'email' => 'pending@example.com',
                'password_hash' => Passwords::hash('pending123'), 'passkey_hash' => null,
                'role' => 'staff', 'is_verified' => 0, 'token_version' => 1,
                'created_at' => $now, 'updated_at' => $now,
            ],
        ]);
        DB::table('warehouses')->insert([
            [
                'id' => 1, 'name' => 'Kho 1', 'code' => 'K1', 'managers' => '[]',
                'is_active' => 1, 'created_at' => $now, 'updated_at' => $now,
            ],
            [
                'id' => 2, 'name' => 'Kho 2', 'code' => 'K2', 'managers' => '[]',
                'is_active' => 0, 'created_at' => $now, 'updated_at' => $now,
            ],
        ]);
        DB::table('items')->insert([
            'id' => 1, 'name' => 'Giấy A4', 'sku' => 'A4-01', 'unit' => 'ram',
            'price' => 100000.0, 'category' => 'VPP', 'min_stock' => 5, 'quantity' => 20,
            'description' => '', 'created_at' => $now, 'updated_at' => $now,
        ]);
        DB::table('suppliers')->insert([
            'id' => 1, 'name' => 'NCC Gốc', 'outstanding_debt' => 0.0,
            'created_at' => $now, 'updated_at' => $now,
        ]);

        $this->adminH = ['Authorization' => 'Bearer '.Jwt::encode(['sub' => 'u-admin', 'username' => 'admin', 'tv' => 1])];
        $this->managerH = ['Authorization' => 'Bearer '.Jwt::encode(['sub' => 'u-manager', 'username' => 'manager', 'tv' => 1])];
        $this->staffH = ['Authorization' => 'Bearer '.Jwt::encode(['sub' => 'u-staff', 'username' => 'staff', 'tv' => 1])];
        $this->outsiderH = ['Authorization' => 'Bearer '.Jwt::encode(['sub' => 'u-outsider', 'username' => 'outsider', 'tv' => 1])];
    }

    public function test_unauthenticated_requests_are_rejected_while_public_routes_remain_open(): void
    {
        $this->getJson('/')->assertOk();
        $this->getJson('/api/chatbot/config')->assertOk();

        foreach ([
            '/items',
            '/items/alerts',
            '/items/top-items',
            '/items/monthly-trend',
            '/items/category-distribution',
            '/suppliers',
            '/suppliers/1/transactions',
            '/warehouses',
            '/warehouses/active',
            '/warehouses/1/inventory',
            '/stock/in',
            '/stock/out',
            '/stock/transactions',
            '/dashboard/stats',
            '/search/global?q=A4',
            '/company',
            '/reports/inventory-by-category',
            '/reports/monthly-trend',
            '/reports/low-stock-items',
            '/reports/profit-analysis',
            '/uploads/rt_files/missing.txt',
            '/uploads/chat_files/missing.txt',
            '/download/rt_files/missing.txt',
            '/download/chat_files/missing.txt',
        ] as $path) {
            $this->getJson($path)->assertUnauthorized();
        }

        $this->postJson('/export/excel', [])->assertUnauthorized();
        $this->postJson('/export/pdf', [])->assertUnauthorized();
        $this->postJson('/ai/chat', ['prompt' => 'hi'])->assertUnauthorized();
        $this->postJson('/ai/chat-md', ['prompt' => 'hi'])->assertUnauthorized();
    }

    public function test_private_chat_files_enforce_owner_and_conversation_membership(): void
    {
        $botUpload = $this->post(
            '/api/chatbot/files',
            ['file' => UploadedFile::fake()->createWithContent('secret.txt', 'private-bot-note')],
            $this->staffH
        )->assertOk();
        $chatUrl = (string) $botUpload->json('url');
        $chatFilename = basename($chatUrl);

        $this->get($chatUrl, $this->staffH)->assertOk();
        $this->get("/download/chat_files/{$chatFilename}", $this->staffH)->assertOk();
        $this->get($chatUrl, $this->outsiderH)->assertForbidden();
        $this->get("/download/chat_files/{$chatFilename}", $this->outsiderH)->assertForbidden();
        $this->get($chatUrl, $this->adminH)->assertForbidden();

        $rtUpload = $this->post(
            '/rt/files',
            ['file' => UploadedFile::fake()->createWithContent('room.txt', 'shared-room-doc')],
            $this->staffH
        )->assertOk();
        $rtUrl = (string) $rtUpload->json('url');
        $rtFilename = basename($rtUrl);

        // Before sharing in a conversation, only uploader can access
        $this->get($rtUrl, $this->staffH)->assertOk();
        $this->get($rtUrl, $this->managerH)->assertForbidden();
        $this->get($rtUrl, $this->outsiderH)->assertForbidden();

        // Share in a room where manager is a member (stored via Legacy::toJson with escaped slashes)
        $now = Legacy::now();
        DB::table('rt_conversations')->insert([
            'id' => 'conv-1', 'type' => 'direct', 'title' => null, 'created_at' => $now, 'updated_at' => $now,
        ]);
        DB::table('rt_conversation_members')->insert([
            ['conversation_id' => 'conv-1', 'user_id' => 'u-staff', 'role' => 'member', 'joined_at' => $now, 'is_accepted' => 1],
            ['conversation_id' => 'conv-1', 'user_id' => 'u-manager', 'role' => 'member', 'joined_at' => $now, 'is_accepted' => 1],
        ]);
        DB::table('rt_messages')->insert([
            'id' => 'msg-1', 'conversation_id' => 'conv-1', 'sender_id' => 'u-staff',
            'client_message_id' => 'c-1', 'content' => 'attachment', 'content_type' => 'file',
            'attachments_json' => Legacy::toJson([['url' => $rtUrl, 'name' => 'room.txt']]),
            'created_at' => $now,
        ]);

        // Room member can read and download; outsider remains forbidden
        $this->get($rtUrl, $this->managerH)->assertOk();
        $this->get("/download/rt_files/{$rtFilename}", $this->managerH)->assertOk();
        $this->get($rtUrl, $this->outsiderH)->assertForbidden();
        $this->get("/download/rt_files/{$rtFilename}", $this->outsiderH)->assertForbidden();

        @unlink(config('khohang.uploads_dir').'/chat_files/'.$chatFilename);
        @unlink(config('khohang.uploads_dir').'/rt_files/'.$rtFilename);
    }

    public function test_staff_manager_and_admin_role_matrix(): void
    {
        // Staff: reads + stock in/out allowed
        $this->getJson('/items', $this->staffH)->assertOk();
        $this->getJson('/reports/profit-analysis', $this->staffH)->assertOk();
        $inId = (string) $this->postJson('/stock/in', [
            'warehouse_code' => 'K1', 'supplier' => 'NCC Gốc', 'date' => '2026-03-01',
            'items' => [['item_id' => '1', 'item_code' => 'A4-01', 'item_name' => 'Giấy A4', 'quantity' => 5, 'unit' => 'ram', 'price' => 80000]],
        ], $this->staffH)->assertCreated()->json('id');

        $this->postJson('/stock/out', [
            'warehouse_code' => 'K1', 'recipient' => 'KH', 'purpose' => 'Nội bộ', 'date' => '2026-03-02',
            'items' => [['item_id' => '1', 'item_code' => 'A4-01', 'item_name' => 'Giấy A4', 'quantity' => 2, 'unit' => 'ram']],
        ], $this->staffH)->assertCreated();

        // Staff: forbidden on manager and admin operations
        $this->postJson('/items', ['name' => 'X', 'sku' => 'X1', 'unit' => 'cái', 'price' => 10, 'category' => 'VPP'], $this->staffH)->assertForbidden();
        $this->putJson('/items/1', ['name' => 'Changed'], $this->staffH)->assertForbidden();
        $this->deleteJson('/items/1', [], $this->staffH + ['X-Passkey' => '112233'])->assertForbidden();
        $this->postJson('/suppliers', ['name' => 'NCC Mới'], $this->staffH)->assertForbidden();
        $this->deleteJson("/stock/in/{$inId}", [], $this->staffH + ['X-Passkey' => '112233'])->assertForbidden();
        $this->postJson('/stock/transactions', ['type' => 'in', 'item_id' => 1, 'quantity' => 1], $this->staffH)->assertForbidden();
        $this->postJson('/warehouses', ['name' => 'K3', 'code' => 'K3'], $this->staffH)->assertForbidden();
        $this->putJson('/warehouses/2/set-active', [], $this->staffH)->assertForbidden();
        $this->postJson('/company', ['name' => 'N3T'], $this->staffH)->assertForbidden();
        $this->putJson('/api/chatbot/config?bot_name=Bot', [], $this->staffH)->assertForbidden();
        $this->patchJson('/users/u-outsider/role', ['role' => 'manager'], $this->staffH + ['X-Passkey' => '112233'])->assertForbidden();

        // Manager: allowed on catalog, active warehouse, warehouse update (passkey), voucher cancel (passkey)
        $newItemId = (int) $this->postJson('/items', [
            'name' => 'Bìa hồ sơ', 'sku' => 'FILE-01', 'unit' => 'cái', 'price' => 12000, 'category' => 'VPP',
        ], $this->managerH)->assertOk()->json('id');
        $this->putJson("/items/{$newItemId}", ['name' => 'Bìa cứng'], $this->managerH)->assertOk();
        $this->putJson('/warehouses/2/set-active', [], $this->managerH)->assertOk();
        $this->putJson('/warehouses/2', ['address' => 'Q1'], $this->managerH + ['X-Passkey' => '135790'])->assertOk();
        $this->deleteJson("/items/{$newItemId}", [], $this->managerH + ['X-Passkey' => '135790'])->assertNoContent();

        // Manager: forbidden on admin-only operations (direct quantity adjustment, stock/transactions, warehouse create/delete, company, chatbot, role change)
        $this->putJson('/items/1', ['quantity' => 999], $this->managerH)->assertForbidden();
        $this->postJson('/stock/transactions', ['type' => 'in', 'item_id' => 1, 'quantity' => 1], $this->managerH)->assertForbidden();
        $this->postJson('/warehouses', ['name' => 'K3', 'code' => 'K3'], $this->managerH)->assertForbidden();
        $this->deleteJson('/warehouses/2', [], $this->managerH + ['X-Passkey' => '135790'])->assertForbidden();
        $this->postJson('/company', ['name' => 'N3T'], $this->managerH)->assertForbidden();
        $this->putJson('/api/chatbot/config?bot_name=Bot', [], $this->managerH)->assertForbidden();
        $this->patchJson('/users/u-staff/role', ['role' => 'manager'], $this->managerH + ['X-Passkey' => '135790'])->assertForbidden();

        // Admin: allowed on all admin operations
        $this->putJson('/items/1', ['quantity' => 30], $this->adminH)->assertOk()->assertJsonPath('quantity', 30);
        $this->postJson('/stock/transactions', ['type' => 'in', 'item_id' => 1, 'quantity' => 2], $this->adminH)->assertOk();
        $wh3Id = (int) $this->postJson('/warehouses', ['name' => 'K3', 'code' => 'K3'], $this->adminH)->assertOk()->json('id');
        $this->deleteJson("/warehouses/{$wh3Id}", [], $this->adminH + ['X-Passkey' => '246810'])->assertOk();
        $this->postJson('/company', ['name' => 'N3T Corp'], $this->adminH)->assertOk();
        $this->putJson('/api/chatbot/config?bot_name=N3T', [], $this->adminH)->assertOk();
    }

    public function test_role_management_guards_and_token_revocation_on_demotion(): void
    {
        // Requires X-Passkey
        $this->patchJson('/users/u-staff/role', ['role' => 'manager'], $this->adminH)
            ->assertStatus(400)
            ->assertExactJson(['detail' => 'Thiếu passkey (X-Passkey)']);

        // Invalid role & unverified user rejected
        $this->patchJson('/users/u-staff/role', ['role' => 'superadmin'], $this->adminH + ['X-Passkey' => '246810'])
            ->assertStatus(400);
        $this->patchJson('/users/u-pending/role', ['role' => 'manager'], $this->adminH + ['X-Passkey' => '246810'])
            ->assertStatus(400);

        // Last verified admin cannot demote self
        $this->patchJson('/users/u-admin/role', ['role' => 'manager'], $this->adminH + ['X-Passkey' => '246810'])
            ->assertStatus(400);

        // Promote staff -> manager
        $this->patchJson('/users/u-staff/role', ['role' => 'manager'], $this->adminH + ['X-Passkey' => '246810'])
            ->assertOk()
            ->assertJsonPath('user.role', 'manager');

        // Demote manager -> staff revokes existing manager JWT immediately via token_version++
        $this->getJson('/auth/me', $this->managerH)->assertOk();
        $this->patchJson('/users/u-manager/role', ['role' => 'staff'], $this->adminH + ['X-Passkey' => '246810'])
            ->assertOk()
            ->assertJsonPath('user.role', 'staff');
        $this->assertSame(2, (int) DB::table('users')->where('id', 'u-manager')->value('token_version'));
        $this->getJson('/auth/me', $this->managerH)->assertUnauthorized();
    }

    public function test_query_string_passkey_is_rejected_everywhere(): void
    {
        $inId = (string) $this->postJson('/stock/in', [
            'warehouse_code' => 'K1', 'supplier' => 'NCC Gốc', 'date' => '2026-03-01',
            'items' => [['item_id' => '1', 'item_code' => 'A4-01', 'item_name' => 'Giấy A4', 'quantity' => 2, 'unit' => 'ram', 'price' => 50000]],
        ], $this->managerH)->assertCreated()->json('id');

        $this->deleteJson("/stock/in/{$inId}?passkey=135790", [], $this->managerH)
            ->assertStatus(400)
            ->assertExactJson(['detail' => 'Thiếu passkey (X-Passkey)']);

        $this->deleteJson('/items/1?passkey=135790', [], $this->managerH)
            ->assertStatus(400)
            ->assertExactJson(['detail' => 'Thiếu passkey (X-Passkey)']);

        $this->deleteJson('/suppliers/1?passkey=135790', [], $this->managerH)
            ->assertStatus(400)
            ->assertExactJson(['detail' => 'Thiếu passkey (X-Passkey)']);

        $this->putJson('/warehouses/1?passkey=135790', ['address' => 'Q2'], $this->managerH)
            ->assertStatus(400)
            ->assertExactJson(['detail' => 'Thiếu passkey (X-Passkey)']);

        $this->deleteJson('/warehouses/2?passkey=246810', [], $this->adminH)
            ->assertStatus(400)
            ->assertExactJson(['detail' => 'Thiếu passkey (X-Passkey)']);

        $this->patchJson('/users/u-staff/role?passkey=246810', ['role' => 'manager'], $this->adminH)
            ->assertStatus(400)
            ->assertExactJson(['detail' => 'Thiếu passkey (X-Passkey)']);
    }
}
