<div align="center">

![Repo Badge](https://img.shields.io/badge/NT106_Quan_Ly_Kho_NHOM12-16a34a?style=for-the-badge&logo=github&logoColor=white)

# 📦 Ứng dụng Quản lý Nhập Xuất Kho
### NT106_QuanLyKho_Nhom12

**IS207:** Bản chụp từ [NT106_QuanLyKho tại commit `7499d98`](https://github.com/siinn1706/NT106_QuanLyKho/commit/7499d982e49b1b64c5848d568019c33a82467bbc), đã bỏ dữ liệu upload và thông tin admin mẫu khỏi bản công khai. Backend đã chuyển sang **PHP (Laravel 13 + Workerman)** theo [kế hoạch](plans/260924-0634-migrate-khohang-api-to-php/plan.md); xem [hướng dẫn backend PHP](docs/php-backend.md) và [ma trận hợp đồng](plans/260924-0634-migrate-khohang-api-to-php/contract-matrix.md). Bản FastAPI giữ lại để rollback.

[![License](https://img.shields.io/badge/License-MIT-green?style=flat-square&logo=opensourceinitiative&logoColor=white)](LICENSE)
![PHP](https://img.shields.io/badge/Backend-Laravel_%7C_PHP_8.3-777BB4?style=flat-square&logo=php&logoColor=white)
![React](https://img.shields.io/badge/Frontend-React_%7C_Tauri-61DAFB?style=flat-square&logo=react&logoColor=black)
![Status](https://img.shields.io/badge/Status-Active-brightgreen?style=flat-square)

<p><b>Mục tiêu:</b> Ứng dụng quản lý tồn kho hiệu quả với nhập/xuất hàng, tính toán COGS theo FIFO, báo cáo lợi nhuận chính xác và trợ lý AI tích hợp.</p>

</div>

---

## 🔸 Tóm tắt nhanh
- **Hệ thống 2 thành phần**: Backend PHP (Laravel HTTP + Workerman WebSocket) + Frontend React/Tauri (Desktop + Web Dev Server)
- **Xác thực**: JWT + OTP email, Passkey cho thao tác nguy hiểm, RBAC (Admin/Manager/Staff)
- **Quản lý kho**: Sản phẩm (ảnh WebP, giá mua/giá bán, hạn sử dụng), nhà cung cấp, nhiều kho; phiếu nhập/xuất, hủy phiếu an toàn, cập nhật tồn theo kho
- **Báo cáo & FIFO**: COGS tự động bằng FIFO 2 bước, báo cáo phân tích lợi nhuận theo sản phẩm/kho/tháng (`GET /reports/profit-analysis`), xuất Excel/PDF an toàn
- **Tính năng AI**: Chatbot Gemini (có giới hạn tốc độ & độ dài prompt), Chat realtime WebSocket, Upload tệp
- **Tìm kiếm**: Global search thoát ký tự đại diện LIKE, phục vụ uploads có kiểm soát quyền (`chat_files` & `rt_files` yêu cầu JWT + quyền sở hữu/thành viên)

## 🟢 Nhóm phát triển (NT106 - UIT)
| STT | Họ và tên | MSSV | Vai trò |
|:---:|:---:|:---:|:---|
| 1 | **Hoàng Xuân Minh Trí** | 24521829 | Fullstack / Leader |
| 2 | **Trương Minh Thái** | 24521599 | Frontend Dev |
| 3 | **Nguyễn Võ Minh Trí** | 24521840 | Backend Dev |
| 4 | **Nguyễn Văn Nam** | 24521120 | Fullstack |

## 🔴 Nhóm phát triển (IS207 - UIT)
| STT | Họ và tên | MSSV | Vai trò |
|:---:|:---:|:---:|:---|
| 1 | **Hoàng Xuân Minh Trí** | 24521829 | Fullstack / Leader |
| 2 | **Lê Hoàng Việt** | 23521778 | Backend Dev |
| 3 | **Nguyễn Văn Nam** | 24521120 | Fullstack |

## ✨ Tính năng chính

### 📦 Quản lý hàng hóa
- Sản phẩm với danh mục, giá mua (`purchase_price`) / giá bán (`price`), ảnh sản phẩm WebP (upload tối đa 10 MB, tự động nén tối đa 800px), hạn sử dụng và định mức tồn tối thiểu
- Nhà cung cấp liên kết với sản phẩm
- Nhiều kho với kiểm soát tồn khả dụng theo từng kho
- Cảnh báo tồn thấp, tìm kiếm nâng cao

### 📑 Nghiệp vụ kho
- Phiếu nhập hàng (Purchase Orders)
- Phiếu xuất hàng (Sales Orders)
- Hủy phiếu nguyên tử với kiểm tra tiêu thụ FIFO và log chi tiết
- Cập nhật tồn kho tức thời qua WebSocket
- Lịch sử giao dịch đầy đủ

### 💰 Báo cáo & FIFO
- **FIFO Inventory Valuation**: Tính COGS tự động bằng FIFO 2 bước theo từng lô nhập
- Lợi nhuận gộp = Doanh thu bán hàng - COGS FIFO (`GET /reports/profit-analysis`)
- Tab **Lợi nhuận (FIFO)** trên trang Báo cáo và thẻ KPI lợi nhuận trên Dashboard
- Phân tích lợi nhuận theo từng sản phẩm, từng kho và biểu đồ theo tháng
- Định giá tồn kho thực tế theo lô FIFO trên toàn bộ các kho
- Xuất phiếu nhập/xuất Excel (chống Formula Injection) và PDF (hỗ trợ cả Tauri desktop và trình duyệt web)

### 🔒 Bảo mật & Phân quyền
- JWT (`HS256`, yêu cầu `JWT_SECRET >= 32` ký tự, fail-closed trên cả PHP và FastAPI) với cơ chế thu hồi phiên theo `users.token_version`
- OTP email băm HMAC-SHA256 tách miền (`otp-v1`), xác thực nguyên tử chống tái sử dụng
- Passkey bắt buộc truyền qua header `X-Passkey` cho các thao tác hủy/xóa/phân quyền (khóa tạm 5 phút sau 5 lần nhập sai)
- Phân quyền RBAC 3 cấp (`admin > manager > staff`) thực thi đồng bộ ở Backend API và giao diện Frontend

### 🤖 AI & Chat
- Chatbot Gemini hỗ trợ hướng dẫn sử dụng
- Chat realtime qua WebSocket
- Upload tệp trong chat
- Thông báo tức thời

### 🔍 Tìm kiếm & UX
- Global search toàn hệ thống
- Gợi ý nhanh, autocomplete
- Dark/Light theme, customize chat wallpaper
- Responsive Desktop/Web

## 🏗️ Kiến trúc & thư mục
```tree
NT106_QuanLyKho/
├─ KhoHang_API/          # Backend: dữ liệu SQLite, uploads, template Excel
│  ├─ php/               # Backend PHP (Laravel 13 + Workerman) - mặc định
│  ├─ app/               # Backend FastAPI cũ (giữ để rollback)
│  ├─ data/              # Thư mục dữ liệu, uploads (tự tạo nếu chưa có)
│  └─ .env.example       # Cấu hình backend mẫu
├─ UI_Desktop/           # Frontend React + Tauri (desktop), Vite + Tailwind
│  ├─ src/               # UI, features, hooks, services
│  ├─ src-tauri/         # Cấu hình Tauri/Rust
│  └─ .env.example       # Cấu hình frontend mẫu
├─ start_app.bat         # Chạy backend + frontend cùng lúc (Windows)
├─ start_backend.bat     # Chạy backend PHP (HTTP :8000 + WebSocket :8001)
├─ start_backend_python.bat # Chạy FastAPI cũ (rollback)
├─ start_frontend.bat    # Chạy Tauri dev
├─ start_client1.bat     # Chạy web dev tại port 5173
├─ start_client2.bat     # Chạy web dev tại port 5174
└─ README.md
```

## 🛠️ Yêu cầu
- PHP 8.3+ (pdo_sqlite, gd có WebP, mbstring, zip, xml) và Composer
- (Tuỳ chọn, chỉ để rollback/so sánh) Python 3.10+
- Node.js 18+ và npm
- Rust + Cargo (bắt buộc nếu chạy Tauri desktop)
- SMTP (Gmail) cho OTP email; khóa Gemini API cho chatbot (tùy chọn)
- SQLite (`KhoHang_API/data/data.db`)

## 🔧 Cấu hình môi trường
**Backend**: sao chép [KhoHang_API/.env.example](KhoHang_API/.env.example) thành `.env` và chỉnh:
- `JWT_SECRET` (**bắt buộc**, tối thiểu 32 ký tự ngẫu nhiên, không dùng giá trị mẫu — fail-closed khi khởi chạy), `JWT_ALGORITHM`, `JWT_EXP_DAYS`
- `CORS_ALLOWED_ORIGINS` (tùy chọn, phân tách bằng dấu phẩy; mặc định cho phép các origin dev cục bộ và `tauri://localhost` / `http://tauri.localhost`)
- `RT_WS_HOST` (mặc định `127.0.0.1`), `RT_WS_PORT` (mặc định `8001`), `KHOHANG_DATA_DIR` (tùy chọn, mặc định `KhoHang_API/data`)
- `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `FROM_EMAIL`
- `GEMINI_API_KEY` (tùy chọn, bật chatbot)

**Frontend**: sao chép [UI_Desktop/.env.example](UI_Desktop/.env.example) thành `.env` và chỉnh:
- `VITE_API_BASE_URL=http://localhost:8000` (hoặc URL deployment)
- `VITE_WS_URL` (tuỳ chọn, mặc định cùng host, cổng 8001)

## 🚀 Chạy nhanh (Windows)

### 1️⃣ Chạy toàn bộ (Simple)
```bash
start_app.bat
```
- Tự cài đặt dependencies
- Khởi động Backend PHP (HTTP port 8000, WebSocket port 8001)
- Khởi động Frontend Tauri Desktop

### 2️⃣ Chạy Backend & Frontend riêng biệt
```bash
# Terminal 1: Backend
start_backend.bat

# Terminal 2: Frontend
start_frontend.bat
```

### 3️⃣ Chạy Web Dev Server (thay Tauri)
```bash
# Terminal 1: Backend
start_backend.bat

# Terminal 2: Web Client (port 5173)
start_client1.bat

# Hoặc second client (port 5174)
start_client2.bat
```

## 🧩 Chạy thủ công (không dùng .bat)

### Backend (PHP)
```bash
cd KhoHang_API/php
composer install
cp .env.example .env && php artisan key:generate
php artisan khohang:upgrade      # sao lưu rồi migrate nếu cần
php artisan rt:serve             # WebSocket (cửa sổ riêng)
php artisan serve --port=8000    # HTTP API
```

### Backend FastAPI (rollback)
```bash
cd KhoHang_API

# Setup environment
python -m venv .venv
.venv\Scripts\activate  # Windows
# source .venv/bin/activate  # Linux/Mac

# Install & run (rollback mode, không bật --reload)
pip install -r requirements.txt
uvicorn app.main:app --host 127.0.0.1 --port 8000
```
- API docs (chỉ bản FastAPI): http://localhost:8000/docs

### Frontend (React + Tauri)
```bash
cd UI_Desktop

# Install dependencies
npm install

# Desktop (Tauri)
npm run tauri dev

# Hoặc Web Dev Server
npm run dev -- --port 5173 --host
```

## 🔧 Cấu hình

### Backend (.env)
```bash
cd KhoHang_API
cp .env.example .env
# Chỉnh sửa:
# - JWT_SECRET (bắt buộc >= 32 ký tự ngẫu nhiên; sinh nhanh bằng: python -c "import secrets; print(secrets.token_urlsafe(48))")
# - JWT_ALGORITHM, JWT_EXP_DAYS
# - CORS_ALLOWED_ORIGINS (tùy chọn, phân tách bằng dấu phẩy)
# - SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, FROM_EMAIL (OTP)
# - GEMINI_API_KEY (AI chatbot - optional)
```

### Frontend (.env)
```bash
cd UI_Desktop
cp .env.example .env
# Chỉnh sửa:
# - VITE_API_BASE_URL=http://127.0.0.1:8000
```

## 💾 Quản lý dữ liệu

### Cơ sở dữ liệu
- **SQLite** (duy nhất và mặc định): `KhoHang_API/data/data.db` (có thể đổi thư mục dữ liệu bằng `KHOHANG_DATA_DIR`, bật chế độ `WAL` và `busy_timeout=5000`)
- Gồm **19 bảng** và **6 file migration (1 schema gốc + 5 migration cộng thêm)**, tương thích hai chiều giữa PHP và FastAPI
- Chạy `php artisan khohang:upgrade` để sao lưu kèm SHA-256 trước khi áp dụng migration mới

### Uploads & Files
- Đường dẫn: `KhoHang_API/data/uploads/`
- Thư mục công khai (`/uploads/{folder}/{filename}`): `avatars`, `chatbot`, `items`, `logos` (gắn `X-Content-Type-Options: nosniff` và `Content-Security-Policy: default-src 'none'; sandbox`)
- Thư mục riêng tư (`chat_files`, `rt_files`): **yêu cầu JWT Bearer** và kiểm tra chủ sở hữu qua bảng `uploaded_files` hoặc thành viên hội thoại; trình duyệt/UI tải qua `AuthenticatedMedia`
- Thư mục tạo tự động lần đầu chạy

## 🌿 Branching Strategy
- `main`: Production ready
- `dev`: Development branch
- `feat/<tên-tính-năng>`: Feature branches
- Tạo PR để merge vào `dev` trước

## 📝 Script Utilities

### Backend
- `KhoHang_API/seed_admin.py`: Tạo tài khoản Admin thử nghiệm bằng thông tin nhập tương tác (kiểm định dạng email, giới hạn 72 byte UTF-8 của bcrypt và mã Passkey đúng 6 chữ số `0-9`); không có mật khẩu mặc định
- `KhoHang_API/reset_database.py --confirm-wipe <đường-dẫn-data.db> [--wipe-uploads]`: Xóa dữ liệu bảng (tự tạo bản sao lưu `.bak` trước khi xóa, chỉ dùng cho phát triển)
- `php artisan khohang:backup` / `php artisan khohang:restore`: Sao lưu `VACUUM INTO` + uploads kèm manifest SHA-256 và khôi phục an toàn
- `php artisan khohang:upgrade`: Sao lưu tự động trước khi chạy migration còn thiếu

### Frontend (`UI_Desktop/`)
- `npm run dev`: Chạy Vite dev server
- `npm run build`: Kiểm tra kiểu TypeScript (`tsc`) và build production (`vite build`)
- `npm run preview`: Xem trước bản build production
- `npm run tauri`: Chạy lệnh Tauri CLI (`dev`, `build`)

## 🐛 Troubleshooting

| Vấn đề | Giải pháp |
|--------|----------|
| `ModuleNotFoundError: No module named 'app'` | Chạy từ thư mục `KhoHang_API` |
| `CORS error` | Kiểm tra `VITE_API_BASE_URL` trong `.env` frontend |
| `SQLite database is locked` | Đóng terminal khác chạy backend, restart |
| `Port 8000/5173 already in use` | Đổi port hoặc kill process đang dùng |
| `Missing .env file` | Copy `.env.example` → `.env` |

## 📚 Tài liệu chi tiết

### Backend Architecture
- **Models**: Database schemas (Product, Warehouse, StockIn/Out, User, etc)
- **Routes**: Auth, User, Inventory, Export, Chatbot, Chat realtime
- **Services**: Inventory valuation (FIFO), Export, Search, AI client
- **RBAC**: Role-based access control middleware
- **Security**: JWT, OTP, Passkey validation

### Frontend Architecture
- **Features**: Auth, Dashboard, Items, Stock, Warehouses, Suppliers, Reports
- **Components**: Layout, Chat, Theme, UI utilities
- **State**: Zustand stores (auth, chat, notifications, theme)
- **Services**: API client, WebSocket chat, Authentication
- **Themes**: Customizable chat wallpapers, dark/light modes

## 🎓 FIFO Inventory Valuation

Hệ thống tính **COGS (Cost of Goods Sold)** theo FIFO:
```
Nhập 10x @ 100k, nhập 10x @ 150k
Xuất 15x @ 200k
→ COGS = 10×100k + 5×150k = 1,750k
→ Lợi nhuận = (15×200k) - 1,750k = 1,250k ✓
```

Mỗi phiếu xuất lưu giá vốn FIFO theo từng dòng hàng (trường `cost`) cùng phân bổ lô đã lấy (trường `fifo`), nên hủy một phiếu xuất chỉ trả lại đúng các lô của phiếu đó, hủy phiếu nhập bị chặn `409 Conflict` nếu lô đã được tiêu thụ FIFO, và phần tính theo giá niêm yết (khi hết lô) không tiêu thụ lô nhập về sau. Endpoint `GET /reports/profit-analysis`, tab **Lợi nhuận (FIFO)** trong `Reports_Page`, và thẻ KPI trên `Dashboard_Page` tổng hợp trực tiếp doanh thu, giá vốn FIFO, lợi nhuận gộp, biên lợi nhuận và giá trị tồn kho FIFO trên toàn bộ các kho.

## 🤝 Đóng góp
- Fork dự án
- Tạo nhánh `feat/<tên-tính-năng>`
- Commit changes với message rõ ràng
- Push & tạo Pull Request
- Chờ review & merge

## 📄 License
MIT License - Tự do sử dụng và phân phối

---

<div align="center">
  <b>Dự án môn học NT106 - UIT</b><br>
  <i>Ứng dụng Quản lý Nhập Xuất Kho</i><br>
  <b>2025</b>
</div>
