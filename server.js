'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const express = require('express');
const sharp = require('sharp');

// ============================================================================
// 1. CẤU HÌNH MÔI TRƯỜNG (ENV)
// ============================================================================
const PORT = parseInt(process.env.PORT || '3000', 10);
const ADMIN_KEY = process.env.ADMIN_KEY || 'NMT-BOT-ZALO-11';
const BASE_URL = (process.env.BASE_URL || '').replace(/\/+$/, '');
const STATE_FILE = process.env.DB_FILE || path.join(process.cwd(), 'bot_state.json');
const VM_TIMEOUT_MS = parseInt(process.env.VM_TIMEOUT_MS || '5000', 10);

const DEFAULT_BOT_CODE = `// CODE BOT ZALO (Chạy trong VM Sandbox - Sửa trực tiếp trên Web & Lưu ngay)
// Biến hỗ trợ:
// - event: { text, chatId, senderId, senderName, chatType, eventName, messageId, photoUrl, sticker, raw }
// - reply(text, { parse_mode: 'markdown' | 'html' })
// - api.sendMessage(chatId, text, opts)
// - api.sendPhoto(chatId, photoUrl, caption)
// - api.sendFile(chatId, fileUrl, fileName, caption)
// - api.sendVoice(chatId, voiceUrl)
// - api.sendSticker(chatId, stickerId)
// - api.sendChatAction(chatId, 'typing')
// - api.call(methodName, jsonBody)  <-- Gọi mọi API của bot-api.zaloplatforms.com
// - kv.get(k) / kv.set(k, v) / kv.del(k)
// - http.fetchJson(url, opts)

const text = (event.text || '').trim();
if (!text) return;

await api.sendChatAction(event.chatId, 'typing');

if (text === '/start' || text === '/help') {
  return reply(
    '**🤖 ZALO BOT CONTROL ĐANG HOẠT ĐỘNG!**\\n' +
    '• /ping — Kiểm tra độ trễ\\n' +
    '• /photo — Test gửi ảnh (sendPhoto)\\n' +
    '• /file — Test gửi tài liệu (sendFile)\\n' +
    '• /info — Xem thông tin người gửi',
    { parse_mode: 'markdown' }
  );
}

if (text === '/ping') {
  return reply('🏓 Pong! Bot đang chạy ổn định.');
}

if (text === '/info') {
  return reply(
    '👤 Tên: ' + (event.senderName || 'Ẩn danh') + '\\n' +
    '🆔 Sender ID: ' + event.senderId + '\\n' +
    '💬 Chat ID: ' + event.chatId + ' (' + event.chatType + ')'
  );
}

if (text === '/photo' || text.startsWith('/photo ')) {
  const customUrl = text.slice(6).trim();
  const photoUrl =
    customUrl ||
    'https://img.vietqr.io/image/MB-0123456789-compact2.png?amount=50000&addInfo=TEST';
  const res = await api.sendPhoto(
    event.chatId,
    photoUrl,
    '🖼️ Ảnh / Mã QR gửi từ Zalo Bot API (sendPhoto)'
  );
  if (!res.ok) {
    return reply('❌ Gửi ảnh thất bại: ' + JSON.stringify(res.data || res.error));
  }
  return res;
}

if (text === '/qr') {
  return api.sendVietQR(event.chatId, {
    bankId: 'MB',
    accountNo: '0123456789',
    amount: 50000,
    addInfo: 'THANH TOAN',
    accountName: 'ZALO BOT SHOP',
    caption: '🏦 Quét mã VietQR để thanh toán 50.000đ',
  });
}

if (text === '/file') {
  return api.sendFile(
    event.chatId,
    'https://www.w3.org/WAI/ER/tests/xhtml/testfiles/resources/pdf/dummy.pdf',
    'tailieu-mau.pdf',
    '📄 File PDF gửi từ Zalo Bot API (sendFile)'
  );
}

return reply('Bạn vừa nhắn: ' + text);
`;

// ============================================================================
// 2. LƯU TRỮ TRẠNG THÁI (STATE & KV)
// ============================================================================
function loadState() {
  const initial = {
    botEnabled: true,
    botToken: process.env.BOT_TOKEN || '',
    secretToken: process.env.SECRET_TOKEN || 'zalo-secret-2026',
    code: DEFAULT_BOT_CODE,
    kv: {},
    logs: [],
  };
  try {
    if (fs.existsSync(STATE_FILE)) {
      const saved = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      return {
        ...initial,
        ...saved,
        botToken: saved.botToken || initial.botToken,
        secretToken: saved.secretToken || initial.secretToken,
        code: saved.code || initial.code,
        kv: saved.kv || {},
        logs: Array.isArray(saved.logs) ? saved.logs : [],
      };
    }
  } catch (err) {
    console.error('[State] Load error:', err.message);
  }
  return initial;
}

const state = loadState();

function saveState() {
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf8');
  } catch (err) {
    console.error('[State] Save error:', err.message);
  }
}

function addLog(type, status, detail, durationMs = 0) {
  state.logs.unshift({
    at: new Date().toISOString(),
    type,
    status,
    durationMs,
    detail: String(detail || '').slice(0, 1500),
  });
  if (state.logs.length > 60) state.logs.length = 60;
  saveState();
}

// ============================================================================
// 3. ZALO BOT PLATFORM API CLIENT (THEO BOT.ZALOPLATFORMS.COM/DOCS)
// ============================================================================
async function callZaloApi(token, method, body = {}) {
  if (!token) {
    return { ok: false, status: 401, data: { ok: false, description: 'Chưa cấu hình BOT_TOKEN' } };
  }
  const url = `https://bot-api.zaloplatforms.com/bot${encodeURIComponent(token)}/${method}`;
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  });
  const data = await resp.json().catch(() => ({ ok: false, status: resp.status }));
  return { ok: resp.ok && data.ok !== false, status: resp.status, data };
}

async function callZaloMultipartFromUrl(token, method, fields, fileField, fileUrl, defaultFileName) {
  if (!token) {
    return { ok: false, status: 401, data: { ok: false, description: 'Chưa cấu hình BOT_TOKEN' } };
  }
  const dl = await fetch(fileUrl, {
    redirect: 'follow',
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      Accept: 'image/png,image/jpeg,image/webp,image/svg+xml,image/*,*/*;q=0.8',
    },
    signal: AbortSignal.timeout(15000),
  });
  if (!dl.ok) {
    return { ok: false, status: dl.status, data: { ok: false, description: `Không tải được file từ URL (${dl.status})` } };
  }
  let contentType = (dl.headers.get('content-type') || 'application/octet-stream').toLowerCase();
  let finalBuf = Buffer.from(await dl.arrayBuffer());
  let fileName = defaultFileName;

  // Nếu là SVG (VD: img.vietqr.io trả về image/svg+xml dù đuôi .png), convert sang PNG thật!
  const headText = finalBuf.subarray(0, 200).toString('utf8').trimStart();
  if (contentType.includes('svg') || headText.startsWith('<svg') || headText.startsWith('<?xml')) {
    finalBuf = await sharp(finalBuf).png().toBuffer();
    contentType = 'image/png';
    fileName = 'qr.png';
  } else if (contentType.includes('jpeg') || contentType.includes('jpg')) {
    fileName = 'image.jpg';
  } else if (contentType.includes('webp')) {
    fileName = 'image.webp';
  } else if (contentType.includes('png')) {
    fileName = 'image.png';
  }

  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) {
    if (v !== undefined && v !== null && v !== '') form.append(k, String(v));
  }
  form.append(fileField, new Blob([finalBuf], { type: contentType }), fileName);

  const url = `https://bot-api.zaloplatforms.com/bot${encodeURIComponent(token)}/${method}`;
  const resp = await fetch(url, {
    method: 'POST',
    body: form,
    signal: AbortSignal.timeout(15000),
  });
  const data = await resp.json().catch(() => ({ ok: false, status: resp.status }));
  return { ok: resp.ok && data.ok !== false, status: resp.status, data };
}

function splitChunks(text, maxLen = 2000) {
  const s = String(text || '');
  if (s.length <= maxLen) return [s];
  const out = [];
  for (let i = 0; i < s.length; i += maxLen) out.push(s.slice(i, i + maxLen));
  return out;
}

function normalizeZaloEvent(body = {}) {
  const msg = body.message || body.result?.message || {};
  const chatId = String(msg.chat?.id ?? body.chat_id ?? msg.from?.id ?? body.senderId ?? '');
  const senderId = String(msg.from?.id ?? body.sender?.id ?? body.senderId ?? chatId);
  return {
    eventName: body.event_name || 'message.text.received',
    messageId: msg.message_id || '',
    messageType: msg.message_type || 'CHAT_TEXT',
    text: String(msg.text ?? msg.caption ?? body.text ?? ''),
    photoUrl: msg.photo_url || '',
    sticker: msg.sticker || '',
    voiceUrl: msg.voice_url || '',
    fileUrl: msg.file_url || '',
    fileName: msg.file_name || '',
    senderId,
    senderName: msg.from?.display_name || msg.from?.name || body.senderName || '',
    chatId,
    chatType: msg.chat?.chat_type || 'PRIVATE',
    isBot: Boolean(msg.from?.is_bot),
    raw: body,
  };
}

// ============================================================================
// 4. VM SANDBOX RUNNER (CÔ LẬP & AN TOÀN)
// ============================================================================
async function runBotCode(event, { dryRun = false, codeOverride = null } = {}) {
  const startedAt = Date.now();
  const consoleLogs = [];
  const actions = [];

  const capture = (lvl) => (...args) => {
    consoleLogs.push(
      `[${lvl}] ` +
        args
          .map((a) => (typeof a === 'string' ? a : JSON.stringify(a)))
          .join(' ')
    );
  };

  async function execApi(method, payload) {
    if (dryRun) {
      const mock = { ok: true, dryRun: true, method, payload };
      actions.push(mock);
      return mock;
    }
    const res = await callZaloApi(state.botToken, method, payload);
    actions.push({ method, payload, res });
    return res;
  }

  const api = Object.freeze({
    call: (method, payload = {}) => execApi(method, payload),
    sendMessage: async (chatId, text, opts = {}) => {
      const results = [];
      for (const chunk of splitChunks(text, 2000)) {
        const body = { chat_id: String(chatId), text: chunk };
        if (opts.parse_mode) body.parse_mode = opts.parse_mode;
        if (opts.text_styles) body.text_styles = opts.text_styles;
        results.push(await execApi('sendMessage', body));
      }
      return results.length === 1 ? results[0] : results;
    },
    sendPhoto: async (chatId, photo, caption = '', opts = {}) => {
      const cleanUrl = String(photo || '').trim();
      const body = { chat_id: String(chatId), photo: cleanUrl };
      if (caption) body.caption = String(caption).slice(0, 2000);
      if (dryRun) return execApi('sendPhoto', body);

      // Thử gửi bằng URL trước (nhanh), nếu lỗi (VD: 424 URL redirect/query) tự fallback sang multipart upload!
      if (!opts.upload) {
        const res = await execApi('sendPhoto', body);
        if (res.ok) return res;
      }
      const uploadRes = await callZaloMultipartFromUrl(
        state.botToken,
        'sendPhoto',
        { chat_id: String(chatId), caption: caption ? String(caption).slice(0, 2000) : '' },
        'photo',
        cleanUrl,
        'image.png'
      );
      actions.push({ method: 'sendPhoto(multipart)', payload: { chat_id: String(chatId), photo: cleanUrl }, res: uploadRes });
      return uploadRes;
    },
    sendFile: async (chatId, fileUrl, fileName = '', caption = '', opts = {}) => {
      const cleanUrl = String(fileUrl || '').trim();
      const body = { chat_id: String(chatId), file_url: cleanUrl };
      if (fileName) body.file_name = String(fileName).slice(0, 255);
      if (caption) body.caption = String(caption).slice(0, 2000);
      if (dryRun) return execApi('sendFile', body);

      if (!opts.upload) {
        const res = await execApi('sendFile', body);
        if (res.ok) return res;
      }
      const uploadRes = await callZaloMultipartFromUrl(
        state.botToken,
        'sendFile',
        {
          chat_id: String(chatId),
          file_name: fileName ? String(fileName).slice(0, 255) : '',
          caption: caption ? String(caption).slice(0, 2000) : '',
        },
        'file',
        cleanUrl,
        fileName || 'file.pdf'
      );
      actions.push({ method: 'sendFile(multipart)', payload: { chat_id: String(chatId), file_url: cleanUrl }, res: uploadRes });
      return uploadRes;
    },
    sendVoice: (chatId, voiceUrl) =>
      execApi('sendVoice', { chat_id: String(chatId), voice_url: String(voiceUrl) }),
    sendSticker: (chatId, stickerId) =>
      execApi('sendSticker', { chat_id: String(chatId), sticker: String(stickerId) }),
    sendChatAction: (chatId, action = 'typing') =>
      execApi('sendChatAction', { chat_id: String(chatId), action }),
    sendVietQR: async (
      chatId,
      { bankId = 'MB', accountNo = '', amount = 0, addInfo = '', accountName = '', template = 'compact2', caption = '' } = {}
    ) => {
      const p = new URLSearchParams();
      if (amount) p.set('amount', String(amount));
      if (addInfo) p.set('addInfo', String(addInfo));
      if (accountName) p.set('accountName', String(accountName));
      const qrUrl = `https://img.vietqr.io/image/${encodeURIComponent(bankId)}-${encodeURIComponent(accountNo)}-${encodeURIComponent(template)}.png?${p.toString()}`;
      return api.sendPhoto(chatId, qrUrl, caption || `🏦 Mã VietQR thanh toán ${amount ? Number(amount).toLocaleString('vi-VN') + 'đ' : ''}`);
    },
  });

  const reply = (text, opts = {}) => api.sendMessage(event.chatId, text, opts);

  const kv = Object.freeze({
    get: async (k) => (Object.prototype.hasOwnProperty.call(state.kv, k) ? structuredClone(state.kv[k]) : null),
    set: async (k, v) => {
      state.kv[String(k)] = structuredClone(v ?? null);
      saveState();
      return true;
    },
    del: async (k) => {
      delete state.kv[String(k)];
      saveState();
      return true;
    },
  });

  const safeHttp = Object.freeze({
    fetchJson: async (url, opts = {}) => {
      const parsed = new URL(String(url));
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        throw new Error('Protocol not allowed');
      }
      const resp = await fetch(parsed.toString(), {
        method: opts.method || 'GET',
        headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
        body: opts.body && typeof opts.body === 'object' ? JSON.stringify(opts.body) : opts.body,
        signal: AbortSignal.timeout(5000),
      });
      const text = await resp.text();
      try {
        return { ok: resp.ok, status: resp.status, data: JSON.parse(text) };
      } catch {
        return { ok: resp.ok, status: resp.status, data: text };
      }
    },
  });

  const sandboxGlobal = {
    event: structuredClone(event),
    api,
    reply,
    kv,
    http: safeHttp,
    console: Object.freeze({ log: capture('LOG'), warn: capture('WARN'), error: capture('ERROR') }),
    JSON,
    Math,
    Date,
    URL,
    URLSearchParams,
    process: undefined,
    require: undefined,
    global: undefined,
    globalThis: undefined,
  };

  const context = vm.createContext(sandboxGlobal, {
    name: 'zalo-bot-vm',
    codeGeneration: { strings: false, wasm: false },
  });

  const source = codeOverride !== null ? codeOverride : state.code;
  const wrapped = `(async function () {\n"use strict";\n${source}\n})()`;

  let timer;
  try {
    const script = new vm.Script(wrapped, { filename: 'zalo-bot-live.js' });
    const execPromise = script.runInContext(context, { timeout: VM_TIMEOUT_MS });
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timeout after ${VM_TIMEOUT_MS}ms`)), VM_TIMEOUT_MS);
    });
    await Promise.race([execPromise, timeoutPromise]);
    return {
      ok: true,
      actions,
      consoleLogs,
      durationMs: Date.now() - startedAt,
    };
  } catch (err) {
    return {
      ok: false,
      error: err.message || String(err),
      actions,
      consoleLogs,
      durationMs: Date.now() - startedAt,
    };
  } finally {
    clearTimeout(timer);
  }
}

// ============================================================================
// 5. EXPRESS SERVER, AUTH (NMT-BOT-ZALO-11) & SSR DASHBOARD
// ============================================================================
const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));

function signSession(key) {
  return crypto.createHmac('sha256', ADMIN_KEY).update(key).digest('hex');
}

function isAuthed(req) {
  const cookie = req.headers.cookie || '';
  const match = cookie.match(/zalo_admin=([a-f0-9]+)/);
  if (!match) return false;
  const expected = signSession(ADMIN_KEY);
  const actual = match[1];
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
}

function requireAuth(req, res, next) {
  if (isAuthed(req)) return next();
  return res.redirect('/login');
}

function getPublicBaseUrl(req) {
  if (BASE_URL) return BASE_URL;
  const proto = req.get('x-forwarded-proto') || req.protocol || 'https';
  return `${proto}://${req.get('host')}`;
}

const esc = (s) =>
  String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

app.get('/health', (_req, res) => {
  res.json({ ok: true, botEnabled: state.botEnabled, hasToken: Boolean(state.botToken) });
});

// --- WEBHOOK ZALO ---
app.post('/webhook', (req, res) => {
  if (state.secretToken) {
    const incomingSecret = req.get('x-bot-api-secret-token') || '';
    if (incomingSecret !== state.secretToken) {
      addLog('webhook', 'error', '403 Sai X-Bot-Api-Secret-Token');
      return res.status(403).json({ ok: false, error: 'Invalid secret token' });
    }
  }

  // Theo tài liệu Zalo: trả 200 ngay lập tức và xử lý bất đồng bộ để tránh timeout
  res.status(200).json({ ok: true });

  if (!state.botEnabled) {
    addLog('webhook', 'ignored', 'Bot đang tắt');
    return;
  }

  const event = normalizeZaloEvent(req.body);
  if (event.isBot) return;

  setImmediate(async () => {
    const result = await runBotCode(event, { dryRun: false });
    const apiErrors = result.actions
      .filter((a) => a.res && !a.res.ok)
      .map((a) => `${a.method}: ${JSON.stringify(a.res.data)}`);
    const hasApiError = apiErrors.length > 0;
    addLog(
      'webhook',
      !result.ok || hasApiError ? 'error' : 'success',
      `${event.senderName || event.senderId}: "${event.text}" -> ${
        !result.ok
          ? result.error
          : hasApiError
          ? apiErrors.join(' | ')
          : `${result.actions.length} API calls OK`
      }`,
      result.durationMs
    );
  });
});

// --- LOGIN / LOGOUT ---
app.get('/login', (req, res) => {
  if (isAuthed(req)) return res.redirect('/');
  const err = req.query.err ? '<div class="err">Sai Access Key!</div>' : '';
  res.send(`<!DOCTYPE html><html lang="vi"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Đăng nhập - Zalo Bot Control</title>
<style>body{margin:0;background:#0b1120;color:#f3f4f6;font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh}
.card{background:#111827;border:1px solid #374151;border-radius:12px;padding:26px;width:360px}
input,button{width:100%;padding:10px;margin-top:10px;border-radius:8px;border:1px solid #374151;background:#0f172a;color:#fff;box-sizing:border-box}
button{background:#3b82f6;border:none;font-weight:600;cursor:pointer}.err{color:#f87171;margin-top:8px;font-size:14px}</style></head>
<body><div class="card"><h2 style="margin:0 0 6px">⚡ Zalo Bot Control</h2><div style="color:#9ca3af;font-size:14px">Nhập Access Key bảng điều khiển</div>${err}
<form method="POST" action="/login"><input name="key" type="password" placeholder="Nhập ADMIN_KEY..." required autofocus /><button type="submit">Mở Bảng Điều Khiển</button></form>
</div></body></html>`);
});

app.post('/login', (req, res) => {
  const key = String(req.body?.key || '').trim();
  if (key === ADMIN_KEY) {
    res.setHeader('Set-Cookie', `zalo_admin=${signSession(ADMIN_KEY)}; Path=/; HttpOnly; SameSite=Lax`);
    return res.redirect('/');
  }
  return res.redirect('/login?err=1');
});

app.post('/logout', (_req, res) => {
  res.setHeader('Set-Cookie', 'zalo_admin=; Path=/; Max-Age=0');
  res.redirect('/login');
});

// --- DASHBOARD ĐIỀU KHIỂN & SỬA FULL CODE ---
app.get('/', requireAuth, (req, res) => {
  const webhookUrl = `${getPublicBaseUrl(req)}/webhook`;
  const msg = req.query.msg ? `<div class="msg">${esc(req.query.msg)}</div>` : '';
  const maskedToken = state.botToken
    ? state.botToken.length > 10
      ? `${state.botToken.slice(0, 5)}••••${state.botToken.slice(-4)}`
      : '••••••'
    : '(chưa cấu hình)';

  const logsHtml = state.logs
    .map(
      (l) =>
        `<tr><td>${esc(new Date(l.at).toLocaleString('vi-VN'))}</td><td>${esc(l.type)}</td><td><b style="color:${
          l.status === 'error' ? '#f87171' : l.status === 'success' ? '#34d399' : '#fbbf24'
        }">${esc(l.status)}</b></td><td>${l.durationMs}ms</td><td>${esc(l.detail)}</td></tr>`
    )
    .join('');

  res.send(`<!DOCTYPE html><html lang="vi"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Zalo Bot Control Panel</title>
<style>
body{margin:0;background:#0b1120;color:#f3f4f6;font-family:system-ui,sans-serif;padding:20px}
.wrap{max-width:1200px;margin:0 auto}.top{display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;margin-bottom:18px}
.card{background:#111827;border:1px solid #374151;border-radius:10px;padding:16px;margin-bottom:16px}
.grid{display:grid;grid-template-columns:1.5fr 1fr;gap:16px}@media(max-width:900px){.grid{grid-template-columns:1fr}}
input,textarea,button{padding:9px 12px;border-radius:8px;border:1px solid #374151;background:#0f172a;color:#fff;font-size:14px;box-sizing:border-box}
input,textarea{width:100%;margin-top:6px}textarea{font-family:ui-monospace,monospace;min-height:420px;line-height:1.45}
button{background:#2563eb;border:none;font-weight:600;cursor:pointer}.btn-ok{background:#10b981;color:#052e16}.btn-warn{background:#f59e0b;color:#111}.btn-red{background:#dc2626}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}.msg{background:#064e3b;border:1px solid #10b981;padding:10px 14px;border-radius:8px;margin-bottom:14px}
table{width:100%;border-collapse:collapse;font-size:13px}th,td{padding:8px;border-bottom:1px solid #1f2937;text-align:left}pre{background:#020617;padding:10px;border-radius:8px;overflow:auto;max-height:240px;font-size:12px}
</style></head>
<body><div class="wrap">
<div class="top">
  <div><h1 style="margin:0;font-size:22px">⚡ Zalo Bot Control Panel</h1><div style="color:#9ca3af;font-size:13px">Trạng thái: <b style="color:${
    state.botEnabled ? '#34d399' : '#f87171'
  }">${state.botEnabled ? 'ĐANG BẬT' : 'ĐANG TẮT'}</b> | Token: <code>${esc(maskedToken)}</code></div></div>
  <div class="row">
    <form method="POST" action="/admin/toggle"><button class="${state.botEnabled ? 'btn-warn' : 'btn-ok'}">${
    state.botEnabled ? '⏸ Tắt Bot' : '▶ Bật Bot'
  }</button></form>
    <form method="POST" action="/logout"><button class="btn-red">Đăng xuất</button></form>
  </div>
</div>
${msg}
<div class="card">
  <div style="font-weight:600;margin-bottom:8px">🔗 Webhook Endpoint (HTTPS): <code>${esc(webhookUrl)}</code></div>
  <div class="row">
    <form method="POST" action="/admin/zalo/set-webhook"><button class="btn-ok">1. Đăng ký Webhook (setWebhook)</button></form>
    <form method="POST" action="/admin/zalo/test-webhook"><button>2. Test Webhook (testWebhook)</button></form>
    <form method="POST" action="/admin/zalo/check"><button>3. Kiểm tra getMe & getWebhookInfo</button></form>
    <form method="POST" action="/admin/zalo/poll"><button>4. Lấy tin nhắn thủ công (getUpdates)</button></form>
    <form method="POST" action="/admin/zalo/delete-webhook"><button class="btn-red">Gỡ Webhook</button></form>
  </div>
</div>
<div class="grid">
  <form class="card" method="POST" action="/admin/save">
    <h3 style="margin:0 0 10px">⚙️ Cấu hình & Full Code Bot (Cập nhật nóng)</h3>
    <label>Bot Token mới (để trống nếu giữ nguyên)</label>
    <input name="botToken" type="password" placeholder="123456789:abc-xyz..." />
    <label style="display:block;margin-top:10px">Secret Token (8–256 ký tự, header X-Bot-Api-Secret-Token)</label>
    <input name="secretToken" type="text" value="${esc(state.secretToken)}" />
    <label style="display:block;margin-top:10px">Full Code Handler (JavaScript)</label>
    <textarea id="code-box" name="code">${esc(state.code)}</textarea>
    <div style="margin-top:12px"><button type="submit" style="width:100%">💾 Lưu Cấu Hình & Nạp Code Ngay</button></div>
  </form>
  <div>
    <div class="card">
      <h3 style="margin:0 0 10px">🧪 Test Simulator (Dry-Run)</h3>
      <input id="sim-chat" value="test-chat-01" placeholder="Chat ID" />
      <input id="sim-text" value="/help" placeholder="Tin nhắn thử (VD: /help, /photo, /file)" />
      <button type="button" id="sim-btn" class="btn-ok" style="width:100%;margin-top:10px">▶ Chạy Thử Code</button>
      <pre id="sim-out">Nhấn "Chạy Thử Code" để kiểm tra.</pre>
    </div>
    <div class="card">
      <h3 style="margin:0 0 8px">📚 Quyền API trong Code Bot</h3>
      <ul style="margin:0;padding-left:18px;font-size:13px;color:#cbd5e1;line-height:1.6">
        <li><code>api.sendMessage(chatId, text, { parse_mode })</code></li>
        <li><code>api.sendPhoto(chatId, url, caption)</code> (JPEG/PNG/WebP)</li>
        <li><code>api.sendFile(chatId, url, fileName, caption)</code> (PDF, DOCX, ZIP...)</li>
        <li><code>api.sendVoice(chatId, voiceUrl)</code> (.aac)</li>
        <li><code>api.sendSticker(chatId, stickerId)</code></li>
        <li><code>api.sendChatAction(chatId, 'typing')</code></li>
        <li><code>api.call(method, body)</code> (gọi mọi API mới của Zalo)</li>
        <li><code>kv.get/set/del</code> & <code>http.fetchJson</code></li>
      </ul>
    </div>
  </div>
</div>
<div class="card">
  <h3 style="margin:0 0 10px">📡 Nhật ký thực thi (${state.logs.length})</h3>
  <div style="overflow:auto"><table><thead><tr><th>Thời gian</th><th>Loại</th><th>Trạng thái</th><th>Thời lượng</th><th>Chi tiết</th></tr></thead>
  <tbody>${logsHtml || '<tr><td colspan="5">Chưa có log.</td></tr>'}</tbody></table></div>
</div></div>
<script>
document.getElementById('sim-btn').addEventListener('click', async () => {
  const out = document.getElementById('sim-out');
  out.textContent = 'Đang chạy...';
  const r = await fetch('/admin/test-code', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chatId: document.getElementById('sim-chat').value,
      text: document.getElementById('sim-text').value,
      code: document.getElementById('code-box').value
    })
  });
  out.textContent = JSON.stringify(await r.json(), null, 2);
});
</script></body></html>`);
});

app.post('/admin/toggle', requireAuth, (_req, res) => {
  state.botEnabled = !state.botEnabled;
  addLog('control', 'info', state.botEnabled ? 'Đã BẬT bot' : 'Đã TẮT bot');
  res.redirect('/?msg=' + encodeURIComponent(state.botEnabled ? 'Bot đã BẬT' : 'Bot đã TẮT'));
});

app.post('/admin/save', requireAuth, (req, res) => {
  const { botToken = '', secretToken = '', code = '' } = req.body || {};
  if (botToken.trim()) state.botToken = botToken.trim();
  state.secretToken = secretToken.trim();
  state.code = code;
  saveState();
  addLog('code_update', 'info', 'Đã cập nhật cấu hình và code mới');
  res.redirect('/?msg=' + encodeURIComponent('Đã lưu cấu hình & nạp code mới thành công!'));
});

app.post('/admin/test-code', requireAuth, async (req, res) => {
  const { chatId = 'test-chat-01', text = '/help', code } = req.body || {};
  const event = normalizeZaloEvent({
    event_name: 'message.text.received',
    message: {
      message_id: 'sim-' + Date.now(),
      text,
      from: { id: chatId, display_name: 'Tester', is_bot: false },
      chat: { id: chatId, chat_type: 'PRIVATE' },
    },
  });
  const result = await runBotCode(event, { dryRun: true, codeOverride: code });
  res.json(result);
});

app.post('/admin/zalo/set-webhook', requireAuth, async (req, res) => {
  const url = `${getPublicBaseUrl(req)}/webhook`;
  const r = await callZaloApi(state.botToken, 'setWebhook', {
    url,
    secret_token: state.secretToken || 'zalo-secret-2026',
  });
  addLog('zalo_api', r.ok ? 'success' : 'error', `setWebhook: ${JSON.stringify(r.data)}`);
  res.redirect('/?msg=' + encodeURIComponent(`setWebhook: ${JSON.stringify(r.data)}`));
});

app.post('/admin/zalo/test-webhook', requireAuth, async (_req, res) => {
  const r = await callZaloApi(state.botToken, 'testWebhook', {});
  res.redirect('/?msg=' + encodeURIComponent(`testWebhook: ${JSON.stringify(r.data)}`));
});

app.post('/admin/zalo/check', requireAuth, async (_req, res) => {
  const [me, wh] = await Promise.all([
    callZaloApi(state.botToken, 'getMe', {}),
    callZaloApi(state.botToken, 'getWebhookInfo', {}),
  ]);
  res.redirect('/?msg=' + encodeURIComponent(`getMe: ${JSON.stringify(me.data)} | Webhook: ${JSON.stringify(wh.data)}`));
});

app.post('/admin/zalo/delete-webhook', requireAuth, async (_req, res) => {
  const r = await callZaloApi(state.botToken, 'deleteWebhook', {});
  res.redirect('/?msg=' + encodeURIComponent(`deleteWebhook: ${JSON.stringify(r.data)}`));
});

app.post('/admin/zalo/poll', requireAuth, async (_req, res) => {
  const r = await callZaloApi(state.botToken, 'getUpdates', { timeout: '1' });
  if (r.ok && r.data?.result?.message) {
    const event = normalizeZaloEvent(r.data.result);
    if (!event.isBot) await runBotCode(event, { dryRun: false });
  }
  res.redirect('/?msg=' + encodeURIComponent(`getUpdates: ${JSON.stringify(r.data)}`));
});

app.listen(PORT, () => {
  console.log(`🚀 Zalo Bot Render Server running on port ${PORT}`);
});
