---
title: "Chuyển KhoHang_API từ FastAPI sang PHP"
description: "Chuyển toàn bộ backend sang PHP và giữ hợp đồng đang dùng bởi React/Tauri."
status: in-progress
priority: P1
effort: "TBD sau phase 1"
tags: [php, laravel, api, migration]
blockedBy: []
blocks: []
created: 2026-09-24
---

# Kế hoạch chuyển KhoHang_API sang PHP

## Outcome

`KhoHang_API` chạy bằng PHP, phục vụ đầy đủ các luồng hiện có cho `UI_Desktop`: xác thực và phân quyền, dữ liệu kho, nhập/xuất và FIFO, báo cáo, xuất tệp, AI/chatbot, chat thời gian thực, upload và cấu hình người dùng. Bản chuyển đổi có thể kiểm chứng và có phương án quay lại FastAPI.

## Constraints và non-goals

- Chỉ lập kế hoạch trong phiên này; các phase dưới đây chưa được thực hiện.
- Giữ React/Tauri và hợp đồng HTTP/WebSocket hiện hữu làm chuẩn, với ngoại lệ bảo mật đã duyệt: sửa/xóa kho yêu cầu passkey thật ở API. Chỉ sửa client để đổi địa chỉ WebSocket, loại bỏ URL API viết cứng và gửi `X-Passkey` cho hai thao tác đó.
- Giữ hành vi FIFO quan sát được khi chuyển ngôn ngữ; việc sửa cách tính giá vốn là thay đổi nghiệp vụ riêng theo quyết định người dùng.
- Giữ SQLite và dữ liệu hiện có; `database.py` hiện ép SQLite dù README nêu PostgreSQL. Không thêm chuyển đổi PostgreSQL nếu chưa có yêu cầu riêng.
- Trước bất kỳ thay đổi schema/dữ liệu nào: sao lưu DB và uploads, thử phục hồi trên bản sao, rồi mới chạy migration. Không dùng dữ liệu thật để thử nghiệm.
- Không xem việc chạy validator hoặc fixture tổng hợp là bằng chứng tương đương dữ liệu thật, quyền truy cập provider, hay vận hành production.

## Quyết định kiến trúc đã chấp thuận

Người dùng đã chấp thuận Laravel 13 (PHP 8.3+) cho HTTP, xác thực, migration và nghiệp vụ; Workerman PHP cho giao thức WebSocket JSON `/ws/rt` hiện tại. Xây tạm dưới `KhoHang_API/php/`, sau khi đạt parity mới chuyển vào `KhoHang_API/` và thay launcher. Phase 1 kiểm chứng điều kiện vận hành và hợp đồng, không chọn lại framework.

Laravel Reverb dùng giao thức Pusher nên sẽ đòi hỏi đổi client và luồng chat nhiều hơn. PHP thuần giảm phụ thuộc framework nhưng tăng mã cần tự duy trì cho 83 route và 18 bảng. Workerman có thể phát triển trên Windows; bản vận hành lâu dài cần kiểm chứng môi trường Linux hoặc giới hạn Windows đã nêu trong tài liệu của Workerman.

## Phases

| Phase | Nội dung | Phụ thuộc | Trạng thái |
|---|---|---|---|
| 1 | [Chốt hợp đồng và baseline](./phase-01-contract-baseline.md) | Không | Done — [contract-matrix.md](./contract-matrix.md) |
| 2 | [Nền Laravel và dữ liệu](./phase-02-database-and-laravel-foundation.md) | 1 | Done (fixture tổng hợp; dữ liệu thật: pending) |
| 3 | [Danh tính và quyền truy cập](./phase-03-identity-and-access.md) | 2 | Done (SMTP thật: pending) |
| 4 | [Danh mục và kho](./phase-04-catalog-and-warehouses.md) | 2, 3 | Done |
| 5 | [Nhập xuất, FIFO và báo cáo](./phase-05-inventory-and-reports.md) | 2, 3, 4 | Done (FIFO sửa ở nhánh riêng, khác biệt #17) |
| 6 | [Xuất tệp, AI và chatbot](./phase-06-exports-and-ai.md) | 2, 3, 4 | Done (Gemini thật: pending) |
| 7 | [Chat thời gian thực](./phase-07-realtime-chat.md) | 2, 3 | Done |
| 8 | [Tích hợp client và chuyển đổi](./phase-08-client-cutover-and-verification.md) | 3-7 | Partial — launcher + client đã đổi; E2E đạt với bản web (Linux, Windows) và bản desktop Tauri (Windows); còn chờ SMTP/Gemini thật và dữ liệu thật |

## Dependencies

- Quyền truy cập bản sao dữ liệu vận hành và uploads đã được phép dùng; nếu không có, kiểm thử dữ liệu thật giữ trạng thái pending.
- PHP 8.3+, Composer, extension cần cho SQLite, ảnh và xuất tệp; môi trường chạy HTTP và WebSocket PHP.
- SMTP cho OTP và Gemini API cho AI chỉ khi kiểm thử tích hợp tương ứng được cho phép; thiếu quyền truy cập không được ghi là đã xác minh.

## Acceptance criteria

- [ ] Ma trận route, JSON/status, quyền, tệp và WebSocket đối chiếu với mã nguồn và client; mọi khác biệt được chấp nhận rõ.
- [ ] 18 bảng và dữ liệu được chuyển trên bản sao với kiểm tra số lượng, khóa ngoại, JSON, thời gian, mật khẩu/OTP và file path; phục hồi được từ backup.
- [ ] Các luồng nhập/xuất/hủy không tạo tồn âm hoặc nhân đôi giao dịch; FIFO và báo cáo khớp hành vi hiện tại, với sai lệch FIFO sẵn có được ghi nhận cho thay đổi riêng.
- [ ] API PHP yêu cầu passkey hợp lệ từ người dùng đã xác thực khi sửa/xóa kho; client gửi `X-Passkey` thật, không kiểm tra với mã cố định ở giao diện.
- [ ] React/Tauri chạy các luồng chính và chat bằng backend PHP; HTTP, WebSocket, export, upload và lỗi đều có kiểm thử hợp đồng.
- [ ] Quy trình khởi động, cutover và rollback được thử trên môi trường tương đương; chỉ kết luận production sau khi các cổng provider, dữ liệu và vận hành có bằng chứng.

## Nguồn

- Mốc khảo sát: commit `7499d982e49b1b64c5848d568019c33a82467bbc` từ [repo gốc](https://github.com/siinn1706/NT106_QuanLyKho); [snapshot IS207](https://github.com/siinn1706/IS207) có lịch sử độc lập.
- [Laravel 13 release notes](https://laravel.com/framework/docs/releases), [Laravel migrations](https://laravel.com/framework/docs/13.x/migrations), [Workerman requirements](https://manual.workerman.net/doc/en/install/requirement.html).

## Validation log

- Thực thi (2026-11-24): backend PHP ở `KhoHang_API/php/` (giữ tại đây thay vì dời vào `KhoHang_API/`, để bản FastAPI nằm nguyên chỗ làm đường rollback). `tests/contract/run.sh`: 227 bước HTTP+WS, 217 giống hệt, 10 khác biệt đã duyệt, 0 ngoài dự kiến; 18/18 bảng khớp; token FastAPI dùng được ở PHP; hash PHP được passlib xác minh. `php artisan test`: 11 test pass. Client `tsc` sạch. Chi tiết và giới hạn: [contract-matrix.md](./contract-matrix.md).
- Windows (2026-11-24, Windows 11, PHP 8.3.37 NTS): PHPUnit 20/20; `tests/e2e/run.sh` 7/7 sạch, sau khi sửa test để chờ hết request API thay vì chờ cố định (server PHP trên Windows xử lý tuần tự nên request bị huỷ khi chuyển trang) và dừng cả cây tiến trình khi kết thúc; WebSocket qua `rt:serve` đạt hello, từ chối token sai, nhận `inventory:updated`. Bộ so sánh FastAPI trên Windows: 232 bước, 216 giống hệt, 16 đã duyệt, 0 ngoài dự kiến, 18/18 bảng khớp. Bản desktop Tauri (build debug) chạy cùng E2E qua cổng debug WebView2: 7/7 sạch.
- Đồng bộ bảo mật, RBAC & tính năng mới (2026-12-19, Windows, PHP 8.3.38 NTS x64 + Composer 2.11.4 + Python 3.12.10 + Node.js v26.7.0 + Playwright Chromium): mở rộng đồng bộ lên 90 route HTTP, 19 bảng (`uploaded_files`, `users.token_version`, `items.purchase_price`, `items.image_url`), **6 file migration (1 schema gốc + 5 migration cộng thêm)**, chia sẻ `CORS_ALLOWED_ORIGINS` & `RT_WS_HOST=127.0.0.1` qua `KhoHang_API/.env`, bỏ `?passkey=`, và bổ sung báo cáo lợi nhuận FIFO. Kết quả thực thi động: `php artisan test` **PASS** (77 test: 76 passed, 1 skipped [`test_restore_rejects_symlinks_in_backup` cần quyền symlink Windows], 788 assertions); `tests/contract/run.sh` **PASS** (`test_python_invariants.py` PASS; 303 bước HTTP+WS: 297 giống hệt, 6 khác biệt đã duyệt theo 12 mục `EXPECTED_DIFF_CHECKS`, 0 ngoài dự kiến, 0 `mandatory_failures`; 19/19 bảng khớp; cross-compat JWT HTTP 200 & bcrypt `True`; rollback PHP→FastAPI PASS cho `items`/`expiry_date`, FIFO, `profit-analysis` và `token_version`); `tests/e2e/run.sh` (web Vite + PHP `:8000` + Workerman `:8001`) **PASS** (8 luồng / 22/22 kiểm tra PASS, 0 lỗi console/HTTP); `UI_Desktop` `npx tsc --noEmit`, `npx vite build` và `npm audit --omit=dev` (0 lỗ hổng) **PASS**. Còn chờ kiểm thử tích hợp với SMTP thật, Gemini thật và dữ liệu vận hành thật.

- Đã xác nhận: repo mới tên `siinn1706/IS207`, `Public`, xuất bản dưới dạng snapshot đã dọn dữ liệu upload/thông tin admin mẫu; không đẩy lịch sử gốc.
- Đã xác nhận: giữ FIFO hiện tại trong lần chuyển PHP; sửa giá vốn bằng thay đổi riêng.
- Đã chấp thuận: Laravel 13 + Workerman giữ giao thức WebSocket cũ; trong lần chuyển PHP, sửa khoảng trống passkey của thao tác sửa/xóa kho bằng kiểm tra phía API và gửi `X-Passkey` từ client.
- Kiểm chứng nguồn: 83 route HTTP, 1 WebSocket, 18 bảng; SQLite bị ép trong `database.py`; client có URL API viết cứng và kiểm tra passkey `123456` ở UI trong khi route sửa/xóa kho chỉ yêu cầu auth. Đây là sai lệch hiện có cần sửa theo quyết định trên.
- Kiểm tra cấu trúc: `ak plan validate` và `ak plan parse` đều pass; mọi liên kết tương đối trong kế hoạch đã được kiểm tra tồn tại.
- Rà soát toàn kế hoạch: quyết định framework không còn để mở; ngoại lệ passkey chỉ áp dụng cho sửa/xóa kho; FIFO vẫn giữ hành vi cũ. Không còn mô tả mâu thuẫn giữa các phase.

<!-- slug: migrate-khohang-api-to-php -->
