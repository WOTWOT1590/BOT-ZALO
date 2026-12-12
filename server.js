'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const express = require('express');
const { Pool } = require('pg');

let sharp = null;
try {
  sharp = require('sharp');
} catch (_) {
  sharp = null;
}

// ============================================================================
// 1. CẤU HÌNH MÔI TRƯỜNG & HẰNG SỐ
// ============================================================================
const PORT = parseInt(process.env.PORT || '3000', 10);
const ADMIN_PASS = process.env.ADMIN_PASS || process.env.ADMIN_KEY || 'NMT-BOT-ZALO-11';
const OWNER_ADMIN_UID = process.env.OWNER_ADMIN_UID || 'fddd835f9800715e2811';
const DATABASE_URL = (process.env.DATABASE_URL || '').trim();
const BASE_URL = (process.env.BASE_URL || process.env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
const VM_TIMEOUT_MS = parseInt(process.env.VM_TIMEOUT_MS || '5000', 10);
const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), 'data');
const DATA_FILE = process.env.DATA_FILE || path.join(DATA_DIR, 'bot_manager.json');
const MAX_LOGS_PER_BOT = 200;
const DEDUP_MAX_SIZE = 500;
const DEDUP_TTL_MS = 10 * 60 * 1000;

function sha256(str) {
  return crypto.createHash('sha256').update(String(str || ''), 'utf8').digest();
}

function safeEqual(a, b) {
  return crypto.timingSafeEqual(sha256(a), sha256(b));
}

function stripLeadingMention(text) {
  const raw = String(text || '').trim();
  if (!raw.startsWith('@')) return raw;
  const slashIdx = raw.indexOf('/');
  return slashIdx !== -1 ? raw.slice(slashIdx).trim() : raw;
}

function isBlockedPrivateHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || h === '0.0.0.0' || h === '::1' || h.endsWith('.local') || h.endsWith('.internal')) {
    return true;
  }
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    if (a === 127 || a === 10 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
  }
  return false;
}

// ============================================================================
// 2. KỊCH BẢN MẪU KHI KHỞI TẠO LẦN ĐẦU
// ============================================================================
const SAMPLE_SCRIPTS = [
  {
    id: 'sale-vietqr',
    bot_id: 'default',
    title: 'Bot Bán Hàng & VietQR',
    description: 'Tạo đơn, sinh mã VietQR chuyển khoản (.png thật) và lưu lịch sử vào kv.',
    version: 1,
    code: `// Kịch bản: Bot Bán Hàng & VietQR
// Lệnh: /start, /help, /gia, /qr <số_tiền> <nội_dung>, /donhang
const text = (event.cleanText || event.text || '').trim();
if (!text) return;

await api.sendChatAction(event.chatId, 'typing');

if (text === '/start' || text === '/help') {
  return reply(
    '🛒 BOT BÁN HÀNG ZALO\\n' +
    '• /gia — Xem bảng giá\\n' +
    '• /qr 50000 NAPTIEN — Tạo mã VietQR (.png)\\n' +
    '• /donhang — Xem đơn gần nhất của bạn'
  );
}

if (text === '/gia') {
  return reply('📦 Gói VIP 30 ngày: 50.000đ | Gói PRO 90 ngày: 120.000đ');
}

if (text.startsWith('/qr')) {
  const parts = text.split(/\\s+/);
  const amount = Math.max(1000, parseInt(parts[1] || '50000', 10) || 50000);
  const info = parts.slice(2).join(' ') || ('DH' + Date.now().toString().slice(-5));
  const bankBin = env.BANK_BIN || '971101';
  const accountNo = env.ACCOUNT_NO || '0818709994';
  const accountName = env.ACCOUNT_NAME || 'NGUYEN TIEN';
  const qrUrl = \`https://img.vietqr.io/image/\${bankBin}-\${accountNo}-compact2.png?amount=\${amount}&addInfo=\${encodeURIComponent(info)}&accountName=\${encodeURIComponent(accountName)}\`;

  await kv.set('last_order:' + event.senderId, { amount, info, at: new Date().toISOString() });
  return api.sendPhoto(event.chatId, qrUrl, \`🏦 VietQR \${amount.toLocaleString('vi-VN')}đ | Nội dung: \${info}\`);
}

if (text === '/donhang') {
  const last = await kv.get('last_order:' + event.senderId);
  return reply(last ? \`🧾 Đơn gần nhất: \${last.amount.toLocaleString('vi-VN')}đ (\${last.info})\` : '📭 Bạn chưa tạo đơn nào.');
}

return reply('Gõ /help để xem hướng dẫn sử dụng.');`,
  },
  {
    id: 'ai-gemini-weather',
    bot_id: 'default',
    title: 'Bot AI Gemini & Thời Tiết',
    description: 'Trả lời thông minh bằng Gemini 2.5 Flash và tra cứu thời tiết wttr.in.',
    version: 1,
    code: `// Kịch bản: AI Gemini & Thời tiết
// Cấu hình GEMINI_API_KEY trong Env JSON của Bot
const text = (event.cleanText || event.text || '').trim();
if (!text) return;

await api.sendChatAction(event.chatId, 'typing');

if (text.startsWith('/weather')) {
  const rawCity = text.slice(8).trim() || 'Hanoi';
  const asciiCity = rawCity.normalize('NFD').replace(/[\\u0300-\\u036f]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D') || 'Hanoi';
  const res = await http.fetchJson(\`https://wttr.in/\${encodeURIComponent(asciiCity)}?format=j1\`);
  const cur = res.data?.current_condition?.[0];
  if (!cur) return reply('❌ Không tìm thấy thời tiết cho ' + rawCity);
  return reply(\`🌤️ \${rawCity}: \${cur.temp_C}°C (Cảm giác \${cur.FeelsLikeC}°C) | Độ ẩm: \${cur.humidity}% | Gió: \${cur.windspeedKmph} km/h\`);
}

const apiKey = env.GEMINI_API_KEY || '';
if (!apiKey) {
  return reply('🤖 Vui lòng cấu hình GEMINI_API_KEY trong Env JSON trên Dashboard để dùng AI.');
}

const prompt = text.startsWith('/ai ') ? text.slice(4).trim() : text;
const url = \`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=\${encodeURIComponent(apiKey)}\`;
const aiRes = await http.fetchJson(url, {
  method: 'POST',
  body: { contents: [{ parts: [{ text: prompt }] }] },
});
if (!aiRes.ok) {
  const errMsg = aiRes.data?.error?.message || ('HTTP ' + aiRes.status);
  return reply('⚠️ Lỗi Gemini API: ' + errMsg);
}
const answer = aiRes.data?.candidates?.[0]?.content?.parts?.[0]?.text || 'Không có phản hồi từ Gemini.';
return reply(answer);`,
  },
  {
    id: 'tool-key-manager',
    bot_id: 'default',
    title: 'Bot Cấp Key & Kiểm Tra Tool',
    description: 'Cấp phát và kiểm tra license key lưu trong kv_store tách biệt theo kịch bản.',
    version: 1,
    code: `// Kịch bản: Cấp & Kiểm tra License Key
const text = (event.cleanText || event.text || '').trim();
const parts = text.split(/\\s+/);
const cmd = (parts[0] || '').toLowerCase();

if (cmd === '/taokey') {
  const tool = parts[1] || 'VIP-TOOL';
  const key = 'KEY-' + Math.random().toString(36).slice(2, 10).toUpperCase();
  await kv.set('lic:' + key, { tool, owner: event.senderId, active: true, createdAt: new Date().toISOString() });
  return reply(\`🔑 Đã tạo key cho \${tool}: \${key}\`);
}

if (cmd === '/checkkey') {
  const key = (parts[1] || '').toUpperCase();
  if (!key) return reply('Cú pháp: /checkkey <mã_key>');
  const data = await kv.get('lic:' + key);
  return reply(data ? \`✅ Key hợp lệ (\${data.tool}) - Tạo lúc \${data.createdAt}\` : '❌ Key không tồn tại.');
}

return reply('Dùng /taokey <tên_tool> hoặc /checkkey <mã_key>.');`,
  },
];

// ============================================================================
// 3. LỚP LƯU TRỮ KÉP (POSTGRESQL / JSON LOCAL + WRITE QUEUE)
// ============================================================================
function createDefaultJsonData() {
  const now = new Date().toISOString();
  return {
    bots: [
      {
        id: 'default',
        name: 'Zalo Bot Mặc Định',
        bot_token: process.env.BOT_TOKEN || '',
        secret_token: process.env.SECRET_TOKEN || 'zalo-secret-2026',
        active_script_id: 'sale-vietqr',
        enabled: true,
        env_json: JSON.stringify({ BANK_BIN: '971101', ACCOUNT_NO: '0818709994', ACCOUNT_NAME: 'NGUYEN TIEN' }, null, 2),
        updated_at: now,
      },
    ],
    scripts: SAMPLE_SCRIPTS.map((s) => ({ ...s, updated_at: now })),
    kv_store: [],
    execution_logs: [],
    next_log_id: 1,
  };
}

function createJsonStorage() {
  let db = null;
  let writeChain = Promise.resolve();

  function persist() {
    const snapshot = JSON.stringify(db, null, 2);
    writeChain = writeChain.then(() =>
      fs.promises.writeFile(DATA_FILE, snapshot, 'utf8')
    );
    return writeChain;
  }

  return {
    mode: 'json',
    async init() {
      await fs.promises.mkdir(path.dirname(DATA_FILE), { recursive: true });
      if (fs.existsSync(DATA_FILE)) {
        db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
        db.bots = db.bots || [];
        db.scripts = db.scripts || [];
        db.kv_store = db.kv_store || [];
        db.execution_logs = db.execution_logs || [];
        db.next_log_id = db.next_log_id || 1;
      } else {
        db = createDefaultJsonData();
        await persist();
      }
    },
    async listBots() {
      return db.bots.map((b) => ({ ...b }));
    },
    async getBot(botId) {
      const b = db.bots.find((x) => x.id === botId);
      return b ? { ...b } : null;
    },
    async upsertBot(input) {
      const now = new Date().toISOString();
      const idx = db.bots.findIndex((x) => x.id === input.id);
      if (idx >= 0) {
        const cur = db.bots[idx];
        db.bots[idx] = {
          ...cur,
          name: input.name ?? cur.name,
          bot_token: input.bot_token !== undefined ? input.bot_token : cur.bot_token,
          secret_token: input.secret_token !== undefined ? input.secret_token : cur.secret_token,
          active_script_id: input.active_script_id !== undefined ? input.active_script_id : cur.active_script_id,
          enabled: input.enabled !== undefined ? Boolean(input.enabled) : cur.enabled,
          env_json: input.env_json !== undefined ? input.env_json : cur.env_json,
          updated_at: now,
        };
        await persist();
        return { ...db.bots[idx] };
      }
      const created = {
        id: input.id,
        name: input.name || input.id,
        bot_token: input.bot_token || '',
        secret_token: input.secret_token || 'zalo-secret-2026',
        active_script_id: input.active_script_id || '',
        enabled: input.enabled !== undefined ? Boolean(input.enabled) : true,
        env_json: input.env_json || '{}',
        updated_at: now,
      };
      db.bots.push(created);
      await persist();
      return { ...created };
    },
    async deleteBot(botId) {
      if (botId === 'default') throw new Error('Không thể xóa bot default');
      db.bots = db.bots.filter((x) => x.id !== botId);
      db.scripts = db.scripts.filter((x) => x.bot_id !== botId);
      db.kv_store = db.kv_store.filter((x) => x.bot_id !== botId);
      db.execution_logs = db.execution_logs.filter((x) => x.bot_id !== botId);
      await persist();
    },
    async listScripts(botId) {
      return db.scripts.filter((s) => s.bot_id === botId).map((s) => ({ ...s }));
    },
    async getScript(scriptId) {
      const s = db.scripts.find((x) => x.id === scriptId);
      return s ? { ...s } : null;
    },
    async saveScript(input) {
      const now = new Date().toISOString();
      const idx = db.scripts.findIndex((x) => x.id === input.id);
      if (idx >= 0) {
        const cur = db.scripts[idx];
        if (input.bot_id && cur.bot_id !== input.bot_id) {
          throw new Error(`Script ID "${input.id}" đã thuộc về bot "${cur.bot_id}". Hãy dùng ID khác.`);
        }
        db.scripts[idx] = {
          ...cur,
          title: input.title ?? cur.title,
          description: input.description ?? cur.description,
          code: input.code ?? cur.code,
          version: (cur.version || 1) + 1,
          updated_at: now,
        };
        await persist();
        return { ...db.scripts[idx] };
      }
      const created = {
        id: input.id,
        bot_id: input.bot_id || 'default',
        title: input.title || input.id,
        description: input.description || '',
        code: input.code || '',
        version: 1,
        updated_at: now,
      };
      db.scripts.push(created);
      await persist();
      return { ...created };
    },
    async deleteScript(scriptId) {
      const target = db.scripts.find((s) => s.id === scriptId);
      if (!target) return;
      db.scripts = db.scripts.filter((s) => s.id !== scriptId);
      db.kv_store = db.kv_store.filter((kv) => !(kv.bot_id === target.bot_id && kv.script_id === scriptId));
      const bot = db.bots.find((b) => b.id === target.bot_id);
      if (bot && bot.active_script_id === scriptId) {
        bot.active_script_id = '';
        bot.updated_at = new Date().toISOString();
      }
      await persist();
    },
    async activateScript(botId, scriptId) {
      const bot = db.bots.find((b) => b.id === botId);
      if (!bot) throw new Error('Bot không tồn tại');
      if (scriptId) {
        const sc = db.scripts.find((s) => s.id === scriptId && s.bot_id === botId);
        if (!sc) throw new Error('Script không thuộc bot này');
      }
      bot.active_script_id = scriptId || '';
      bot.updated_at = new Date().toISOString();
      await persist();
      return { ...bot };
    },
    async kvGet(botId, scriptId, k) {
      const row = db.kv_store.find((x) => x.bot_id === botId && x.script_id === scriptId && x.k === k);
      return row ? structuredClone(row.v) : null;
    },
    async kvSet(botId, scriptId, k, v) {
      const now = new Date().toISOString();
      const idx = db.kv_store.findIndex((x) => x.bot_id === botId && x.script_id === scriptId && x.k === k);
      const entry = { bot_id: botId, script_id: scriptId, k, v: structuredClone(v ?? null), updated_at: now };
      if (idx >= 0) db.kv_store[idx] = entry;
      else db.kv_store.push(entry);
      await persist();
    },
    async kvDel(botId, scriptId, k) {
      db.kv_store = db.kv_store.filter((x) => !(x.bot_id === botId && x.script_id === scriptId && x.k === k));
      await persist();
    },
    async kvList(botId, scriptId) {
      return db.kv_store.filter((x) => x.bot_id === botId && x.script_id === scriptId).map((x) => ({ ...x }));
    },
    async addLog(entry) {
      const row = {
        id: db.next_log_id++,
        bot_id: entry.bot_id,
        script_id: entry.script_id || '',
        script_title: entry.script_title || '',
        status: entry.status,
        duration_ms: Math.max(0, Math.round(entry.duration_ms || 0)),
        detail: String(entry.detail || '').slice(0, 2000),
        created_at: new Date().toISOString(),
      };
      db.execution_logs.unshift(row);
      let countForBot = 0;
      db.execution_logs = db.execution_logs.filter((l) => {
        if (l.bot_id !== entry.bot_id) return true;
        countForBot += 1;
        return countForBot <= MAX_LOGS_PER_BOT;
      });
      await persist();
      return row;
    },
    async listLogs(botId, limit = 100) {
      return db.execution_logs.filter((l) => l.bot_id === botId).slice(0, limit);
    },
    async exportBackup() {
      return structuredClone(db);
    },
    async restoreBackup(payload) {
      if (!payload || !Array.isArray(payload.bots) || !Array.isArray(payload.scripts)) {
        throw new Error('Dữ liệu backup không hợp lệ');
      }
      db = {
        bots: payload.bots,
        scripts: payload.scripts,
        kv_store: Array.isArray(payload.kv_store) ? payload.kv_store : [],
        execution_logs: Array.isArray(payload.execution_logs) ? payload.execution_logs : [],
        next_log_id: payload.next_log_id || 1,
      };
      await persist();
    },
  };
}

function createPgStorage(connectionString) {
  const rawConn = String(connectionString || '').trim().replace(/^['"]+|['"]+$/g, '');
  let parsedUrl = null;
  try {
    parsedUrl = new URL(rawConn);
  } catch (_) {
    parsedUrl = null;
  }

  const host = parsedUrl ? parsedUrl.hostname : '';
  const isLocalDb = !host
    ? /localhost|127\.0\.0\.1/i.test(rawConn)
    : (host === 'localhost' || host === '127.0.0.1' || host === '::1');

  // Luôn bật SSL cho mọi PostgreSQL từ xa (Render/Neon/Supabase), bỏ qua DATABASE_SSL=false hay PGSSLMODE
  const useSsl = (process.env.FORCE_NO_SSL === 'true' || isLocalDb)
    ? false
    : { rejectUnauthorized: false };

  let poolConfig;
  if (parsedUrl && parsedUrl.hostname) {
    poolConfig = {
      host: parsedUrl.hostname,
      port: parsedUrl.port ? parseInt(parsedUrl.port, 10) : 5432,
      user: decodeURIComponent(parsedUrl.username || ''),
      password: decodeURIComponent(parsedUrl.password || ''),
      database: decodeURIComponent((parsedUrl.pathname || '').replace(/^\//, '')),
      ssl: useSsl,
      max: 10,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 10000,
    };
  } else {
    const cleanConn = rawConn.replace(/([?&])sslmode=[^&]*&?/gi, '$1').replace(/[?&]$/, '');
    poolConfig = {
      connectionString: cleanConn,
      ssl: useSsl,
      max: 10,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 10000,
    };
  }

  console.log(`[PG] Connecting to host=${host || 'from-uri'} ssl=${Boolean(useSsl)}`);
  const pool = new Pool(poolConfig);

  // Dùng tiền tố zalo_ để tránh xung đột với bảng bots (id INTEGER) có sẵn trên DB dùng chung
  const SCHEMA = `
    CREATE TABLE IF NOT EXISTS zalo_bots (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      bot_token TEXT NOT NULL DEFAULT '',
      secret_token TEXT NOT NULL DEFAULT '',
      active_script_id TEXT NOT NULL DEFAULT '',
      enabled BOOLEAN NOT NULL DEFAULT TRUE,
      env_json TEXT NOT NULL DEFAULT '{}',
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS zalo_scripts (
      id TEXT PRIMARY KEY,
      bot_id TEXT NOT NULL REFERENCES zalo_bots(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      code TEXT NOT NULL DEFAULT '',
      version INTEGER NOT NULL DEFAULT 1,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS zalo_kv_store (
      bot_id TEXT NOT NULL REFERENCES zalo_bots(id) ON DELETE CASCADE,
      script_id TEXT NOT NULL,
      k TEXT NOT NULL,
      v JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (bot_id, script_id, k)
    );
    CREATE TABLE IF NOT EXISTS zalo_execution_logs (
      id SERIAL PRIMARY KEY,
      bot_id TEXT NOT NULL,
      script_id TEXT NOT NULL DEFAULT '',
      script_title TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      detail TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_zalo_exec_logs_bot ON zalo_execution_logs(bot_id, id DESC);
  `;

  return {
    mode: 'postgres',
    pool,
    async init() {
      await pool.query(SCHEMA);
      const { rows } = await pool.query('SELECT COUNT(*)::int AS cnt FROM zalo_bots');
      if (rows[0].cnt === 0) {
        const defaults = createDefaultJsonData();
        const b = defaults.bots[0];
        await pool.query(
          `INSERT INTO zalo_bots (id, name, bot_token, secret_token, active_script_id, enabled, env_json)
           VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (id) DO NOTHING`,
          [b.id, b.name, b.bot_token, b.secret_token, b.active_script_id, b.enabled, b.env_json]
        );
        for (const s of defaults.scripts) {
          await pool.query(
            `INSERT INTO zalo_scripts (id, bot_id, title, description, code, version)
             VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (id) DO NOTHING`,
            [s.id, s.bot_id, s.title, s.description, s.code, s.version]
          );
        }
      }
    },
    async listBots() {
      const { rows } = await pool.query('SELECT * FROM zalo_bots ORDER BY (id = \'default\') DESC, updated_at DESC');
      return rows;
    },
    async getBot(botId) {
      const { rows } = await pool.query('SELECT * FROM zalo_bots WHERE id = $1', [botId]);
      return rows[0] || null;
    },
    async upsertBot(input) {
      const existing = await this.getBot(input.id);
      if (existing) {
        const { rows } = await pool.query(
          `UPDATE zalo_bots
           SET name = $2, bot_token = $3, secret_token = $4, active_script_id = $5,
               enabled = $6, env_json = $7, updated_at = NOW()
           WHERE id = $1 RETURNING *`,
          [
            input.id,
            input.name ?? existing.name,
            input.bot_token !== undefined ? input.bot_token : existing.bot_token,
            input.secret_token !== undefined ? input.secret_token : existing.secret_token,
            input.active_script_id !== undefined ? input.active_script_id : existing.active_script_id,
            input.enabled !== undefined ? Boolean(input.enabled) : existing.enabled,
            input.env_json !== undefined ? input.env_json : existing.env_json,
          ]
        );
        return rows[0];
      }
      const { rows } = await pool.query(
        `INSERT INTO zalo_bots (id, name, bot_token, secret_token, active_script_id, enabled, env_json)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
        [
          input.id,
          input.name || input.id,
          input.bot_token || '',
          input.secret_token || 'zalo-secret-2026',
          input.active_script_id || '',
          input.enabled !== undefined ? Boolean(input.enabled) : true,
          input.env_json || '{}',
        ]
      );
      return rows[0];
    },
    async deleteBot(botId) {
      if (botId === 'default') throw new Error('Không thể xóa bot default');
      await pool.query('DELETE FROM zalo_execution_logs WHERE bot_id = $1', [botId]);
      await pool.query('DELETE FROM zalo_bots WHERE id = $1', [botId]);
    },
    async listScripts(botId) {
      const { rows } = await pool.query('SELECT * FROM zalo_scripts WHERE bot_id = $1 ORDER BY updated_at DESC', [botId]);
      return rows;
    },
    async getScript(scriptId) {
      const { rows } = await pool.query('SELECT * FROM zalo_scripts WHERE id = $1', [scriptId]);
      return rows[0] || null;
    },
    async saveScript(input) {
      const existing = await this.getScript(input.id);
      if (existing) {
        if (input.bot_id && existing.bot_id !== input.bot_id) {
          throw new Error(`Script ID "${input.id}" đã thuộc về bot "${existing.bot_id}". Hãy dùng ID khác.`);
        }
        const { rows } = await pool.query(
          `UPDATE zalo_scripts
           SET title = $2, description = $3, code = $4, version = version + 1, updated_at = NOW()
           WHERE id = $1 RETURNING *`,
          [input.id, input.title ?? existing.title, input.description ?? existing.description, input.code ?? existing.code]
        );
        return rows[0];
      }
      const { rows } = await pool.query(
        `INSERT INTO zalo_scripts (id, bot_id, title, description, code, version)
         VALUES ($1, $2, $3, $4, $5, 1) RETURNING *`,
        [input.id, input.bot_id || 'default', input.title || input.id, input.description || '', input.code || '']
      );
      return rows[0];
    },
    async deleteScript(scriptId) {
      const target = await this.getScript(scriptId);
      if (!target) return;
      await pool.query('DELETE FROM zalo_kv_store WHERE bot_id = $1 AND script_id = $2', [target.bot_id, scriptId]);
      await pool.query('DELETE FROM zalo_scripts WHERE id = $1', [scriptId]);
      await pool.query(
        `UPDATE zalo_bots SET active_script_id = '', updated_at = NOW() WHERE id = $1 AND active_script_id = $2`,
        [target.bot_id, scriptId]
      );
    },
    async activateScript(botId, scriptId) {
      const bot = await this.getBot(botId);
      if (!bot) throw new Error('Bot không tồn tại');
      if (scriptId) {
        const { rows } = await pool.query('SELECT id FROM zalo_scripts WHERE id = $1 AND bot_id = $2', [scriptId, botId]);
        if (!rows[0]) throw new Error('Script không thuộc bot này');
      }
      const { rows } = await pool.query(
        `UPDATE zalo_bots SET active_script_id = $2, updated_at = NOW() WHERE id = $1 RETURNING *`,
        [botId, scriptId || '']
      );
      return rows[0];
    },
    async kvGet(botId, scriptId, k) {
      const { rows } = await pool.query(
        'SELECT v FROM zalo_kv_store WHERE bot_id = $1 AND script_id = $2 AND k = $3',
        [botId, scriptId, k]
      );
      return rows[0] ? rows[0].v : null;
    },
    async kvSet(botId, scriptId, k, v) {
      await pool.query(
        `INSERT INTO zalo_kv_store (bot_id, script_id, k, v, updated_at)
         VALUES ($1, $2, $3, $4::jsonb, NOW())
         ON CONFLICT (bot_id, script_id, k) DO UPDATE SET v = EXCLUDED.v, updated_at = NOW()`,
        [botId, scriptId, k, JSON.stringify(v ?? null)]
      );
    },
    async kvDel(botId, scriptId, k) {
      await pool.query('DELETE FROM zalo_kv_store WHERE bot_id = $1 AND script_id = $2 AND k = $3', [botId, scriptId, k]);
    },
    async kvList(botId, scriptId) {
      const { rows } = await pool.query(
        'SELECT bot_id, script_id, k, v, updated_at FROM zalo_kv_store WHERE bot_id = $1 AND script_id = $2 ORDER BY k ASC',
        [botId, scriptId]
      );
      return rows;
    },
    async addLog(entry) {
      const { rows } = await pool.query(
        `INSERT INTO zalo_execution_logs (bot_id, script_id, script_title, status, duration_ms, detail)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
        [
          entry.bot_id,
          entry.script_id || '',
          entry.script_title || '',
          entry.status,
          Math.max(0, Math.round(entry.duration_ms || 0)),
          String(entry.detail || '').slice(0, 2000),
        ]
      );
      await pool.query(
        `DELETE FROM zalo_execution_logs
         WHERE bot_id = $1 AND id NOT IN (
           SELECT id FROM zalo_execution_logs WHERE bot_id = $1 ORDER BY id DESC LIMIT $2
         )`,
        [entry.bot_id, MAX_LOGS_PER_BOT]
      );
      return rows[0];
    },
    async listLogs(botId, limit = 100) {
      const { rows } = await pool.query(
        'SELECT * FROM zalo_execution_logs WHERE bot_id = $1 ORDER BY id DESC LIMIT $2',
        [botId, limit]
      );
      return rows;
    },
    async exportBackup() {
      const [bots, scripts, kv, logs] = await Promise.all([
        pool.query('SELECT * FROM zalo_bots'),
        pool.query('SELECT * FROM zalo_scripts'),
        pool.query('SELECT * FROM zalo_kv_store'),
        pool.query('SELECT * FROM zalo_execution_logs ORDER BY id DESC LIMIT 200'),
      ]);
      return {
        bots: bots.rows,
        scripts: scripts.rows,
        kv_store: kv.rows,
        execution_logs: logs.rows,
      };
    },
    async restoreBackup(payload) {
      if (!payload || !Array.isArray(payload.bots) || !Array.isArray(payload.scripts)) {
        throw new Error('Dữ liệu backup không hợp lệ');
      }
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('DELETE FROM zalo_execution_logs');
        await client.query('DELETE FROM zalo_kv_store');
        await client.query('DELETE FROM zalo_scripts');
        await client.query('DELETE FROM zalo_bots');
        for (const b of payload.bots) {
          await client.query(
            `INSERT INTO zalo_bots (id, name, bot_token, secret_token, active_script_id, enabled, env_json, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, COALESCE($8::timestamptz, NOW()))`,
            [b.id, b.name, b.bot_token || '', b.secret_token || '', b.active_script_id || '', b.enabled !== false, b.env_json || '{}', b.updated_at || null]
          );
        }
        for (const s of payload.scripts) {
          await client.query(
            `INSERT INTO zalo_scripts (id, bot_id, title, description, code, version, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7::timestamptz, NOW()))`,
            [s.id, s.bot_id, s.title, s.description || '', s.code || '', s.version || 1, s.updated_at || null]
          );
        }
        for (const kv of payload.kv_store || []) {
          await client.query(
            `INSERT INTO zalo_kv_store (bot_id, script_id, k, v, updated_at)
             VALUES ($1, $2, $3, $4::jsonb, COALESCE($5::timestamptz, NOW()))`,
            [kv.bot_id, kv.script_id, kv.k, JSON.stringify(kv.v ?? null), kv.updated_at || null]
          );
        }
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
  };
}

// ============================================================================
// 4. OUTBOUND ZALO BOT PLATFORM API + SVG->PNG CONVERTER
// ============================================================================
async function callZaloApi(token, method, body = {}) {
  if (!token) {
    return { ok: false, status: 401, data: { ok: false, description: 'Chưa cấu hình bot_token' } };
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
    return { ok: false, status: 401, data: { ok: false, description: 'Chưa cấu hình bot_token' } };
  }
  let parsedUrl;
  try {
    parsedUrl = new URL(String(fileUrl || '').trim());
    if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
      throw new Error('URL phải bắt đầu bằng http:// hoặc https://');
    }
    if (isBlockedPrivateHost(parsedUrl.hostname)) {
      throw new Error('Không cho phép tải từ địa chỉ nội bộ');
    }
  } catch (e) {
    return { ok: false, status: 400, data: { ok: false, description: `URL không hợp lệ: ${e.message}` } };
  }

  const dl = await fetch(parsedUrl.toString(), {
    redirect: 'follow',
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      Accept: 'image/png,image/jpeg,image/webp,image/svg+xml,image/*,*/*;q=0.8',
    },
    signal: AbortSignal.timeout(10000),
  });
  if (!dl.ok) {
    return { ok: false, status: dl.status, data: { ok: false, description: `Tải URL thất bại (${dl.status})` } };
  }
  let contentType = (dl.headers.get('content-type') || 'application/octet-stream').toLowerCase();
  let finalBuf = Buffer.from(await dl.arrayBuffer());
  let fileName = defaultFileName;

  const headText = finalBuf.subarray(0, 200).toString('utf8').trimStart();
  if (contentType.includes('svg') || headText.startsWith('<svg') || headText.startsWith('<?xml')) {
    if (!sharp) {
      return { ok: false, status: 400, data: { ok: false, description: 'Server thiếu sharp để chuyển SVG sang PNG' } };
    }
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
    signal: AbortSignal.timeout(10000),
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

// ============================================================================
// 5. CHUẨN HÓA EVENT & LỌC TRÙNG MESSAGE_ID (IDEMPOTENCY CACHE)
// ============================================================================
const seenMessages = new Map();

function isDuplicateMessage(botId, messageId) {
  if (!messageId) return false;
  const now = Date.now();
  for (const [k, exp] of seenMessages.entries()) {
    if (exp <= now) seenMessages.delete(k);
  }
  const key = `${botId}:${messageId}`;
  const exp = seenMessages.get(key);
  if (exp && exp > now) return true;

  if (seenMessages.size >= DEDUP_MAX_SIZE) {
    const oldestKey = seenMessages.keys().next().value;
    if (oldestKey !== undefined) seenMessages.delete(oldestKey);
  }
  seenMessages.set(key, now + DEDUP_TTL_MS);
  return false;
}

function normalizeZaloEvent(body = {}) {
  const msg = body.message || body.result?.message || body.data?.message || {};
  const chatId = String(msg.chat?.id ?? body.chat_id ?? body.chatId ?? msg.from?.id ?? body.sender?.id ?? body.senderId ?? '');
  const senderId = String(msg.from?.id ?? body.sender?.id ?? body.senderId ?? chatId);
  const rawText = String(msg.text ?? msg.caption ?? body.text ?? '');
  return {
    text: rawText,
    cleanText: stripLeadingMention(rawText),
    chatId,
    senderId,
    senderName: String(msg.from?.display_name || msg.from?.name || body.senderName || ''),
    chatType: String(msg.chat?.chat_type || body.chatType || 'PRIVATE').toUpperCase(),
    messageId: String(msg.message_id ?? body.message_id ?? ''),
    eventName: body.event_name || body.result?.event_name || 'message.text.received',
    isBot: Boolean(msg.from?.is_bot),
    raw: body,
  };
}

// ============================================================================
// 6. VM SANDBOX RUNNER (CÔ LẬP HOÀN TOÀN)
// ============================================================================
async function executeScriptInVm({ storage, bot, script, event, dryRun = false }) {
  const startedAt = Date.now();
  const actions = [];
  const consoleLogs = [];
  const activeTimers = new Set();
  let apiCallCount = 0;
  let replied = false;

  const capture = (lvl) => (...args) => {
    consoleLogs.push(`[${lvl}] ` + args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  };

  async function execApi(method, payload, opts = {}) {
    apiCallCount += 1;
    if (dryRun) {
      const mock = { ok: true, dryRun: true, method, payload };
      actions.push(mock);
      return mock;
    }
    const res = await callZaloApi(bot.bot_token, method, payload);
    actions.push({ method, payload, res, hasFallback: Boolean(opts.hasFallback) });
    return res;
  }

  const api = Object.freeze({
    call: (method, body = {}) => execApi(method, body),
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

      if (!opts.upload) {
        const res = await execApi('sendPhoto', body, { hasFallback: true });
        if (res.ok) return res;
      }
      apiCallCount += 1;
      const uploadRes = await callZaloMultipartFromUrl(
        bot.bot_token,
        'sendPhoto',
        { chat_id: String(chatId), caption: caption ? String(caption).slice(0, 2000) : '' },
        'photo',
        cleanUrl,
        'image.png'
      );
      actions.push({ method: 'sendPhoto(multipart)', payload: { chat_id: String(chatId), photo: cleanUrl }, res: uploadRes });
      return uploadRes;
    },
    sendSticker: (chatId, stickerId) =>
      execApi('sendSticker', { chat_id: String(chatId), sticker_id: String(stickerId) }),
    sendVoice: (chatId, voiceUrl) =>
      execApi('sendVoice', { chat_id: String(chatId), voice: String(voiceUrl) }),
    sendFile: async (chatId, fileUrl, fileName = '', caption = '', opts = {}) => {
      const cleanUrl = String(fileUrl || '').trim();
      const body = { chat_id: String(chatId), file: cleanUrl };
      if (fileName) body.file_name = String(fileName).slice(0, 255);
      if (caption) body.caption = String(caption).slice(0, 2000);
      if (dryRun) return execApi('sendFile', body);
      if (!opts.upload) {
        const res = await execApi('sendFile', body, { hasFallback: true });
        if (res.ok) return res;
      }
      apiCallCount += 1;
      const uploadRes = await callZaloMultipartFromUrl(
        bot.bot_token,
        'sendFile',
        { chat_id: String(chatId), file_name: fileName, caption },
        'file',
        cleanUrl,
        fileName || 'file.pdf'
      );
      actions.push({ method: 'sendFile(multipart)', payload: { chat_id: String(chatId), file: cleanUrl }, res: uploadRes });
      return uploadRes;
    },
    sendChatAction: (chatId, action = 'typing') =>
      execApi('sendChatAction', { chat_id: String(chatId), action }),
  });

  const reply = (text, opts = {}) => {
    if (replied) {
      return Promise.resolve({ ok: false, ignored: true, reason: 'duplicate_reply_in_single_run' });
    }
    replied = true;
    return api.sendMessage(event.chatId, text, opts);
  };

  const kv = Object.freeze({
    get: (k) => storage.kvGet(bot.id, script.id, String(k)),
    set: (k, v) => storage.kvSet(bot.id, script.id, String(k), v),
    del: (k) => storage.kvDel(bot.id, script.id, String(k)),
  });

  const safeFetch = async (url, opts = {}) => {
    const parsed = new URL(String(url));
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new Error('Only http/https allowed');
    }
    if (isBlockedPrivateHost(parsed.hostname)) {
      throw new Error('Blocked private/local host: ' + parsed.hostname);
    }
    return fetch(parsed.toString(), {
      method: opts.method || 'GET',
      headers: opts.headers || {},
      body: opts.body && typeof opts.body === 'object' && !(opts.body instanceof ArrayBuffer)
        ? JSON.stringify(opts.body)
        : opts.body,
      signal: AbortSignal.timeout(10000),
    });
  };

  const httpHelper = Object.freeze({
    fetchJson: async (url, opts = {}) => {
      const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
      const resp = await safeFetch(url, { ...opts, headers });
      const text = await resp.text();
      try {
        return { ok: resp.ok, status: resp.status, data: JSON.parse(text) };
      } catch {
        return { ok: resp.ok, status: resp.status, data: text };
      }
    },
    fetchText: async (url, opts = {}) => {
      const resp = await safeFetch(url, opts);
      return { ok: resp.ok, status: resp.status, data: await resp.text() };
    },
  });

  let parsedEnv = {};
  try {
    parsedEnv = bot.env_json ? JSON.parse(bot.env_json) : {};
  } catch {
    parsedEnv = {};
  }

  const vmSetTimeout = (fn, ms = 0, ...args) => {
    const delay = Math.min(Math.max(0, Number(ms) || 0), VM_TIMEOUT_MS);
    const id = setTimeout(() => {
      activeTimers.delete(id);
      if (typeof fn === 'function') fn(...args);
    }, delay);
    activeTimers.add(id);
    return id;
  };

  const vmClearTimeout = (id) => {
    activeTimers.delete(id);
    clearTimeout(id);
  };

  const sandbox = {
    event: structuredClone(event),
    api,
    kv,
    http: httpHelper,
    fetch: safeFetch,
    env: Object.freeze(parsedEnv),
    reply,
    console: Object.freeze({ log: capture('LOG'), info: capture('INFO'), warn: capture('WARN'), error: capture('ERROR') }),
    setTimeout: vmSetTimeout,
    clearTimeout: vmClearTimeout,
    JSON,
    Math,
    Date,
    URL,
    URLSearchParams,
    encodeURIComponent,
    decodeURIComponent,
    encodeURI,
    decodeURI,
    parseInt,
    parseFloat,
    isNaN,
    isFinite,
    btoa: (s) => Buffer.from(String(s), 'binary').toString('base64'),
    atob: (s) => Buffer.from(String(s), 'base64').toString('binary'),
    process: undefined,
    require: undefined,
    module: undefined,
    exports: undefined,
    fs: undefined,
    child_process: undefined,
    global: undefined,
    globalThis: undefined,
  };

  const context = vm.createContext(sandbox, {
    name: `vm:${bot.id}:${script.id}`,
    codeGeneration: { strings: false, wasm: false },
  });

  const wrapped = `(async function () {\n"use strict";\n${script.code || ''}\n})()`;
  let timer;
  try {
    const compiled = new vm.Script(wrapped, { filename: `${script.id}.js` });
    const execPromise = Promise.resolve(compiled.runInContext(context, { timeout: VM_TIMEOUT_MS }));
    execPromise.catch(() => {});
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timeout after ${VM_TIMEOUT_MS}ms`)), VM_TIMEOUT_MS);
    });
    await Promise.race([execPromise, timeoutPromise]);
    return {
      ok: true,
      actions,
      apiCallCount,
      consoleLogs,
      durationMs: Date.now() - startedAt,
    };
  } catch (err) {
    return {
      ok: false,
      error: err.message || String(err),
      actions,
      apiCallCount,
      consoleLogs,
      durationMs: Date.now() - startedAt,
    };
  } finally {
    clearTimeout(timer);
    for (const id of activeTimers) clearTimeout(id);
    activeTimers.clear();
  }
}

// ============================================================================
// 7. WEBHOOK PIPELINE & INTERNAL REST APIs
// ============================================================================
function createApp(storage) {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '2mb' }));
  app.use(express.urlencoded({ extended: true, limit: '2mb' }));

  function getPublicBaseUrl(req) {
    if (BASE_URL) return BASE_URL;
    const proto = req.get('x-forwarded-proto') || req.protocol || 'https';
    return `${proto}://${req.get('host')}`;
  }

  function requireAdminKey(req, res, next) {
    const provided = req.get('x-admin-key') || '';
    if (!provided || !safeEqual(provided, ADMIN_PASS)) {
      return res.status(401).json({ ok: false, error: 'Unauthorized: invalid x-admin-key' });
    }
    return next();
  }

  app.get('/health', (_req, res) => {
    res.json({ ok: true, storage: storage.mode });
  });

  // --- INGRESS WEBHOOK ---
  async function handleWebhook(req, res, botId) {
    const bot = await storage.getBot(botId);
    if (!bot) {
      return res.status(404).json({ ok: false, error: 'Bot not found' });
    }

    if (bot.secret_token) {
      const providedSecret = req.get('x-bot-api-secret-token') || '';
      if (!providedSecret || !safeEqual(providedSecret, bot.secret_token)) {
        await storage.addLog({
          bot_id: bot.id,
          status: 'error',
          detail: '401 Unauthorized: Sai x-bot-api-secret-token',
        });
        return res.status(401).json({ ok: false, error: 'Unauthorized' });
      }
    }

    // Phản hồi HTTP 200 OK ngay lập tức để chống Zalo retry
    res.status(200).json({ ok: true });

    const event = normalizeZaloEvent(req.body);
    if (event.isBot) return;
    if (isDuplicateMessage(bot.id, event.messageId)) return;

    setImmediate(async () => {
      try {
        if (!bot.enabled) {
          await storage.addLog({
            bot_id: bot.id,
            status: 'ignored',
            detail: `Bot đang tắt — bỏ qua tin từ ${event.senderId}`,
          });
          return;
        }

        // Lệnh điều khiển hệ thống từ OWNER_ADMIN_UID (hỗ trợ cả @Bot /scripts)
        if (event.senderId === OWNER_ADMIN_UID) {
          const trimmed = event.cleanText.trim();
          if (trimmed === '/scripts') {
            const scripts = await storage.listScripts(bot.id);
            const lines = scripts.map(
              (s) => `• ${s.id} (${s.title})${s.id === bot.active_script_id ? ' [ĐANG BẬT]' : ''}`
            );
            const sendRes = await callZaloApi(bot.bot_token, 'sendMessage', {
              chat_id: event.chatId,
              text: `📜 Kịch bản của bot "${bot.id}":\n${lines.join('\n') || '(trống)'}`,
            });
            await storage.addLog({
              bot_id: bot.id,
              status: sendRes.ok ? 'info' : 'error',
              detail: sendRes.ok ? 'OWNER_ADMIN /scripts' : `OWNER_ADMIN /scripts lỗi gửi: ${JSON.stringify(sendRes.data)}`,
            });
            return;
          }
          if (trimmed.startsWith('/switch ')) {
            const targetId = trimmed.slice(8).trim();
            try {
              await storage.activateScript(bot.id, targetId);
              await callZaloApi(bot.bot_token, 'sendMessage', {
                chat_id: event.chatId,
                text: `✅ Đã chuyển kịch bản active của "${bot.id}" sang: ${targetId}`,
              });
              await storage.addLog({ bot_id: bot.id, script_id: targetId, status: 'info', detail: `OWNER_ADMIN /switch ${targetId}` });
            } catch (e) {
              await callZaloApi(bot.bot_token, 'sendMessage', {
                chat_id: event.chatId,
                text: `❌ Lỗi /switch: ${e.message}`,
              });
            }
            return;
          }
        }

        if (!bot.active_script_id) {
          await storage.addLog({ bot_id: bot.id, status: 'info', detail: 'Bot chưa bật kịch bản nào.' });
          return;
        }

        const script = await storage.getScript(bot.active_script_id);
        if (!script || script.bot_id !== bot.id) {
          await storage.addLog({
            bot_id: bot.id,
            script_id: bot.active_script_id,
            status: 'info',
            detail: 'Không tìm thấy kịch bản đang kích hoạt.',
          });
          return;
        }

        const result = await executeScriptInVm({ storage, bot, script, event, dryRun: false });
        // Bỏ qua lỗi trung gian nếu phương thức đó có fallback (VD: sendPhoto JSON -> sendPhoto multipart)
        const apiErrs = result.actions
          .filter((a, idx) => {
            if (!a.res || a.res.ok) return false;
            if (a.hasFallback && result.actions[idx + 1]?.res?.ok) return false;
            return true;
          })
          .map((a) => `${a.method}: ${JSON.stringify(a.res.data)}`);

        await storage.addLog({
          bot_id: bot.id,
          script_id: script.id,
          script_title: script.title,
          status: !result.ok || apiErrs.length ? 'error' : 'success',
          duration_ms: result.durationMs,
          detail: !result.ok
            ? result.error
            : apiErrs.length
            ? apiErrs.join(' | ')
            : `${event.senderName || event.senderId}: "${event.text}" -> ${result.apiCallCount} API calls`,
        });
      } catch (err) {
        await storage.addLog({ bot_id: bot.id, status: 'error', detail: err.message });
      }
    });
  }

  app.post('/webhook', (req, res) => handleWebhook(req, res, 'default'));
  app.post('/webhook/:botId', (req, res) => handleWebhook(req, res, req.params.botId));

  // --- INTERNAL REST APIs ---
  app.get('/api/overview', requireAdminKey, async (req, res, next) => {
    try {
      const bots = await storage.listBots();
      const botId = req.query.botId || bots[0]?.id || 'default';
      const [scripts, logs] = await Promise.all([
        storage.listScripts(botId),
        storage.listLogs(botId, 100),
      ]);
      res.json({
        ok: true,
        storage: storage.mode,
        ownerAdminUid: OWNER_ADMIN_UID,
        webhookBaseUrl: `${getPublicBaseUrl(req)}/webhook`,
        bots,
        selectedBotId: botId,
        scripts,
        logs,
      });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/bots', requireAdminKey, async (req, res, next) => {
    try {
      const { id, name, bot_token, secret_token, active_script_id, enabled, env_json } = req.body || {};
      const cleanId = String(id || '')
        .toLowerCase()
        .replace(/[^a-z0-9-_]+/g, '-')
        .replace(/^-+|-+$/g, '');
      if (!cleanId) return res.status(400).json({ ok: false, error: 'Thiếu bot id hợp lệ' });

      let normalizedEnv = env_json;
      if (env_json !== undefined) {
        const rawEnvStr = typeof env_json === 'string' ? env_json.trim() || '{}' : JSON.stringify(env_json);
        let parsed;
        try {
          parsed = JSON.parse(rawEnvStr);
        } catch (e) {
          return res.status(400).json({ ok: false, error: `Env JSON không hợp lệ: ${e.message}` });
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return res.status(400).json({ ok: false, error: 'Env JSON phải là một JSON Object { "KEY": "VALUE" }' });
        }
        normalizedEnv = JSON.stringify(parsed, null, 2);
      }

      const bot = await storage.upsertBot({
        id: cleanId,
        name: name || cleanId,
        bot_token,
        secret_token,
        active_script_id,
        enabled,
        env_json: normalizedEnv,
      });
      res.json({ ok: true, bot });
    } catch (err) {
      next(err);
    }
  });

  app.delete('/api/bots/:botId', requireAdminKey, async (req, res, next) => {
    try {
      if (req.params.botId === 'default') {
        return res.status(400).json({ ok: false, error: 'Không thể xóa bot default' });
      }
      await storage.deleteBot(req.params.botId);
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/bots/:botId/zalo-sync', requireAdminKey, async (req, res, next) => {
    try {
      const bot = await storage.getBot(req.params.botId);
      if (!bot) return res.status(404).json({ ok: false, error: 'Bot không tồn tại' });
      const webhookUrl =
        bot.id === 'default'
          ? `${getPublicBaseUrl(req)}/webhook`
          : `${getPublicBaseUrl(req)}/webhook/${bot.id}`;
      const [me, wh] = await Promise.all([
        callZaloApi(bot.bot_token, 'getMe', {}),
        callZaloApi(bot.bot_token, 'setWebhook', {
          url: webhookUrl,
          secret_token: bot.secret_token || 'zalo-secret-2026',
        }),
      ]);
      await storage.addLog({
        bot_id: bot.id,
        status: me.ok && wh.ok ? 'success' : 'error',
        detail: `zalo-sync (${webhookUrl}): getMe=${me.ok}, setWebhook=${JSON.stringify(wh.data)}`,
      });
      res.json({ ok: me.ok && wh.ok, webhookUrl, getMe: me, setWebhook: wh });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/scripts', requireAdminKey, async (req, res, next) => {
    try {
      const { id, bot_id = 'default', title, description, code, activate } = req.body || {};
      const cleanId = String(id || '')
        .toLowerCase()
        .replace(/[^a-z0-9-_]+/g, '-')
        .replace(/^-+|-+$/g, '');
      if (!cleanId) return res.status(400).json({ ok: false, error: 'Thiếu script id hợp lệ' });
      const bot = await storage.getBot(bot_id);
      if (!bot) return res.status(404).json({ ok: false, error: `Bot "${bot_id}" không tồn tại` });

      const script = await storage.saveScript({ id: cleanId, bot_id, title, description, code });
      if (activate) {
        await storage.activateScript(bot_id, script.id);
      }
      res.json({ ok: true, script });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.delete('/api/scripts/:scriptId', requireAdminKey, async (req, res, next) => {
    try {
      await storage.deleteScript(req.params.scriptId);
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/bots/:botId/activate', requireAdminKey, async (req, res) => {
    try {
      const bot = await storage.activateScript(req.params.botId, req.body?.scriptId || '');
      res.json({ ok: true, bot });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/bots/:botId/test', requireAdminKey, async (req, res, next) => {
    try {
      const bot = await storage.getBot(req.params.botId);
      if (!bot) return res.status(404).json({ ok: false, error: 'Bot không tồn tại' });
      const {
        text = '/help',
        chatId = 'test-chat-01',
        senderId = 'test-user-01',
        chatType = 'PRIVATE',
        dryRun = true,
        codeOverride = null,
        scriptId = bot.active_script_id || 'test-script',
      } = req.body || {};

      let script = await storage.getScript(scriptId);
      if (!script) {
        script = { id: scriptId, bot_id: bot.id, title: 'Test Script', code: codeOverride || '' };
      } else if (codeOverride !== null) {
        script = { ...script, code: codeOverride };
      }

      const event = normalizeZaloEvent({
        event_name: 'message.text.received',
        message: {
          message_id: 'sim-' + Date.now(),
          text,
          from: { id: senderId, display_name: 'Tester', is_bot: false },
          chat: { id: chatId, chat_type: chatType },
        },
      });

      const result = await executeScriptInVm({ storage, bot, script, event, dryRun: Boolean(dryRun) });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/kv/:botId/:scriptId', requireAdminKey, async (req, res, next) => {
    try {
      const items = await storage.kvList(req.params.botId, req.params.scriptId);
      res.json({ ok: true, items });
    } catch (err) {
      next(err);
    }
  });

  app.delete('/api/kv/:botId/:scriptId/:key', requireAdminKey, async (req, res, next) => {
    try {
      await storage.kvDel(req.params.botId, req.params.scriptId, decodeURIComponent(req.params.key));
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  app.get('/api/backup', requireAdminKey, async (_req, res, next) => {
    try {
      res.json({ ok: true, data: await storage.exportBackup() });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/restore', requireAdminKey, async (req, res) => {
    try {
      const payload = req.body?.data || req.body;
      await storage.restoreBackup(payload);
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  // --- WEB DASHBOARD (/) ---
  app.get('/', (_req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(DASHBOARD_HTML);
  });

  app.use((err, _req, res, _next) => {
    console.error('[Server Error]', err);
    res.status(500).json({ ok: false, error: err.message });
  });

  return app;
}

const DASHBOARD_HTML = `<!DOCTYPE html>
<html lang="vi">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Multi-Bot & Multi-Script Runner</title>
<style>
  :root{--bg:#0b1120;--card:#111827;--card2:#0f172a;--bd:#334155;--tx:#f1f5f9;--mu:#94a3b8;--pri:#3b82f6;--ok:#10b981;--warn:#f59e0b;--err:#ef4444}
  *{box-sizing:border-box} body{margin:0;background:var(--bg);color:var(--tx);font-family:system-ui,-apple-system,sans-serif;padding:18px}
  .wrap{max-width:1320px;margin:0 auto}
  .bar{display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;margin-bottom:16px;padding:14px 18px;background:var(--card);border:1px solid var(--bd);border-radius:10px}
  .grid{display:grid;grid-template-columns:330px 1fr;gap:16px}
  @media(max-width:960px){.grid{grid-template-columns:1fr}}
  .card{background:var(--card);border:1px solid var(--bd);border-radius:10px;padding:15px;margin-bottom:16px}
  h3{margin:0 0 10px;font-size:15px;display:flex;justify-content:space-between;align-items:center}
  input,select,textarea,button{padding:8px 10px;border-radius:7px;border:1px solid var(--bd);background:var(--card2);color:var(--tx);font-size:13px}
  input,select,textarea{width:100%;margin-top:4px}
  textarea.code{font-family:ui-monospace,Consolas,monospace;min-height:360px;line-height:1.45}
  button{background:var(--pri);border:none;font-weight:600;cursor:pointer;width:auto}
  button.ok{background:var(--ok);color:#042f2e} button.warn{background:var(--warn);color:#111} button.err{background:var(--err)} button.sec{background:#334155}
  .row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
  .item{padding:9px 10px;border:1px solid var(--bd);border-radius:8px;margin-bottom:8px;cursor:pointer;background:var(--card2)}
  .item.active{border-color:var(--ok);background:#064e3b44}
  .badge{font-size:11px;padding:2px 7px;border-radius:999px;background:#1e293b;color:#cbd5e1}
  .badge.on{background:#065f46;color:#6ee7b7}
  table{width:100%;border-collapse:collapse;font-size:12px} th,td{padding:7px;border-bottom:1px solid #1e293b;text-align:left;vertical-align:top}
  pre{background:#020617;padding:10px;border-radius:8px;overflow:auto;max-height:220px;font-size:12px;margin:8px 0 0}
  .toast{position:fixed;bottom:18px;right:18px;padding:10px 14px;border-radius:8px;font-size:13px;font-weight:600;z-index:999;box-shadow:0 8px 24px #0008}
  .toast.ok{background:#065f46;color:#ecfdf5;border:1px solid #10b981}
  .toast.err{background:#7f1d1d;color:#fef2f2;border:1px solid #ef4444}
  .hidden{display:none!important}
</style>
</head>
<body>
<div id="toast" class="toast hidden"></div>

<div id="login-box" class="wrap" style="max-width:380px;margin-top:80px">
  <div class="card">
    <h3>🔐 Đăng nhập Multi-Bot Runner</h3>
    <input id="admin-key-in" type="password" placeholder="Nhập ADMIN_PASS (VD: NMT-BOT-ZALO-11)" />
    <div id="login-err" style="color:#f87171;font-size:12px;margin-top:6px"></div>
    <button id="login-btn" style="width:100%;margin-top:10px">Mở Dashboard</button>
  </div>
</div>

<div id="app" class="wrap hidden">
  <div class="bar">
    <div>
      <b style="font-size:18px">⚡ Multi-Bot & Multi-Script Zalo Runner</b>
      <div id="sys-info" style="font-size:12px;color:var(--mu);margin-top:3px"></div>
    </div>
    <div class="row">
      <select id="bot-select" style="width:210px"></select>
      <button id="new-bot-btn" class="sec">+ Bot mới</button>
      <button id="backup-btn" class="sec">⬇ Backup JSON</button>
      <button id="restore-btn" class="sec">⬆ Restore</button>
      <input id="restore-file" type="file" accept=".json,application/json" class="hidden" />
      <button id="logout-btn" class="err">Thoát</button>
    </div>
  </div>

  <div class="grid">
    <div>
      <div class="card">
        <h3><span>🤖 Cấu hình Bot</span> <button id="del-bot-btn" class="err" style="padding:4px 8px;font-size:11px">Xóa Bot</button></h3>
        <label style="font-size:12px;color:var(--mu)">Bot ID</label><input id="b-id" />
        <label style="font-size:12px;color:var(--mu);display:block;margin-top:6px">Tên Bot</label><input id="b-name" />
        <label style="font-size:12px;color:var(--mu);display:block;margin-top:6px">Bot Token</label><input id="b-token" type="password" placeholder="123456:abc..." />
        <label style="font-size:12px;color:var(--mu);display:block;margin-top:6px">Secret Token (X-Bot-Api-Secret-Token)</label><input id="b-secret" />
        <label style="font-size:12px;color:var(--mu);display:block;margin-top:6px">Env JSON (GEMINI_API_KEY, BANK_BIN...)</label>
        <textarea id="b-env" style="min-height:80px;font-family:monospace"></textarea>
        <label class="row" style="margin-top:8px;font-size:13px"><input id="b-enabled" type="checkbox" style="width:auto" /> Bật hoạt động Bot</label>
        <div class="row" style="margin-top:10px">
          <button id="save-bot-btn" style="flex:1">💾 Lưu Bot</button>
          <button id="sync-zalo-btn" class="ok" style="flex:1">🔗 Đồng bộ Zalo</button>
        </div>
        <div id="sync-out" style="font-size:12px;color:var(--mu);margin-top:6px;word-break:break-all"></div>
      </div>

      <div class="card">
        <h3><span>📜 Danh sách Kịch bản</span> <button id="new-sc-btn" class="ok" style="padding:4px 8px;font-size:11px">+ Kịch bản</button></h3>
        <div id="script-list"></div>
      </div>

      <div class="card">
        <h3><span>🗄️ KV Store (Bot + Script)</span> <button id="refresh-kv-btn" class="sec" style="padding:4px 8px;font-size:11px">↻</button></h3>
        <div id="kv-list" style="font-size:12px"></div>
      </div>
    </div>

    <div>
      <div class="card">
        <h3><span>✍️ Trình sửa Code Kịch bản</span>
          <span class="row">
            <button id="activate-sc-btn" class="ok">▶ Kích hoạt kịch bản này</button>
            <button id="del-sc-btn" class="err">Xóa</button>
          </span>
        </h3>
        <div class="row" style="margin-bottom:8px">
          <input id="s-id" placeholder="script-id" style="flex:1" />
          <input id="s-title" placeholder="Tên kịch bản" style="flex:1.5" />
          <input id="s-desc" placeholder="Mô tả" style="flex:2" />
        </div>
        <textarea id="s-code" class="code"></textarea>
        <div class="row" style="margin-top:10px">
          <button id="save-sc-btn" style="flex:1">💾 Lưu Code Kịch Bản</button>
          <button id="save-activate-sc-btn" class="ok" style="flex:1">⚡ Lưu & Kích Hoạt Ngay</button>
        </div>
      </div>

      <div class="card">
        <h3><span>🧪 Test Simulator (VM Sandbox)</span></h3>
        <div class="row">
          <input id="t-sender" value="test-user-01" placeholder="Sender ID" style="flex:1" />
          <select id="t-chat-type" style="width:110px">
            <option value="PRIVATE">PRIVATE</option>
            <option value="GROUP">GROUP</option>
          </select>
          <input id="t-text" value="/help" placeholder="Tin nhắn test (/help, /qr 50000 TEST)" style="flex:2" />
          <label class="row" style="font-size:12px"><input id="t-dry" type="checkbox" checked style="width:auto" /> Dry-Run</label>
          <button id="test-btn" class="ok">▶ Chạy Test</button>
        </div>
        <pre id="test-out">Nhấn "Chạy Test" để xem kết quả.</pre>
      </div>

      <div class="card">
        <h3><span>📡 Execution Logs (Max 200/bot)</span> <button id="refresh-btn" class="sec" style="padding:4px 8px;font-size:11px">↻ Làm mới</button></h3>
        <div style="overflow:auto;max-height:300px">
          <table><thead><tr><th>Thời gian</th><th>Kịch bản</th><th>Trạng thái</th><th>ms</th><th>Chi tiết</th></tr></thead>
          <tbody id="logs-body"></tbody></table>
        </div>
      </div>
    </div>
  </div>
</div>

<script>
const storeKey = 'zbm_admin_key';
let adminKey = localStorage.getItem(storeKey) || '';
let stateData = null;
let selectedBotId = 'default';
let selectedScriptId = '';
let toastTimer = null;

function escHtml(v) {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function showToast(msg, isErr = false) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.className = 'toast ' + (isErr ? 'err' : 'ok');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 3200);
}

async function apiReq(url, opts = {}) {
  const res = await fetch(url, {
    ...opts,
    headers: { 'Content-Type': 'application/json', 'x-admin-key': adminKey, ...(opts.headers || {}) }
  });
  const data = await res.json().catch(() => ({ ok: false, error: 'Phản hồi JSON không hợp lệ' }));
  if (res.status === 401) {
    localStorage.removeItem(storeKey);
    document.getElementById('app').classList.add('hidden');
    document.getElementById('login-box').classList.remove('hidden');
    throw new Error('Sai x-admin-key');
  }
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || ('HTTP ' + res.status));
  }
  return data;
}

async function loadOverview() {
  const data = await apiReq('/api/overview?botId=' + encodeURIComponent(selectedBotId));
  stateData = data;
  selectedBotId = data.selectedBotId;
  document.getElementById('login-box').classList.add('hidden');
  document.getElementById('app').classList.remove('hidden');

  const bot = data.bots.find(b => b.id === selectedBotId) || data.bots[0];
  const whUrl = bot.id === 'default' ? data.webhookBaseUrl : data.webhookBaseUrl + '/' + bot.id;
  document.getElementById('sys-info').textContent = 'Storage: ' + data.storage.toUpperCase() + ' | Webhook: ' + whUrl + ' | Owner UID: ' + data.ownerAdminUid;

  const sel = document.getElementById('bot-select');
  sel.innerHTML = data.bots.map(b => '<option value="' + escHtml(b.id) + '"' + (b.id === bot.id ? ' selected' : '') + '>' + escHtml(b.name) + ' (' + escHtml(b.id) + ')</option>').join('');

  document.getElementById('b-id').value = bot.id;
  document.getElementById('b-name').value = bot.name;
  document.getElementById('b-token').value = bot.bot_token || '';
  document.getElementById('b-secret').value = bot.secret_token || '';
  document.getElementById('b-env').value = bot.env_json || '{}';
  document.getElementById('b-enabled').checked = Boolean(bot.enabled);

  if (!selectedScriptId || !data.scripts.some(s => s.id === selectedScriptId)) {
    selectedScriptId = bot.active_script_id || data.scripts[0]?.id || '';
  }

  document.getElementById('script-list').innerHTML = data.scripts.map(s => {
    const isOn = s.id === bot.active_script_id;
    const isSel = s.id === selectedScriptId;
    return '<div class="item' + (isSel ? ' active' : '') + '" data-sid="' + escHtml(s.id) + '">' +
      '<div class="row" style="justify-content:space-between"><b>' + escHtml(s.title) + '</b>' +
      (isOn ? '<span class="badge on">ĐANG BẬT</span>' : '<span class="badge">v' + escHtml(s.version) + '</span>') + '</div>' +
      '<div style="font-size:11px;color:var(--mu)">' + escHtml(s.id) + '</div></div>';
  }).join('') || '<div style="color:var(--mu);font-size:12px">Chưa có kịch bản nào.</div>';

  document.querySelectorAll('[data-sid]').forEach(el => {
    el.onclick = () => { selectedScriptId = el.getAttribute('data-sid'); renderScriptEditor(); loadKv(); loadOverview(); };
  });

  renderScriptEditor();
  loadKv();

  document.getElementById('logs-body').innerHTML = data.logs.map(l =>
    '<tr><td>' + escHtml(new Date(l.created_at).toLocaleTimeString('vi-VN')) + '</td><td>' + escHtml(l.script_id || '-') +
    '</td><td><b>' + escHtml(l.status) + '</b></td><td>' + escHtml(l.duration_ms) + '</td><td style="word-break:break-word">' + escHtml(l.detail) + '</td></tr>'
  ).join('') || '<tr><td colspan="5">Chưa có log.</td></tr>';
}

function renderScriptEditor() {
  const sc = (stateData?.scripts || []).find(s => s.id === selectedScriptId);
  if (!sc) return;
  document.getElementById('s-id').value = sc.id;
  document.getElementById('s-title').value = sc.title;
  document.getElementById('s-desc').value = sc.description || '';
  document.getElementById('s-code').value = sc.code || '';
}

async function loadKv() {
  if (!selectedScriptId) { document.getElementById('kv-list').innerHTML = '(chọn kịch bản)'; return; }
  try {
    const res = await apiReq('/api/kv/' + encodeURIComponent(selectedBotId) + '/' + encodeURIComponent(selectedScriptId));
    document.getElementById('kv-list').innerHTML = res.items.map(it =>
      '<div class="row" style="justify-content:space-between;border-bottom:1px solid #1e293b;padding:4px 0">' +
      '<span style="word-break:break-all"><b>' + escHtml(it.k) + '</b>: ' + escHtml(JSON.stringify(it.v)) + '</span>' +
      '<button class="err" style="padding:2px 6px;font-size:10px" data-kv-del="' + escHtml(encodeURIComponent(it.k)) + '">X</button></div>'
    ).join('') || '(trống)';
    document.querySelectorAll('[data-kv-del]').forEach(b => {
      b.onclick = async () => {
        try {
          await apiReq('/api/kv/' + encodeURIComponent(selectedBotId) + '/' + encodeURIComponent(selectedScriptId) + '/' + b.getAttribute('data-kv-del'), { method: 'DELETE' });
          showToast('Đã xóa khóa KV');
          loadKv();
        } catch (e) {
          showToast(e.message, true);
        }
      };
    });
  } catch (e) {
    document.getElementById('kv-list').textContent = e.message;
  }
}

document.getElementById('login-btn').onclick = async () => {
  adminKey = document.getElementById('admin-key-in').value.trim();
  try { await loadOverview(); localStorage.setItem(storeKey, adminKey); }
  catch (e) { document.getElementById('login-err').textContent = e.message; }
};
document.getElementById('logout-btn').onclick = () => { localStorage.removeItem(storeKey); location.reload(); };
document.getElementById('bot-select').onchange = (e) => { selectedBotId = e.target.value; selectedScriptId = ''; loadOverview(); };
document.getElementById('new-bot-btn').onclick = async () => {
  const id = prompt('Nhập Bot ID mới (chữ thường, không dấu):');
  if (!id) return;
  try {
    const r = await apiReq('/api/bots', { method: 'POST', body: JSON.stringify({ id, name: 'Bot ' + id }) });
    selectedBotId = r.bot.id;
    showToast('Đã tạo Bot ' + r.bot.id);
    loadOverview();
  } catch (e) { showToast(e.message, true); }
};
document.getElementById('save-bot-btn').onclick = async () => {
  try {
    await apiReq('/api/bots', {
      method: 'POST',
      body: JSON.stringify({
        id: document.getElementById('b-id').value,
        name: document.getElementById('b-name').value,
        bot_token: document.getElementById('b-token').value,
        secret_token: document.getElementById('b-secret').value,
        env_json: document.getElementById('b-env').value,
        enabled: document.getElementById('b-enabled').checked
      })
    });
    showToast('Đã lưu cấu hình Bot');
    loadOverview();
  } catch (e) { showToast(e.message, true); }
};
document.getElementById('del-bot-btn').onclick = async () => {
  if (!confirm('Xóa bot ' + selectedBotId + '?')) return;
  try {
    await apiReq('/api/bots/' + encodeURIComponent(selectedBotId), { method: 'DELETE' });
    selectedBotId = 'default';
    showToast('Đã xóa Bot');
    loadOverview();
  } catch (e) { showToast(e.message, true); }
};
document.getElementById('sync-zalo-btn').onclick = async () => {
  try {
    const r = await apiReq('/api/bots/' + encodeURIComponent(selectedBotId) + '/zalo-sync', { method: 'POST' });
    document.getElementById('sync-out').textContent = JSON.stringify(r);
    showToast('Đồng bộ Webhook Zalo thành công');
    loadOverview();
  } catch (e) {
    document.getElementById('sync-out').textContent = e.message;
    showToast(e.message, true);
  }
};
document.getElementById('new-sc-btn').onclick = () => {
  document.getElementById('s-id').value = 'script-' + Date.now().toString().slice(-4);
  document.getElementById('s-title').value = 'Kịch bản mới';
  document.getElementById('s-desc').value = '';
  document.getElementById('s-code').value = 'return reply("Xin chào từ kịch bản mới!");';
};

async function saveScriptAction(activate) {
  try {
    const r = await apiReq('/api/scripts', {
      method: 'POST',
      body: JSON.stringify({
        id: document.getElementById('s-id').value,
        bot_id: selectedBotId,
        title: document.getElementById('s-title').value,
        description: document.getElementById('s-desc').value,
        code: document.getElementById('s-code').value,
        activate: Boolean(activate)
      })
    });
    selectedScriptId = r.script.id;
    showToast(activate ? 'Đã lưu & kích hoạt ' + r.script.id : 'Đã lưu kịch bản ' + r.script.id);
    loadOverview();
  } catch (e) { showToast(e.message, true); }
}
document.getElementById('save-sc-btn').onclick = () => saveScriptAction(false);
document.getElementById('save-activate-sc-btn').onclick = () => saveScriptAction(true);

document.getElementById('activate-sc-btn').onclick = async () => {
  try {
    await apiReq('/api/bots/' + encodeURIComponent(selectedBotId) + '/activate', { method: 'POST', body: JSON.stringify({ scriptId: selectedScriptId }) });
    showToast('Đã kích hoạt kịch bản ' + selectedScriptId);
    loadOverview();
  } catch (e) { showToast(e.message, true); }
};
document.getElementById('del-sc-btn').onclick = async () => {
  if (!confirm('Xóa kịch bản ' + selectedScriptId + '?')) return;
  try {
    await apiReq('/api/scripts/' + encodeURIComponent(selectedScriptId), { method: 'DELETE' });
    selectedScriptId = '';
    showToast('Đã xóa kịch bản');
    loadOverview();
  } catch (e) { showToast(e.message, true); }
};
document.getElementById('test-btn').onclick = async () => {
  document.getElementById('test-out').textContent = 'Đang chạy VM...';
  try {
    const r = await apiReq('/api/bots/' + encodeURIComponent(selectedBotId) + '/test', {
      method: 'POST',
      body: JSON.stringify({
        senderId: document.getElementById('t-sender').value,
        chatType: document.getElementById('t-chat-type').value,
        text: document.getElementById('t-text').value,
        dryRun: document.getElementById('t-dry').checked,
        codeOverride: document.getElementById('s-code').value,
        scriptId: document.getElementById('s-id').value
      })
    });
    document.getElementById('test-out').textContent = JSON.stringify(r, null, 2);
    loadKv();
  } catch (e) {
    document.getElementById('test-out').textContent = 'Lỗi: ' + e.message;
  }
};
document.getElementById('refresh-btn').onclick = () => loadOverview().catch(e => showToast(e.message, true));
document.getElementById('refresh-kv-btn').onclick = loadKv;
document.getElementById('backup-btn').onclick = async () => {
  try {
    const r = await apiReq('/api/backup');
    const blob = new Blob([JSON.stringify(r.data, null, 2)], { type: 'application/json' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'bot-manager-backup.json'; a.click();
    showToast('Đã tải file backup JSON');
  } catch (e) { showToast(e.message, true); }
};
document.getElementById('restore-btn').onclick = () => {
  document.getElementById('restore-file').value = '';
  document.getElementById('restore-file').click();
};
document.getElementById('restore-file').onchange = async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  try {
    const txt = await file.text();
    await apiReq('/api/restore', { method: 'POST', body: txt });
    showToast('Khôi phục dữ liệu thành công');
    loadOverview();
  } catch (err) {
    showToast('Lỗi Restore: ' + err.message, true);
  }
};

if (adminKey) loadOverview().catch(() => {});
</script>
</body>
</html>`;

// ============================================================================
// 8. KHỞI ĐỘNG SERVER
// ============================================================================
async function bootstrap() {
  const storage = DATABASE_URL ? createPgStorage(DATABASE_URL) : createJsonStorage();
  await storage.init();
  const app = createApp(storage);

  if (require.main === module) {
    app.listen(PORT, () => {
      console.log(`🚀 Multi-Bot Runner listening on :${PORT} [storage=${storage.mode}]`);
    });
  }
  return { app, storage };
}

if (require.main === module) {
  bootstrap().catch((err) => {
    console.error('❌ Boot failed:', err);
    process.exit(1);
  });
}

module.exports = {
  bootstrap,
  createApp,
  createJsonStorage,
  createPgStorage,
  normalizeZaloEvent,
  executeScriptInVm,
  safeEqual,
};
