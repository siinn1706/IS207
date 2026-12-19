# Backend PHP (Laravel 13 + Workerman)

Backend mặc định của dự án hiện là `KhoHang_API/php/`. Bản FastAPI cũ (`KhoHang_API/app/`) được giữ nguyên để so sánh và rollback.

## Thành phần

| Tiến trình | Lệnh | Cổng mặc định | Vai trò |
|---|---|---|---|
| HTTP API | `php artisan serve` (dev) hoặc nginx/Apache + PHP-FPM trỏ vào `php/public` | 8000 | 90 route HTTP (89 REST/tải tệp + `/uploads/{path}` kiểm soát quyền), upload, export |
| Realtime | `php artisan rt:serve` | 8001 (`RT_WS_HOST=127.0.0.1`, + 8002 loopback ký HMAC) | WebSocket `/ws/rt`, nhận sự kiện `inventory:updated` và `user:kick` từ HTTP |

Dùng chung với FastAPI: `KhoHang_API/data/data.db` (SQLite, có thể đổi bằng `KHOHANG_DATA_DIR`), `KhoHang_API/data/uploads/`, `KhoHang_API/templates/`, và file cấu hình `KhoHang_API/.env` (`JWT_SECRET`, `CORS_ALLOWED_ORIGINS`, `RT_WS_HOST`, `SMTP_*`, `GEMINI_API_KEY`). Vì cùng `JWT_SECRET`, cùng thuật toán OTP HMAC (`otp-v1`), cùng `users.token_version` và cùng định dạng bcrypt, người dùng không phải đăng nhập lại khi chuyển qua lại hai backend.

`JWT_SECRET` **bắt buộc** (tối thiểu 32 ký tự, không trùng chuỗi mẫu): cả bản PHP và bản FastAPI rollback đều **fail-closed** nếu thiếu hoặc yếu. `CORS_ALLOWED_ORIGINS` (phân tách bằng dấu phẩy trong `KhoHang_API/.env`) mặc định cho phép các origin dev/preview (`localhost`/`127.0.0.1` cổng `5173`, `5174`, `4173`) và `http://tauri.localhost`, `tauri://localhost`.

## Chạy trên Windows

Yêu cầu: PHP 8.3+ (extension `pdo_sqlite`, `sqlite3`, `gd` có WebP, `mbstring`, `zip`, `xml`, `fileinfo`, `openssl`), Composer.

```bat
start_app.bat           :: backend PHP + frontend Tauri
start_backend.bat       :: chỉ backend PHP (mở thêm cửa sổ WebSocket)
start_backend_python.bat:: backend FastAPI cũ (rollback)
```

`start_backend.bat` kiểm tra `composer install`, tạo `php/.env`, xác thực `JWT_SECRET` (>= 32 ký tự, không phải chuỗi mẫu), kiểm tra xung đột trên cả 3 cổng `8000`/`8001`/`8002` (tương tự `start_backend_python.bat` kiểm tra các cổng `8000`/`8001`/`8002`), rồi chạy `php artisan khohang:upgrade`: nếu còn migration chưa chạy thì **sao lưu trước** (`data/backups/<thời gian>/` kèm SHA-256) rồi mới migrate. Bộ migration gồm **6 file migration (1 schema gốc + 5 migration cộng thêm, tổng 19 bảng)** chỉ dùng `CREATE … IF NOT EXISTS`/`ADD COLUMN` không sửa dữ liệu cũ, bổ sung: `users.token_version` (thu hồi JWT & WS mã `4401`), bảng `uploaded_files` (chủ sở hữu tệp chat riêng), `items.purchase_price` & `items.image_url` (giá mua và ảnh WebP sản phẩm), cùng các chỉ mục tổng hợp báo cáo. Bảng `migrations` được thêm vào DB và FastAPI bỏ qua bảng này.

## Chạy thủ công

```bash
cd KhoHang_API/php
composer install
cp .env.example .env && php artisan key:generate
php artisan khohang:upgrade
php artisan rt:serve            # cửa sổ 1
php artisan serve --port=8000   # cửa sổ 2
```

`php artisan serve` dùng web server tích hợp của PHP: trên Windows chỉ xử lý **một request một lúc** (một lời gọi Gemini dài sẽ chặn người khác). Trên Linux đặt `PHP_CLI_SERVER_WORKERS=4`; khi triển khai thật dùng nginx + PHP-FPM. Workerman trên Windows chỉ chạy 1 tiến trình (đủ cho thiết kế hiện tại, vốn yêu cầu đúng 1 tiến trình).

## Client

- `VITE_API_BASE_URL` mặc định là `http://127.0.0.1:8000`.
- WebSocket: `VITE_WS_URL` (ví dụ `ws://127.0.0.1:8001`), hoặc `VITE_WS_PORT`; mặc định cùng host với API ở cổng `8001` (PHP Workerman). Khi rollback sang FastAPI (`:8000`), client tự động thử dự phòng sang `/ws/rt` cùng origin với API (`:8000`) nếu cổng `8001` không phản hồi, nên không cần sửa `VITE_WS_URL` hay build lại client.
- Bản đóng gói desktop Tauri phục vụ **môi trường demo cục bộ**: `UI_Desktop/src-tauri/tauri.conf.json` khóa cứng `connect-src` trong CSP chỉ cho phép địa chỉ loopback (`127.0.0.1`/`localhost` trên các cổng `8000`/`8001`).
- Phân quyền RBAC 3 cấp (`admin > manager > staff`) áp dụng cho cả API lẫn giao diện; mọi thao tác yêu cầu passkey (xóa sản phẩm/NCC, hủy phiếu nhập/xuất, sửa/xóa kho, đổi vai trò người dùng) bắt buộc gửi header `X-Passkey` (không còn nhận `?passkey=` trên query string; sai 5 lần liên tiếp bị khóa tạm `429` trong 5 phút).
- Tệp đính kèm chat riêng (`chat_files`, `rt_files`) được phục vụ qua route có kiểm tra JWT và quyền sở hữu/thành viên; client hiển thị ảnh/lightbox bằng `AuthenticatedMedia` (fetch kèm Bearer token sang Blob URL, chỉ gắn header `Authorization` cho đúng origin backend).

## Sao lưu, khôi phục, rollback

```bash
php artisan khohang:backup                      # VACUUM INTO + uploads + manifest SHA-256
php artisan khohang:restore <thư mục backup> <thư mục đích> [--force]
```

Không copy `data.db` bằng tay khi server đang chạy: SQLite ở chế độ WAL, dữ liệu mới có thể còn trong `data.db-wal`.

Rollback về FastAPI: dừng cả hai tiến trình PHP (HTTP `:8000` và cửa sổ `"KhoHang Realtime (WebSocket)"` `:8001`), rồi chạy `start_backend_python.bat` (chạy uvicorn không `--reload`, chỉ chạy `pip install` khi mới tạo môi trường ảo hoặc truyền `--update`). Do client WebSocket có cơ chế tự chuyển dự phòng từ `:8001` sang `:8000` khi cổng `:8001` không lắng nghe, có thể dùng ngay mà không cần sửa `VITE_WS_URL` hay build lại client (vẫn có thể đặt tường minh `VITE_WS_URL=ws://127.0.0.1:8000` nếu muốn). Bản FastAPI đã được đồng bộ đầy đủ với PHP: 90 route HTTP, 19 bảng (`users.token_version`, `uploaded_files`, `items.purchase_price`/`image_url`), fail-closed `JWT_SECRET`, OTP HMAC `otp-v1`, RBAC 3 cấp + `X-Passkey`, FIFO 2 bước + `GET /reports/profit-analysis`, bảo mật `/uploads` & `/download` & `/ws/rt` (`4401`).

## Kiểm thử

```bash
cd KhoHang_API/php
php artisan test                         # 6 bộ Feature test (77 test): AuthContract, CatalogAndProfitReport, DatabaseCompatibility, InventoryAndFixes, RbacAuthorization, RealtimeAndCli
PY=/đường/dẫn/venv/bin/python tests/contract/run.sh   # kiểm bất biến Python + so sánh PHP vs FastAPI + kiểm chứng rollback PHP→FastAPI trên bản sao DB
```

`tests/e2e/run.sh` (cần Node + Playwright): dựng backend PHP trên DB tổng hợp + Vite, rồi Playwright đăng nhập qua UI thật, mở mọi trang, kiểm tra ảnh sản phẩm + `DatePicker` ngày tương lai, báo cáo + tab Lợi nhuận (FIFO) + chiều cao cột biểu đồ `> 0px`, xuất PDF ngay trên trình duyệt (cả phiếu nhập lẫn phiếu xuất không bán hàng 3 dòng), WebSocket `inventory:updated` + `AuthenticatedMedia` ảnh/lightbox chat + thứ tự tin nhắn tăng dần theo thời gian sau khi tải lại trang, sửa kho với passkey sai/đúng, đổi mật khẩu rồi đăng nhập lại, và kiểm RBAC `staff` không thấy/không gọi được thao tác `admin` (8 luồng / 22 kiểm tra trên bản web). Lỗi console/HTTP ngoài dự kiến làm test fail. Trước và sau mỗi lần chuyển trang, test đếm các request tới API đang chạy và chờ tới khi không còn request nào trong 1 giây, thay vì chờ một khoảng cố định. Lý do là trên Windows server PHP xử lý tuần tự, một trang cần vài giây mới tải xong, còn `networkidle` không áp dụng cho điều hướng nội bộ của SPA.

Trên Windows, chạy `run.sh` bằng Git Bash, với `PY` trỏ tới Python có `passlib`, `bcrypt==4.0.1`, `requests` và `NODE_PATH` trỏ tới thư mục `node_modules` có gói `playwright` (kèm `npx playwright install chromium`). Khi kết thúc, script dừng cả cây tiến trình Windows (`taskkill /T`), nên Vite không còn chiếm cổng 5173.

Chạy với bản desktop thay cho Vite: build bằng `npx tauri build --debug --no-bundle` trong `UI_Desktop` (cần Rust và Visual Studio Build Tools có C++), rồi đặt `TAURI_EXE` trỏ tới `src-tauri/target/debug/app.exe`. Script mở app với cổng debug WebView2 9222, rồi Playwright điều khiển chính cửa sổ app tại `http://tauri.localhost`. Test xoá `localStorage` trước khi đăng nhập, vì app giữ hồ sơ WebView2 giữa các lần chạy.

`run.sh` không đụng tới `KhoHang_API/data`: nó kiểm bất biến CLI/SQLite Python (`test_python_invariants.py`), tạo fixture tổng hợp (gồm đủ 3 vai trò `admin`, `manager`, `staff`), chạy hai backend trên hai bản sao và so sánh từng response, magic bytes XLSX (`PK\x03\x04`) / PDF (`%PDF-`), frame WebSocket, nội dung 19 bảng (chuẩn hóa JSON `fifo`), và bước rollback khởi chạy FastAPI trực tiếp trên `$WORK/php/data.db`. Danh sách 12 khác biệt kỹ thuật có hàm kiểm tra tường minh nằm trong `EXPECTED_DIFF_CHECKS` của `compare_backends.py` và trong [ma trận hợp đồng](../plans/260924-0634-migrate-khohang-api-to-php/contract-matrix.md).

## Trạng thái kiểm chứng

- **Chưa kiểm chứng với dịch vụ thật**: gửi mail OTP qua SMTP thật, gọi Gemini thật (cần credential), và dữ liệu vận hành thật (mới dùng fixture tổng hợp).
- **Biên nhận kiểm chứng thực thi động trên bản hiện tại (2026-12-19, Windows, PHP 8.3.38 NTS x64 + Composer 2.11.4 + Python 3.12.10 + Node.js v26.7.0 + Playwright Chromium)**:
  - `php artisan test`: **PASS (77/77 passed, 0 skipped, 794 assertions, exit 0)** trên 6 bộ Feature test (`AuthContract`, `CatalogAndProfitReport`, `DatabaseCompatibility`, `InventoryAndFixes`, `RbacAuthorization`, `RealtimeAndCli`), bao gồm kiểm tra chặn symlink và Windows directory junction trên cả thư mục backup lẫn thư mục đích của `khohang:restore`.
  - `tests/contract/run.sh`: **PASS (`test_python_invariants.py` PASS; 303 bước HTTP + WebSocket: 297 giống hệt, 6 khác biệt đã duyệt theo 12 mục `EXPECTED_DIFF_CHECKS`, 0 ngoài dự kiến, 0 `mandatory_failures`; `compare_databases.py` khớp 19/19 bảng; cross-compat JWT FastAPI→PHP HTTP 200 & bcrypt PHP→passlib `True`; rollback PHP→FastAPI PASS cho `items`/`expiry_date`, FIFO, `profit-analysis` và `token_version`, exit 0)**.
  - `tests/e2e/run.sh` (web Vite + PHP `:8000` + Workerman `:8001`): **PASS (8 luồng / 22/22 kiểm tra PASS, 0 lỗi console/HTTP, exit 0)**.
  - Kiểm tra tĩnh & build: `php -l` (PHP 8.3.38), `py_compile` trên mã nguồn Python trong `KhoHang_API/`, `node --check KhoHang_API/php/tests/e2e/smoke.js`, `UI_Desktop` `npx tsc --noEmit`, `npx vite build`, `npm audit --omit=dev` (0 lỗ hổng), và `cargo check --locked` (`UI_Desktop/src-tauri`): **PASS**.
- **Lịch sử chạy runtime trước đợt nâng cấp (2026-11-24, Windows 11, PHP 8.3.37 NTS + Composer 2.11)**: PHPUnit 20/20; E2E web 7/7 (3 lần liên tiếp) và desktop Tauri 7/7; `tests/contract/run.sh` 232 bước (216 giống hệt, 16 khác biệt đã duyệt, 18/18 bảng khớp).
