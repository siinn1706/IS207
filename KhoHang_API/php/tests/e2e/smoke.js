// Requires Playwright (npm i -g playwright or NODE_PATH pointing to it) and a running stack (run.sh).
const fs = require('fs');
const { chromium } = require('playwright');
// APP_URL/CDP_URL: drive an already running window (the Tauri app's WebView2) instead of launching Chromium.
const APP = process.env.APP_URL || 'http://127.0.0.1:5173';
const API = process.env.API_URL || 'http://127.0.0.1:8000';
const WS_URL = process.env.WS_URL || 'ws://127.0.0.1:8001/ws/rt';

// Minimal valid 1x1 blue PNG for AuthenticatedMedia chat attachment test
const SAMPLE_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYPgPAAEDAQAIicLsAAAAAElFTkSuQmCC';

(async () => {
  const out = process.argv[2] || '.';
  const problems = [], checks = [];
  const b = process.env.CDP_URL ? await chromium.connectOverCDP(process.env.CDP_URL) : await chromium.launch();
  const context = process.env.CDP_URL
    ? b.contexts()[0]
    : await b.newContext({ viewport: { width: 1400, height: 900 }, acceptDownloads: true });
  const page = process.env.CDP_URL ? context.pages()[0] : await context.newPage();

  page.on('pageerror', e => problems.push(`pageerror ${page.url()}: ${e.message}`));
  let provoking = false; // console errors are expected while we provoke a failure on purpose
  page.on('console', m => {
    if (m.type() === 'error' && !provoking) problems.push(`console ${page.url()}: ${m.text().slice(0, 200)}`);
  });
  const expected = new Set(); // 4xx we provoke on purpose
  page.on('response', r => {
    const key = `${r.status()} ${r.request().method()} ${new URL(r.url()).pathname}`;
    if (r.url().includes(':8000') && r.status() >= 400 && !expected.has(key)) problems.push('http ' + key);
  });
  const check = (name, ok) => {
    checks.push(`${ok ? 'PASS' : 'FAIL'} ${name}`);
    if (!ok) problems.push('check failed: ' + name);
  };

  // Wait until the page's API calls finish: a fixed delay aborts in-flight requests on slower
  // single-threaded servers (php -S on Windows) and shows up as bogus 'Failed to fetch' errors.
  let inflight = 0;
  const isApi = r => r.url().includes(':8000');
  page.on('request', r => { if (isApi(r)) inflight++; });
  for (const ev of ['requestfinished', 'requestfailed']) page.on(ev, r => { if (isApi(r)) inflight--; });
  const settle = async () => {
    for (let quiet = 0, waited = 0; quiet < 1000 && waited < 30000; waited += 100) {
      await page.waitForTimeout(100);
      quiet = inflight > 0 ? 0 : quiet + 100;
    }
  };
  const open = async (url) => { await settle(); await page.goto(url); await settle(); };
  const readAuthToken = async () => page.evaluate(() => {
    try {
      const raw = sessionStorage.getItem('n3t-auth-storage') || localStorage.getItem('n3t-auth-storage');
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed?.state?.token) return parsed.state.token;
      }
    } catch {}
    return sessionStorage.getItem('access_token') || localStorage.getItem('access_token') || '';
  });

  // ---- 1. Admin login & route screenshots ----
  await open(APP + '/login');
  await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
  await page.reload(); await settle();
  await page.fill('input[placeholder*="username"]', 'admin');
  await page.fill('input[type="password"]', 'admin123');
  await page.keyboard.press('Enter');
  await page.waitForURL('**/dashboard', { timeout: 15000 });
  await settle();
  check('login reaches dashboard', true);

  for (const p of ['/dashboard', '/items', '/items/tracking', '/items/alerts', '/stock', '/stock/in', '/stock/out', '/suppliers', '/warehouses', '/reports']) {
    await open(APP + p);
    await page.screenshot({ path: `${out}/${p.slice(1).replace(/\//g, '_')}.png` });
  }

  // ---- 2. Items list, product image thumbnail, and future DatePicker ----
  await open(APP + '/items');
  const firstItemText = await page.locator('tbody tr').first().innerText();
  check('items list shows stock quantity', /\b2\s*\/\s*5\b/.test(firstItemText));

  const a4ThumbOk = await page.evaluate(() => {
    const img = document.querySelector('tbody img[alt="Giấy A4"]');
    return Boolean(img && img.complete && img.naturalWidth > 0);
  });
  check('seeded product WebP thumbnail renders', a4ThumbOk);

  await page.locator('button[data-shortcut="add"]').click();
  const addModal = page.locator('div.fixed', { hasText: 'Thêm hàng hoá mới' }).first();
  await addModal.waitFor({ timeout: 5000 });
  const expiryTrigger = addModal.locator('xpath=.//label[normalize-space()="Hạn sử dụng"]/..').locator('button').first();
  await expiryTrigger.click();
  // Scope inside the DatePicker dropdown so Modal header buttons are not matched
  const dateDropdown = addModal.locator('.liquid-glass-dropdown').first();
  await dateDropdown.waitFor({ timeout: 5000 });
  const nextMonthBtn = dateDropdown.locator('div.border-b button').nth(3);
  const nextEnabled = !(await nextMonthBtn.isDisabled());
  if (nextEnabled) {
    await nextMonthBtn.click();
    await nextMonthBtn.click();
    await dateDropdown.locator('div.grid.grid-cols-7.gap-1 button:not([disabled])', { hasText: /^15$/ }).first().click();
  }
  const selectedExpiryText = (await expiryTrigger.innerText()).trim();
  const futurePicked = nextEnabled && /^15\/\d{2}\/\d{4}$/.test(selectedExpiryText);
  check('DatePicker allows selecting a future expiry date', futurePicked);
  await addModal.getByRole('button', { name: 'Hủy' }).click();
  await settle();

  // ---- 3. Reports: inventory value, FIFO Profit tab values, and bar chart height > 0px ----
  await open(APP + '/reports');
  check('inventory report shows money value', (await page.locator('body').innerText()).includes('280.000₫'));

  await page.getByRole('button', { name: /Lợi nhuận \(FIFO\)/ }).click();
  await settle();
  const profitBody = await page.locator('body').innerText();
  const profitValuesOk =
    profitBody.includes('Phân tích lợi nhuận & tồn kho (FIFO)') &&
    profitBody.includes('1.260.000₫') &&
    profitBody.includes('1.080.000₫') &&
    profitBody.includes('180.000₫') &&
    profitBody.includes('240.000₫');
  check('FIFO profit tab renders revenue, COGS, profit, and valuation', profitValuesOk);
  const profitBarHeight = await page.evaluate(() => {
    const bars = Array.from(document.querySelectorAll('.bg-primary.rounded-t, .bg-warning.rounded-t, .bg-success.rounded-t'));
    return Math.max(0, ...bars.map(el => el.getBoundingClientRect().height));
  });
  check('FIFO profit bar chart height > 0px', profitBarHeight > 0);

  await page.getByRole('button', { name: /Xu hướng/ }).click();
  await settle();
  const trendBarHeight = await page.evaluate(() => {
    const bars = Array.from(document.querySelectorAll('.bg-primary.rounded-t, .bg-success.rounded-t'));
    return Math.max(0, ...bars.map(el => el.getBoundingClientRect().height));
  });
  check('monthly trend bar chart height > 0px', trendBarHeight > 0);

  // ---- 4. Browser PDF export download without console errors ----
  await open(APP + '/stock/in');
  await page.locator('tbody tr').first().getByRole('button', { name: 'Chi tiết' }).click();
  await page.getByRole('button', { name: /Xuất PDF/ }).waitFor({ timeout: 5000 });
  if (!process.env.CDP_URL) {
    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 15000 }),
      page.getByRole('button', { name: /Xuất PDF/ }).click(),
    ]);
    const suggested = download.suggestedFilename();
    const dlPath = await download.path();
    const header = dlPath ? fs.readFileSync(dlPath).subarray(0, 5).toString('ascii') : '';
    check('browser PDF export downloads valid %PDF- file', suggested.endsWith('.pdf') && header === '%PDF-');
  } else {
    const [pdfRes] = await Promise.all([
      page.waitForResponse(r => r.url().includes('/export/pdf') && r.status() === 200, { timeout: 15000 }),
      page.getByRole('button', { name: /Xuất PDF/ }).click(),
    ]);
    const buf = await pdfRes.body();
    check('PDF export returns valid %PDF- bytes', buf.subarray(0, 5).toString('ascii') === '%PDF-');
  }
  await page.getByRole('button', { name: 'Đóng' }).last().click();
  await settle();

  // ---- 5. WebSocket /ws/rt receives inventory:updated & AuthenticatedMedia chat image + lightbox + chronological order ----
  const adminToken = await readAuthToken();
  const wsResult = await page.evaluate(async ({ apiUrl, wsUrl, token, pngB64 }) => {
    const out = {
      inventoryUpdated: false,
      uploadedUrl: '',
      convId: '',
      ackImg: false,
      ackOrd1: false,
      ackOrd2: false,
    };
    const authHeaders = { Authorization: `Bearer ${token}` };

    const convRes = await fetch(`${apiUrl}/rt/conversations`, { headers: authHeaders });
    const convs = convRes.ok ? await convRes.json() : [];
    const conv = Array.isArray(convs) ? convs[0] : null;
    if (conv?.id) out.convId = conv.id;

    // Upload a real private PNG via /rt/files
    const bytes = Uint8Array.from(atob(pngB64), c => c.charCodeAt(0));
    const fd = new FormData();
    fd.append('file', new Blob([bytes], { type: 'image/png' }), 'e2e-chat.png');
    const upRes = await fetch(`${apiUrl}/rt/files`, { method: 'POST', headers: authHeaders, body: fd });
    const uploaded = upRes.ok ? await upRes.json() : null;
    if (uploaded?.url) out.uploadedUrl = uploaded.url;

    await new Promise((resolve) => {
      const ws = new WebSocket(`${wsUrl}?token=${encodeURIComponent(token)}`);
      const timer = setTimeout(() => { try { ws.close(); } catch {} resolve(); }, 10000);
      const doneIfReady = () => {
        const chatDone = !out.convId || (out.ackImg && out.ackOrd1 && out.ackOrd2);
        if (out.inventoryUpdated && chatDone) {
          clearTimeout(timer);
          try { ws.close(); } catch {}
          resolve();
        }
      };
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data);
          if (msg.type === 'inventory:updated') out.inventoryUpdated = true;
          if (msg.type === 'msg:ack' && msg.reqId === 'e2e-img-1') out.ackImg = true;
          if (msg.type === 'msg:ack' && msg.reqId === 'e2e-ord-1') out.ackOrd1 = true;
          if (msg.type === 'msg:ack' && msg.reqId === 'e2e-ord-2') out.ackOrd2 = true;
          doneIfReady();
        } catch {}
      };
      ws.onopen = async () => {
        if (out.convId && uploaded?.url) {
          ws.send(JSON.stringify({
            type: 'msg:send',
            reqId: 'e2e-img-1',
            data: {
              conversationId: out.convId,
              clientMessageId: `e2e-img-${Date.now()}`,
              content: 'Ảnh kiểm thử',
              contentType: 'image',
              attachments: [{
                file_id: uploaded.file_id,
                url: uploaded.url,
                name: 'e2e-chat.png',
                size: uploaded.size,
                mime_type: 'image/png',
              }],
            },
          }));
          await new Promise(r => setTimeout(r, 40));
          ws.send(JSON.stringify({
            type: 'msg:send',
            reqId: 'e2e-ord-1',
            data: {
              conversationId: out.convId,
              clientMessageId: `e2e-ord1-${Date.now()}`,
              content: 'Tin nhắn thứ nhất [1]',
              contentType: 'text',
            },
          }));
          await new Promise(r => setTimeout(r, 40));
          ws.send(JSON.stringify({
            type: 'msg:send',
            reqId: 'e2e-ord-2',
            data: {
              conversationId: out.convId,
              clientMessageId: `e2e-ord2-${Date.now()}`,
              content: 'Tin nhắn thứ hai [2]',
              contentType: 'text',
            },
          }));
        }
        await fetch(`${apiUrl}/stock/in`, {
          method: 'POST',
          headers: { ...authHeaders, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            warehouse_code: 'K1',
            supplier: 'NCC Ánh Dương',
            date: '2026-11-25',
            items: [{ item_id: '3', item_code: 'MS', item_name: 'Chuột', quantity: 1, unit: 'cái', price: 90000 }],
          }),
        });
      };
    });
    return out;
  }, { apiUrl: API, wsUrl: WS_URL, token: adminToken, pngB64: SAMPLE_PNG_B64 });

  check('WebSocket /ws/rt receives inventory:updated broadcast', wsResult.inventoryUpdated);

  // Reload so ChatWidget hydrates fresh from GET /rt/conversations/{id}/messages?limit=50
  await page.reload();
  await settle();

  // Open ChatWidget and inspect <AuthenticatedMedia> bubble image + lightbox + chronological message order
  await page.locator('button[title="Mở chat"]').click();
  await settle();
  await page.locator('[role="dialog"] button', { hasText: /staff@example\.com|staff/i }).first().click();
  await settle();
  const chatImg = page.locator('[role="dialog"] img[alt="e2e-chat.png"]').last();
  await chatImg.waitFor({ timeout: 10000 });
  const bubbleLoaded = await chatImg.evaluate(el => el.src.startsWith('blob:') && el.complete && el.naturalWidth > 0);
  check('AuthenticatedMedia renders chat bubble image via blob URL', bubbleLoaded);

  const msg1 = page.locator('[role="dialog"]', { hasText: 'Tin nhắn thứ nhất [1]' }).locator('text=Tin nhắn thứ nhất [1]').last();
  const msg2 = page.locator('[role="dialog"]', { hasText: 'Tin nhắn thứ hai [2]' }).locator('text=Tin nhắn thứ hai [2]').last();
  await msg1.waitFor({ timeout: 5000 });
  await msg2.waitFor({ timeout: 5000 });
  const box1 = await msg1.boundingBox();
  const box2 = await msg2.boundingBox();
  check('hydrated chat messages render in ascending chronological order', Boolean(box1 && box2 && box1.y < box2.y));

  await chatImg.click();
  const lightboxImg = page.locator('[role="dialog"] img[alt="Full size"]').first();
  await lightboxImg.waitFor({ timeout: 5000 });
  const lightboxLoaded = await lightboxImg.evaluate(el => el.src.startsWith('blob:') && el.complete && el.naturalWidth > 0);
  check('AuthenticatedMedia renders lightbox image via blob URL', lightboxLoaded);
  await page.locator('[role="dialog"] div.bg-black\\/90 button').first().click();
  await page.locator('[role="dialog"] button[title="Đóng"]').first().click().catch(() => {});
  await settle();

  // ---- 5b. 3-item non-sale stock-out voucher PDF export ----
  const transferOut = await page.evaluate(async ({ apiUrl, token }) => {
    const res = await fetch(`${apiUrl}/stock/out`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        warehouse_code: 'K1',
        recipient: 'Kho chi nhánh',
        purpose: 'Chuyển kho',
        date: '2026-11-26',
        items: [
          { item_id: '1', item_code: 'A4', item_name: 'Giấy A4', quantity: 1, unit: 'ram' },
          { item_id: '2', item_code: 'BB', item_name: 'Bút bi', quantity: 1, unit: 'cây' },
          { item_id: '3', item_code: 'MS', item_name: 'Chuột', quantity: 1, unit: 'cái' },
        ],
      }),
    });
    const body = res.ok ? await res.json() : null;
    return { status: res.status, note: body?.note ?? null };
  }, { apiUrl: API, token: adminToken });
  check('3-item non-sale stock-out creates clean voucher without audit note', transferOut.status === 201 && transferOut.note === '');

  await open(APP + '/stock/out');
  await page.locator('tbody tr', { hasText: 'Chuyển kho' }).first().getByRole('button', { name: 'Chi tiết' }).click();
  await page.getByRole('button', { name: /Xuất PDF/ }).waitFor({ timeout: 5000 });
  if (!process.env.CDP_URL) {
    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 15000 }),
      page.getByRole('button', { name: /Xuất PDF/ }).click(),
    ]);
    const suggested = download.suggestedFilename();
    const dlPath = await download.path();
    const header = dlPath ? fs.readFileSync(dlPath).subarray(0, 5).toString('ascii') : '';
    check('3-item non-sale PX browser PDF export downloads valid %PDF- file', suggested.endsWith('.pdf') && header === '%PDF-');
  } else {
    const [pdfRes] = await Promise.all([
      page.waitForResponse(r => r.url().includes('/export/pdf') && r.status() === 200, { timeout: 15000 }),
      page.getByRole('button', { name: /Xuất PDF/ }).click(),
    ]);
    const buf = await pdfRes.body();
    check('3-item non-sale PX PDF export returns valid %PDF- bytes', buf.subarray(0, 5).toString('ascii') === '%PDF-');
  }
  await page.getByRole('button', { name: 'Đóng' }).last().click();
  await settle();

  // ---- 6. Warehouse passkey check ----
  const passkey = async (code) => {
    const inputs = page.locator('input[maxlength="1"]');
    await inputs.first().waitFor({ timeout: 5000 });
    for (let i = 0; i < 6; i++) await inputs.nth(i).fill(code[i]);
    await Promise.all([
      page.waitForResponse(
        r => r.url().includes('/warehouses/1') && r.request().method() === 'PUT',
        { timeout: 15000 }
      ),
      page.getByRole('button', { name: /Xác nhận|Xác thực/ }).last().click(),
    ]);
    await settle();
  };
  await open(APP + '/warehouses');
  await page.locator('tbody tr').first().locator('button').first().click();
  await page.locator('input[value="Kho chính"]').fill('Kho chính (sửa)');
  expected.add('403 PUT /warehouses/1');
  provoking = true;
  await page.getByRole('button', { name: /Cập nhật|Lưu/ }).last().click();
  await passkey('000000');
  provoking = false;
  check('wrong passkey is rejected by the API', (await page.locator('body').innerText()).includes('Passkey không hợp lệ'));
  // PasskeyModal remains open with cleared inputs after a rejected passkey; retry directly.
  await passkey('246810');
  await settle();
  check('correct passkey updates warehouse', (await page.locator('tbody tr').first().innerText()).includes('Kho chính (sửa)'));

  // ---- 7. Password change & re-login ----
  await open(APP + '/change-password');
  const pw = page.locator('input[type="password"]');
  await pw.nth(0).fill('admin123'); await pw.nth(1).fill('admin456!'); await pw.nth(2).fill('admin456!');
  await page.getByRole('button', { name: /Đổi mật khẩu/ }).last().click();
  await page.waitForURL('**/login', { timeout: 10000 }).catch(() => {});
  check('change password logs out', page.url().endsWith('/login'));
  await page.fill('input[placeholder*="username"]', 'admin');
  await page.fill('input[type="password"]', 'admin456!');
  await page.keyboard.press('Enter');
  await page.waitForURL('**/dashboard', { timeout: 15000 }).catch(() => {});
  check('login with the new password', page.url().endsWith('/dashboard'));

  // ---- 8. RBAC check: staff cannot see or invoke admin actions ----
  await open(APP + '/login');
  await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
  await page.reload(); await settle();
  await page.fill('input[placeholder*="username"]', 'staff');
  await page.fill('input[type="password"]', 'staff123');
  await page.keyboard.press('Enter');
  await page.waitForURL('**/dashboard', { timeout: 15000 });
  await settle();

  await open(APP + '/items');
  const staffAddItemCount = await page.locator('button[data-shortcut="add"]').count();
  const staffItemsReadOnly = (await page.locator('tbody').innerText()).includes('Chỉ xem');
  check('RBAC: staff cannot see Add/Edit/Delete item controls', staffAddItemCount === 0 && staffItemsReadOnly);

  await open(APP + '/warehouses');
  const staffAddWhCount = await page.getByRole('button', { name: /Thêm kho/ }).count();
  const staffWhReadOnly = (await page.locator('tbody').innerText()).includes('Chỉ xem');
  check('RBAC: staff cannot see admin warehouse controls', staffAddWhCount === 0 && staffWhReadOnly);

  const staffToken = await readAuthToken();
  expected.add('403 POST /warehouses');
  expected.add('403 POST /stock/transactions');
  provoking = true;
  const rbacStatuses = await page.evaluate(async ({ apiUrl, token }) => {
    const h = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const r1 = await fetch(`${apiUrl}/warehouses`, { method: 'POST', headers: h, body: JSON.stringify({ name: 'Nope', code: 'NP' }) });
    const r2 = await fetch(`${apiUrl}/stock/transactions`, { method: 'POST', headers: h, body: JSON.stringify({ type: 'in', item_id: 1, quantity: 1 }) });
    return [r1.status, r2.status];
  }, { apiUrl: API, token: staffToken });
  provoking = false;
  check('RBAC: staff API calls to admin-only routes return 403', rbacStatuses[0] === 403 && rbacStatuses[1] === 403);

  console.log(checks.join('\n'));
  if (problems.length) {
    console.log('PROBLEMS:\n' + [...new Set(problems)].join('\n'));
    process.exitCode = 1;
  }
  await b.close();
})();
