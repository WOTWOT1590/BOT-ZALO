# Multi-Bot Manager & Runner (Zalo Bot Manager)

Nền tảng quản lý và điều phối đa bot tập trung trên một backend duy nhất (**Node.js + Express + PostgreSQL**, sẵn sàng deploy lên **Render**), có giao diện web SSR để tạo, chọn, bật/tắt tức thì và nạp code xử lý cho từng bot (Zalo Bot API, Zalo OA v3, Telegram Bot API, Webhook).

## Tính năng chính
- **Đa nền tảng trên một hệ thống:** Mỗi bot có `slug` endpoint riêng (`/webhook/:slug`), cấu hình nền tảng (`zalo`, `zalo_oa`, `telegram`, `webhook`), và token mã hóa AES-256-GCM lưu trong PostgreSQL.
- **Bật/tắt & cập nhật code tức thì:** Sửa code trực tiếp trên web UI và lưu vào PostgreSQL — có hiệu lực ngay lập tức không cần tách server hay redeploy.
- **Thực thi cô lập (`node:vm` Sandbox):** Chặn `process`, `require`, `eval`, `new Function`; giới hạn thời gian thực thi; hỗ trợ `kv` (lưu state theo bot vào PostgreSQL), `utils.buildVietQR`, `utils.randomKey`, `http.fetchJson` (chặn SSRF nội bộ).
- **Test Simulator (Dry-Run):** Chạy thử lệnh bot ngay trên giao diện quản trị trước khi bật thật.
- **Theo dõi log & bảo mật:** Ghi `bot_logs` (webhook, toggle, code_update, test, error) vào PostgreSQL; bảo vệ trang quản trị bằng session auth lưu trong PostgreSQL (`connect-pg-simple`).

## Chạy Local

1. Tạo file `.env` từ `.env.example`:
   ```bash
   cp .env.example .env
   ```
2. Đảm bảo PostgreSQL đang chạy và cập nhật `DATABASE_URL` trong `.env`.
3. Cài đặt & khởi chạy:
   ```bash
   npm install
   npm start
   ```
4. Mở `http://localhost:3000` và đăng nhập bằng `ADMIN_USERNAME` / `ADMIN_PASSWORD` trong `.env`.
   - Khi DB trống, hệ thống tự động seed 3 bot mẫu: `zalo-ban-hang`, `zalo-tao-tool`, `zalo-quan-ly-nhom`.

## Chạy Test
```bash
npm test
```

## Deploy lên Render
Repo đã có sẵn `render.yaml` (Render Blueprint):
1. Push thư mục lên GitHub/GitLab.
2. Trên Render Dashboard chọn **New > Blueprint** và trỏ tới repo.
3. Nhập `ADMIN_PASSWORD` khi được hỏi — Render sẽ tự tạo PostgreSQL + Web Service và cấp `DATABASE_URL`, `SESSION_SECRET`, `ENCRYPTION_KEY`.
4. Cấu hình Webhook URL của từng bot trên Zalo/Telegram trỏ về `https://<your-render-app>.onrender.com/webhook/<slug>`.
