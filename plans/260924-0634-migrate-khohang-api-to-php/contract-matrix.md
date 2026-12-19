# Ma trận hợp đồng FastAPI ↔ PHP

Nguồn chuẩn: `KhoHang_API/php/routes/api.php` (backend mặc định) và `KhoHang_API/app/*.py` (backend FastAPI rollback đã đồng bộ 1:1).
Bằng chứng kiểm thử: `KhoHang_API/php/tests/contract/run.sh` chạy kịch bản HTTP + WebSocket (có đủ 3 vai trò `admin`/`manager`/`staff`) trên cả hai backend với hai bản sao của cùng fixture tổng hợp, so sánh status, header (`content-type`, `content-disposition`, `retry-after`), magic bytes XLSX (`PK\x03\x04`) / PDF (`%PDF-`), JSON đã chuẩn hóa, nội dung **19 bảng** (`uploaded_files` + chuẩn hóa cấu trúc `fifo`), và kiểm chứng rollback bằng cách chạy FastAPI trực tiếp trên `$WORK/php/data.db`.

Lịch sử chạy thực thi trên PHP 8.3.37 NTS (2026-11-24, trước đợt bổ sung RBAC/tính năng mới): PHPUnit 20/20; contract 232 bước (216 giống hệt, 16 khác biệt đã duyệt, 18/18 bảng khớp); Playwright E2E đạt 7/7 cả bản web (Vite) lẫn bản desktop Tauri (WebView2 debug port 9222). Trên bản cập nhật hiện tại (2026-12-19, Windows, PHP 8.3.38 NTS x64 + Python 3.12.10 + Node.js + Playwright Chromium), toàn bộ kiểm tra tĩnh (`php -l`, `py_compile`, `node --check`), build (`tsc --noEmit`, `vite build`, `npm audit --omit=dev` 0 lỗ hổng) và thực thi động đều đạt: PHPUnit **75 test** (74 passed, 1 skipped kiểm tra symlink Windows, 751 assertions); `tests/contract/run.sh` PASS gồm `test_python_invariants.py`, **300 bước HTTP + WebSocket** (294 giống hệt, 6 khác biệt đã duyệt trong 12 mục `EXPECTED_DIFF_CHECKS`, 0 ngoài dự kiến, 0 `mandatory_failures`), khớp **19/19 bảng** SQLite, cross-compat JWT/bcrypt PASS và rollback PHP→FastAPI PASS; Playwright E2E đạt **8 luồng / 22/22 kiểm tra** (0 lỗi console/HTTP).

Giới hạn của bằng chứng: fixture tổng hợp, không phải dữ liệu vận hành; SMTP và Gemini **chưa** được gọi thật (chỉ kiểm nhánh "chưa cấu hình").

## Route HTTP (90 route đồng bộ giữa PHP và FastAPI)

Auth & RBAC (`admin > manager > staff`):
- `—`: công khai (chỉ các route sức khỏe, đăng ký/đăng nhập/đặt lại mật khẩu, cấu hình hiển thị chatbot, và ảnh công khai trong `/uploads/{logos,chatbot,avatars,items}/*`).
- `JWT`: yêu cầu Bearer JWT hợp lệ (`HS256`, `exp > now`, `tv === users.token_version`, tài khoản đã xác minh) — mọi vai trò (`staff`, `manager`, `admin`).
- `manager`: yêu cầu `JWT` với vai trò `manager` hoặc `admin`.
- `admin`: yêu cầu `JWT` với vai trò `admin`.
- `+PK`: yêu cầu thêm header **`X-Passkey`** khớp `passkey_hash` bcrypt của người gọi (**không còn nhận `?passkey=` trên query string**; sai 5 lần liên tiếp trả `429` + `Retry-After` trong 5 phút).

| Nhóm | Method & path | Auth | Ghi chú |
|---|---|---|---|
| Gốc | `GET /` | — | Kiểm tra sức khỏe dịch vụ |
| Gốc | `GET /debug/paths` | admin | Chỉ hoạt động khi `APP_DEBUG=true` (mặc định trả `404`) |
| File | `GET /download/{folder}/{filename}` | JWT | Chặn path traversal (kể cả `\`/`%5C`/`..`/symlink); hỗ trợ `rt_files`, `chat_files`, `chatbot`, `logos`, `avatars`, `items`; kiểm quyền sở hữu/thành viên cho `rt_files`/`chat_files`; gắn `nosniff` + CSP sandbox |
| File | `GET /uploads/{path}` | — / JWT | Công khai cho `logos`, `chatbot`, `avatars`, `items`; **bắt buộc JWT + kiểm tra bảng `uploaded_files`/thành viên phòng** cho `chat_files`, `rt_files`; luôn gắn `X-Content-Type-Options: nosniff` + `Content-Security-Policy: default-src 'none'; sandbox` |
| Auth | `POST /auth/register/request-otp`, `/auth/register/confirm`, `/auth/login`, `/auth/password/request-otp`, `/auth/password/confirm` | — | Rate limit login & OTP; OTP băm HMAC-SHA256 tách miền (`otp-v1`); `password/request-otp` không lộ `"email"`; `password/confirm` nhận `username_or_email` và tăng `token_version` |
| Auth | `GET /auth/me`, `POST /auth/passkey/request-otp`, `/auth/passkey/confirm`, `POST /auth/change-password` | JWT | `change-password` tăng `token_version` & thu hồi WS `4401`; `passkey/request-otp` rate limit 5 lần/5 phút |
| Auth | `POST /auth/logout` | — / JWT | Khi có Bearer token hợp lệ: tăng `users.token_version` và ngắt phiên WS (`4401`) |
| Users | `GET /users`, `GET/PATCH /users/me`, `POST/DELETE /users/me/avatar` | JWT | Chỉ trả tài khoản đã xác minh (`is_verified=1`), tìm kiếm `LIKE` không phân biệt hoa/thường tiếng Việt (`UNICODE_LOWER`) kèm escape `%`/`_`/`\` và rate limit; `GET /users` lược bỏ `role`/`is_verified` với người gọi không phải `admin` (`GET /users?all=true` yêu cầu `admin`); `PATCH /users/me` chỉ nhận `avatar_url` `http(s)://`; avatar nén WebP 800px và chỉ xóa file cũ khi `ref_count == 0` |
| Users | `PATCH /users/{userId}/role` | admin+PK | Đổi vai trò `staff`/`manager`/`admin`; chặn hạ admin cuối cùng; hạ quyền tự động tăng `token_version` & ngắt WS `4401` |
| Chatbot | `GET /api/chatbot/config` | — | Prefix `/api` giữ nguyên (Laravel cấu hình `apiPrefix: ''`) |
| Chatbot | `PUT /api/chatbot/config`, `POST /api/chatbot/avatar` | admin | Avatar kiểm tra ảnh thật, re-encode WebP (chặn polyglot/XSS) |
| Chatbot | `POST /api/chatbot/files` | JWT | Ghi chủ sở hữu vào bảng `uploaded_files` |
| RT REST | `GET /rt/conversations`, `/rt/conversations/pending`, `POST /rt/conversations/direct`, `GET /rt/conversations/{id}/messages`, `POST …/accept`, `POST …/reject`, `GET …/pinned`, `POST/DELETE …/pin/{mid}`, `POST /rt/files`, `GET /rt/users/lookup`, `GET/POST /rt/messages/{mid}/reactions`, `DELETE /rt/messages/{mid}/reactions/{emoji}` | JWT | `lookup` 10 req/phút/user; `/rt/files` ghi `uploaded_files`; `reject(delete_history=true)` chỉ áp dụng hội thoại pending (`403` nếu đã accept) và xóa sạch receipts/reactions/pins; cursor `after`/`before` khóa theo `conversation_id`, `limit` `[1..100]` |
| NCC | `GET /suppliers`, `GET /suppliers/{id}/transactions` | JWT | Escape LIKE; bỏ phiếu đã hủy ở lịch sử giao dịch |
| NCC | `POST /suppliers`, `PUT /suppliers/{id}` | manager | Đổi tên NCC tự động cập nhật `stock_in_records.supplier` |
| NCC | `DELETE /suppliers/{id}` | manager+PK | Hàng thuộc NCC bị gỡ `supplier_id` |
| Hàng | `GET /items`, `/items/alerts`, `/items/top-items`, `/items/monthly-trend`, `/items/category-distribution` | JWT | `Item` trả đầy đủ `quantity`, `description`, `expiry_date` (`YYYY-MM-DD`, lưu UTC `Y-m-d H:i:s.u`), `purchase_price`, `image_url` |
| Hàng | `POST /items`, `PUT /items/{id}`, `POST /items/upload-image`, `POST /items/{id}/image` | manager | Sửa trực tiếp `quantity` trong `PUT /items/{id}` yêu cầu `admin`; ảnh sản phẩm nén WebP 800px tối đa 10 MB |
| Hàng | `DELETE /items/{id}` | manager+PK | Trả `409` nếu đã có giao dịch trong `stock_transactions`; xóa tệp ảnh nếu không còn sản phẩm tham chiếu |
| Khác | `GET /search/global`, `GET /stock/transactions`, `GET /dashboard/stats` | JWT | Escape LIKE và bỏ phiếu đã hủy trong tìm kiếm toàn cục |
| Khác | `POST /stock/transactions` | admin | Chặn gán `voucher_id` thủ công (`400`), kiểm tồn tại kho và kiểm tồn khả dụng theo kho khi xuất |
| AI | `POST /ai/chat`, `POST /ai/chat-md` | JWT | Rate limit 10 req/phút/user; `prompt <= 8000`, `system_instruction <= 2000`; 501 khi thiếu key |
| Phiếu | `GET /stock/in`, `GET /stock/in/{id}`, `GET /stock/out`, `GET /stock/out/{id}` | JWT | Mặc định lọc bỏ phiếu đã hủy (`include_cancelled=true` để xem tất cả); `date_to` dạng `YYYY-MM-DD` bao gồm trọn ngày |
| Phiếu | `POST /stock/in`, `POST /stock/out` | JWT | Kiểm tồn tại kho, kiểm tồn khả dụng theo kho $A_w = \min(R_w + U, Q_{\text{global}})$, tính COGS bằng FIFO 2 bước lưu phân bổ `fifo`, sinh mã phiếu số học trong transaction (retry 5 lần) |
| Phiếu | `DELETE /stock/in/{id}`, `DELETE /stock/out/{id}` | manager+PK | Hủy nguyên tử; `cancelStockIn` trả `409` nếu bất kỳ lô nào đã bị tiêu thụ FIFO; cộng dồn dòng trùng trước khi kiểm tra tồn/dung lượng |
| Xuất tệp | `POST /export/excel`, `POST /export/pdf` | JWT | Trung hòa công thức Excel (`=`, `+`, `-`, `@`), làm sạch tên file `Content-Disposition`, đọc thông tin công ty từ DB |
| Công ty | `GET /company` | JWT | |
| Công ty | `POST /company`, `PUT /company`, `POST /company/upload-logo` | admin | Logo suy diễn đuôi cứng từ định dạng ảnh thật (PNG/JPG/WEBP), kiểm tra kích thước vuông 1:1 và giới hạn pixel |
| Kho | `GET /warehouses`, `/warehouses/active`, `/warehouses/{id}/inventory` | JWT | Tồn theo kho loại bỏ phiếu đã hủy và dùng `min_stock` của từng mặt hàng |
| Kho | `PUT /warehouses/{id}/set-active` | manager | |
| Kho | `PUT /warehouses/{id}` | manager+PK | Đổi mã kho tự động cascade trên `stock_in_records`, `stock_out_records`, `stock_transactions` |
| Kho | `POST /warehouses` | admin | |
| Kho | `DELETE /warehouses/{id}` | admin+PK | Trả `409` nếu kho còn phiếu nhập/xuất hoặc giao dịch tham chiếu |
| Báo cáo | `GET /reports/inventory-by-category`, `/reports/monthly-trend`, `/reports/low-stock-items`, `GET /reports/profit-analysis` | JWT | `profit-analysis` tổng hợp doanh thu, COGS FIFO, lợi nhuận gộp, biên lợi nhuận và định giá tồn FIFO trên **tất cả các kho** (không lọc `is_active`) |
| Bot chat | `GET/DELETE /chat/messages/{conversation_id}`, `POST /chat/messages`, `PUT /chat/messages/{id}/reactions` | JWT | Khóa cứng theo đúng `bot_{user_id}` của người gọi (`403` với mọi hội thoại khác) |
| Theme | `GET/PUT /user/preferences` | JWT | |

Lỗi giữ dạng FastAPI: `{"detail": "..."}`; 422 `{"detail": [{type, loc, msg, input, ctx?}]}`; 404/405 `Not Found`/`Method Not Allowed`; 500 dạng an toàn không lộ stack trace khi `APP_DEBUG=false`.

Thời gian: DB lưu UTC naive `Y-m-d H:i:s.u` như SQLAlchemy (`items.expiry_date` lưu UTC `Y-m-d H:i:s.u` và trả `"YYYY-MM-DD"`). Response giữ đúng 3 dạng: naive `…T…[.u]`, `to_utc_iso` `…+00:00`, và pydantic aware `…Z` (các DTO `/rt/*`).

## WebSocket `/ws/rt?token=<JWT>`

Server PHP: Workerman (`php artisan rt:serve`), lắng nghe `127.0.0.1:8001` (cấu hình qua `RT_WS_HOST`/`RT_WS_PORT`). Server FastAPI rollback: `/ws/rt` trên cổng `8000`. Cả hai backend đều:
- Xác thực JWT (`exp`, `tv === users.token_version`) và `users.is_verified` khi handshake lẫn trong vòng đời kết nối; đóng kết nối bằng mã RFC 6455 **`4401`** khi hết hạn hoặc bị thu hồi (`user:kick`).
- Kiểm tra tư cách thành viên hội thoại trước khi đọc/ghi trên mọi handler (`conv:join`, `msg:send`, `msg:read`, `typing`, `msg:edit`, `msg:delete`, `msg:react`, `msg:pin`, `msg:unpin`, `conv:sync`), giới hạn `conv:sync` `limit` trong `[1, 100]` và khóa `replyToId`/cursor theo `conversation_id`.
- Xác thực mọi `attachments[*].url` khớp `^/uploads/rt_files/[0-9a-f-]{36}\.[A-Za-z0-9]+$` và kiểm tra quyền sở hữu/thành viên qua bảng `uploaded_files`/`rt_messages`.
- Kênh nội bộ PHP `127.0.0.1:8002` yêu cầu chữ ký HMAC-SHA256 (khóa dẫn xuất `rt-internal` từ `JWT_SECRET`), dấu thời gian `ts` trong phạm vi ±30 giây, chỉ chấp nhận sự kiện trong allowlist `['inventory:updated', 'user:kick']` và giới hạn kích thước khung.

## Khác biệt kỹ thuật được chấp nhận (`EXPECTED_DIFF_CHECKS`)

Sau khi đồng bộ bảo mật, RBAC, FIFO, `uploaded_files` và `profit-analysis` lên cả hai backend, 12 điểm khác biệt còn lại trong `tests/contract/compare_backends.py` đều là khác biệt thuần kỹ thuật giữa bộ phân tích cú pháp / thư viện xử lý ảnh & PDF / cổng WebSocket:

| Nhóm | Bước trong `EXPECTED_DIFF_CHECKS` | Lý do kỹ thuật |
|---|---|---|
| JSON parser | `login.json_invalid` | Thông điệp lỗi 422 của `json_decode` (PHP) khác `json` (Python) |
| Xử lý ảnh GD vs Pillow | `avatar.badimage`, `chatbot.avatar.notimage`, `logo.notimage`, `logo.notsquare` | Chuỗi mô tả lỗi ảnh hỏng/không vuông khác nhau giữa GD (PHP) và Pillow (Python) |
| Thứ tự đuôi tệp | `files.bad_ext`, `rt.files.bad_ext` | Thứ tự danh sách đuôi cho phép trong chuỗi lỗi 400 (mảng cố định vs set) |
| Thông điệp chi tiết | `item.delete.has_tx`, `otp.reset.resend_within_60s`, `register.retry_after_mail_failure`, `register.confirm.nootp` | Khác biệt nhỏ về chuỗi văn bản hoặc trạng thái giả lập SMTP không cấu hình (`otp.reset.resend_within_60s` trả `200` thông điệp chung khi còn thời gian chờ gửi lại hoặc `500` khi SMTP chưa cấu hình; `export.too_many` đã thống nhất trả `400` ở cả hai backend và chuyển sang `MANDATORY_PHP_CHECKS`) |
| Giao thức WS / Export | `ws.badtoken` (HTTP 403/4401), nội dung byte XLSX/PDF | PhpSpreadsheet/Dompdf vs openpyxl/ReportLab (cả hai được kiểm tra magic bytes `PK\x03\x04` và `%PDF-` cùng header `Content-Disposition`); Workerman cổng 8001 vs FastAPI cổng 8000 |

## Các nợ parity trước đây đã được khắc phục đồng bộ

- Toàn bộ 37 route từng để công khai đã được bảo vệ bằng JWT và phân quyền RBAC 3 cấp (`admin > manager > staff`) trên cả PHP lẫn FastAPI.
- Đã loại bỏ hoàn toàn tham số query `?passkey=`; chỉ chấp nhận header `X-Passkey` kèm giới hạn 5 lần sai / 5 phút.
- `/rt/conversations/{id}/reject` với `delete_history=true` chỉ cho phép trên hội thoại `pending` (`403` nếu đã chấp nhận) và xóa đồng bộ `rt_message_receipts`, `rt_message_reactions`, `rt_pinned_messages`.
- Báo cáo lợi nhuận FIFO (`GET /reports/profit-analysis`), ảnh sản phẩm WebP và giá mua (`purchase_price`) đã hoàn thiện đầy đủ ở cả PHP, FastAPI và UI.
