### 1. Cách hoạt động của Server Bot
Server hoạt động theo kiến trúc Multi-Bot & Multi-Script Event-Driven Runner: một máy chủ quản lý nhiều Bot Zalo, mỗi Bot lưu nhiều kịch bản code độc lập và chỉ kích hoạt 1 kịch bản tại một thời điểm. Toàn bộ vòng đời từ lúc server khởi động đến lúc trả lời tin nhắn Zalo đi qua 5 giai đoạn:

#### Giai đoạn 1: Khởi động Server & Nhận diện lưu trữ
1. Server kiểm tra biến môi trường DATABASE_URL:
   - Có DATABASE_URL: kết nối PostgreSQL (pg.Pool), tự động tạo 4 bảng (bots, scripts, kv_store, execution_logs) và nạp dữ liệu vào bộ nhớ đệm.
   - Không có DATABASE_URL: tự động tạo thư mục data/ và nạp tệp data/bot_manager.json kèm bot mặc định default.
2. Server nạp khóa quản trị ADMIN_PASS, UID Admin gốc OWNER_ADMIN_UID (fddd835f9800715e2811) và mở cổng HTTP Express (PORT).

#### Giai đoạn 2: Tiếp nhận Webhook & Kiểm tra bảo mật
1. Zalo Bot Platform gửi yêu cầu HTTP POST /webhook/:botId (hoặc /webhook cho bot default) kèm payload JSON khi có tin nhắn hoặc @mention.
2. Xác thực nguồn gửi: đối chiếu header x-bot-api-secret-token với secret_token của bot qua hàm băm SHA-256 và crypto.timingSafeEqual. Sai trả về 401 Unauthorized.
3. Phản hồi nhanh chống retry: trả về HTTP 200 OK ({ ok: true }) ngay trước khi chạy script để Zalo không gửi lặp khi xử lý AI hoặc tạo QR mất 2-5 giây.
4. Lọc trùng lặp: trích xuất message_id; nếu đã tồn tại trong Map cache (tối đa 500 ID gần nhất trong 10 phút) thì bỏ qua ngay.

#### Giai đoạn 3: Chuẩn hóa dữ liệu đầu vào & Phân luồng lệnh
1. Bóc tách JSON từ Zalo (body.message, body.result?.message, body.data?.message) thành object event thống nhất: text, chatId, senderId, senderName, chatType (PRIVATE hoặc GROUP), messageId, eventName, raw.
2. Kiểm tra trạng thái Bot: nếu bot.enabled === false thì ghi log bỏ qua và dừng.
3. Lệnh điều khiển hệ thống từ Admin gốc (OWNER_ADMIN_UID = fddd835f9800715e2811):
   - /scripts: trả thẳng danh sách kịch bản của bot kèm trạng thái [ĐANG BẬT], không cần chạy VM.
   - /switch <script_id>: cập nhật active_script_id sang <script_id>, lưu DB và báo xác nhận trên Zalo.
4. Nạp kịch bản đang bật theo bot.active_script_id. Nếu chưa bật kịch bản nào thì dừng và ghi log info.

#### Giai đoạn 4: Thực thi cô lập trong VM Sandbox
1. Tạo ngữ cảnh cô lập bằng vm.createContext(sandbox) cho từng request.
2. Chặn tuyệt đối các đối tượng hệ thống nguy hiểm: process, require, module, fs, child_process.
3. Cung cấp bộ SDK nội bộ cho script:
   - event: dữ liệu tin nhắn hoặc sự kiện đã chuẩn hóa.
   - api: gọi Zalo Bot API (sendMessage, sendPhoto, sendSticker, sendVoice, sendFile, sendChatAction, call) gắn sẵn bot.bot_token và timeout 10000ms.
   - kv: lưu trữ bền vững (get, set, del) gắn phạm vi (bot_id, script_id).
   - http & fetch: gọi API ngoài (VietQR, Gemini AI, wttr.in) có AbortSignal.timeout(10000).
   - env: biến môi trường riêng của bot cấu hình trên Web Dashboard.
   - reply: hàm trả lời nhanh chống gửi trùng 2 lần trong 1 lượt chạy.
4. Giới hạn vòng lặp đồng bộ timeout: 5000ms để ngăn treo CPU.

#### Giai đoạn 5: Ghi nhận nhật ký & Đồng bộ quản trị
- Đo thời gian thực thi (ms), đếm số lần gọi API Zalo, thu thập lỗi runtime và ghi vào execution_logs (giữ tối đa 200 log gần nhất mỗi bot).
- Web Dashboard (/) hỗ trợ sửa code, bật/tắt kịch bản, xem dữ liệu kv, đồng bộ Webhook lên Zalo (setWebhook) và chạy thử giả lập (Dry Run / Live Send).

### 2. Kiến trúc lưu trữ kép (PostgreSQL & JSON Local)
- Chuyển đổi tự động: có DATABASE_URL chạy PostgreSQL; không có chạy tệp data/bot_manager.json với hàng đợi ghi tuần tự writeQueue.
- 4 bảng dữ liệu:
  - bots: id (PK), name, bot_token, secret_token, active_script_id, enabled, env_json, updated_at.
  - scripts: id (PK), bot_id (FK -> bots.id ON DELETE CASCADE), title, description, code, version, updated_at.
  - kv_store: (bot_id, script_id, k) (Composite PK), v (JSONB), updated_at.
  - execution_logs: id (PK tự tăng), bot_id, script_id, script_title, status, duration_ms, detail, created_at.

### 3. Toàn bộ API & Giao thức kỹ thuật
#### A. Outbound APIs (Server gọi ra ngoài)
- Zalo Bot Platform (https://bot-api.zaloplatforms.com/bot{TOKEN}/{METHOD} - POST JSON):
  - Gửi tin & media: sendMessage, sendPhoto, sendSticker, sendVoice, sendFile, sendChatAction, call(method, body).
  - Quản trị Bot: getMe, setWebhook, getWebhookInfo, deleteWebhook.
- Dịch vụ tích hợp cho Script:
  - Ảnh QR chuyển khoản: https://img.vietqr.io/image/{BANK_BIN}-{ACCOUNT_NO}-{TEMPLATE}.png
  - AI Gemini: https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent
  - Thời tiết: https://wttr.in/{CITY}?format=j1

#### B. Internal REST APIs (Web Dashboard - yêu cầu header x-admin-key)
- GET /api/overview?botId=...: Lấy danh sách bots, scripts, logs, chế độ storage.
- POST /api/bots & DELETE /api/bots/:botId: Tạo, cập nhật, xóa bot (không cho xóa bot default).
- POST /api/bots/:botId/zalo-sync: Gọi getMe kiểm tra token và setWebhook gắn URL webhook lên Zalo.
- POST /api/scripts & DELETE /api/scripts/:scriptId: Lưu, sửa, xóa script; xóa script đang chạy tự động làm rỗng active_script_id.
- POST /api/bots/:botId/activate: Đổi nóng active_script_id cho bot.
- POST /api/bots/:botId/test: Chạy giả lập sự kiện qua VM (dryRun: true chặn gửi tin thật nhưng trả về toàn bộ tin nhắn dự kiến).
- GET /api/kv/:botId/:scriptId & DELETE /api/kv/:botId/:scriptId/:key: Xem và xóa khóa dữ liệu trong kv_store.
- GET /api/backup & POST /api/restore: Xuất và nhập toàn bộ dữ liệu hệ thống dạng JSON.

#### C. External Bank Ingestion API (POST /api/money-received/:botId?)
- Mục đích: Nhận dữ liệu biến động số dư từ Termux Watcher trên Android, chống trùng lặp giao dịch, gửi thông báo biến động số dư trực tiếp về tài khoản Zalo của Admin (OWNER_ADMIN_UID = fddd835f9800715e2811) và kích hoạt VM Sandbox cho kịch bản shop tự động (nếu có).
- Endpoint: POST /api/money-received/:botId? (mặc định botId = default nếu bỏ trống).
- Headers bắt buộc:
  - Content-Type: application/json
  - x-webhook-secret: đối chiếu với process.env.BANK_WEBHOOK_SECRET hoặc bot.secret_token bằng crypto.timingSafeEqual; sai trả về 401 Unauthorized.
- Request Body JSON:
  {
    "txId": "sha256_unique_transaction_hash",
    "packageName": "com.vc.mb",
    "title": "Agribank",
    "content": "TK 3100xxxx123 +50,000VND luc 16/12/2026 09:10. SD: 1,250,000VND. ND: NAP1024",
    "timestamp": "1765851000000",
    "parsed": {
      "amount": 50000,
      "orderCode": "NAP1024"
    }
  }
- Validation:
  - txId: chuỗi không rỗng, tối đa 128 ký tự.
  - parsed.amount: số nguyên dương (> 0); nếu <= 0 trả về 400 Bad Request.
  - recipientUid: mặc định lấy env.ALERT_ADMIN_UID || OWNER_ADMIN_UID (fddd835f9800715e2811).
- Quy trình xử lý nội bộ:
  1. Chống trùng 2 tầng:
     - Tầng 1 (RAM): kiểm tra processedTxCache.has(txId) (Map lưu tối đa 1000 txId gần nhất).
     - Tầng 2 (DB/JSON): kiểm tra khóa tx:${txId} trong kv_store để không xử lý lặp sau khi server restart. Trùng trả về 200 OK ({ ok: true, txId, duplicate: true }).
  2. Gửi thông báo trực tiếp về Zalo Admin:
     - Gọi POST https://bot-api.zaloplatforms.com/bot${bot.bot_token}/sendMessage với AbortSignal.timeout(10000), chat_id là fddd835f9800715e2811.
     - Nội dung gửi gồm: số tiền (+amount VNĐ), mã đơn (orderCode), nguồn app (packageName), thời gian và nội dung giao dịch gốc (cắt tối đa 2000 ký tự).
  3. Kích hoạt VM Sandbox (nếu bot.active_script_id đang bật):
     - Đẩy sự kiện vào VM với event.eventName = "MONEY_RECEIVED" và event.money = { txId, amount, orderCode, packageName, timestamp } để kịch bản tự động duyệt đơn trong kv_store và phản hồi trạng thái qua reply().
  4. Ghi log: lưu vào execution_logs với script_title = "Bank Money Received Hook", thời gian xử lý duration_ms và chi tiết giao dịch.
- Response Codes:
  - 200 OK: { "ok": true, "txId": "...", "duplicate": false, "zaloSent": true, "scriptExecuted": true }
  - 400 Bad Request: { "ok": false, "error": "Invalid payload or amount <= 0" }
  - 401 Unauthorized: { "ok": false, "error": "Invalid webhook secret" }
  - 404 Not Found: { "ok": false, "error": "Bot not found or disabled" }
  - 502 Bad Gateway: { "ok": false, "error": "Failed to deliver message to Zalo Bot API" }

### 4. Kiểm tra các điểm dễ phát sinh lỗi & Cách xử lý
1. Xóa script đang được kích hoạt: tự động đặt active_script_id = '' thay vì trỏ vào ID không tồn tại.
2. Dữ liệu kv chồng chéo giữa các bộ code: khóa lưu trữ luôn gắn cả bot_id lẫn script_id.
3. Zalo gửi lặp Webhook hoặc tin nhắn dài > 2000 ký tự: chặn trùng bằng message_id cache và cắt chuỗi văn bản gửi đi ở ngưỡng 2000 ký tự.
4. Treo kết nối mạng làm đầy RAM: bọc AbortSignal.timeout(10000) cho mọi request fetch và giữ tối đa 200 dòng log gần nhất.
5. Termux gửi lặp thông báo biến động số dư hoặc server restart mất cache RAM: chặn trùng 2 tầng bằng Map trên RAM kết hợp khóa tx:${txId} trong kv_store trước khi gọi Zalo Bot API.
