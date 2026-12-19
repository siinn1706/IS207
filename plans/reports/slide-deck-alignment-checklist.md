# Checklist Cập Nhật Slide Thuyết Trình IS207 (`Suon-slide-QuanLyKho.pdf`)

Tài liệu đối chiếu trực tiếp mã nguồn hiện tại của kho lưu trữ `IS207` (cả backend mặc định PHP Laravel 13 + Workerman, backend FastAPI rollback, và frontend React/Tauri) để nhóm cập nhật chính xác từng slide trước buổi bảo vệ đồ án.

## Tổng quan số liệu xác minh từ mã nguồn

| Hạng mục | Số liệu cũ trên slide | Số liệu hiện tại trong mã nguồn | Nguồn xác minh |
|---|---:|---:|---|
| Route HTTP | 83 route REST | **90 route HTTP** (89 API/tải tệp + `/uploads/{path}` kiểm soát quyền), đồng bộ 90/90 giữa PHP và FastAPI | `KhoHang_API/php/routes/api.php`, `KhoHang_API/app/*.py` |
| WebSocket | 1 endpoint `/ws/rt` | **1 endpoint `/ws/rt`** (PHP Workerman `:8001` + loopback `:8002` ký HMAC; FastAPI `:8000`) | `RtServer.php`, `rt_chat_ws.py` |
| Bảng SQLite | 18 bảng | **19 bảng** (+ `uploaded_files`) và **6 file migration (1 schema gốc + 5 migration cộng thêm)** (+ `users.token_version`, `items.purchase_price`, `items.image_url`, chỉ mục báo cáo) | `legacy.sql`, `database/migrations/`, `app/database.py` |
| Bộ test PHPUnit | 20/20 | **77 test** thuộc **6 bộ Feature test** | `KhoHang_API/php/tests/Feature/*.php` |
| Contract suite | 16 khác biệt cũ | **`EXPECTED_DIFF_CHECKS`: 12 khác biệt kỹ thuật** có hàm assert tường minh + kiểm bất biến Python (`test_python_invariants.py`) + kiểm **19/19 bảng** + bước **rollback thật** chạy FastAPI trên bản sao DB của PHP | `tests/contract/compare_backends.py`, `compare_databases.py`, `test_python_invariants.py`, `run.sh` |
| Playwright E2E | 7 luồng | **8 luồng / 22 kiểm tra web** (thêm ảnh WebP, `DatePicker` ngày tương lai, tab Lợi nhuận FIFO, chiều cao cột biểu đồ `> 0px`, xuất PDF phiếu nhập & phiếu xuất không bán hàng 3 dòng, WS `inventory:updated`, `AuthenticatedMedia`, thứ tự tin nhắn theo thời gian sau tải lại, RBAC `staff` vs `admin`) | `tests/e2e/smoke.js` |

---

## Checklist chi tiết từng slide

### Slide 11 — Kiến trúc Backend & Hợp đồng API
- [ ] Cập nhật số lượng route từ `83 route REST` thành **`90 route HTTP`** (gồm các route mới: `POST /auth/change-password`, `POST /auth/logout`, `PATCH /users/{userId}/role`, `POST /items/upload-image`, `POST /items/{itemId}/image`, `GET /reports/profit-analysis`, và route `/uploads/{path}` có kiểm soát quyền thay cho static serving không xác thực).
- [ ] Cập nhật số bảng cơ sở dữ liệu từ `18 bảng` thành **`19 bảng SQLite`** (chế độ `WAL` + `busy_timeout=5000`, thêm bảng `uploaded_files` và các cột cộng thêm `users.token_version`, `items.purchase_price`, `items.image_url` qua **6 file migration: 1 schema gốc + 5 migration cộng thêm** an toàn).
- [ ] Bổ sung ghi chú: cả **PHP (Laravel 13 + Workerman)** và **FastAPI rollback** đều chia sẻ chung 90 route, 19 bảng, `JWT_SECRET` fail-closed, OTP HMAC `otp-v1`, FIFO 2 bước và cấu hình `CORS_ALLOWED_ORIGINS` qua `KhoHang_API/.env`.

### Slide 14 — Bảo mật, Xác thực & Phân quyền (RBAC)
- [ ] Cập nhật hành vi Passkey: không chỉ trả `403` khi sai — sau **5 lần nhập sai liên tiếp**, API trả **`429 Too Many Attempts` + header `Retry-After`** trong 5 phút; hộp thoại `PasskeyModal` trên UI hiển thị rõ thông báo khóa tạm.
- [ ] Ghi rõ đã **loại bỏ hoàn toàn `?passkey=` trên query string** — mọi thao tác yêu cầu passkey (xóa sản phẩm/NCC, hủy phiếu nhập/xuất, sửa/xóa kho, đổi vai trò) bắt buộc truyền qua header **`X-Passkey`**.
- [ ] Bổ sung cơ chế thu hồi phiên tức thì bằng **`users.token_version`**: đổi mật khẩu, đặt lại mật khẩu, đăng xuất hoặc hạ vai trò đều tăng `token_version` trong DB và gửi lệnh `user:kick` qua kênh loopback ký HMAC (`rt-internal`) để đóng WebSocket ngay với mã RFC 6455 **`4401`**.
- [ ] Cập nhật phần xác thực & OTP: `JWT_SECRET` bắt buộc tối thiểu 32 ký tự (fail-closed ở cả hai backend), OTP băm **HMAC-SHA256 tách miền (`otp-v1`)** tiêu thụ nguyên tử, `password/request-otp` không rò rỉ địa chỉ email.
- [ ] Làm nổi bật **RBAC 3 cấp (`admin > manager > staff`)** đã thực thi thật trên toàn bộ route API và giao diện (bảo vệ toàn bộ các route từng để công khai, chặn sửa trực tiếp tồn kho với non-admin, bảo vệ tệp chat riêng `chat_files`/`rt_files` qua `uploaded_files` + `AuthenticatedMedia`, và màn hình quản trị vai trò cho `admin`).

### Slide 17 & Slide 22 — Danh mục sản phẩm & Báo cáo Lợi nhuận FIFO
- [ ] **Slide 17 (Quản lý danh mục)**: thay ảnh chụp màn hình mới thể hiện **ảnh đại diện sản phẩm định dạng WebP** (upload tối đa 10 MB, tự nén tối đa 800px qua `POST /items/upload-image` & `POST /items/{itemId}/image`), hai trường giá tách biệt **Giá mua (`purchase_price`)** và **Giá bán (`price`)**, cùng hạn sử dụng `expiry_date` (`YYYY-MM-DD`).
- [ ] **Slide 22 (Báo cáo & Định giá FIFO)**: bổ sung ảnh chụp **tab Lợi nhuận (FIFO)** trong `Reports_Page` và **thẻ KPI lợi nhuận** trên `Dashboard_Page` đọc dữ liệu từ `GET /reports/profit-analysis`.
- [ ] Minh họa đầy đủ 4 thành phần của báo cáo lợi nhuận FIFO:
  1. Tổng quan (`summary`): Tổng doanh thu, Tổng giá vốn FIFO (COGS), Lợi nhuận gộp, Biên lợi nhuận (%), Giá trị tồn kho FIFO thực tế trên tất cả các kho.
  2. Chi tiết theo sản phẩm (`by_item`): số lượng bán, doanh thu, COGS, lợi nhuận, biên lợi nhuận.
  3. Chi tiết theo kho (`by_warehouse`): tổng hợp trên **toàn bộ các kho** (không chỉ kho đang active) kèm giá trị tồn FIFO từng kho.
  4. Xu hướng theo tháng (`monthly`): biểu đồ doanh thu / COGS / lợi nhuận.
- [ ] Giữ ví dụ minh họa số học FIFO (nhập 10×100k + 10×150k, xuất bán 15×200k → COGS = 1.750k, Lợi nhuận = 1.250k, Tồn FIFO còn lại = 750k) và ghi chú đã kiểm chứng trực tiếp bằng `CatalogAndProfitReportTest.php`.

### Slide 28 — Kiểm thử & Đảm bảo chất lượng
- [ ] Cập nhật bảng tổng hợp kiểm thử:
  - **PHPUnit (77 test / 6 Feature suites)**:
    - `AuthContractTest.php` — 22 test (OTP nguyên tử & cooldown không rò rỉ tài khoản, chuẩn hóa chữ thường email & chặn ghi đè tài khoản đã xác minh, `token_version` & bảo vệ admin cuối, tìm kiếm Unicode & ẩn vai trò với non-admin, rate limit, upload XSS, LIKE escape, `bot_` isolation, `user_preferences` idempotent)
    - `CatalogAndProfitReportTest.php` — 5 test (upload ảnh WebP, giá mua/bán, báo cáo lợi nhuận FIFO đa kho & chặn trần định giá FIFO theo tồn vật lý)
    - `DatabaseCompatibilityTest.php` — 6 test (tương thích 19 bảng, `expiry_date`, migrations)
    - `InventoryAndFixesTest.php` — 29 test (FIFO 2 bước, tồn theo kho gồm giao dịch thủ công & chặn rút tồn liên kho sau phiếu xuất không lô, giữ `min_stock=0`, chặn định danh kho/NCC rỗng, hủy phiếu `409`/double-cancel/dòng trùng, `nextId`, giới hạn 200 dòng/phiếu & 18 dòng export, logo >10 MB trả `413`, Excel formula neutralization, `NumberToWordsVi`)
    - `RbacAuthorizationTest.php` — 5 test (RBAC 3 cấp, JWT route protection, `X-Passkey` bắt buộc, bảo vệ tệp chat riêng)
    - `RealtimeAndCliTest.php` — 10 test (WS HMAC loopback, `4401` eviction khi thu hồi phiên/chưa xác minh, member guards, kiểm kiểu scalar, xóa đính kèm/ghim khi thu hồi tin nhắn, `khohang:backup`/`restore`)
  - **Contract suite (`tests/contract/run.sh`)**: chạy kiểm bất biến Python (`test_python_invariants.py`) và chạy song song PHP vs FastAPI với đủ 3 tài khoản (`admin`, `manager`, `staff`), kiểm **19/19 bảng**, magic bytes `PK\x03\x04` & `%PDF-`, **`12` khác biệt kỹ thuật** được assert tường minh trong `EXPECTED_DIFF_CHECKS`, và bước **rollback thật** boot FastAPI trực tiếp trên bản sao DB do PHP ghi.
  - **Playwright E2E (`tests/e2e/smoke.js`)**: **8 luồng / 22 kiểm tra web** phủ đủ luồng đăng nhập, ảnh sản phẩm + `DatePicker` ngày tương lai, báo cáo Lợi nhuận FIFO + chiều cao cột biểu đồ `> 0px`, tải PDF trình duyệt cho cả phiếu nhập và phiếu xuất không bán hàng 3 dòng, WebSocket `inventory:updated` + `AuthenticatedMedia` + thứ tự tin nhắn theo thời gian sau khi tải lại, passkey kho, đổi mật khẩu và kiểm tra phân quyền `staff` vs `admin`.
- [ ] **Điền biên nhận kiểm thử thực thi động mới nhất (2026-12-19, Windows, PHP 8.3.38 NTS x64 + Composer 2.11.4 + Python 3.12.10 + Node.js v26.7.0 + Playwright Chromium)** lên Slide 28 (thay số liệu cũ `20/20` ngày 2026-11-24):
  - `php artisan test`: **77/77 test passed (0 skipped, 794 assertions, exit 0)**, bao gồm kiểm tra chặn symlink và Windows directory junction trên `khohang:restore`.
  - `tests/contract/run.sh`: **`test_python_invariants.py` PASS; 303 bước HTTP + WebSocket (297 giống hệt, 6 khác biệt đã duyệt theo 12 mục `EXPECTED_DIFF_CHECKS`, 0 ngoài dự kiến, 0 `mandatory_failures`)**, **`compare_databases.py` khớp 19/19 bảng**, cross-compat JWT (HTTP 200) + bcrypt (`True`), và **rollback PHP→FastAPI PASS** (`items`/`expiry_date`, FIFO, `profit-analysis`, `token_version`).
  - `tests/e2e/run.sh` (web Vite + PHP `:8000` + Workerman `:8001`): **8 luồng / 22/22 kiểm tra PASS, 0 lỗi console/HTTP, exit 0**.
  - Kiểm tra tĩnh & build: `php -l` (PHP 8.3.38), `py_compile`, `node --check smoke.js`, `UI_Desktop` `npx tsc --noEmit`, `npx vite build`, `npm audit --omit=dev` (0 lỗ hổng), và `cargo check --locked` (`UI_Desktop/src-tauri`) đều **PASS**. Giữ ghi chú trung thực rằng SMTP thật, Gemini thật và dữ liệu vận hành thật chưa chạy tích hợp.

### Slide 29 — Kịch bản Demo trực tiếp (Tình trạng sẵn sàng)
- [ ] Xác nhận các điểm từng cản trở kịch bản demo đã được khắc phục hoàn toàn trong mã nguồn:
  - **Bước 2 (Danh mục & Kho)**: có upload ảnh sản phẩm WebP và giá mua/giá bán; `DatePicker` chọn được ngày hết hạn trong tương lai; lưu đầy đủ `min_stock`, `expiry_date`, `description`; tìm kiếm quản lý kho gửi đúng Bearer token từ auth store.
  - **Bước 3 (Nhập / Xuất kho)**: chọn nhà cung cấp trong `SupplierAutocomplete` không còn tự submit form; nút lưu có chống bấm đúp (double-submit); tồn khả dụng được tính riêng theo kho; hủy phiếu nhập đã tiêu thụ FIFO trả về `409 Conflict` rõ ràng.
  - **Bước 6 (Báo cáo & Xuất PDF trên trình duyệt)**: cột biểu đồ xu hướng tháng và biểu đồ lợi nhuận FIFO có chiều cao thực (`> 0px`); xuất PDF/Excel hoạt động mượt trên cả trình duyệt web (Blob download fallback) lẫn Tauri desktop; hiển thị đúng đơn giá xuất kho, mã phiếu thực và thông tin công ty/kho từ DB.
  - **Bước 7 (Chat & Realtime)**: đã loại bỏ bão tự đánh dấu đã đọc khi vừa đăng nhập; ảnh và lightbox trong chat riêng tải an toàn qua `AuthenticatedMedia`; WebSocket nhận sự kiện `inventory:updated` tức thời và tự ngắt (`4401`) khi thu hồi phiên.
- [ ] Chuẩn bị sẵn 2 tài khoản khi demo: 1 `admin` (đã thiết lập Passkey) và 1 `staff` để minh họa trực tiếp phân quyền RBAC 3 cấp trên UI và phản hồi `403` từ API.

### Slide 32–33 — Hạn chế & Hướng phát triển
- [ ] **Gỡ bỏ khỏi mục "Hạn chế hiện tại"** (các hạng mục đã hoàn thiện):
  - ~~Chưa có màn hình/báo cáo lợi nhuận dùng giá vốn FIFO~~ → Đã hoàn thiện `GET /reports/profit-analysis`, tab Lợi nhuận (FIFO) và KPI Dashboard.
  - ~~Thiếu phân quyền RBAC trên các route ghi và giao diện~~ → Đã triển khai RBAC 3 cấp (`admin > manager > staff`) đồng bộ Backend và Frontend.
  - ~~Thiếu upload ảnh sản phẩm và tách giá mua/giá bán~~ → Đã hoàn thiện upload WebP + `purchase_price`.
  - ~~Nhánh FastAPI rollback chưa đồng bộ bảo mật/FIFO~~ → Đã đồng bộ parity đầy đủ (90 route, 19 bảng, FIFO 2 bước, RBAC, bảo mật file & WebSocket).
  - ~~Còn tham số query `?passkey=` và chưa xóa reactions/pins khi từ chối hội thoại~~ → Đã bỏ `?passkey=`, giới hạn `reject(delete_history=true)` cho hội thoại pending và dọn sạch reactions/pins/receipts.
- [ ] **Giữ trung thực trong mục "Hạn chế còn lại & Hướng mở rộng"**:
  - Chưa chạy kiểm thử tích hợp thực tế với máy chủ SMTP thật, khóa API dịch vụ AI bên ngoài thật và tập dữ liệu vận hành thực tế (hiện dùng fixture tổng hợp).
  - Môi trường chạy phát triển Windows sử dụng `php artisan serve` (xử lý tuần tự); khi triển khai vận hành thực tế cần dùng Nginx + PHP-FPM và chạy Workerman trên máy chủ Linux.
  - Chưa hỗ trợ chuyển đổi đa cơ sở dữ liệu (PostgreSQL/MySQL) — hiện tối ưu cho SQLite ở chế độ `WAL` kèm công cụ sao lưu `khohang:backup`/`restore` có kiểm chứng SHA-256.
