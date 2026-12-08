const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { Pool } = require('pg');

const app = express();
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));

const PORT = Number(process.env.PORT || 3000);
const PANEL_KEY = String(process.env.PANEL_KEY || 'NMT-BOT-ZALO-11').trim();
const DATA_DIR = path.join(__dirname, 'data');
const STATE_FILE = path.join(DATA_DIR, 'zalo-bot-state.json');

// Chỉ cho phép các biến env cần thiết vào sandbox để tránh lộ DATABASE_URL / PANEL_KEY
const ALLOWED_ENV_KEYS = [
  'ZALO_BOT_TOKEN',
  'ZALO_SECRET_TOKEN',
  'VIETQR_BANK_ID',
  'VIETQR_ACCOUNT_NO',
  'VIETQR_TEMPLATE',
  'BOT_PREFIX',
  'CUSTOM_API_KEY',
  'CUSTOM_API_URL'
];

function buildSafeEnv() {
  const safe = {};
  for (const k of ALLOWED_ENV_KEYS) {
    if (typeof process.env[k] === 'string' && process.env[k].length > 0) {
      safe[k] = process.env[k];
    }
  }
  return safe;
}

const DEFAULT_HANDLER_CODE = `
const eventName = payload?.event_name || payload?.result?.event_name || '';
const msg = payload?.message || payload?.result?.message || {};
const chatId = msg?.chat?.id || msg?.from?.id || '';
const text = String(msg?.text || '').trim();
const senderName = msg?.from?.display_name || 'bạn';
const token = bot.token || env.ZALO_BOT_TOKEN || '';

if (!chatId) {
  log('Bỏ qua sự kiện không có chat.id:', eventName);
  return;
}

if (eventName && eventName !== 'message.text.received') {
  await sendText(chatId, 'Bot nhận sự kiện: ' + eventName + '. Hiện bot hỗ trợ tốt nhất tin nhắn văn bản.');
  return;
}

if (!text) {
  return;
}

const parts = text.split(/\\s+/);
const cmd = parts[0].toLowerCase();
const rest = text.slice(parts[0].length).trim();

if (cmd === '/start') {
  const out = rest
    ? 'Xin chào ' + senderName + '! Bạn vừa /start với nội dung: ' + rest
    : 'Xin chào ' + senderName + '! Gõ /start <nội dung>, /help hoặc /qr <số_tiền>.';
  await sendText(chatId, out);
  reply(out);
} else if (cmd === '/help') {
  const out = [
    'Danh sách lệnh ' + bot.name + ':',
    '/start <nội dung> - Chào & nhắc lại',
    '/qr <số_tiền> - Tạo link VietQR từ env',
    'Tin nhắn thường - Bot nhắc lại nội dung'
  ].join('\\n');
  await sendText(chatId, out);
  reply(out);
} else if (cmd === '/qr') {
  const amount = Math.max(1000, Number(rest.replace(/[^0-9]/g, '')) || 50000);
  const bank = env.VIETQR_BANK_ID || 'MB';
  const acc = env.VIETQR_ACCOUNT_NO || '0000000000';
  const tpl = env.VIETQR_TEMPLATE || 'compact2';
  const qrUrl = 'https://img.vietqr.io/image/' + bank + '-' + acc + '-' + tpl + '.png?amount=' + amount;
  const out = 'VietQR (' + amount.toLocaleString('vi-VN') + 'đ): ' + qrUrl;
  await sendText(chatId, out);
  reply(out);
} else {
  const out = 'Nhắc lại: ' + text + (token ? '' : ' [Lưu ý: chưa có ZALO_BOT_TOKEN]');
  await sendText(chatId, out);
  reply(out);
}
`.trim();

// Storage layer: ưu tiên PostgreSQL nếu có DATABASE_URL, fallback file JSON nếu chưa cấu hình DB
const usePg = Boolean(process.env.DATABASE_URL);
const pool = usePg
  ? new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false
    })
  : null;

function readJsonState() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(STATE_FILE)) {
    const initial = {
      bot: {
        id: 1,
        name: 'Zalo Bot NMT',
        bot_token: process.env.ZALO_BOT_TOKEN || '',
        secret_token: process.env.ZALO_SECRET_TOKEN || '',
        webhook_url: '',
        is_active: true,
        handler_code: DEFAULT_HANDLER_CODE,
        updated_at: new Date().toISOString()
      },
      logs: []
    };
    fs.writeFileSync(STATE_FILE, JSON.stringify(initial, null, 2), 'utf8');
    return initial;
  }
  return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
}

function writeJsonState(state) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf8');
}

async function initStorage() {
  if (!usePg) {
    readJsonState();
    return;
  }
  await pool.query(`
    CREATE TABLE IF NOT EXISTS zalo_bot_config (
      id INTEGER PRIMARY KEY,
      name VARCHAR(120) NOT NULL,
      bot_token TEXT NOT NULL DEFAULT '',
      secret_token VARCHAR(256) NOT NULL DEFAULT '',
      webhook_url TEXT NOT NULL DEFAULT '',
      is_active BOOLEAN NOT NULL DEFAULT true,
      handler_code TEXT NOT NULL,
      updated_at TIMESTAMP NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS zalo_bot_logs (
      id SERIAL PRIMARY KEY,
      event_type VARCHAR(60) NOT NULL,
      detail TEXT NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT NOW()
    );
  `);

  const existing = await pool.query('SELECT id FROM zalo_bot_config WHERE id = 1');
  if (existing.rowCount === 0) {
    await pool.query(
      `INSERT INTO zalo_bot_config (id, name, bot_token, secret_token, webhook_url, is_active, handler_code)
       VALUES (1, $1, $2, $3, '', true, $4)`,
      [
        'Zalo Bot NMT',
        process.env.ZALO_BOT_TOKEN || '',
        process.env.ZALO_SECRET_TOKEN || '',
        DEFAULT_HANDLER_CODE
      ]
    );
  }
}

async function getBotConfig() {
  if (!usePg) {
    return readJsonState().bot;
  }
  const res = await pool.query('SELECT * FROM zalo_bot_config WHERE id = 1');
  return res.rows[0];
}

async function saveBotConfig(patch) {
  if (!usePg) {
    const st = readJsonState();
    st.bot = {
      ...st.bot,
      ...patch,
      updated_at: new Date().toISOString()
    };
    writeJsonState(st);
    return st.bot;
  }

  const current = await getBotConfig();
  const next = {
    name: patch.name !== undefined ? String(patch.name).trim() : current.name,
    bot_token: patch.bot_token !== undefined ? String(patch.bot_token).trim() : current.bot_token,
    secret_token: patch.secret_token !== undefined ? String(patch.secret_token).trim() : current.secret_token,
    webhook_url: patch.webhook_url !== undefined ? String(patch.webhook_url).trim() : current.webhook_url,
    is_active: patch.is_active !== undefined ? Boolean(patch.is_active) : Boolean(current.is_active),
    handler_code: patch.handler_code !== undefined ? String(patch.handler_code) : current.handler_code
  };

  await pool.query(
    `UPDATE zalo_bot_config
     SET name = $1, bot_token = $2, secret_token = $3, webhook_url = $4, is_active = $5, handler_code = $6, updated_at = NOW()
     WHERE id = 1`,
    [next.name, next.bot_token, next.secret_token, next.webhook_url, next.is_active, next.handler_code]
  );
  return await getBotConfig();
}

async function addLog(eventType, detail) {
  const cleanDetail = String(detail ?? '').slice(0, 3000);
  if (!usePg) {
    const st = readJsonState();
    st.logs.unshift({
      id: Date.now() + Math.floor(Math.random() * 1000),
      event_type: String(eventType),
      detail: cleanDetail,
      created_at: new Date().toISOString()
    });
    st.logs = st.logs.slice(0, 40);
    writeJsonState(st);
    return;
  }

  await pool.query(
    'INSERT INTO zalo_bot_logs (event_type, detail) VALUES ($1, $2)',
    [String(eventType), cleanDetail]
  );
  await pool.query(
    `DELETE FROM zalo_bot_logs
     WHERE id NOT IN (SELECT id FROM zalo_bot_logs ORDER BY id DESC LIMIT 40)`
  );
}

async function getLogs() {
  if (!usePg) {
    return readJsonState().logs;
  }
  const res = await pool.query(
    'SELECT id, event_type, detail, created_at FROM zalo_bot_logs ORDER BY id DESC LIMIT 40'
  );
  return res.rows;
}

// Zalo Bot Platform REST API helper: POST https://bot-api.zaloplatforms.com/bot<TOKEN>/<method>
async function callZaloApi(token, method, bodyObj = {}) {
  const cleanToken = String(token || '').trim();
  if (!cleanToken) {
    return { ok: false, error: 'Thiếu Bot Token' };
  }
  const url = `https://bot-api.zaloplatforms.com/bot${cleanToken}/${method}`;
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(bodyObj)
  });
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    return { ok: response.ok, status: response.status, raw: text };
  }
}

function parseCookies(req) {
  const header = req.headers.cookie || '';
  const map = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      map[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return map;
}

function createSessionToken() {
  return crypto
    .createHmac('sha256', PANEL_KEY)
    .update('nmt-panel-session-v1')
    .digest('hex');
}

function isAuthenticated(req) {
  const cookies = parseCookies(req);
  const expected = createSessionToken();
  const actual = String(cookies.nmt_auth || '');
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
}

function requirePanelAuth(req, res, next) {
  if (isAuthenticated(req)) return next();
  return res.redirect('/login');
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function timingSafeEqualStr(a, b) {
  const s1 = String(a ?? '');
  const s2 = String(b ?? '');
  if (!s1 || s1.length !== s2.length) return false;
  return crypto.timingSafeEqual(Buffer.from(s1), Buffer.from(s2));
}

async function executeBotHandler(bot, payload) {
  const effectiveToken = bot.bot_token || process.env.ZALO_BOT_TOKEN || '';
  const replies = [];
  const sentMessages = [];
  const safeEnv = buildSafeEnv();

  const sandbox = {
    payload,
    bot: {
      id: bot.id,
      name: bot.name,
      token: effectiveToken,
      is_active: bot.is_active
    },
    env: safeEnv,
    reply: (msg) => {
      replies.push(typeof msg === 'string' ? msg : JSON.stringify(msg));
    },
    log: (...args) => {
      replies.push('[LOG] ' + args.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' '));
    },
    sendText: async (chatId, text) => {
      const res = await callZaloApi(effectiveToken, 'sendMessage', {
        chat_id: String(chatId),
        text: String(text ?? '').slice(0, 2000)
      });
      sentMessages.push({ chat_id: String(chatId), text: String(text ?? '').slice(0, 2000), apiRes: res });
      return res;
    },
    zaloApi: async (method, bodyObj = {}) => {
      return await callZaloApi(effectiveToken, method, bodyObj);
    },
    fetch,
    URL,
    URLSearchParams,
    Buffer,
    console: {
      log: (...args) => replies.push('[LOG] ' + args.join(' ')),
      warn: (...args) => replies.push('[WARN] ' + args.join(' ')),
      error: (...args) => replies.push('[ERR] ' + args.join(' '))
    }
  };

  const wrappedCode = `
    (async () => {
      ${bot.handler_code}
    })();
  `;

  const script = new vm.Script(wrappedCode, { filename: 'zalo-bot-handler.vm.js' });
  const ctx = vm.createContext(sandbox);
  await script.runInContext(ctx, { timeout: 5000 });
  return { replies, sentMessages };
}

app.get('/health', (_req, res) => {
  res.status(200).json({ ok: true, service: 'zalo-bot-controller', storage: usePg ? 'postgres' : 'json' });
});

app.get('/login', (req, res) => {
  if (isAuthenticated(req)) return res.redirect('/');
  const errMsg = req.query.err ? 'Sai key truy cập bảng điều khiển.' : '';
  res.status(200).send(`<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Đăng nhập bảng điều khiển Zalo Bot</title>
  <style>
    body { font-family: Arial, sans-serif; background: #090d16; color: #e2e8f0; display:flex; justify-content:center; align-items:center; min-height:100vh; margin:0; padding:16px; }
    .box { width:100%; max-width:400px; background:#111827; border:1px solid #1f2937; border-radius:12px; padding:24px; }
    h2 { margin:0 0 8px 0; font-size:20px; }
    p { margin:0 0 16px 0; color:#94a3b8; font-size:13px; }
    input { width:100%; box-sizing:border-box; padding:10px 12px; border-radius:8px; border:1px solid #374151; background:#030712; color:#fff; margin-bottom:14px; font-family:monospace; }
    button { width:100%; padding:10px; border-radius:8px; border:none; background:#2563eb; color:#fff; font-weight:bold; cursor:pointer; }
    button:hover { background:#1d4ed8; }
    .err { color:#f87171; font-size:13px; margin-bottom:12px; }
  </style>
</head>
<body>
  <form class="box" method="POST" action="/login">
    <h2>Zalo Bot Control Panel</h2>
    <p>Nhập Key truy cập để mở bảng điều khiển bot.</p>
    ${errMsg ? `<div class="err">${escapeHtml(errMsg)}</div>` : ''}
    <input type="password" name="access_key" placeholder="Nhập Key truy cập..." required autofocus />
    <button type="submit">Mở bảng điều khiển</button>
  </form>
</body>
</html>`);
});

app.post('/login', (req, res) => {
  const inputKey = String(req.body.access_key || '').trim();
  if (!timingSafeEqualStr(inputKey, PANEL_KEY)) {
    return res.redirect('/login?err=1');
  }
  res.cookie('nmt_auth', createSessionToken(), {
    httpOnly: true,
    sameSite: 'lax',
    secure: req.protocol === 'https' || req.headers['x-forwarded-proto'] === 'https',
    maxAge: 7 * 24 * 60 * 60 * 1000
  });
  return res.redirect('/');
});

app.post('/logout', (req, res) => {
  res.clearCookie('nmt_auth');
  return res.redirect('/login');
});

app.get('/', requirePanelAuth, async (req, res) => {
  try {
    const bot = await getBotConfig();
    const logs = await getLogs();
    const proto = req.headers['x-forwarded-proto'] || req.protocol || 'https';
    const host = req.headers.host || 'localhost:' + PORT;
    const defaultWebhookUrl = `${proto}://${host}/webhook/zalo`;

    const safeEnvPreview = buildSafeEnv();
    const envRowsHtml = ALLOWED_ENV_KEYS.map((k) => {
      const hasVal = Boolean(safeEnvPreview[k]);
      return `<tr>
        <td><code>${escapeHtml(k)}</code></td>
        <td>${hasVal ? '<span class="ok">Đã đặt</span>' : '<span class="muted">Chưa đặt</span>'}</td>
      </tr>`;
    }).join('');

    const logsHtml = logs.length
      ? logs.map((l) => `
          <div class="log-item">
            <div class="log-meta">
              <strong>${escapeHtml(l.event_type)}</strong>
              <span>${escapeHtml(new Date(l.created_at).toLocaleString('vi-VN'))}</span>
            </div>
            <pre>${escapeHtml(l.detail)}</pre>
          </div>
        `).join('')
      : '<div class="muted">Chưa có log hoạt động.</div>';

    res.status(200).send(`<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Điều khiển Zalo Bot</title>
  <style>
    body { font-family: Arial, sans-serif; background:#090d16; color:#e2e8f0; margin:0; padding:18px; }
    .wrap { max-width:1220px; margin:0 auto; }
    .topbar { display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:10px; margin-bottom:18px; background:#111827; padding:14px 18px; border-radius:12px; border:1px solid #1f2937; }
    .badge { padding:4px 10px; border-radius:999px; font-size:12px; font-weight:bold; }
    .on { background:#064e3b; color:#6ee7b7; }
    .off { background:#450a0a; color:#fca5a5; }
    .grid { display:grid; grid-template-columns: 1.35fr 1fr; gap:18px; }
    @media (max-width: 900px) { .grid { grid-template-columns: 1fr; } }
    .card { background:#111827; border:1px solid #1f2937; border-radius:12px; padding:16px; margin-bottom:18px; }
    h2, h3 { margin:0 0 12px 0; font-size:17px; }
    label { display:block; font-size:13px; color:#cbd5e1; margin-bottom:4px; }
    input, textarea { width:100%; box-sizing:border-box; padding:9px 11px; border-radius:8px; border:1px solid #374151; background:#030712; color:#f8fafc; font-family:monospace; margin-bottom:12px; font-size:13px; }
    textarea.code { min-height:340px; line-height:1.45; tab-size:2; }
    .row { display:flex; gap:8px; flex-wrap:wrap; align-items:center; }
    button { padding:8px 14px; border-radius:8px; border:1px solid #374151; background:#1f2937; color:#fff; cursor:pointer; font-size:13px; }
    button:hover { background:#374151; }
    button.primary { background:#2563eb; border-color:#2563eb; font-weight:bold; }
    button.primary:hover { background:#1d4ed8; }
    button.warn { background:#b45309; border-color:#b45309; }
    table { width:100%; border-collapse:collapse; font-size:13px; }
    td, th { text-align:left; padding:6px 8px; border-bottom:1px solid #1f2937; }
    .ok { color:#34d399; }
    .muted { color:#94a3b8; font-size:13px; }
    .log-item { padding:8px 0; border-bottom:1px solid #1f2937; }
    .log-meta { display:flex; justify-content:space-between; font-size:12px; color:#93c5fd; margin-bottom:4px; }
    .log-item pre { margin:0; white-space:pre-wrap; word-break:break-word; font-size:12px; color:#cbd5e1; background:#030712; padding:8px; border-radius:6px; }
    .notice { background:#0f172a; border:1px solid #1e3a8a; color:#bfdbfe; padding:10px 12px; border-radius:8px; font-size:12px; margin-bottom:12px; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="topbar">
      <div class="row">
        <strong>${escapeHtml(bot.name)}</strong>
        <span class="badge ${bot.is_active ? 'on' : 'off'}">${bot.is_active ? 'ĐANG CHẠY' : 'ĐANG TẮT'}</span>
        <span class="muted">Webhook URL: <code>${escapeHtml(defaultWebhookUrl)}</code></span>
      </div>
      <div class="row">
        <form method="POST" action="/bot/toggle" style="margin:0;">
          <button type="submit" class="${bot.is_active ? 'warn' : 'primary'}">${bot.is_active ? 'Tắt bot' : 'Bật & Chạy bot'}</button>
        </form>
        <form method="POST" action="/logout" style="margin:0;">
          <button type="submit">Đăng xuất</button>
        </form>
      </div>
    </div>

    <div class="grid">
      <div>
        <div class="card">
          <h2>Cấu hình & Full Code Bot Đang Hoạt Động</h2>
          <form method="POST" action="/bot/save">
            <label>Tên bot</label>
            <input type="text" name="name" value="${escapeHtml(bot.name)}" required />

            <label>Bot Token (để trống nếu muốn dùng ZALO_BOT_TOKEN từ env)</label>
            <input type="text" name="bot_token" value="${escapeHtml(bot.bot_token)}" placeholder="Dán Bot Token Zalo hoặc để trống dùng env" />

            <label>Secret Token (8 - 256 ký tự, đối chiếu header X-Bot-Api-Secret-Token)</label>
            <input type="text" name="secret_token" value="${escapeHtml(bot.secret_token)}" placeholder="VD: my-secret-token-123456" />

            <label>Full Code xử lý (chạy trong VM, có sẵn payload, bot, env, sendText, zaloApi, reply, log)</label>
            <textarea class="code" name="handler_code" required>${escapeHtml(bot.handler_code)}</textarea>

            <div class="row">
              <button type="submit" class="primary">Lưu cấu hình & Code</button>
              <button type="submit" formaction="/bot/reset-code" onclick="return confirm('Khôi phục code mẫu mặc định?');">Reset code mẫu</button>
            </div>
          </form>
        </div>

        <div class="card">
          <h3>Điều khiển Zalo Webhook & API</h3>
          <div class="notice">
            Lưu ý: Zalo Bot Platform quy định <strong>setWebhook</strong> (Webhook) và <strong>getUpdates</strong> (Polling) loại trừ nhau. Khi bật Webhook ở đây, hãy tắt script polling local nếu đang chạy cùng token.
          </div>
          <form method="POST" action="/zalo/set-webhook">
            <label>Webhook URL (HTTPS công khai)</label>
            <input type="text" name="webhook_url" value="${escapeHtml(bot.webhook_url || defaultWebhookUrl)}" required />
            <div class="row">
              <button type="submit" class="primary">Đăng ký setWebhook</button>
              <button type="submit" formaction="/zalo/webhook-info">Kiểm tra getWebhookInfo</button>
              <button type="submit" formaction="/zalo/delete-webhook">Xóa deleteWebhook</button>
              <button type="submit" formaction="/zalo/get-me">Kiểm tra getMe</button>
            </div>
          </form>
        </div>
      </div>

      <div>
        <div class="card">
          <h3>Trạng thái biến môi trường (env) cho Bot</h3>
          <table>
            <thead><tr><th>Tên biến</th><th>Trạng thái</th></tr></thead>
            <tbody>${envRowsHtml}</tbody>
          </table>
        </div>

        <div class="card">
          <h3>Test gọi Handler / Gửi tin nhanh</h3>
          <form method="POST" action="/bot/test-run">
            <label>Payload JSON gửi vào bot (mô phỏng webhook Zalo)</label>
            <textarea name="test_payload" rows="7">{
  "event_name": "message.text.received",
  "message": {
    "message_id": "test-001",
    "text": "/start xin chao",
    "from": { "id": "user-test", "display_name": "Tester", "is_bot": false },
    "chat": { "id": "chat-test", "chat_type": "PRIVATE" }
  }
}</textarea>
            <button type="submit">Chạy thử Handler</button>
          </form>
        </div>

        <div class="card">
          <h3>Log hoạt động gần nhất</h3>
          ${logsHtml}
        </div>
      </div>
    </div>
  </div>
</body>
</html>`);
  } catch (err) {
    res.status(500).send('Lỗi hiển thị bảng điều khiển: ' + err.message);
  }
});

app.post('/bot/toggle', requirePanelAuth, async (_req, res) => {
  try {
    const bot = await getBotConfig();
    const updated = await saveBotConfig({ is_active: !bot.is_active });
    await addLog('bot_toggle', `Trạng thái bot: ${updated.is_active ? 'ĐANG CHẠY' : 'ĐANG TẮT'}`);
    return res.redirect('/');
  } catch (err) {
    return res.status(500).send('Lỗi đổi trạng thái bot: ' + err.message);
  }
});

app.post('/bot/save', requirePanelAuth, async (req, res) => {
  try {
    const name = String(req.body.name || '').trim() || 'Zalo Bot NMT';
    const botToken = String(req.body.bot_token || '').trim();
    const secretToken = String(req.body.secret_token || '').trim();
    const handlerCode = String(req.body.handler_code || '');

    if (secretToken && (secretToken.length < 8 || secretToken.length > 256)) {
      return res.status(400).send('secret_token phải có độ dài từ 8 đến 256 ký tự.');
    }

    await saveBotConfig({
      name,
      bot_token: botToken,
      secret_token: secretToken,
      handler_code: handlerCode
    });
    await addLog('config_saved', `Đã lưu cấu hình và code cho bot "${name}".`);
    return res.redirect('/');
  } catch (err) {
    return res.status(500).send('Lỗi lưu cấu hình: ' + err.message);
  }
});

app.post('/bot/reset-code', requirePanelAuth, async (_req, res) => {
  try {
    await saveBotConfig({ handler_code: DEFAULT_HANDLER_CODE });
    await addLog('code_reset', 'Đã khôi phục code mẫu mặc định.');
    return res.redirect('/');
  } catch (err) {
    return res.status(500).send('Lỗi reset code: ' + err.message);
  }
});

app.post('/zalo/set-webhook', requirePanelAuth, async (req, res) => {
  try {
    const bot = await getBotConfig();
    const token = bot.bot_token || process.env.ZALO_BOT_TOKEN || '';
    const secret = bot.secret_token || process.env.ZALO_SECRET_TOKEN || '';
    const webhookUrl = String(req.body.webhook_url || '').trim();

    if (!webhookUrl.startsWith('https://')) {
      return res.status(400).send('Webhook URL phải bắt đầu bằng https://');
    }
    if (secret.length < 8 || secret.length > 256) {
      return res.status(400).send('Cần nhập Secret Token từ 8 đến 256 ký tự trước khi gọi setWebhook.');
    }

    await saveBotConfig({ webhook_url: webhookUrl, secret_token: secret });
    const apiRes = await callZaloApi(token, 'setWebhook', {
      url: webhookUrl,
      secret_token: secret
    });
    await addLog('setWebhook', JSON.stringify(apiRes));
    return res.redirect('/');
  } catch (err) {
    return res.status(500).send('Lỗi gọi setWebhook: ' + err.message);
  }
});

app.post('/zalo/webhook-info', requirePanelAuth, async (_req, res) => {
  try {
    const bot = await getBotConfig();
    const token = bot.bot_token || process.env.ZALO_BOT_TOKEN || '';
    const apiRes = await callZaloApi(token, 'getWebhookInfo', {});
    await addLog('getWebhookInfo', JSON.stringify(apiRes));
    return res.redirect('/');
  } catch (err) {
    return res.status(500).send('Lỗi gọi getWebhookInfo: ' + err.message);
  }
});

app.post('/zalo/delete-webhook', requirePanelAuth, async (_req, res) => {
  try {
    const bot = await getBotConfig();
    const token = bot.bot_token || process.env.ZALO_BOT_TOKEN || '';
    const apiRes = await callZaloApi(token, 'deleteWebhook', {});
    await addLog('deleteWebhook', JSON.stringify(apiRes));
    return res.redirect('/');
  } catch (err) {
    return res.status(500).send('Lỗi gọi deleteWebhook: ' + err.message);
  }
});

app.post('/zalo/get-me', requirePanelAuth, async (_req, res) => {
  try {
    const bot = await getBotConfig();
    const token = bot.bot_token || process.env.ZALO_BOT_TOKEN || '';
    const apiRes = await callZaloApi(token, 'getMe', {});
    await addLog('getMe', JSON.stringify(apiRes));
    return res.redirect('/');
  } catch (err) {
    return res.status(500).send('Lỗi gọi getMe: ' + err.message);
  }
});

app.post('/bot/test-run', requirePanelAuth, async (req, res) => {
  try {
    const bot = await getBotConfig();
    let samplePayload = {};
    try {
      samplePayload = JSON.parse(String(req.body.test_payload || '{}'));
    } catch {
      return res.status(400).send('Test payload không phải JSON hợp lệ.');
    }
    const execResult = await executeBotHandler(bot, samplePayload);
    await addLog('test_run', JSON.stringify(execResult));
    return res.redirect('/');
  } catch (err) {
    await addLog('test_run_error', err.message);
    return res.redirect('/');
  }
});

// Endpoint nhận Webhook từ Zalo Bot Platform: POST /webhook/zalo
app.post('/webhook/zalo', async (req, res) => {
  try {
    const bot = await getBotConfig();
    const expectedSecret = bot.secret_token || process.env.ZALO_SECRET_TOKEN || '';
    const receivedSecret = String(req.headers['x-bot-api-secret-token'] || '');

    if (expectedSecret && !timingSafeEqualStr(receivedSecret, expectedSecret)) {
      await addLog('webhook_unauthorized', 'Từ chối request do sai hoặc thiếu X-Bot-Api-Secret-Token');
      return res.status(403).json({ ok: false, message: 'Forbidden: invalid secret token' });
    }

    if (!bot.is_active) {
      await addLog('webhook_paused', 'Bot đang tắt, bỏ qua sự kiện');
      return res.status(200).json({ ok: true, status: 'bot_paused' });
    }

    const execResult = await executeBotHandler(bot, req.body || {});
    await addLog('webhook_handled', JSON.stringify({
      event_name: req.body?.event_name || null,
      replies: execResult.replies,
      sentCount: execResult.sentMessages.length
    }));

    return res.status(200).json({ ok: true, message: 'Success' });
  } catch (err) {
    await addLog('webhook_error', err.message);
    return res.status(200).json({ ok: false, error: err.message });
  }
});

initStorage()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`Zalo Bot Controller listening on port ${PORT} (storage: ${usePg ? 'PostgreSQL' : 'JSON'})`);
    });
  })
  .catch((err) => {
    console.error('Failed to initialize storage:', err);
    process.exit(1);
  });
