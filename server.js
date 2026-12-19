'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const net = require('node:net');
const express = require('express');
const { Pool } = require('pg');
let sharp = null;
try {
  sharp = require('sharp');
} catch {
  sharp = null;
}

// ============================================================================
// 1. CẤU HÌNH MÔI TRƯỜNG & HẰNG SỐ
// ============================================================================
function parsePositiveInt(val, fallback) {
  const n = parseInt(val, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

const PORT = parsePositiveInt(process.env.PORT, 3000);
const ADMIN_PASS = process.env.ADMIN_PASS || process.env.ADMIN_KEY || 'NMT-BOT-ZALO-11';
const OWNER_ADMIN_UID = process.env.OWNER_ADMIN_UID || 'fddd835f9800715e2811';
const DATABASE_URL = process.env.DATABASE_URL || '';
const BASE_URL = (process.env.BASE_URL || '').replace(/\/+$/, '');
const VM_TIMEOUT_MS = parsePositiveInt(process.env.VM_TIMEOUT_MS, 5000);
const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), 'data');
const DATA_FILE = process.env.DATA_FILE || path.join(DATA_DIR, 'bot_manager.json');
const MAX_LOGS_PER_BOT = 200;
const MAX_CONSOLE_LOGS = 100;
const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
const DEDUP_MAX_SIZE = 500;
const DEDUP_TTL_MS = 10 * 60 * 1000;
const TX_CACHE_MAX_SIZE = 1000;
const RESERVED_IDS = new Set(['__bank__']);
const BG_VIDEO_URL = 'https://cdn.pixabay.com/video/2021/10/10/91562-629172467_large.mp4';

function sha256(str) {
  return crypto.createHash('sha256').update(String(str || ''), 'utf8').digest();
}

function safeEqual(a, b) {
  return crypto.timingSafeEqual(sha256(a), sha256(b));
}

function normalizeEnvJson(val, fallback = '{}') {
  if (val === undefined || val === null) return fallback;
  if (typeof val === 'object') return JSON.stringify(val, null, 2);
  const s = String(val).trim();
  if (!s) return '{}';
  if (s === '[object Object]') throw new Error('env_json không hợp lệ ([object Object])');
  const parsed = JSON.parse(s);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('env_json phải là một JSON object');
  }
  return JSON.stringify(parsed, null, 2);
}

function isBlockedHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === 'metadata.google.internal' ||
    host === 'metadata.goog'
  ) {
    return true;
  }
  const ipVer = net.isIP(host);
  if (ipVer === 4) {
    const [a, b] = host.split('.').map(Number);
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    ) {
      return true;
    }
  } else if (ipVer === 6) {
    if (host === '::1' || host === '::' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80:')) {
      return true;
    }
    // IPv4-mapped IPv6 dạng ::ffff:127.0.0.1
    if (host.startsWith('::ffff:')) {
      return isBlockedHost(host.slice(7));
    }
  }
  return false;
}

function checkScriptSyntax(code) {
  const wrapped = `(async function () {\n"use strict";\n${code || ''}\n})()`;
  try {
    new vm.Script(wrapped, { filename: 'syntax-check.js' });
    return null;
  } catch (err) {
    return err.message || String(err);
  }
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
// Lệnh: /start, /help, /gia, /qr <số_tiền> <nội_dung>
const text = (event.text || '').trim();
if (!text) return;

await api.sendChatAction(event.chatId, 'typing');

if (text === '/start' || text === '/help') {
  return reply(
    '**🛒 BOT BÁN HÀNG ZALO**\\n' +
    '• /gia — Xem bảng giá\\n' +
    '• /qr 50000 NAPTIEN — Tạo mã VietQR (.png)\\n' +
    '• /donhang — Xem đơn gần nhất của bạn',
    { parse_mode: 'markdown' }
  );
}

if (text === '/gia') {
  return reply('📦 Gói VIP 30 ngày: 50.000đ | Gói PRO 90 ngày: 120.000đ');
}

if (text.startsWith('/qr')) {
  const parts = text.split(/\\s+/);
  const amount = parseInt(parts[1] || '50000', 10) || 50000;
  const info = parts.slice(2).join(' ') || ('DH' + Date.now().toString().slice(-5));
  const bankBin = env.BANK_BIN || '970422';
  const accountNo = env.ACCOUNT_NO || '0123456789';
  const qrUrl = \`https://img.vietqr.io/image/\${bankBin}-\${accountNo}-compact2.png?amount=\${amount}&addInfo=\${encodeURIComponent(info)}\`;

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
const text = (event.text || '').trim();
if (!text) return;

await api.sendChatAction(event.chatId, 'typing');

if (text.startsWith('/weather')) {
  const city = text.slice(8).trim() || 'Hanoi';
  const res = await http.fetchJson(\`https://wttr.in/\${encodeURIComponent(city)}?format=j1\`);
  const cur = res.data?.current_condition?.[0];
  if (!cur) return reply('❌ Không tìm thấy thời tiết cho ' + city);
  return reply(\`🌤️ \${city}: \${cur.temp_C}°C | Độ ẩm: \${cur.humidity}% | Gió: \${cur.windspeedKmph} km/h\`);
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
const parts = (event.text || '').trim().split(/\\s+/);
const cmd = (parts[0] || '').toLowerCase();

if (cmd === '/taokey') {
  const tool = parts[1] || 'VIP-TOOL';
  const key = 'KEY-' + Math.random().toString(36).slice(2, 10).toUpperCase();
  await kv.set('lic:' + key, { tool, owner: event.senderId, active: true, createdAt: new Date().toISOString() });
  return reply(\`🔑 Đã tạo key cho \${tool}: \${key}\`);
}

if (cmd === '/checkkey') {
  const key = parts[1];
  if (!key) return reply('Cú pháp: /checkkey <mã_key>');
  const data = await kv.get('lic:' + key);
  return reply(data ? \`✅ Key hợp lệ (\${data.tool}) - Tạo lúc \${data.createdAt}\` : '❌ Key không tồn tại.');
}

return reply('Dùng /taokey <tên_tool> hoặc /checkkey <mã_key>.');`,
  },
];

// ============================================================================
// 3. LỚP LƯU TRỮ KÉP (POSTGRESQL / JSON LOCAL + ATOMIC WRITE QUEUE)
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
        env_json: JSON.stringify({ BANK_BIN: '970422', ACCOUNT_NO: '0123456789' }, null, 2),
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
    const tmpFile = `${DATA_FILE}.${process.pid}.tmp`;
    const task = writeChain.then(async () => {
      await fs.promises.writeFile(tmpFile, snapshot, 'utf8');
      await fs.promises.rename(tmpFile, DATA_FILE);
    });
    // Ngắt lỗi trên chain nội bộ để 1 lần ghi fail không khóa vĩnh viễn các lần ghi sau
    writeChain = task.catch((err) => {
      console.error('[JSON Storage Persist Error]', err.message);
    });
    return task;
  }

  return {
    mode: 'json',
    async init() {
      await fs.promises.mkdir(path.dirname(DATA_FILE), { recursive: true });
      if (fs.existsSync(DATA_FILE)) {
        const raw = fs.readFileSync(DATA_FILE, 'utf8');
        try {
          db = JSON.parse(raw);
        } catch (err) {
          throw new Error(`File ${DATA_FILE} bị lỗi JSON: ${err.message}`);
        }
        db.bots = Array.isArray(db.bots) ? db.bots : [];
        db.scripts = Array.isArray(db.scripts) ? db.scripts : [];
        db.kv_store = Array.isArray(db.kv_store) ? db.kv_store : [];
        db.execution_logs = Array.isArray(db.execution_logs) ? db.execution_logs : [];
        const maxLogId = db.execution_logs.reduce((m, l) => Math.max(m, Number(l.id) || 0), 0);
        db.next_log_id = Math.max(Number(db.next_log_id) || 1, maxLogId + 1);
        if (db.bots.length === 0) {
          db = createDefaultJsonData();
          await persist();
        }
      } else {
        db = createDefaultJsonData();
        await persist();
      }
    },
    async listBots() {
      return [...db.bots]
        .sort((a, b) => (a.id === 'default' ? -1 : b.id === 'default' ? 1 : String(b.updated_at || '').localeCompare(String(a.updated_at || ''))))
        .map((b) => ({ ...b }));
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
          env_json: normalizeEnvJson(input.env_json, cur.env_json || '{}'),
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
        env_json: normalizeEnvJson(input.env_json, '{}'),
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
      return db.scripts
        .filter((s) => s.bot_id === botId)
        .sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')))
        .map((s) => ({ ...s }));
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
        bot_id: input.bot_id,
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
      return db.kv_store
        .filter((x) => x.bot_id === botId && x.script_id === scriptId)
        .sort((a, b) => String(a.k).localeCompare(String(b.k)))
        .map((x) => ({ ...x }));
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
      const logs = Array.isArray(payload.execution_logs) ? payload.execution_logs : [];
      const maxLogId = logs.reduce((m, l) => Math.max(m, Number(l.id) || 0), 0);
      db = {
        bots: payload.bots.map((b) => ({
          ...b,
          enabled: b.enabled !== false,
          env_json: normalizeEnvJson(b.env_json, '{}'),
        })),
        scripts: payload.scripts,
        kv_store: Array.isArray(payload.kv_store) ? payload.kv_store : [],
        execution_logs: logs,
        next_log_id: Math.max(Number(payload.next_log_id) || 1, maxLogId + 1),
      };
      await persist();
      return {
        bots: db.bots.length,
        scripts: db.scripts.length,
        kv_store: db.kv_store.length,
        execution_logs: db.execution_logs.length,
      };
    },
  };
}

function createPgStorage(connectionString) {
  const isLocalDb = /@(localhost|127\.0\.0\.1)(:|\/|$)/i.test(connectionString);
  const useSsl = isLocalDb && process.env.DATABASE_SSL !== 'true'
    ? false
    : { rejectUnauthorized: false };
  const pool = new Pool({
    connectionString,
    ssl: useSsl,
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 8000,
  });

  const SCHEMA = `
    CREATE TABLE IF NOT EXISTS bots (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      bot_token TEXT NOT NULL DEFAULT '',
      secret_token TEXT NOT NULL DEFAULT '',
      active_script_id TEXT NOT NULL DEFAULT '',
      enabled BOOLEAN NOT NULL DEFAULT TRUE,
      env_json TEXT NOT NULL DEFAULT '{}',
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS scripts (
      id TEXT PRIMARY KEY,
      bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      code TEXT NOT NULL DEFAULT '',
      version INTEGER NOT NULL DEFAULT 1,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS kv_store (
      bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
      script_id TEXT NOT NULL,
      k TEXT NOT NULL,
      v JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (bot_id, script_id, k)
    );
    CREATE TABLE IF NOT EXISTS execution_logs (
      id SERIAL PRIMARY KEY,
      bot_id TEXT NOT NULL,
      script_id TEXT NOT NULL DEFAULT '',
      script_title TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      detail TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_exec_logs_bot ON execution_logs(bot_id, id DESC);
  `;

  return {
    mode: 'postgres',
    pool,
    async init() {
      const colCheck = await pool.query(
        `SELECT data_type FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'bots' AND column_name = 'id'`
      );
      if (colCheck.rows[0] && colCheck.rows[0].data_type === 'integer') {
        const suffix = Date.now();
        await pool.query('DROP TABLE IF EXISTS scripts, kv_store, execution_logs, bot_logs, bot_kv CASCADE');
        await pool.query(`ALTER TABLE bots RENAME TO bots_legacy_${suffix}`);
        console.log(`[Postgres] Migrated legacy integer bots table -> bots_legacy_${suffix}`);
      }

      await pool.query(SCHEMA);
      await pool.query('ALTER TABLE execution_logs ALTER COLUMN created_at SET DEFAULT NOW()').catch(() => {});
      const { rows } = await pool.query('SELECT COUNT(*)::int AS cnt FROM bots');
      if (rows[0].cnt === 0) {
        const defaults = createDefaultJsonData();
        const b = defaults.bots[0];
        await pool.query(
          `INSERT INTO bots (id, name, bot_token, secret_token, active_script_id, enabled, env_json)
           VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (id) DO NOTHING`,
          [b.id, b.name, b.bot_token, b.secret_token, b.active_script_id, b.enabled, b.env_json]
        );
        for (const s of defaults.scripts) {
          await pool.query(
            `INSERT INTO scripts (id, bot_id, title, description, code, version)
             VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (id) DO NOTHING`,
            [s.id, s.bot_id, s.title, s.description, s.code, s.version]
          );
        }
      }
    },
    async listBots() {
      const { rows } = await pool.query("SELECT * FROM bots ORDER BY (id = 'default') DESC, updated_at DESC");
      return rows;
    },
    async getBot(botId) {
      const { rows } = await pool.query('SELECT * FROM bots WHERE id = $1', [botId]);
      return rows[0] || null;
    },
    async upsertBot(input) {
      const existing = await this.getBot(input.id);
      if (existing) {
        const existingEnv = typeof existing.env_json === 'object'
          ? JSON.stringify(existing.env_json, null, 2)
          : (existing.env_json || '{}');
        const { rows } = await pool.query(
          `UPDATE bots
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
            normalizeEnvJson(input.env_json, existingEnv),
          ]
        );
        return rows[0];
      }
      const { rows } = await pool.query(
        `INSERT INTO bots (id, name, bot_token, secret_token, active_script_id, enabled, env_json)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
        [
          input.id,
          input.name || input.id,
          input.bot_token || '',
          input.secret_token || 'zalo-secret-2026',
          input.active_script_id || '',
          input.enabled !== undefined ? Boolean(input.enabled) : true,
          normalizeEnvJson(input.env_json, '{}'),
        ]
      );
      return rows[0];
    },
    async deleteBot(botId) {
      if (botId === 'default') throw new Error('Không thể xóa bot default');
      await pool.query('DELETE FROM execution_logs WHERE bot_id = $1', [botId]);
      await pool.query('DELETE FROM bots WHERE id = $1', [botId]);
    },
    async listScripts(botId) {
      const { rows } = await pool.query('SELECT * FROM scripts WHERE bot_id = $1 ORDER BY updated_at DESC', [botId]);
      return rows;
    },
    async getScript(scriptId) {
      const { rows } = await pool.query('SELECT * FROM scripts WHERE id = $1', [scriptId]);
      return rows[0] || null;
    },
    async saveScript(input) {
      const existing = await this.getScript(input.id);
      if (existing) {
        const { rows } = await pool.query(
          `UPDATE scripts
           SET title = $2, description = $3, code = $4, version = version + 1, updated_at = NOW()
           WHERE id = $1 RETURNING *`,
          [input.id, input.title ?? existing.title, input.description ?? existing.description, input.code ?? existing.code]
        );
        return rows[0];
      }
      const { rows } = await pool.query(
        `INSERT INTO scripts (id, bot_id, title, description, code, version)
         VALUES ($1, $2, $3, $4, $5, 1) RETURNING *`,
        [input.id, input.bot_id, input.title || input.id, input.description || '', input.code || '']
      );
      return rows[0];
    },
    async deleteScript(scriptId) {
      const target = await this.getScript(scriptId);
      if (!target) return;
      await pool.query('DELETE FROM kv_store WHERE bot_id = $1 AND script_id = $2', [target.bot_id, scriptId]);
      await pool.query('DELETE FROM scripts WHERE id = $1', [scriptId]);
      await pool.query(
        'UPDATE bots SET active_script_id = \'\', updated_at = NOW() WHERE id = $1 AND active_script_id = $2',
        [target.bot_id, scriptId]
      );
    },
    async activateScript(botId, scriptId) {
      const bot = await this.getBot(botId);
      if (!bot) throw new Error('Bot không tồn tại');
      if (scriptId) {
        const { rows } = await pool.query('SELECT id FROM scripts WHERE id = $1 AND bot_id = $2', [scriptId, botId]);
        if (!rows[0]) throw new Error('Script không thuộc bot này');
      }
      const { rows } = await pool.query(
        'UPDATE bots SET active_script_id = $2, updated_at = NOW() WHERE id = $1 RETURNING *',
        [botId, scriptId || '']
      );
      return rows[0];
    },
    async kvGet(botId, scriptId, k) {
      const { rows } = await pool.query(
        'SELECT v FROM kv_store WHERE bot_id = $1 AND script_id = $2 AND k = $3',
        [botId, scriptId, k]
      );
      return rows[0] ? rows[0].v : null;
    },
    async kvSet(botId, scriptId, k, v) {
      await pool.query(
        `INSERT INTO kv_store (bot_id, script_id, k, v, updated_at)
         VALUES ($1, $2, $3, $4::jsonb, NOW())
         ON CONFLICT (bot_id, script_id, k) DO UPDATE SET v = EXCLUDED.v, updated_at = NOW()`,
        [botId, scriptId, k, JSON.stringify(v ?? null)]
      );
    },
    async kvDel(botId, scriptId, k) {
      await pool.query('DELETE FROM kv_store WHERE bot_id = $1 AND script_id = $2 AND k = $3', [botId, scriptId, k]);
    },
    async kvList(botId, scriptId) {
      const { rows } = await pool.query(
        'SELECT bot_id, script_id, k, v, updated_at FROM kv_store WHERE bot_id = $1 AND script_id = $2 ORDER BY k ASC',
        [botId, scriptId]
      );
      return rows;
    },
    async addLog(entry) {
      const { rows } = await pool.query(
        `INSERT INTO execution_logs (bot_id, script_id, script_title, status, duration_ms, detail, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, NOW()) RETURNING *`,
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
        `DELETE FROM execution_logs
         WHERE bot_id = $1 AND id NOT IN (
           SELECT id FROM execution_logs WHERE bot_id = $1 ORDER BY id DESC LIMIT $2
         )`,
        [entry.bot_id, MAX_LOGS_PER_BOT]
      );
      return rows[0];
    },
    async listLogs(botId, limit = 100) {
      const { rows } = await pool.query(
        'SELECT * FROM execution_logs WHERE bot_id = $1 ORDER BY id DESC LIMIT $2',
        [botId, limit]
      );
      return rows;
    },
    async exportBackup() {
      const [bots, scripts, kv, logs] = await Promise.all([
        pool.query('SELECT * FROM bots'),
        pool.query('SELECT * FROM scripts'),
        pool.query('SELECT * FROM kv_store'),
        pool.query('SELECT * FROM execution_logs ORDER BY id DESC LIMIT 200'),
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
      const logs = Array.isArray(payload.execution_logs) ? payload.execution_logs.slice(0, MAX_LOGS_PER_BOT) : [];
      const kvs = Array.isArray(payload.kv_store) ? payload.kv_store : [];
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('DELETE FROM execution_logs');
        await client.query('DELETE FROM kv_store');
        await client.query('DELETE FROM scripts');
        await client.query('DELETE FROM bots');
        for (const b of payload.bots) {
          await client.query(
            `INSERT INTO bots (id, name, bot_token, secret_token, active_script_id, enabled, env_json, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, COALESCE($8::timestamptz, NOW()))`,
            [
              b.id,
              b.name,
              b.bot_token || '',
              b.secret_token || '',
              b.active_script_id || '',
              b.enabled !== false,
              normalizeEnvJson(b.env_json, '{}'),
              b.updated_at || null,
            ]
          );
        }
        for (const s of payload.scripts) {
          await client.query(
            `INSERT INTO scripts (id, bot_id, title, description, code, version, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7::timestamptz, NOW()))`,
            [s.id, s.bot_id, s.title, s.description || '', s.code || '', s.version || 1, s.updated_at || null]
          );
        }
        for (const kv of kvs) {
          await client.query(
            `INSERT INTO kv_store (bot_id, script_id, k, v, updated_at)
             VALUES ($1, $2, $3, $4::jsonb, COALESCE($5::timestamptz, NOW()))
             ON CONFLICT (bot_id, script_id, k) DO UPDATE SET v = EXCLUDED.v, updated_at = EXCLUDED.updated_at`,
            [kv.bot_id, kv.script_id, String(kv.k), JSON.stringify(kv.v ?? null), kv.updated_at || null]
          );
        }
        for (const l of logs) {
          await client.query(
            `INSERT INTO execution_logs (bot_id, script_id, script_title, status, duration_ms, detail, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7::timestamptz, NOW()))`,
            [
              l.bot_id,
              l.script_id || '',
              l.script_title || '',
              l.status || 'info',
              Math.max(0, Math.round(Number(l.duration_ms) || 0)),
              String(l.detail || '').slice(0, 2000),
              l.created_at || null,
            ]
          );
        }
        await client.query('COMMIT');
        return {
          bots: payload.bots.length,
          scripts: payload.scripts.length,
          kv_store: kvs.length,
          execution_logs: logs.length,
        };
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
  try {
    const url = `https://bot-api.zaloplatforms.com/bot${encodeURIComponent(token)}/${method}`;
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
    const data = await resp.json().catch(() => ({ ok: false, status: resp.status }));
    return { ok: resp.ok && data.ok !== false, status: resp.status, data };
  } catch (err) {
    return { ok: false, status: 504, data: { ok: false, description: err.message || String(err) } };
  }
}

async function callZaloMultipartFromUrl(token, method, fields, fileField, fileUrl, defaultFileName) {
  if (!token) {
    return { ok: false, status: 401, data: { ok: false, description: 'Chưa cấu hình bot_token' } };
  }
  try {
    const parsedUrl = new URL(String(fileUrl));
    if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
      return { ok: false, status: 400, data: { ok: false, description: 'URL không hợp lệ' } };
    }
    if (isBlockedHost(parsedUrl.hostname)) {
      return { ok: false, status: 403, data: { ok: false, description: 'Không cho phép tải URL nội bộ' } };
    }

    const dl = await fetch(parsedUrl.toString(), {
      redirect: 'follow',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        Accept: 'image/png,image/jpeg,image/webp,image/svg+xml,image/*,*/*;q=0.8',
      },
      signal: AbortSignal.timeout(12000),
    });
    if (!dl.ok) {
      return { ok: false, status: dl.status, data: { ok: false, description: `Tải URL thất bại (${dl.status})` } };
    }
    const contentLen = parseInt(dl.headers.get('content-length') || '0', 10);
    if (contentLen > MAX_UPLOAD_BYTES) {
      return { ok: false, status: 413, data: { ok: false, description: 'File vượt quá giới hạn 20MB' } };
    }

    let contentType = (dl.headers.get('content-type') || 'application/octet-stream').split(';')[0].trim().toLowerCase();
    let finalBuf = Buffer.from(await dl.arrayBuffer());
    if (finalBuf.length > MAX_UPLOAD_BYTES) {
      return { ok: false, status: 413, data: { ok: false, description: 'File vượt quá giới hạn 20MB' } };
    }

    let fileName = defaultFileName || (fileField === 'photo' ? 'image.png' : 'file.bin');
    if (fileField === 'photo') {
      const headText = finalBuf.subarray(0, 200).toString('utf8').trimStart();
      if (sharp && (contentType.includes('svg') || headText.startsWith('<svg') || headText.startsWith('<?xml'))) {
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
  } catch (err) {
    return { ok: false, status: 500, data: { ok: false, description: err.message || String(err) } };
  }
}

function splitChunks(text, maxLen = 2000) {
  const s = String(text || '');
  if (s.length <= maxLen) return [s];
  const out = [];
  for (let i = 0; i < s.length; i += maxLen) out.push(s.slice(i, i + maxLen));
  return out;
}

// ============================================================================
// 5. CHUẨN HÓA EVENT & LỌC TRÙNG MESSAGE_ID / TXID
// ============================================================================
const seenMessages = new Map();

function isDuplicateMessage(botId, messageId) {
  if (!messageId) return false;
  const now = Date.now();
  const key = `${botId}:${messageId}`;
  const exp = seenMessages.get(key);
  if (exp && exp > now) return true;

  if (seenMessages.size >= DEDUP_MAX_SIZE) {
    for (const [k, v] of seenMessages.entries()) {
      if (v <= now) seenMessages.delete(k);
    }
    while (seenMessages.size >= DEDUP_MAX_SIZE) {
      const oldestKey = seenMessages.keys().next().value;
      if (oldestKey === undefined) break;
      seenMessages.delete(oldestKey);
    }
  }
  seenMessages.set(key, now + DEDUP_TTL_MS);
  return false;
}

function normalizeZaloEvent(body = {}) {
  const msg = body.message || body.result?.message || body.data?.message || {};
  const chatId = String(msg.chat?.id ?? body.chat_id ?? body.chatId ?? msg.from?.id ?? body.sender?.id ?? body.senderId ?? '');
  const senderId = String(msg.from?.id ?? body.sender?.id ?? body.senderId ?? chatId);
  return {
    text: String(msg.text ?? msg.caption ?? body.text ?? ''),
    chatId,
    senderId,
    senderName: String(msg.from?.display_name || msg.from?.name || body.senderName || ''),
    chatType: msg.chat?.chat_type || body.chatType || 'PRIVATE',
    messageId: String(msg.message_id ?? body.message_id ?? ''),
    eventName: body.event_name || 'message.text.received',
    isBot: Boolean(msg.from?.is_bot),
    raw: body,
  };
}

const processedTxCache = new Map();
const inFlightTx = new Set();

function rememberTxInRam(txKey) {
  if (processedTxCache.size >= TX_CACHE_MAX_SIZE) {
    const oldest = processedTxCache.keys().next().value;
    if (oldest !== undefined) processedTxCache.delete(oldest);
  }
  processedTxCache.set(txKey, Date.now());
}

// ============================================================================
// 6. VM SANDBOX RUNNER (CÔ LẬP HOÀN TOÀN)
// ============================================================================
async function executeScriptInVm({ storage, bot, script, event, dryRun = false }) {
  const startedAt = Date.now();
  const actions = [];
  const consoleLogs = [];
  let apiCallCount = 0;
  let replied = false;

  const capture = (lvl) => (...args) => {
    if (consoleLogs.length >= MAX_CONSOLE_LOGS) return;
    consoleLogs.push(`[${lvl}] ` + args.map((a) => {
      if (typeof a === 'string') return a;
      try { return JSON.stringify(a); } catch { return String(a); }
    }).join(' '));
  };

  async function execApi(method, payload) {
    apiCallCount += 1;
    if (dryRun) {
      const mock = { ok: true, dryRun: true, method, payload };
      actions.push(mock);
      return mock;
    }
    const res = await callZaloApi(bot.bot_token, method, payload);
    actions.push({ method, payload, res });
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
        const res = await execApi('sendPhoto', body);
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
      execApi('sendSticker', { chat_id: String(chatId), sticker: String(stickerId) }),
    sendVoice: (chatId, voiceUrl) =>
      execApi('sendVoice', { chat_id: String(chatId), voice_url: String(voiceUrl) }),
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
      apiCallCount += 1;
      const uploadRes = await callZaloMultipartFromUrl(
        bot.bot_token,
        'sendFile',
        { chat_id: String(chatId), file_name: fileName, caption },
        'file',
        cleanUrl,
        fileName || 'file.pdf'
      );
      actions.push({ method: 'sendFile(multipart)', payload: { chat_id: String(chatId), file_url: cleanUrl }, res: uploadRes });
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
    if (isBlockedHost(parsed.hostname)) {
      throw new Error('Blocked internal or metadata host');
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
    parsedEnv = typeof bot.env_json === 'string'
      ? (bot.env_json ? JSON.parse(bot.env_json) : {})
      : (bot.env_json || {});
  } catch {
    parsedEnv = {};
  }

  const sandbox = {
    event: structuredClone(event),
    api,
    kv,
    http: httpHelper,
    fetch: safeFetch,
    env: Object.freeze(parsedEnv),
    reply,
    console: Object.freeze({ log: capture('LOG'), info: capture('INFO'), warn: capture('WARN'), error: capture('ERROR') }),
    JSON,
    Math,
    Date,
    URL,
    URLSearchParams,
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
    // Ngăn UnhandledPromiseRejection nếu script reject sau khi Promise.race đã timeout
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
  }
}

// ============================================================================
// 7. WEBHOOK PIPELINE & INTERNAL REST APIs
// ============================================================================
function createApp(storage) {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });
  app.use(express.json({ limit: '2mb' }));
  app.use(express.urlencoded({ extended: true, limit: '2mb' }));

  app.get('/favicon.ico', (_req, res) => res.status(204).end());

  function getPublicBaseUrl(req) {
    const host = req.get('host') || '';
    const isReqPublic = Boolean(host && !/^(localhost|127\.0\.0\.1)(:|$)/i.test(host));
    if (BASE_URL && !(/localhost|127\.0\.0\.1/i.test(BASE_URL) && isReqPublic)) {
      return BASE_URL;
    }
    if (process.env.RENDER_EXTERNAL_URL && isReqPublic) {
      return process.env.RENDER_EXTERNAL_URL.replace(/\/+$/, '');
    }
    const proto = req.get('x-forwarded-proto') || req.protocol || 'https';
    return `${proto}://${host}`;
  }

  function requireAdminKey(req, res, next) {
    res.setHeader('Cache-Control', 'no-store');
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

    res.status(200).json({ ok: true });

    const event = normalizeZaloEvent(req.body);
    if (event.isBot) return;
    if (isDuplicateMessage(bot.id, event.messageId)) return;

    setImmediate(async () => {
      try {
        const freshBot = (await storage.getBot(bot.id)) || bot;
        if (!freshBot.enabled) {
          await storage.addLog({
            bot_id: freshBot.id,
            status: 'ignored',
            detail: `Bot đang tắt — bỏ qua tin từ ${event.senderId}`,
          });
          return;
        }

        if (event.senderId === OWNER_ADMIN_UID) {
          const trimmed = event.text.trim();
          if (trimmed === '/scripts') {
            const scripts = await storage.listScripts(freshBot.id);
            const lines = scripts.map(
              (s) => `• ${s.id} (${s.title})${s.id === freshBot.active_script_id ? ' [ĐANG BẬT]' : ''}`
            );
            await callZaloApi(freshBot.bot_token, 'sendMessage', {
              chat_id: event.chatId,
              text: `📜 Kịch bản của bot "${freshBot.id}":\n${lines.join('\n') || '(trống)'}`,
            });
            await storage.addLog({ bot_id: freshBot.id, status: 'info', detail: 'OWNER_ADMIN /scripts' });
            return;
          }
          if (trimmed.startsWith('/switch ')) {
            const targetId = trimmed.slice(8).trim();
            try {
              await storage.activateScript(freshBot.id, targetId);
              await callZaloApi(freshBot.bot_token, 'sendMessage', {
                chat_id: event.chatId,
                text: `✅ Đã chuyển kịch bản active của "${freshBot.id}" sang: ${targetId}`,
              });
              await storage.addLog({ bot_id: freshBot.id, script_id: targetId, status: 'info', detail: `OWNER_ADMIN /switch ${targetId}` });
            } catch (e) {
              await callZaloApi(freshBot.bot_token, 'sendMessage', {
                chat_id: event.chatId,
                text: `❌ Lỗi /switch: ${e.message}`,
              });
            }
            return;
          }
        }

        if (!freshBot.active_script_id) {
          await storage.addLog({ bot_id: freshBot.id, status: 'info', detail: 'Bot chưa bật kịch bản nào.' });
          return;
        }

        const script = await storage.getScript(freshBot.active_script_id);
        if (!script || script.bot_id !== freshBot.id) {
          await storage.addLog({
            bot_id: freshBot.id,
            script_id: freshBot.active_script_id,
            status: 'info',
            detail: 'Không tìm thấy kịch bản đang kích hoạt.',
          });
          return;
        }

        const result = await executeScriptInVm({ storage, bot: freshBot, script, event, dryRun: false });
        const apiErrs = result.actions
          .filter((a) => a.res && !a.res.ok)
          .map((a) => `${a.method}: ${JSON.stringify(a.res.data)}`);

        await storage.addLog({
          bot_id: freshBot.id,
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

  app.post('/webhook', (req, res, next) => handleWebhook(req, res, 'default').catch(next));
  app.post('/webhook/:botId', (req, res, next) => handleWebhook(req, res, req.params.botId).catch(next));

  // --- EXTERNAL BANK INGESTION API ---
  async function handleMoneyReceived(req, res, botId) {
    const startedAt = Date.now();
    let txKey = '';
    let lockAcquired = false;
    try {
      const bot = await storage.getBot(botId || 'default');
      if (!bot || !bot.enabled) {
        return res.status(404).json({ ok: false, error: 'Bot not found or disabled' });
      }

      const expectedSecret = process.env.BANK_WEBHOOK_SECRET || bot.secret_token || '';
      const providedSecret = req.get('x-webhook-secret') || '';
      if (!expectedSecret || !providedSecret || !safeEqual(providedSecret, expectedSecret)) {
        await storage.addLog({
          bot_id: bot.id,
          script_title: 'Bank Money Received Hook',
          status: 'error',
          duration_ms: Date.now() - startedAt,
          detail: '401 Unauthorized: Invalid x-webhook-secret',
        });
        return res.status(401).json({ ok: false, error: 'Invalid webhook secret' });
      }

      const body = req.body || {};
      const txId = typeof body.txId === 'string' ? body.txId.trim() : '';
      const amount = body.parsed?.amount;
      if (!txId || txId.length > 128 || !Number.isSafeInteger(amount) || amount <= 0) {
        return res.status(400).json({ ok: false, error: 'Invalid payload or amount <= 0' });
      }

      txKey = `${bot.id}:${txId}`;
      if (processedTxCache.has(txKey) || inFlightTx.has(txKey)) {
        return res.status(200).json({ ok: true, txId, duplicate: true });
      }
      // Khóa in-flight ngay lập tức để 2 request trùng đến cùng lúc không bắn Zalo 2 lần
      inFlightTx.add(txKey);
      lockAcquired = true;

      const existingTx = await storage.kvGet(bot.id, '__bank__', `tx:${txId}`);
      if (existingTx) {
        rememberTxInRam(txKey);
        return res.status(200).json({ ok: true, txId, duplicate: true });
      }

      const orderCode = String(body.parsed?.orderCode || '').trim();
      const packageName = String(body.packageName || '').trim();
      const title = String(body.title || '').trim();
      const content = String(body.content || '').trim();
      const timestamp = String(body.timestamp || Date.now());

      let parsedEnv = {};
      try {
        parsedEnv = typeof bot.env_json === 'string'
          ? (bot.env_json ? JSON.parse(bot.env_json) : {})
          : (bot.env_json || {});
      } catch {
        parsedEnv = {};
      }
      const recipientUid = String(parsedEnv.ALERT_ADMIN_UID || OWNER_ADMIN_UID);

      const numTs = Number(timestamp);
      const timeDate = Number.isFinite(numTs) ? new Date(numTs) : new Date(timestamp);
      const timeStr = Number.isNaN(timeDate.getTime())
        ? timestamp
        : timeDate.toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' });

      const alertText = [
        `💰 BIẾN ĐỘNG SỐ DƯ: +${amount.toLocaleString('vi-VN')} VNĐ`,
        orderCode ? `🔖 Mã đơn: ${orderCode}` : null,
        title || packageName ? `🏦 Nguồn: ${[title, packageName].filter(Boolean).join(' - ')}` : null,
        `🕒 Thời gian: ${timeStr}`,
        content ? `📝 Nội dung: ${content}` : null,
      ]
        .filter(Boolean)
        .join('\n')
        .slice(0, 2000);

      const zaloRes = await callZaloApi(bot.bot_token, 'sendMessage', {
        chat_id: recipientUid,
        text: alertText,
      });

      if (!zaloRes.ok) {
        await storage.addLog({
          bot_id: bot.id,
          script_title: 'Bank Money Received Hook',
          status: 'error',
          duration_ms: Date.now() - startedAt,
          detail: `502 Zalo sendMessage failed (txId=${txId}): ${JSON.stringify(zaloRes.data)}`,
        });
        return res.status(502).json({ ok: false, error: 'Failed to deliver message to Zalo Bot API' });
      }

      await storage.kvSet(bot.id, '__bank__', `tx:${txId}`, {
        txId,
        amount,
        orderCode,
        packageName,
        timestamp,
        processedAt: new Date().toISOString(),
      });
      rememberTxInRam(txKey);

      let scriptExecuted = false;
      let scriptOk = null;
      let scriptError = null;
      if (bot.active_script_id) {
        const script = await storage.getScript(bot.active_script_id);
        if (script && script.bot_id === bot.id) {
          const vmEvent = {
            eventName: 'MONEY_RECEIVED',
            text: content,
            chatId: recipientUid,
            senderId: recipientUid,
            senderName: title || 'BankWatcher',
            chatType: 'PRIVATE',
            messageId: txId,
            money: { txId, amount, orderCode, packageName, timestamp },
            raw: body,
          };
          const vmResult = await executeScriptInVm({ storage, bot, script, event: vmEvent, dryRun: false });
          scriptExecuted = true;
          scriptOk = vmResult.ok;
          scriptError = vmResult.error || null;
        }
      }

      await storage.addLog({
        bot_id: bot.id,
        script_id: bot.active_script_id || '',
        script_title: 'Bank Money Received Hook',
        status: scriptOk === false ? 'error' : 'success',
        duration_ms: Date.now() - startedAt,
        detail: `txId=${txId} | +${amount} VNĐ | order=${orderCode || '-'} | scriptExecuted=${scriptExecuted}` +
          (scriptError ? ` | scriptError=${scriptError}` : ''),
      });

      return res.status(200).json({
        ok: true,
        txId,
        duplicate: false,
        zaloSent: true,
        scriptExecuted,
        scriptOk,
        scriptError,
      });
    } catch (err) {
      return next(err);
    } finally {
      if (lockAcquired && txKey) inFlightTx.delete(txKey);
    }
  }

  app.post('/api/money-received', (req, res, next) => handleMoneyReceived(req, res, 'default').catch(next));
  app.post('/api/money-received/:botId', (req, res, next) => handleMoneyReceived(req, res, req.params.botId).catch(next));

  // --- INTERNAL REST APIs ---
  app.get('/api/overview', requireAdminKey, async (req, res, next) => {
    try {
      const bots = await storage.listBots();
      const reqBotId = String(req.query.botId || '');
      const selectedBot = bots.find((b) => b.id === reqBotId) || bots[0];
      const botId = selectedBot ? selectedBot.id : 'default';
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

  app.get('/api/logs', requireAdminKey, async (req, res, next) => {
    try {
      const botId = String(req.query.botId || 'default');
      const limit = Math.min(MAX_LOGS_PER_BOT, parsePositiveInt(req.query.limit, 100));
      const [bot, logs] = await Promise.all([
        storage.getBot(botId),
        storage.listLogs(botId, limit),
      ]);
      res.json({
        ok: true,
        botMeta: bot ? { id: bot.id, enabled: Boolean(bot.enabled), active_script_id: bot.active_script_id || '' } : null,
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
      if (!cleanId || RESERVED_IDS.has(cleanId)) {
        return res.status(400).json({ ok: false, error: 'Bot ID không hợp lệ hoặc trùng tên hệ thống' });
      }
      let cleanEnv;
      try {
        cleanEnv = env_json !== undefined ? normalizeEnvJson(env_json, '{}') : undefined;
      } catch (e) {
        return res.status(400).json({ ok: false, error: `Env JSON lỗi: ${e.message}` });
      }
      const bot = await storage.upsertBot({
        id: cleanId,
        name: name || cleanId,
        bot_token,
        secret_token,
        active_script_id,
        enabled,
        env_json: cleanEnv,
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
      const [meSet, whSet] = await Promise.allSettled([
        callZaloApi(bot.bot_token, 'getMe', {}),
        callZaloApi(bot.bot_token, 'setWebhook', {
          url: webhookUrl,
          secret_token: bot.secret_token || 'zalo-secret-2026',
        }),
      ]);
      const me = meSet.status === 'fulfilled' ? meSet.value : { ok: false, status: 500, data: { error: meSet.reason?.message } };
      const wh = whSet.status === 'fulfilled' ? whSet.value : { ok: false, status: 500, data: { error: whSet.reason?.message } };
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
      const { id, bot_id = 'default', title, description, code } = req.body || {};
      const cleanId = String(id || '')
        .toLowerCase()
        .replace(/[^a-z0-9-_]+/g, '-')
        .replace(/^-+|-+$/g, '');
      if (!cleanId || RESERVED_IDS.has(cleanId)) {
        return res.status(400).json({ ok: false, error: 'Script ID không hợp lệ hoặc trùng tên hệ thống' });
      }
      const targetBot = await storage.getBot(bot_id);
      if (!targetBot) {
        return res.status(404).json({ ok: false, error: `Bot "${bot_id}" không tồn tại` });
      }
      const existing = await storage.getScript(cleanId);
      if (existing && existing.bot_id !== bot_id) {
        return res.status(409).json({
          ok: false,
          error: `Script ID "${cleanId}" đã thuộc về bot "${existing.bot_id}"`,
        });
      }
      const warning = checkScriptSyntax(code);
      const script = await storage.saveScript({ id: cleanId, bot_id, title, description, code });
      res.json({ ok: true, script, warning });
    } catch (err) {
      next(err);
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

  app.post('/api/bots/:botId/activate', requireAdminKey, async (req, res, _next) => {
    try {
      const scriptId = req.body?.scriptId ?? req.body?.script_id ?? '';
      const bot = await storage.activateScript(req.params.botId, scriptId);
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
        eventName = 'message.text.received',
        money = null,
        dryRun = true,
        codeOverride,
        scriptId = bot.active_script_id || 'test-script',
      } = req.body || {};

      let script = await storage.getScript(scriptId);
      if (!script) {
        script = {
          id: scriptId,
          bot_id: bot.id,
          title: 'Test Script',
          code: typeof codeOverride === 'string' ? codeOverride : '',
        };
      } else if (typeof codeOverride === 'string') {
        script = { ...script, code: codeOverride };
      }

      const event = eventName === 'MONEY_RECEIVED'
        ? {
            eventName: 'MONEY_RECEIVED',
            text: String(text || ''),
            chatId: String(chatId),
            senderId: String(senderId),
            senderName: 'BankWatcher',
            chatType: 'PRIVATE',
            messageId: money?.txId || ('tx-sim-' + Date.now()),
            money: money || {
              txId: 'sim-tx-' + Date.now(),
              amount: 50000,
              orderCode: 'NAP1024',
              packageName: 'com.mbmobile',
              timestamp: String(Date.now()),
            },
            raw: { eventName, money },
          }
        : normalizeZaloEvent({
            event_name: eventName,
            message: {
              message_id: 'sim-' + Date.now(),
              text,
              from: { id: senderId, display_name: 'Tester', is_bot: false },
              chat: { id: chatId, chat_type: chatType === 'GROUP' ? 'GROUP' : 'PRIVATE' },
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

  // Hỗ trợ ?key=... để xóa an toàn các key chứa '/', '%', '?', '#'
  app.delete('/api/kv/:botId/:scriptId', requireAdminKey, async (req, res, next) => {
    try {
      const key = String(req.query.key ?? '');
      if (!key) return res.status(400).json({ ok: false, error: 'Thiếu tham số key' });
      await storage.kvDel(req.params.botId, req.params.scriptId, key);
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  // Giữ endpoint cũ cho client ngoài (Express tự decode req.params.key 1 lần rồi)
  app.delete('/api/kv/:botId/:scriptId/:key', requireAdminKey, async (req, res, next) => {
    try {
      await storage.kvDel(req.params.botId, req.params.scriptId, req.params.key);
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
      const summary = await storage.restoreBackup(payload);
      res.json({ ok: true, summary });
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
    res.status(500).json({ ok: false, error: err.message || 'Internal server error' });
  });

  return app;
}

// Dùng String.raw để không dính lỗi double-escape (\n, \s, \/).
// Quy ước: bên trong DASHBOARD_HTML tuyệt đối không dùng backtick hoặc dấu đô-la mở ngoặc nhọn.
const DASHBOARD_HTML = String.raw`<!DOCTYPE html>
<html lang="vi">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover" />
<title>Zalo Multi-Bot — Glass 0.5% Control Panel</title>
<link rel="preconnect" href="https://fonts.googleapis.com" />
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
<link href="https://fonts.googleapis.com/css2?family=Be+Vietnam+Pro:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500;600&display=swap" rel="stylesheet" />
<style>
  :root {
    --glass-fill: rgba(255, 255, 255, 0.005);
    --glass-elev: rgba(255, 255, 255, 0.025);
    --glass-hover: rgba(255, 255, 255, 0.07);
    --glass-input: rgba(5, 9, 18, 0.28);
    --glass-code: rgba(3, 6, 14, 0.42);
    --glass-blur: 6px;
    --scrim-alpha: 0.34;
    --edge: rgba(255, 255, 255, 0.16);
    --edge-hi: rgba(255, 255, 255, 0.32);
    --edge-soft: rgba(255, 255, 255, 0.10);
    --tx: #f8fafc;
    --mu: rgba(226, 232, 240, 0.72);
    --dim: rgba(148, 163, 184, 0.85);
    --pri: #38bdf8;
    --pri-bg: rgba(56, 189, 248, 0.18);
    --ok: #34d399;
    --ok-bg: rgba(52, 211, 153, 0.18);
    --warn: #fbbf24;
    --warn-bg: rgba(251, 191, 36, 0.18);
    --err: #fb7185;
    --err-bg: rgba(251, 113, 133, 0.20);
    --r-xl: 24px;
    --r-lg: 18px;
    --r-md: 12px;
    --r-sm: 9px;
    --shadow-glass: 0 18px 46px rgba(0, 0, 0, 0.36), inset 0 1px 0 rgba(255, 255, 255, 0.24), inset 0 -1px 0 rgba(255, 255, 255, 0.05);
  }

  *, *::before, *::after { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; min-height: 100%; }

  body {
    font-family: "Be Vietnam Pro", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
    color: var(--tx);
    background:
      radial-gradient(circle at 18% 12%, rgba(56, 189, 248, 0.16), transparent 42%),
      radial-gradient(circle at 84% 78%, rgba(99, 102, 241, 0.14), transparent 44%),
      #050811;
    font-size: 13px;
    line-height: 1.5;
    overflow-x: hidden;
    -webkit-font-smoothing: antialiased;
  }

  /* Video nền Pixabay + lớp phủ tùy chỉnh độ tối */
  #bg-video {
    position: fixed;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: cover;
    z-index: -2;
    pointer-events: none;
    background: #050811;
  }
  #bg-scrim {
    position: fixed;
    inset: 0;
    z-index: -1;
    pointer-events: none;
    background:
      radial-gradient(ellipse at top, rgba(56, 189, 248, 0.06), transparent 55%),
      rgba(4, 7, 14, var(--scrim-alpha));
    transition: background 0.25s ease;
  }

  /* Scrollbar mảnh trong suốt */
  ::-webkit-scrollbar { width: 7px; height: 7px; }
  ::-webkit-scrollbar-track { background: transparent; }
  ::-webkit-scrollbar-thumb { background: rgba(255, 255, 255, 0.18); border-radius: 99px; }
  ::-webkit-scrollbar-thumb:hover { background: rgba(255, 255, 255, 0.30); }

  /* Bề mặt kính mờ 0.5% */
  .glass {
    background:
      linear-gradient(135deg, rgba(255, 255, 255, 0.045) 0%, var(--glass-fill) 42%, var(--glass-fill) 78%, rgba(255, 255, 255, 0.025) 100%),
      var(--glass-fill);
    backdrop-filter: blur(var(--glass-blur)) saturate(128%);
    -webkit-backdrop-filter: blur(var(--glass-blur)) saturate(128%);
    border: 1px solid var(--edge);
    border-top-color: var(--edge-hi);
    border-left-color: rgba(255, 255, 255, 0.24);
    border-radius: var(--r-xl);
    box-shadow: var(--shadow-glass);
  }

  .wrap {
    max-width: 1480px;
    margin: 0 auto;
    padding: 16px;
    position: relative;
    z-index: 1;
  }

  .mono { font-family: "JetBrains Mono", ui-monospace, SFMono-Regular, Consolas, monospace; }
  .hidden { display: none !important; }
  .txt-shadow { text-shadow: 0 1px 8px rgba(0, 0, 0, 0.65); }

  /* Top Command Bar */
  .topbar {
    position: sticky;
    top: 12px;
    z-index: 40;
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 12px;
    padding: 12px 18px;
    margin-bottom: 14px;
  }
  .brand { display: flex; align-items: center; gap: 12px; min-width: 0; }
  .logo-mark {
    width: 38px;
    height: 38px;
    border-radius: 13px;
    display: grid;
    place-items: center;
    background: linear-gradient(135deg, rgba(56, 189, 248, 0.26), rgba(52, 211, 153, 0.14));
    border: 1px solid rgba(255, 255, 255, 0.28);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.4), 0 8px 20px rgba(0, 0, 0, 0.28);
    flex-shrink: 0;
  }
  .brand-title {
    font-size: 15px;
    font-weight: 700;
    letter-spacing: -0.01em;
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    text-shadow: 0 1px 8px rgba(0, 0, 0, 0.65);
  }
  .status-dot {
    width: 9px;
    height: 9px;
    border-radius: 50%;
    background: var(--ok);
    box-shadow: 0 0 10px var(--ok);
    display: inline-block;
    flex-shrink: 0;
  }
  .status-dot.off { background: var(--err); box-shadow: 0 0 10px var(--err); }
  .sys-line { font-size: 11px; color: var(--mu); text-shadow: 0 1px 6px rgba(0, 0, 0, 0.7); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 460px; }

  .toolbar { display: flex; align-items: center; flex-wrap: wrap; gap: 7px; position: relative; }

  /* KPI Strip */
  .kpi-grid {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 12px;
    margin-bottom: 14px;
  }
  @media (max-width: 900px) { .kpi-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
  @media (max-width: 480px) { .kpi-grid { grid-template-columns: 1fr; } }
  .kpi {
    padding: 13px 16px;
    border-radius: var(--r-lg);
    display: flex;
    flex-direction: column;
    gap: 3px;
    min-width: 0;
  }
  .kpi-label { font-size: 10.5px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--mu); font-weight: 600; }
  .kpi-val { font-size: 19px; font-weight: 700; letter-spacing: -0.02em; text-shadow: 0 2px 10px rgba(0, 0, 0, 0.65); }
  .kpi-sub { font-size: 11.5px; color: var(--mu); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

  /* Main Workspace Grid */
  .workspace {
    display: grid;
    grid-template-columns: 350px minmax(0, 1fr);
    gap: 14px;
    align-items: start;
  }
  @media (max-width: 1060px) { .workspace { grid-template-columns: minmax(0, 1fr); } }

  .card {
    padding: 17px;
    margin-bottom: 14px;
    min-width: 0;
  }
  .card-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 12px;
    flex-wrap: wrap;
  }
  .card-head h2 {
    margin: 0;
    font-size: 13.5px;
    font-weight: 700;
    display: flex;
    align-items: center;
    gap: 7px;
    text-shadow: 0 1px 8px rgba(0, 0, 0, 0.6);
  }

  label.lbl {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 10.5px;
    color: var(--mu);
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    margin: 10px 0 4px;
    text-shadow: 0 1px 6px rgba(0, 0, 0, 0.65);
  }

  input, select, textarea {
    width: 100%;
    padding: 9px 11px;
    border-radius: var(--r-md);
    border: 1px solid rgba(255, 255, 255, 0.16);
    background: var(--glass-input);
    color: var(--tx);
    font-size: 12.5px;
    font-family: inherit;
    outline: none;
    transition: border-color 0.18s ease, box-shadow 0.18s ease, background 0.18s ease;
  }
  input[readonly] { opacity: 0.72; cursor: default; }
  input::placeholder, textarea::placeholder { color: rgba(203, 213, 225, 0.45); }
  select option { background: #0b1220; color: #f8fafc; }
  input:focus, select:focus, textarea:focus {
    border-color: rgba(56, 189, 248, 0.7);
    box-shadow: 0 0 0 3px rgba(56, 189, 248, 0.18);
    background: rgba(8, 14, 28, 0.42);
  }

  /* Buttons */
  button {
    font-family: inherit;
    font-size: 12px;
    font-weight: 600;
    color: var(--tx);
    padding: 8px 12px;
    border-radius: var(--r-md);
    border: 1px solid rgba(255, 255, 255, 0.22);
    background: rgba(255, 255, 255, 0.06);
    backdrop-filter: blur(8px);
    -webkit-backdrop-filter: blur(8px);
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    white-space: nowrap;
    text-shadow: 0 1px 6px rgba(0, 0, 0, 0.55);
    transition: transform 0.14s ease, background 0.18s ease, border-color 0.18s ease, box-shadow 0.18s ease;
  }
  button:hover:not(:disabled) {
    background: rgba(255, 255, 255, 0.14);
    border-color: rgba(255, 255, 255, 0.4);
    transform: translateY(-1px);
  }
  button:active:not(:disabled) { transform: translateY(0); }
  button:disabled { opacity: 0.45; cursor: not-allowed; }
  button:focus-visible { outline: 2px solid var(--pri); outline-offset: 2px; }

  button.pri { background: var(--pri-bg); border-color: rgba(56, 189, 248, 0.55); }
  button.pri:hover:not(:disabled) { background: rgba(56, 189, 248, 0.3); }
  button.ok { background: var(--ok-bg); border-color: rgba(52, 211, 153, 0.52); color: #a7f3d0; }
  button.ok:hover:not(:disabled) { background: rgba(52, 211, 153, 0.3); }
  button.warn { background: var(--warn-bg); border-color: rgba(251, 191, 36, 0.52); color: #fde68a; }
  button.err { background: var(--err-bg); border-color: rgba(251, 113, 133, 0.52); color: #fecdd3; }
  button.ghost { background: var(--glass-fill); border-color: var(--edge-soft); }
  button.sm { padding: 5px 9px; font-size: 11px; border-radius: var(--r-sm); }
  button.icon-btn { width: 34px; height: 34px; padding: 0; }
  button svg, .logo-mark svg { width: 15px; height: 15px; stroke: currentColor; fill: none; stroke-width: 1.9; stroke-linecap: round; stroke-linejoin: round; flex-shrink: 0; }
  .logo-mark svg { width: 19px; height: 19px; color: #7dd3fc; }

  .row { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
  .row-nowrap { display: flex; gap: 6px; align-items: center; }
  .flex-1 { flex: 1; min-width: 0; }

  /* Glass Switch */
  .switch-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-top: 12px; padding: 9px 11px; border-radius: var(--r-md); border: 1px solid var(--edge-soft); background: var(--glass-elev); cursor: pointer; }
  .switch { position: relative; width: 40px; height: 22px; flex-shrink: 0; }
  .switch input { opacity: 0; width: 0; height: 0; }
  .slider {
    position: absolute; inset: 0; border-radius: 99px;
    background: rgba(255, 255, 255, 0.14);
    border: 1px solid rgba(255, 255, 255, 0.25);
    transition: background 0.2s, border-color 0.2s;
  }
  .slider::before {
    content: ""; position: absolute; left: 2px; top: 2px; width: 16px; height: 16px;
    border-radius: 50%; background: #fff; box-shadow: 0 2px 6px rgba(0, 0, 0, 0.35);
    transition: transform 0.2s ease;
  }
  .switch input:checked + .slider { background: rgba(52, 211, 153, 0.45); border-color: var(--ok); }
  .switch input:checked + .slider::before { transform: translateX(18px); }

  /* Badges */
  .badge {
    display: inline-flex; align-items: center; gap: 5px;
    font-size: 10.5px; font-weight: 600; padding: 3px 8px;
    border-radius: 999px; border: 1px solid rgba(255, 255, 255, 0.2);
    background: rgba(255, 255, 255, 0.06); color: #e2e8f0;
    white-space: nowrap;
  }
  .badge.on { border-color: rgba(52, 211, 153, 0.5); background: rgba(52, 211, 153, 0.16); color: #6ee7b7; }
  .badge.off { border-color: rgba(251, 113, 133, 0.5); background: rgba(251, 113, 133, 0.16); color: #fda4af; }
  .badge.warn { border-color: rgba(251, 191, 36, 0.5); background: rgba(251, 191, 36, 0.16); color: #fde68a; }
  .badge.info { border-color: rgba(56, 189, 248, 0.5); background: rgba(56, 189, 248, 0.15); color: #7dd3fc; }

  /* Endpoint copy box */
  .ep-box {
    display: flex; align-items: center; gap: 6px;
    padding: 6px 8px; border-radius: var(--r-md);
    border: 1px solid var(--edge-soft);
    background: var(--glass-code);
  }
  .ep-box code { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11px; color: #93c5fd; }

  /* Script List */
  .script-list { display: grid; gap: 7px; max-height: 360px; overflow-y: auto; padding-right: 2px; }
  .sc-item {
    padding: 10px 12px;
    border-radius: var(--r-md);
    border: 1px solid var(--edge-soft);
    background: var(--glass-fill);
    cursor: pointer;
    transition: background 0.18s, border-color 0.18s, transform 0.12s;
  }
  .sc-item:hover { background: var(--glass-hover); border-color: rgba(255, 255, 255, 0.25); }
  .sc-item.selected { border-color: rgba(56, 189, 248, 0.65); background: rgba(56, 189, 248, 0.12); }
  .sc-item.running { box-shadow: inset 3px 0 0 var(--ok); }
  .sc-title { font-size: 12.5px; font-weight: 600; color: var(--tx); text-shadow: 0 1px 6px rgba(0, 0, 0, 0.6); }
  .sc-meta { font-size: 10.5px; color: var(--mu); margin-top: 2px; }

  /* Code Editor + Line Number Gutter */
  .editor-card.zen {
    position: fixed;
    inset: 14px;
    z-index: 80;
    margin: 0;
    display: flex;
    flex-direction: column;
    background: rgba(6, 10, 20, 0.82);
    backdrop-filter: blur(22px) saturate(135%);
    -webkit-backdrop-filter: blur(22px) saturate(135%);
  }
  .editor-card.zen .editor-shell { flex: 1; min-height: 0; }
  .meta-grid { display: grid; grid-template-columns: 1fr 1.3fr 1.6fr; gap: 10px; margin-bottom: 10px; }
  @media (max-width: 720px) { .meta-grid { grid-template-columns: 1fr; } }

  .snippet-bar { display: flex; gap: 6px; flex-wrap: wrap; margin: 6px 0 10px; }
  .editor-shell {
    display: grid;
    grid-template-columns: 44px minmax(0, 1fr);
    border-radius: var(--r-md);
    border: 1px solid rgba(255, 255, 255, 0.16);
    background: var(--glass-code);
    overflow: hidden;
    min-height: 390px;
    max-height: 620px;
  }
  .editor-shell:focus-within { border-color: rgba(56, 189, 248, 0.65); box-shadow: 0 0 0 3px rgba(56, 189, 248, 0.14); }
  .gutter {
    padding: 12px 6px 12px 0;
    text-align: right;
    color: rgba(148, 163, 184, 0.62);
    background: rgba(0, 0, 0, 0.22);
    border-right: 1px solid rgba(255, 255, 255, 0.08);
    font-family: "JetBrains Mono", ui-monospace, monospace;
    font-size: 12px;
    line-height: 1.55;
    user-select: none;
    overflow: hidden;
    white-space: pre;
  }
  textarea.code {
    width: 100%;
    height: 100%;
    min-height: 390px;
    padding: 12px 14px;
    border: 0;
    border-radius: 0;
    background: transparent;
    color: #e2e8f0;
    font-family: "JetBrains Mono", ui-monospace, SFMono-Regular, Consolas, monospace;
    font-size: 12.2px;
    line-height: 1.55;
    tab-size: 2;
    resize: vertical;
    white-space: pre;
    overflow: auto;
    box-shadow: none;
  }
  textarea.code:focus { background: transparent; box-shadow: none; border: 0; }
  .editor-foot { display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap; margin-top: 10px; }

  /* Tabs */
  .tabs { display: flex; gap: 6px; flex-wrap: wrap; padding-bottom: 12px; margin-bottom: 12px; border-bottom: 1px solid var(--edge-soft); }
  .tab-btn { background: var(--glass-fill); border-color: var(--edge-soft); color: var(--mu); }
  .tab-btn.active { background: var(--pri-bg); border-color: rgba(56, 189, 248, 0.6); color: #fff; }

  /* Tables & Consoles */
  .table-wrap { overflow: auto; max-height: 330px; border-radius: var(--r-md); border: 1px solid var(--edge-soft); background: var(--glass-code); }
  table { width: 100%; border-collapse: collapse; font-size: 11.8px; }
  th, td { padding: 8px 10px; border-bottom: 1px solid rgba(255, 255, 255, 0.06); text-align: left; vertical-align: top; }
  th { position: sticky; top: 0; background: rgba(6, 10, 20, 0.78); backdrop-filter: blur(8px); color: var(--mu); font-size: 10.5px; text-transform: uppercase; letter-spacing: 0.04em; z-index: 1; }

  pre.console {
    margin: 10px 0 0;
    padding: 12px;
    border-radius: var(--r-md);
    border: 1px solid rgba(255, 255, 255, 0.12);
    background: var(--glass-code);
    color: #e2e8f0;
    font-family: "JetBrains Mono", ui-monospace, monospace;
    font-size: 11.5px;
    line-height: 1.5;
    max-height: 270px;
    overflow: auto;
    white-space: pre-wrap;
    word-break: break-word;
  }

  /* SDK Grid */
  .sdk-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
  @media (max-width: 720px) { .sdk-grid { grid-template-columns: 1fr; } }
  .sdk-card {
    padding: 11px 13px;
    border-radius: var(--r-md);
    border: 1px solid var(--edge-soft);
    background: var(--glass-code);
  }
  .sdk-card code { color: #7dd3fc; font-family: "JetBrains Mono", monospace; font-size: 11.5px; font-weight: 600; display: block; margin-bottom: 4px; }
  .sdk-card span { font-size: 11.5px; color: var(--mu); }

  /* KV Row */
  .kv-row {
    display: flex; align-items: flex-start; justify-content: space-between; gap: 10px;
    padding: 9px 10px; border-bottom: 1px solid rgba(255, 255, 255, 0.06);
  }
  .kv-val { color: #93c5fd; word-break: break-word; font-size: 11.2px; white-space: pre-wrap; margin-top: 3px; }

  /* Settings Popover */
  .pop {
    position: absolute;
    top: calc(100% + 10px);
    right: 0;
    width: 260px;
    padding: 14px;
    z-index: 60;
    background: rgba(8, 12, 22, 0.72);
    backdrop-filter: blur(20px);
    -webkit-backdrop-filter: blur(20px);
    border: 1px solid var(--edge-hi);
    border-radius: var(--r-lg);
    box-shadow: 0 20px 50px rgba(0, 0, 0, 0.55);
  }
  .pop input[type="range"] { padding: 0; border: 0; background: transparent; box-shadow: none; accent-color: var(--pri); }

  /* Login Card */
  .login-wrap { min-height: 100vh; display: grid; place-items: center; padding: 20px; }
  .login-card { width: min(410px, 100%); padding: 30px; }

  /* Modals */
  .modal-backdrop {
    position: fixed; inset: 0; z-index: 100;
    background: rgba(3, 6, 14, 0.62);
    backdrop-filter: blur(8px);
    -webkit-backdrop-filter: blur(8px);
    display: grid; place-items: center;
    padding: 18px;
  }
  .modal-box {
    width: min(500px, 100%);
    padding: 22px;
    background: rgba(9, 14, 26, 0.76);
    backdrop-filter: blur(22px);
    -webkit-backdrop-filter: blur(22px);
    border: 1px solid var(--edge-hi);
    border-radius: var(--r-xl);
    box-shadow: 0 26px 70px rgba(0, 0, 0, 0.6);
  }

  /* Toast Stack */
  #toast-stack {
    position: fixed; right: 18px; bottom: 18px; z-index: 120;
    display: grid; gap: 8px; max-width: min(360px, calc(100vw - 36px));
    pointer-events: none;
  }
  .toast {
    padding: 11px 15px;
    border-radius: var(--r-md);
    border: 1px solid var(--edge-hi);
    background: rgba(8, 13, 24, 0.72);
    backdrop-filter: blur(18px);
    -webkit-backdrop-filter: blur(18px);
    color: #fff;
    font-size: 12px;
    font-weight: 500;
    box-shadow: 0 12px 30px rgba(0, 0, 0, 0.45);
    animation: toastIn 0.2s ease;
    pointer-events: auto;
  }
  .toast.ok { border-color: rgba(52, 211, 153, 0.6); }
  .toast.err { border-color: rgba(251, 113, 133, 0.65); }
  .toast.warn { border-color: rgba(251, 191, 36, 0.6); }
  @keyframes toastIn { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: translateY(0); } }

  @media (prefers-reduced-motion: reduce) {
    * { transition: none !important; animation: none !important; }
  }
  @media (max-width: 640px) {
    .wrap { padding: 10px; }
    .topbar { top: 8px; padding: 10px 12px; border-radius: 18px; }
    .glass { border-radius: 18px; }
    .card { padding: 13px; }
    .sys-line { max-width: 240px; }
  }
</style>
</head>
<body>
<video id="bg-video" autoplay muted loop playsinline preload="metadata" src="${BG_VIDEO_URL}"></video>
<div id="bg-scrim"></div>
<div id="toast-stack" aria-live="polite"></div>

<!-- ĐĂNG NHẬP -->
<div id="login-box" class="login-wrap">
  <div class="glass login-card">
    <div class="row" style="margin-bottom:16px">
      <div class="logo-mark">
        <svg viewBox="0 0 24 24"><path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z"/></svg>
      </div>
      <div>
        <div style="font-size:16px;font-weight:700" class="txt-shadow">Zalo Multi-Bot Panel</div>
        <div style="font-size:11.5px;color:var(--mu)">Crystal Glass 0.5% Control Deck</div>
      </div>
    </div>
    <label class="lbl" for="admin-key-in">Access Key (ADMIN_PASS)</label>
    <div class="row-nowrap">
      <input id="admin-key-in" type="password" placeholder="Nhập khóa quản trị..." autocomplete="current-password" />
      <button id="login-toggle-btn" type="button" class="icon-btn ghost" aria-label="Hiện hoặc ẩn khóa">
        <svg viewBox="0 0 24 24"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>
      </button>
    </div>
    <div id="login-err" style="color:var(--err);font-size:11.5px;margin-top:8px;min-height:16px"></div>
    <button id="login-btn" class="pri" style="width:100%;margin-top:10px;padding:10px">Mở Bảng Điều Khiển</button>
  </div>
</div>

<!-- ỨNG DỤNG CHÍNH -->
<div id="app" class="wrap hidden">
  <header class="glass topbar">
    <div class="brand">
      <div class="logo-mark">
        <svg viewBox="0 0 24 24"><path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z"/></svg>
      </div>
      <div style="min-width:0">
        <div class="brand-title">
          <span id="status-dot" class="status-dot"></span>
          <span>Zalo Bot Control</span>
          <span id="storage-badge" class="badge info">DB</span>
          <span id="bot-status-badge" class="badge on">ON</span>
          <span id="secret-warn-badge" class="badge warn hidden">Chưa đặt Secret</span>
        </div>
        <div id="sys-info" class="sys-line mono"></div>
      </div>
    </div>

    <div class="toolbar">
      <select id="bot-select" aria-label="Chọn Bot" style="width:190px"></select>
      <button id="new-bot-btn" type="button" class="ok sm">+ Bot</button>
      <button id="video-toggle-btn" type="button" class="icon-btn ghost" title="Tạm dừng / Phát video nền" aria-label="Tạm dừng hoặc phát video nền">
        <svg viewBox="0 0 24 24"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg>
      </button>
      <button id="settings-btn" type="button" class="icon-btn ghost" title="Chỉnh độ mờ kính & độ tối nền" aria-label="Tùy chỉnh hiển thị">
        <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h0a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h0a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v0a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
      </button>
      <button id="backup-btn" type="button" class="ghost sm">Backup</button>
      <button id="restore-btn" type="button" class="ghost sm">Restore</button>
      <button id="logout-btn" type="button" class="err sm">Thoát</button>

      <div id="settings-pop" class="pop hidden">
        <div style="font-size:12px;font-weight:700;margin-bottom:10px">Hiệu ứng kính 0.5%</div>
        <label class="lbl" for="blur-range"><span>Độ nhòe kính (Blur)</span><span id="blur-val" class="mono">6px</span></label>
        <input id="blur-range" type="range" min="0" max="22" step="1" value="6" />
        <label class="lbl" for="dim-range"><span>Độ tối nền video</span><span id="dim-val" class="mono">34%</span></label>
        <input id="dim-range" type="range" min="0" max="75" step="2" value="34" />
      </div>
    </div>
  </header>

  <!-- KPI STRIP -->
  <section class="kpi-grid">
    <div class="glass kpi">
      <div class="kpi-label">Bot đang chọn</div>
      <div class="kpi-val" id="kpi-bot">—</div>
      <div class="kpi-sub mono" id="kpi-bot-sub">active: none</div>
    </div>
    <div class="glass kpi">
      <div class="kpi-label">Kịch bản</div>
      <div class="kpi-val" id="kpi-scripts">0</div>
      <div class="kpi-sub" id="kpi-scripts-sub">Đã lưu trong bot này</div>
    </div>
    <div class="glass kpi">
      <div class="kpi-label">Execution Logs</div>
      <div class="kpi-val" id="kpi-logs">0</div>
      <div class="kpi-sub" id="kpi-logs-sub">0 OK / 0 Lỗi</div>
    </div>
    <div class="glass kpi">
      <div class="kpi-label">Latency trung bình</div>
      <div class="kpi-val" id="kpi-latency">0 ms</div>
      <div class="kpi-sub" id="kpi-latency-sub">Tính trên logs gần nhất</div>
    </div>
  </section>

  <!-- WORKSPACE -->
  <div class="workspace">
    <!-- CỘT TRÁI -->
    <aside>
      <section class="glass card">
        <div class="card-head">
          <h2>
            <svg viewBox="0 0 24 24" width="15" height="15" stroke="currentColor" fill="none" stroke-width="2"><rect x="3" y="11" width="18" height="10" rx="2"/><circle cx="12" cy="5" r="2"/><path d="M12 7v4"/><line x1="8" y1="16" x2="8.01" y2="16"/><line x1="16" y1="16" x2="16.01" y2="16"/></svg>
            Cấu hình Bot
          </h2>
          <button id="del-bot-btn" type="button" class="err sm">Xóa Bot</button>
        </div>

        <label class="lbl" for="b-id"><span>Bot ID</span><span style="font-weight:400;text-transform:none">Cố định</span></label>
        <input id="b-id" class="mono" readonly />

        <label class="lbl" for="b-name">Tên Bot</label>
        <input id="b-name" placeholder="Tên hiển thị" />

        <label class="lbl" for="b-token">Bot Token (Zalo Bot Creator)</label>
        <div class="row-nowrap">
          <input id="b-token" type="password" placeholder="123456:abc-xyz..." class="mono" />
          <button id="toggle-token-btn" type="button" class="icon-btn ghost sm" aria-label="Hiện/ẩn Bot Token">
            <svg viewBox="0 0 24 24"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>
          </button>
        </div>

        <label class="lbl" for="b-secret">Secret Token (Webhook / Bank)</label>
        <div class="row-nowrap">
          <input id="b-secret" type="password" class="mono" placeholder="Chuỗi bí mật xác thực" />
          <button id="toggle-secret-btn" type="button" class="icon-btn ghost sm" aria-label="Hiện/ẩn Secret">
            <svg viewBox="0 0 24 24"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>
          </button>
          <button id="gen-secret-btn" type="button" class="ghost sm">Tạo mới</button>
        </div>

        <label class="lbl" for="b-env">
          <span>Env JSON</span>
          <span class="row" style="gap:6px">
            <span id="env-status" class="badge on" style="padding:1px 6px;font-size:9.5px">JSON OK</span>
            <button id="fmt-env-btn" type="button" class="ghost sm" style="padding:2px 6px;font-size:10px">Format</button>
          </span>
        </label>
        <textarea id="b-env" class="mono" rows="4" spellcheck="false" placeholder="{}"></textarea>

        <label class="switch-row" for="b-enabled">
          <div>
            <div style="font-weight:600;font-size:12px">Kích hoạt Bot</div>
            <div style="font-size:10.5px;color:var(--mu)">Nhận Webhook Zalo &amp; Bank Hook</div>
          </div>
          <span class="switch">
            <input id="b-enabled" type="checkbox" />
            <span class="slider"></span>
          </span>
        </label>

        <div class="row" style="margin-top:12px">
          <button id="save-bot-btn" type="button" class="pri flex-1">Lưu cấu hình</button>
          <button id="sync-zalo-btn" type="button" class="ok flex-1">Đồng bộ Zalo</button>
        </div>

        <label class="lbl">Webhook Endpoint</label>
        <div class="ep-box">
          <code id="wh-url-txt" class="mono"></code>
          <button id="copy-wh-btn" type="button" class="ghost sm">Copy</button>
        </div>

        <label class="lbl">Bank Money Hook Endpoint</label>
        <div class="ep-box">
          <code id="bank-url-txt" class="mono"></code>
          <button id="copy-bank-btn" type="button" class="ghost sm">Copy</button>
        </div>

        <pre id="sync-out" class="console hidden"></pre>
      </section>

      <section class="glass card">
        <div class="card-head">
          <h2>Kịch bản (<span id="sc-count">0</span>)</h2>
          <button id="new-sc-btn" type="button" class="ok sm">+ Kịch bản</button>
        </div>
        <input id="sc-search" placeholder="Lọc kịch bản..." style="margin-bottom:9px" />
        <div id="script-list" class="script-list"></div>
      </section>
    </aside>

    <!-- CỘT PHẢI -->
    <main style="min-width:0">
      <section id="editor-card" class="glass card editor-card">
        <div class="card-head">
          <h2>
            <span>Trình sửa Code</span>
            <span id="dirty-badge" class="badge warn hidden">Chưa lưu</span>
            <span id="syntax-badge" class="badge on">Cú pháp OK</span>
          </h2>
          <div class="row">
            <button id="zen-btn" type="button" class="ghost sm">Phóng to</button>
            <button id="activate-sc-btn" type="button" class="ok sm">Kích hoạt</button>
            <button id="deactivate-sc-btn" type="button" class="warn sm hidden">Tắt script</button>
            <button id="del-sc-btn" type="button" class="err sm">Xóa</button>
          </div>
        </div>

        <div class="meta-grid">
          <div>
            <label class="lbl" for="s-id" style="margin-top:0">Script ID</label>
            <input id="s-id" class="mono" placeholder="vd: shop-vip" />
          </div>
          <div>
            <label class="lbl" for="s-title" style="margin-top:0">Tên kịch bản</label>
            <input id="s-title" placeholder="Tiêu đề ngắn" />
          </div>
          <div>
            <label class="lbl" for="s-desc" style="margin-top:0">Mô tả</label>
            <input id="s-desc" placeholder="Chức năng chính..." />
          </div>
        </div>

        <div class="snippet-bar">
          <button type="button" class="ghost sm" data-snip="reply">+ reply()</button>
          <button type="button" class="ghost sm" data-snip="vietqr">+ VietQR PNG</button>
          <button type="button" class="ghost sm" data-snip="file">+ sendFile()</button>
          <button type="button" class="ghost sm" data-snip="kv">+ kv.get/set</button>
          <button type="button" class="ghost sm" data-snip="money">+ MONEY_RECEIVED</button>
          <button type="button" class="ghost sm" data-snip="gemini">+ Gemini AI</button>
        </div>

        <div class="editor-shell">
          <div id="s-gutter" class="gutter" aria-hidden="true">1</div>
          <textarea id="s-code" class="code" spellcheck="false" wrap="off" aria-label="Mã nguồn kịch bản"></textarea>
        </div>

        <div class="editor-foot">
          <span id="code-stats" class="mono" style="font-size:11px;color:var(--mu)">Ln 1, Col 1 • 1 dòng • 0 ký tự</span>
          <button id="save-sc-btn" type="button" class="pri">Lưu Code (Ctrl+S)</button>
        </div>
      </section>

      <section class="glass card">
        <div class="tabs" role="tablist">
          <button type="button" role="tab" class="tab-btn active" data-tab="tab-sim">Test Simulator (VM)</button>
          <button type="button" role="tab" class="tab-btn" data-tab="tab-bank">Test Bank Hook</button>
          <button type="button" role="tab" class="tab-btn" data-tab="tab-kv">KV Store</button>
          <button type="button" role="tab" class="tab-btn" data-tab="tab-logs">Execution Logs</button>
          <button type="button" role="tab" class="tab-btn" data-tab="tab-sdk">SDK Docs</button>
        </div>

        <!-- TAB 1: TEST SIMULATOR -->
        <div id="tab-sim" class="tab-pane">
          <div class="row" style="margin-bottom:8px">
            <select id="t-event" style="width:205px">
              <option value="message.text.received">message.text.received</option>
              <option value="MONEY_RECEIVED">MONEY_RECEIVED (Bank)</option>
            </select>
            <select id="t-chattype" style="width:115px">
              <option value="PRIVATE">PRIVATE</option>
              <option value="GROUP">GROUP</option>
            </select>
            <input id="t-sender" value="test-user-01" placeholder="Sender ID" class="flex-1 mono" />
            <input id="t-chat" value="test-chat-01" placeholder="Chat ID" class="flex-1 mono" />
          </div>
          <div class="row">
            <input id="t-text" value="/help" placeholder="Tin nhắn thử nghiệm (/help, /qr 50000 NAP1024...)" style="flex:2;min-width:210px" />
            <input id="t-amount" type="number" min="1" value="50000" placeholder="Số tiền" class="hidden" style="width:130px" />
            <input id="t-order" value="NAP1024" placeholder="Mã đơn" class="hidden" style="width:120px" />
            <label class="row" style="font-size:11.5px;cursor:pointer;gap:5px">
              <input id="t-dry" type="checkbox" checked style="width:auto" />
              Dry-Run
            </label>
            <button id="test-btn" type="button" class="ok">Chạy Test</button>
            <button id="copy-test-btn" type="button" class="ghost sm">Copy JSON</button>
          </div>
          <div id="test-meta" class="mono" style="font-size:11px;color:var(--mu);margin-top:8px"></div>
          <pre id="test-out" class="console">Nhấn "Chạy Test" để thực thi kịch bản trong VM Sandbox (dùng code đang mở trên editor).</pre>
        </div>

        <!-- TAB 2: TEST BANK HOOK -->
        <div id="tab-bank" class="tab-pane hidden">
          <div class="row" style="margin-bottom:8px">
            <input id="bk-txid" placeholder="txId (để trống = tự sinh)" class="mono" style="flex:1.4;min-width:190px" />
            <input id="bk-amount" type="number" min="1" value="50000" placeholder="Số tiền (VNĐ)" style="width:130px" />
            <input id="bk-order" value="NAP1024" placeholder="Mã đơn" class="mono" style="width:130px" />
            <button id="bk-send-btn" type="button" class="warn">Bắn POST /api/money-received</button>
          </div>
          <div class="row">
            <input id="bk-pkg" value="com.mbmobile" placeholder="packageName" class="mono" style="flex:1;min-width:140px" />
            <input id="bk-title" value="MB Bank" placeholder="Nguồn ngân hàng" style="flex:1;min-width:130px" />
            <input id="bk-secret" type="password" placeholder="Secret override (trống = dùng Secret đã lưu)" class="mono" style="flex:1.4;min-width:180px" />
          </div>
          <div style="margin-top:8px">
            <input id="bk-content" value="TK 0123xxx +50,000VND. ND: NAP1024" placeholder="Nội dung thông báo gốc" />
          </div>
          <pre id="bk-out" class="console">Gửi request thật tới /api/money-received để kiểm tra khóa chống trùng 2 tầng, thông báo Zalo và script MONEY_RECEIVED.</pre>
        </div>

        <!-- TAB 3: KV STORE -->
        <div id="tab-kv" class="tab-pane hidden">
          <div class="row" style="justify-content:space-between;margin-bottom:10px">
            <div class="row">
              <select id="kv-scope" style="width:230px">
                <option value="script">Scope: Kịch bản đang chọn</option>
                <option value="__bank__">Scope: __bank__ (Giao dịch)</option>
              </select>
              <input id="kv-search" placeholder="Lọc key..." style="width:170px" />
              <button id="refresh-kv-btn" type="button" class="ghost sm">Tải lại</button>
            </div>
            <span id="kv-count" class="badge info">0 keys</span>
          </div>
          <div class="table-wrap" id="kv-list" style="padding:4px 8px"></div>
        </div>

        <!-- TAB 4: EXECUTION LOGS -->
        <div id="tab-logs" class="tab-pane hidden">
          <div class="row" style="justify-content:space-between;margin-bottom:10px">
            <div class="row">
              <select id="log-filter" style="width:145px">
                <option value="">Tất cả trạng thái</option>
                <option value="success">success</option>
                <option value="error">error</option>
                <option value="ignored">ignored</option>
                <option value="info">info</option>
              </select>
              <input id="log-search" placeholder="Tìm chi tiết / script..." style="width:210px" />
            </div>
            <div class="row">
              <label class="row" style="font-size:11.5px;cursor:pointer;gap:5px">
                <input id="auto-refresh-logs" type="checkbox" style="width:auto" />
                Tự làm mới 5s (chỉ logs)
              </label>
              <button id="refresh-btn" type="button" class="ghost sm">Làm mới</button>
            </div>
          </div>
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th style="width:88px">Giờ</th>
                  <th style="width:150px">Kịch bản</th>
                  <th style="width:92px">Trạng thái</th>
                  <th style="width:68px">ms</th>
                  <th>Chi tiết</th>
                </tr>
              </thead>
              <tbody id="logs-body"></tbody>
            </table>
          </div>
        </div>

        <!-- TAB 5: SDK DOCS -->
        <div id="tab-sdk" class="tab-pane hidden">
          <div class="sdk-grid">
            <div class="sdk-card">
              <code>event</code>
              <span>Chứa text, chatId, senderId, senderName, chatType, messageId, eventName, money (nếu MONEY_RECEIVED), raw.</span>
            </div>
            <div class="sdk-card">
              <code>reply(text, { parse_mode })</code>
              <span>Trả lời chatId hiện tại, hỗ trợ markdown / html và tự chặn gọi trùng 2 lần trong cùng 1 lượt chạy.</span>
            </div>
            <div class="sdk-card">
              <code>api.sendMessage / sendPhoto</code>
              <span>sendMessage tự cắt đoạn 2000 ký tự. sendPhoto tự convert SVG (VietQR) sang PNG thật qua sharp và fallback multipart.</span>
            </div>
            <div class="sdk-card">
              <code>api.sendFile / sendVoice / sendSticker</code>
              <span>Gửi file tài liệu (giữ nguyên tên file gốc), audio .aac, sticker ID, sendChatAction typing hoặc api.call(method, body).</span>
            </div>
            <div class="sdk-card">
              <code>kv.get(k) / kv.set(k, v) / kv.del(k)</code>
              <span>Lưu dữ liệu JSON tách biệt theo từng cặp (bot_id, script_id). Namespace __bank__ dành riêng cho lịch sử giao dịch.</span>
            </div>
            <div class="sdk-card">
              <code>http.fetchJson / fetchText / fetch / env</code>
              <span>Gọi API ngoài (đã chặn localhost, private IP, metadata host) và đọc biến từ Env JSON của bot.</span>
            </div>
          </div>
        </div>
      </section>
    </main>
  </div>
</div>

<!-- MODAL: TẠO BOT MỚI -->
<div id="modal-new-bot" class="modal-backdrop hidden" role="dialog" aria-modal="true" aria-labelledby="nb-heading">
  <div class="modal-box">
    <div class="card-head">
      <h2 id="nb-heading">Tạo Bot mới</h2>
      <button id="nb-close" type="button" class="ghost sm">Đóng</button>
    </div>
    <label class="lbl" for="nb-id">Bot ID (chữ thường, số, - hoặc _)</label>
    <input id="nb-id" class="mono" placeholder="vd: shop-bot-2" />
    <label class="lbl" for="nb-name">Tên Bot</label>
    <input id="nb-name" placeholder="vd: Bot Bán Hàng Phụ" />
    <label class="lbl" for="nb-token">Bot Token (có thể điền sau)</label>
    <input id="nb-token" class="mono" type="password" placeholder="123456:abc-xyz..." />
    <label class="lbl" for="nb-secret">Secret Token</label>
    <div class="row-nowrap">
      <input id="nb-secret" class="mono" />
      <button id="nb-gen-secret" type="button" class="ghost sm">Tạo</button>
    </div>
    <div id="nb-err" style="color:var(--err);font-size:11.5px;margin-top:8px;min-height:16px"></div>
    <div class="row" style="justify-content:flex-end;margin-top:12px">
      <button id="nb-cancel" type="button" class="ghost">Hủy</button>
      <button id="nb-create" type="button" class="ok">Tạo Bot</button>
    </div>
  </div>
</div>

<!-- MODAL: RESTORE BACKUP -->
<div id="modal-restore" class="modal-backdrop hidden" role="dialog" aria-modal="true" aria-labelledby="rs-heading">
  <div class="modal-box">
    <div class="card-head">
      <h2 id="rs-heading">Restore dữ liệu từ Backup JSON</h2>
      <button id="rs-close" type="button" class="ghost sm">Đóng</button>
    </div>
    <label class="lbl" for="rs-file">Chọn file .json</label>
    <input id="rs-file" type="file" accept=".json,application/json" />
    <label class="lbl" for="rs-text">Hoặc dán nội dung JSON</label>
    <textarea id="rs-text" class="mono" rows="7" placeholder="{ &quot;bots&quot;: [...], &quot;scripts&quot;: [...] }"></textarea>
    <div id="rs-preview" class="mono" style="font-size:11px;color:var(--ok);margin-top:8px"></div>
    <div id="rs-err" style="color:var(--err);font-size:11.5px;margin-top:4px;min-height:16px"></div>
    <div class="row" style="justify-content:flex-end;margin-top:10px">
      <button id="rs-cancel" type="button" class="ghost">Hủy</button>
      <button id="rs-confirm" type="button" class="warn">Xác nhận Restore</button>
    </div>
  </div>
</div>

<!-- MODAL: XÁC NHẬN -->
<div id="modal-confirm" class="modal-backdrop hidden" role="dialog" aria-modal="true" aria-labelledby="cf-title">
  <div class="modal-box" style="max-width:420px">
    <h2 id="cf-title" style="margin:0 0 8px;font-size:15px">Xác nhận</h2>
    <p id="cf-msg" style="margin:0 0 18px;color:var(--mu);font-size:12.5px"></p>
    <div class="row" style="justify-content:flex-end">
      <button id="cf-cancel" type="button" class="ghost">Hủy</button>
      <button id="cf-ok" type="button" class="err">Đồng ý</button>
    </div>
  </div>
</div>

<script>
(function () {
  var STORE_KEY = 'zbm_admin_key';
  var PREF_KEY = 'zbm_glass_prefs';
  var adminKey = localStorage.getItem(STORE_KEY) || '';
  var stateData = null;
  var selectedBotId = 'default';
  var selectedScriptId = '';
  var savedCodeSnapshot = '';
  var savedBotSecret = '';
  var autoRefreshTimer = null;
  var syntaxTimer = null;
  var kvCache = [];
  var confirmResolver = null;

  var $ = function (id) { return document.getElementById(id); };

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function randomHex(bytes) {
    var arr = new Uint8Array(bytes || 16);
    crypto.getRandomValues(arr);
    return Array.from(arr, function (b) { return b.toString(16).padStart(2, '0'); }).join('');
  }

  function showToast(msg, type) {
    var stack = $('toast-stack');
    while (stack.children.length >= 4) stack.removeChild(stack.firstChild);
    var el = document.createElement('div');
    el.className = 'toast ' + (type || 'ok');
    el.textContent = msg;
    stack.appendChild(el);
    setTimeout(function () {
      if (el.parentNode) el.parentNode.removeChild(el);
    }, 3200);
  }

  function copyText(text, label) {
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(text).then(function () {
        showToast('Đã copy ' + label, 'ok');
      }).catch(function () {
        fallbackCopy(text, label);
      });
    } else {
      fallbackCopy(text, label);
    }
  }

  function fallbackCopy(text, label) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
      showToast('Đã copy ' + label, 'ok');
    } catch (e) {
      showToast('Trình duyệt không cho phép copy tự động', 'warn');
    }
    document.body.removeChild(ta);
  }

  function askConfirm(title, message, okLabel, okClass) {
    $('cf-title').textContent = title;
    $('cf-msg').textContent = message;
    var okBtn = $('cf-ok');
    okBtn.textContent = okLabel || 'Đồng ý';
    okBtn.className = okClass || 'err';
    $('modal-confirm').classList.remove('hidden');
    return new Promise(function (resolve) {
      confirmResolver = resolve;
    });
  }

  function closeConfirm(result) {
    $('modal-confirm').classList.add('hidden');
    if (confirmResolver) {
      var fn = confirmResolver;
      confirmResolver = null;
      fn(result);
    }
  }

  $('cf-cancel').onclick = function () { closeConfirm(false); };
  $('cf-ok').onclick = function () { closeConfirm(true); };
  $('modal-confirm').onclick = function (e) { if (e.target === $('modal-confirm')) closeConfirm(false); };

  function forceLogout(errText) {
    clearInterval(autoRefreshTimer);
    autoRefreshTimer = null;
    $('auto-refresh-logs').checked = false;
    localStorage.removeItem(STORE_KEY);
    adminKey = '';
    $('app').classList.add('hidden');
    $('login-box').classList.remove('hidden');
    $('login-err').textContent = errText || 'Phiên đăng nhập đã hết hạn';
  }

  function apiReq(url, opts) {
    opts = opts || {};
    var headers = Object.assign({ 'Content-Type': 'application/json', 'x-admin-key': adminKey }, opts.headers || {});
    return fetch(url, Object.assign({}, opts, { headers: headers })).then(function (res) {
      return res.text().then(function (raw) {
        var data = {};
        try { data = raw ? JSON.parse(raw) : {}; }
        catch (e) { data = { ok: false, error: 'HTTP ' + res.status + ' (phản hồi không phải JSON)' }; }
        if (res.status === 401) {
          forceLogout('Sai hoặc hết hạn Access Key');
          throw new Error(data.error || 'Unauthorized');
        }
        if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
        return data;
      });
    });
  }

  /* Preferences Glass Blur & Backdrop Dim */
  function applyGlassPrefs(prefs) {
    var blur = Math.max(0, Math.min(22, Number(prefs.blur) || 0));
    var dim = Math.max(0, Math.min(75, Number(prefs.dim) || 0));
    document.documentElement.style.setProperty('--glass-blur', blur + 'px');
    document.documentElement.style.setProperty('--scrim-alpha', String(dim / 100));
    $('blur-range').value = String(blur);
    $('blur-val').textContent = blur + 'px';
    $('dim-range').value = String(dim);
    $('dim-val').textContent = dim + '%';
  }

  var savedPrefs = { blur: 6, dim: 34 };
  try {
    var rawPrefs = localStorage.getItem(PREF_KEY);
    if (rawPrefs) savedPrefs = Object.assign(savedPrefs, JSON.parse(rawPrefs));
  } catch (e) {}
  applyGlassPrefs(savedPrefs);

  function saveGlassPrefs() {
    var p = { blur: Number($('blur-range').value), dim: Number($('dim-range').value) };
    applyGlassPrefs(p);
    localStorage.setItem(PREF_KEY, JSON.stringify(p));
  }
  $('blur-range').oninput = saveGlassPrefs;
  $('dim-range').oninput = saveGlassPrefs;
  $('settings-btn').onclick = function (e) {
    e.stopPropagation();
    $('settings-pop').classList.toggle('hidden');
  };
  document.addEventListener('click', function (e) {
    var pop = $('settings-pop');
    if (!pop.classList.contains('hidden') && !pop.contains(e.target) && e.target !== $('settings-btn')) {
      pop.classList.add('hidden');
    }
  });

  /* Video Play/Pause */
  var bgVideo = $('bg-video');
  var playSvg = '<svg viewBox="0 0 24 24"><polygon points="5 3 19 12 5 21 5 3"/></svg>';
  var pauseSvg = '<svg viewBox="0 0 24 24"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg>';
  function syncVideoIcon() {
    $('video-toggle-btn').innerHTML = bgVideo.paused ? playSvg : pauseSvg;
  }
  $('video-toggle-btn').onclick = function () {
    if (bgVideo.paused) bgVideo.play().catch(function () {});
    else bgVideo.pause();
    syncVideoIcon();
  };
  if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    bgVideo.pause();
    syncVideoIcon();
  }

  /* Editor helpers */
  function isEditorDirty() {
    return $('s-code').value !== savedCodeSnapshot;
  }

  function updateGutterAndStats() {
    var ed = $('s-code');
    var val = ed.value;
    var lines = val ? val.split('\n').length : 1;
    var nums = '';
    for (var i = 1; i <= lines; i++) nums += (i === 1 ? '' : '\n') + i;
    $('s-gutter').textContent = nums;

    var pos = ed.selectionStart || 0;
    var before = val.slice(0, pos).split('\n');
    var ln = before.length;
    var col = before[before.length - 1].length + 1;
    $('code-stats').textContent = 'Ln ' + ln + ', Col ' + col + ' • ' + lines + ' dòng • ' + val.length + ' ký tự • Tab thụt lề, Ctrl+S lưu';
    $('dirty-badge').classList.toggle('hidden', !isEditorDirty());

    clearTimeout(syntaxTimer);
    syntaxTimer = setTimeout(checkClientSyntax, 280);
  }

  function checkClientSyntax() {
    var badge = $('syntax-badge');
    var code = $('s-code').value;
    try {
      new Function('return (async function () {\n"use strict";\n' + code + '\n});');
      badge.textContent = 'Cú pháp OK';
      badge.className = 'badge on';
      badge.title = '';
    } catch (e) {
      badge.textContent = 'Lỗi cú pháp';
      badge.className = 'badge off';
      badge.title = e.message;
    }
  }

  function updateEnvBadge() {
    var badge = $('env-status');
    var s = $('b-env').value.trim();
    if (!s) {
      badge.textContent = 'Trống';
      badge.className = 'badge warn';
      return;
    }
    try {
      var parsed = JSON.parse(s);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Không phải object');
      badge.textContent = 'JSON OK';
      badge.className = 'badge on';
    } catch (e) {
      badge.textContent = 'JSON lỗi';
      badge.className = 'badge off';
    }
  }

  function getCurrentBot() {
    if (!stateData || !stateData.bots) return null;
    return stateData.bots.find(function (b) { return b.id === selectedBotId; }) || stateData.bots[0] || null;
  }

  function renderKpis(bot) {
    var scripts = (stateData && stateData.scripts) || [];
    var logs = (stateData && stateData.logs) || [];
    $('kpi-bot').textContent = bot ? (bot.enabled ? 'ONLINE' : 'TẮT') : '—';
    $('kpi-bot').style.color = bot && bot.enabled ? '#6ee7b7' : '#fda4af';
    $('kpi-bot-sub').textContent = 'active: ' + ((bot && bot.active_script_id) || 'none');

    $('kpi-scripts').textContent = String(scripts.length);
    $('kpi-scripts-sub').textContent = bot ? ('Bot: ' + bot.id) : '—';

    var okCount = 0, errCount = 0, sumMs = 0;
    for (var i = 0; i < logs.length; i++) {
      if (logs[i].status === 'success') okCount++;
      else if (logs[i].status === 'error') errCount++;
      sumMs += Number(logs[i].duration_ms) || 0;
    }
    $('kpi-logs').textContent = String(logs.length);
    $('kpi-logs-sub').textContent = okCount + ' OK / ' + errCount + ' Lỗi';
    $('kpi-latency').textContent = (logs.length ? Math.round(sumMs / logs.length) : 0) + ' ms';
  }

  function renderScriptList() {
    var bot = getCurrentBot();
    var activeId = (bot && bot.active_script_id) || '';
    var q = $('sc-search').value.trim().toLowerCase();
    var all = (stateData && stateData.scripts) || [];
    $('sc-count').textContent = String(all.length);

    var filtered = all.filter(function (s) {
      if (!q) return true;
      return String(s.id).toLowerCase().includes(q) || String(s.title).toLowerCase().includes(q);
    });

    $('script-list').innerHTML = filtered.map(function (s) {
      var isOn = s.id === activeId;
      var isSel = s.id === selectedScriptId;
      return '<div class="sc-item' + (isSel ? ' selected' : '') + (isOn ? ' running' : '') + '" data-sid="' + esc(s.id) + '">' +
        '<div class="row" style="justify-content:space-between;flex-wrap:nowrap">' +
        '<span class="sc-title" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(s.title) + '</span>' +
        (isOn ? '<span class="badge on">BẬT</span>' : '<span class="badge">v' + esc(s.version || 1) + '</span>') +
        '</div>' +
        '<div class="sc-meta mono">' + esc(s.id) + '</div>' +
        '</div>';
    }).join('') || '<div style="color:var(--mu);font-size:12px;padding:6px">Không tìm thấy kịch bản.</div>';

    var items = $('script-list').querySelectorAll('[data-sid]');
    items.forEach(function (el) {
      el.onclick = function () {
        var nextId = el.getAttribute('data-sid');
        if (nextId === selectedScriptId) return;
        var proceed = function () {
          selectedScriptId = nextId;
          renderScriptList();
          renderScriptEditor();
          loadKv();
        };
        if (isEditorDirty()) {
          askConfirm('Bỏ thay đổi chưa lưu?', 'Code trong trình sửa chưa được lưu. Chuyển kịch bản sẽ mất phần vừa sửa.', 'Bỏ & chuyển', 'warn')
            .then(function (yes) { if (yes) proceed(); });
        } else {
          proceed();
        }
      };
    });
  }

  function renderScriptEditor() {
    var bot = getCurrentBot();
    var activeId = (bot && bot.active_script_id) || '';
    var sc = ((stateData && stateData.scripts) || []).find(function (s) { return s.id === selectedScriptId; });
    if (!sc) {
      $('s-id').value = '';
      $('s-title').value = '';
      $('s-desc').value = '';
      $('s-code').value = '';
      savedCodeSnapshot = '';
      $('activate-sc-btn').disabled = true;
      $('del-sc-btn').disabled = true;
      $('deactivate-sc-btn').classList.add('hidden');
      updateGutterAndStats();
      return;
    }
    $('s-id').value = sc.id;
    $('s-title').value = sc.title || '';
    $('s-desc').value = sc.description || '';
    $('s-code').value = sc.code || '';
    savedCodeSnapshot = sc.code || '';
    $('activate-sc-btn').disabled = (sc.id === activeId);
    $('activate-sc-btn').textContent = (sc.id === activeId) ? 'Đang chạy' : 'Kích hoạt';
    $('del-sc-btn').disabled = false;
    $('deactivate-sc-btn').classList.toggle('hidden', sc.id !== activeId);
    updateGutterAndStats();
  }

  function renderLogs() {
    var filterStatus = $('log-filter').value;
    var q = $('log-search').value.trim().toLowerCase();
    var logs = (stateData && stateData.logs) || [];
    var rows = logs.filter(function (l) {
      if (filterStatus && l.status !== filterStatus) return false;
      if (q && !String(l.detail || '').toLowerCase().includes(q) && !String(l.script_id || '').toLowerCase().includes(q) && !String(l.script_title || '').toLowerCase().includes(q)) return false;
      return true;
    });
    $('logs-body').innerHTML = rows.map(function (l) {
      var d = new Date(l.created_at);
      var timeStr = isNaN(d.getTime()) ? '-' : d.toLocaleTimeString('vi-VN');
      var cls = l.status === 'success' ? 'on' : l.status === 'error' ? 'off' : l.status === 'ignored' ? 'warn' : 'info';
      return '<tr>' +
        '<td class="mono" style="white-space:nowrap">' + esc(timeStr) + '</td>' +
        '<td class="mono" style="word-break:break-word">' + esc(l.script_id || l.script_title || '-') + '</td>' +
        '<td><span class="badge ' + cls + '">' + esc(l.status) + '</span></td>' +
        '<td class="mono">' + esc(l.duration_ms != null ? l.duration_ms : 0) + '</td>' +
        '<td style="word-break:break-word">' + esc(l.detail) + '</td>' +
        '</tr>';
    }).join('') || '<tr><td colspan="5" style="color:var(--mu);text-align:center;padding:18px">Không có log phù hợp.</td></tr>';
  }

  function renderKvList() {
    var q = $('kv-search').value.trim().toLowerCase();
    var filtered = kvCache.filter(function (it) {
      if (!q) return true;
      return String(it.k || '').toLowerCase().includes(q);
    });
    $('kv-count').textContent = filtered.length + ' / ' + kvCache.length + ' keys';
    $('kv-list').innerHTML = filtered.map(function (it) {
      return '<div class="kv-row">' +
        '<div style="flex:1;min-width:0">' +
        '<div class="mono" style="font-weight:600;word-break:break-all">' + esc(it.k) + '</div>' +
        '<div class="kv-val mono">' + esc(JSON.stringify(it.v, null, 2)) + '</div>' +
        '</div>' +
        '<button type="button" class="err sm" data-kv-del="' + esc(it.k) + '">Xóa</button>' +
        '</div>';
    }).join('') || '<div style="color:var(--mu);padding:16px;text-align:center">Không có dữ liệu KV.</div>';

    var scopeVal = $('kv-scope').value;
    var scopeId = scopeVal === '__bank__' ? '__bank__' : selectedScriptId;
    $('kv-list').querySelectorAll('[data-kv-del]').forEach(function (btn) {
      btn.onclick = function () {
        var key = btn.getAttribute('data-kv-del');
        apiReq('/api/kv/' + encodeURIComponent(selectedBotId) + '/' + encodeURIComponent(scopeId) + '?key=' + encodeURIComponent(key), { method: 'DELETE' })
          .then(function () {
            showToast('Đã xóa key ' + key, 'ok');
            loadKv();
          })
          .catch(function (e) { showToast(e.message, 'err'); });
      };
    });
  }

  function loadKv() {
    var scopeVal = $('kv-scope').value;
    var scopeId = scopeVal === '__bank__' ? '__bank__' : selectedScriptId;
    if (!scopeId) {
      kvCache = [];
      renderKvList();
      return Promise.resolve();
    }
    return apiReq('/api/kv/' + encodeURIComponent(selectedBotId) + '/' + encodeURIComponent(scopeId))
      .then(function (res) {
        kvCache = res.items || [];
        renderKvList();
      })
      .catch(function (e) {
        showToast('Lỗi tải KV: ' + e.message, 'err');
      });
  }

  function loadLogsOnly() {
    if (!adminKey || !selectedBotId) return Promise.resolve();
    return apiReq('/api/logs?botId=' + encodeURIComponent(selectedBotId) + '&limit=100')
      .then(function (res) {
        if (!stateData) return;
        stateData.logs = res.logs || [];
        if (res.botMeta) {
          var b = getCurrentBot();
          if (b && b.id === res.botMeta.id) {
            b.enabled = res.botMeta.enabled;
            b.active_script_id = res.botMeta.active_script_id;
          }
        }
        renderKpis(getCurrentBot());
        renderLogs();
      })
      .catch(function () {});
  }

  function loadOverview(preserveEditor) {
    return apiReq('/api/overview?botId=' + encodeURIComponent(selectedBotId))
      .then(function (data) {
        stateData = data;
        selectedBotId = data.selectedBotId;
        $('login-box').classList.add('hidden');
        $('app').classList.remove('hidden');

        var bot = getCurrentBot();
        var whUrl = bot.id === 'default' ? data.webhookBaseUrl : (data.webhookBaseUrl + '/' + bot.id);
        var bankBase = data.webhookBaseUrl.replace(/\/webhook$/, '/api/money-received');
        var bankUrl = bot.id === 'default' ? bankBase : (bankBase + '/' + bot.id);

        $('storage-badge').textContent = 'DB: ' + String(data.storage || '').toUpperCase();
        var dot = $('status-dot');
        dot.className = 'status-dot' + (bot.enabled ? '' : ' off');
        var stBadge = $('bot-status-badge');
        stBadge.textContent = bot.enabled ? 'ONLINE' : 'TẮT';
        stBadge.className = 'badge ' + (bot.enabled ? 'on' : 'off');
        $('secret-warn-badge').classList.toggle('hidden', Boolean(bot.secret_token));
        $('sys-info').textContent = 'Owner UID: ' + data.ownerAdminUid + ' • Active: ' + (bot.active_script_id || 'none');
        $('wh-url-txt').textContent = whUrl;
        $('bank-url-txt').textContent = bankUrl;

        $('bot-select').innerHTML = data.bots.map(function (b) {
          return '<option value="' + esc(b.id) + '"' + (b.id === bot.id ? ' selected' : '') + '>' + esc(b.name) + ' (' + esc(b.id) + ')</option>';
        }).join('');

        $('b-id').value = bot.id;
        $('b-name').value = bot.name;
        $('b-token').value = bot.bot_token || '';
        $('b-secret').value = bot.secret_token || '';
        savedBotSecret = bot.secret_token || '';
        $('b-env').value = typeof bot.env_json === 'string' ? (bot.env_json || '{}') : JSON.stringify(bot.env_json || {}, null, 2);
        $('b-enabled').checked = Boolean(bot.enabled);
        $('del-bot-btn').disabled = (bot.id === 'default');
        updateEnvBadge();

        if (!preserveEditor || (selectedScriptId && !data.scripts.some(function (s) { return s.id === selectedScriptId; }))) {
          if (!selectedScriptId || !data.scripts.some(function (s) { return s.id === selectedScriptId; })) {
            selectedScriptId = bot.active_script_id || (data.scripts[0] && data.scripts[0].id) || '';
          }
          renderScriptEditor();
        } else {
          var activeId = bot.active_script_id || '';
          $('activate-sc-btn').disabled = !selectedScriptId || (selectedScriptId === activeId);
          $('activate-sc-btn').textContent = (selectedScriptId && selectedScriptId === activeId) ? 'Đang chạy' : 'Kích hoạt';
          $('deactivate-sc-btn').classList.toggle('hidden', !selectedScriptId || selectedScriptId !== activeId);
        }

        renderKpis(bot);
        renderScriptList();
        renderLogs();
        loadKv();
      });
  }

  /* Event Bindings */
  $('login-toggle-btn').onclick = function () {
    var el = $('admin-key-in');
    el.type = el.type === 'password' ? 'text' : 'password';
  };
  $('login-btn').onclick = function () {
    adminKey = $('admin-key-in').value.trim();
    if (!adminKey) {
      $('login-err').textContent = 'Vui lòng nhập Access Key';
      return;
    }
    $('login-err').textContent = '';
    loadOverview(false).then(function () {
      localStorage.setItem(STORE_KEY, adminKey);
      showToast('Đăng nhập thành công', 'ok');
    }).catch(function (e) {
      $('login-err').textContent = e.message;
    });
  };
  $('admin-key-in').addEventListener('keydown', function (e) {
    if (e.key === 'Enter') $('login-btn').click();
  });
  $('logout-btn').onclick = function () {
    forceLogout('');
    $('login-err').textContent = '';
  };

  $('bot-select').onchange = function (e) {
    var nextBot = e.target.value;
    var doSwitch = function () {
      selectedBotId = nextBot;
      selectedScriptId = '';
      $('sync-out').classList.add('hidden');
      loadOverview(false);
    };
    if (isEditorDirty()) {
      askConfirm('Bỏ thay đổi chưa lưu?', 'Bạn đang sửa dở code. Chuyển bot sẽ bỏ phần chưa lưu.', 'Chuyển bot', 'warn')
        .then(function (yes) {
          if (yes) doSwitch();
          else $('bot-select').value = selectedBotId;
        });
    } else {
      doSwitch();
    }
  };

  $('toggle-token-btn').onclick = function () {
    var el = $('b-token');
    el.type = el.type === 'password' ? 'text' : 'password';
  };
  $('toggle-secret-btn').onclick = function () {
    var el = $('b-secret');
    el.type = el.type === 'password' ? 'text' : 'password';
  };
  $('gen-secret-btn').onclick = function () {
    $('b-secret').value = randomHex(16);
    $('b-secret').type = 'text';
    showToast('Đã tạo secret mới — nhớ bấm Lưu cấu hình', 'warn');
  };
  $('b-env').oninput = updateEnvBadge;
  $('fmt-env-btn').onclick = function () {
    try {
      var parsed = JSON.parse($('b-env').value.trim() || '{}');
      $('b-env').value = JSON.stringify(parsed, null, 2);
      updateEnvBadge();
      showToast('Đã format Env JSON', 'ok');
    } catch (e) {
      showToast('Env JSON không hợp lệ: ' + e.message, 'err');
    }
  };

  $('copy-wh-btn').onclick = function () { copyText($('wh-url-txt').textContent, 'Webhook URL'); };
  $('copy-bank-btn').onclick = function () { copyText($('bank-url-txt').textContent, 'Bank Hook URL'); };
  $('copy-test-btn').onclick = function () { copyText($('test-out').textContent, 'kết quả test'); };

  /* Modal: New Bot */
  function closeNewBotModal() { $('modal-new-bot').classList.add('hidden'); }
  $('new-bot-btn').onclick = function () {
    $('nb-id').value = '';
    $('nb-name').value = '';
    $('nb-token').value = '';
    $('nb-secret').value = randomHex(16);
    $('nb-err').textContent = '';
    $('modal-new-bot').classList.remove('hidden');
    $('nb-id').focus();
  };
  $('nb-gen-secret').onclick = function () { $('nb-secret').value = randomHex(16); };
  $('nb-close').onclick = closeNewBotModal;
  $('nb-cancel').onclick = closeNewBotModal;
  $('modal-new-bot').onclick = function (e) { if (e.target === $('modal-new-bot')) closeNewBotModal(); };
  $('nb-create').onclick = function () {
    var id = $('nb-id').value.trim();
    if (!id) { $('nb-err').textContent = 'Nhập Bot ID'; return; }
    apiReq('/api/bots', {
      method: 'POST',
      body: JSON.stringify({
        id: id,
        name: $('nb-name').value.trim() || ('Bot ' + id),
        bot_token: $('nb-token').value.trim(),
        secret_token: $('nb-secret').value.trim(),
        enabled: true
      })
    }).then(function (r) {
      closeNewBotModal();
      selectedBotId = r.bot.id;
      selectedScriptId = '';
      showToast('Đã tạo bot ' + r.bot.id, 'ok');
      loadOverview(false);
    }).catch(function (e) { $('nb-err').textContent = e.message; });
  };

  $('save-bot-btn').onclick = function () {
    var envStr = $('b-env').value.trim() || '{}';
    try {
      var p = JSON.parse(envStr);
      if (!p || typeof p !== 'object' || Array.isArray(p)) throw new Error('Phải là JSON object');
    } catch (e) {
      showToast('Env JSON lỗi: ' + e.message, 'err');
      return;
    }
    apiReq('/api/bots', {
      method: 'POST',
      body: JSON.stringify({
        id: $('b-id').value,
        name: $('b-name').value.trim(),
        bot_token: $('b-token').value.trim(),
        secret_token: $('b-secret').value.trim(),
        env_json: envStr,
        enabled: $('b-enabled').checked
      })
    }).then(function () {
      showToast('Đã lưu cấu hình Bot', 'ok');
      loadOverview(true);
    }).catch(function (e) { showToast(e.message, 'err'); });
  };

  $('del-bot-btn').onclick = function () {
    if (selectedBotId === 'default') return;
    askConfirm('Xóa bot "' + selectedBotId + '"?', 'Toàn bộ kịch bản, KV và logs của bot này sẽ bị xóa vĩnh viễn.', 'Xóa vĩnh viễn', 'err')
      .then(function (yes) {
        if (!yes) return;
        apiReq('/api/bots/' + encodeURIComponent(selectedBotId), { method: 'DELETE' })
          .then(function () {
            selectedBotId = 'default';
            selectedScriptId = '';
            showToast('Đã xóa bot', 'ok');
            loadOverview(false);
          })
          .catch(function (e) { showToast(e.message, 'err'); });
      });
  };

  $('sync-zalo-btn').onclick = function () {
    var out = $('sync-out');
    out.classList.remove('hidden');
    out.textContent = 'Đang gọi getMe & setWebhook lên Zalo...';
    apiReq('/api/bots/' + encodeURIComponent(selectedBotId) + '/zalo-sync', { method: 'POST' })
      .then(function (r) {
        out.textContent = JSON.stringify(r, null, 2);
        showToast(r.ok ? 'Đồng bộ Zalo thành công' : 'Đồng bộ có lỗi, xem chi tiết', r.ok ? 'ok' : 'warn');
        loadLogsOnly();
      })
      .catch(function (e) {
        out.textContent = e.message;
        showToast(e.message, 'err');
      });
  };

  /* Script Actions */
  $('sc-search').oninput = renderScriptList;
  $('new-sc-btn').onclick = function () {
    var makeNew = function () {
      selectedScriptId = '';
      $('s-id').value = 'script-' + String(Date.now()).slice(-4);
      $('s-title').value = 'Kịch bản mới';
      $('s-desc').value = '';
      $('s-code').value = 'const text = (event.text || "").trim();\nif (text === "/ping") return reply("Pong!");\nreturn reply("Xin chào từ kịch bản mới!");\n';
      savedCodeSnapshot = '';
      $('activate-sc-btn').disabled = true;
      $('activate-sc-btn').textContent = 'Kích hoạt';
      $('deactivate-sc-btn').classList.add('hidden');
      $('del-sc-btn').disabled = true;
      renderScriptList();
      updateGutterAndStats();
      $('s-id').focus();
    };
    if (isEditorDirty()) {
      askConfirm('Tạo kịch bản mới?', 'Code đang mở chưa lưu. Tạo mới sẽ ghi đè nội dung trình sửa.', 'Tạo mới', 'warn')
        .then(function (yes) { if (yes) makeNew(); });
    } else {
      makeNew();
    }
  };

  $('save-sc-btn').onclick = function () {
    var id = $('s-id').value.trim();
    if (!id) { showToast('Thiếu Script ID', 'err'); return; }
    apiReq('/api/scripts', {
      method: 'POST',
      body: JSON.stringify({
        id: id,
        bot_id: selectedBotId,
        title: $('s-title').value.trim() || id,
        description: $('s-desc').value.trim(),
        code: $('s-code').value
      })
    }).then(function (r) {
      selectedScriptId = r.script.id;
      savedCodeSnapshot = r.script.code;
      updateGutterAndStats();
      if (r.warning) {
        showToast('Đã lưu v' + r.script.version + ' (cảnh báo cú pháp: ' + r.warning + ')', 'warn');
      } else {
        showToast('Đã lưu ' + r.script.id + ' (v' + r.script.version + ')', 'ok');
      }
      loadOverview(true);
    }).catch(function (e) { showToast(e.message, 'err'); });
  };

  $('activate-sc-btn').onclick = function () {
    if (!selectedScriptId) { showToast('Hãy lưu hoặc chọn 1 kịch bản trước', 'warn'); return; }
    apiReq('/api/bots/' + encodeURIComponent(selectedBotId) + '/activate', {
      method: 'POST',
      body: JSON.stringify({ scriptId: selectedScriptId })
    }).then(function () {
      showToast('Đã kích hoạt: ' + selectedScriptId, 'ok');
      loadOverview(true);
    }).catch(function (e) { showToast(e.message, 'err'); });
  };

  $('deactivate-sc-btn').onclick = function () {
    apiReq('/api/bots/' + encodeURIComponent(selectedBotId) + '/activate', {
      method: 'POST',
      body: JSON.stringify({ scriptId: '' })
    }).then(function () {
      showToast('Đã tắt kịch bản active', 'warn');
      loadOverview(true);
    }).catch(function (e) { showToast(e.message, 'err'); });
  };

  $('del-sc-btn').onclick = function () {
    if (!selectedScriptId) return;
    askConfirm('Xóa kịch bản "' + selectedScriptId + '"?', 'Kịch bản và toàn bộ KV riêng của nó sẽ bị xóa.', 'Xóa', 'err')
      .then(function (yes) {
        if (!yes) return;
        apiReq('/api/scripts/' + encodeURIComponent(selectedScriptId), { method: 'DELETE' })
          .then(function () {
            selectedScriptId = '';
            showToast('Đã xóa kịch bản', 'ok');
            loadOverview(false);
          })
          .catch(function (e) { showToast(e.message, 'err'); });
      });
  };

  /* Zen fullscreen editor */
  $('zen-btn').onclick = function () {
    var card = $('editor-card');
    var on = card.classList.toggle('zen');
    $('zen-btn').textContent = on ? 'Thu nhỏ' : 'Phóng to';
    $('s-code').focus();
  };

  /* Code Editor keyboard & gutter sync */
  var codeBox = $('s-code');
  codeBox.addEventListener('input', updateGutterAndStats);
  codeBox.addEventListener('click', updateGutterAndStats);
  codeBox.addEventListener('keyup', updateGutterAndStats);
  codeBox.addEventListener('scroll', function () {
    $('s-gutter').scrollTop = codeBox.scrollTop;
  });
  codeBox.addEventListener('keydown', function (e) {
    if (e.key === 'Tab') {
      e.preventDefault();
      var start = codeBox.selectionStart;
      var end = codeBox.selectionEnd;
      if (e.shiftKey && codeBox.value.slice(Math.max(0, start - 2), start) === '  ') {
        codeBox.value = codeBox.value.slice(0, start - 2) + codeBox.value.slice(start);
        codeBox.selectionStart = codeBox.selectionEnd = start - 2;
      } else {
        codeBox.value = codeBox.value.slice(0, start) + '  ' + codeBox.value.slice(end);
        codeBox.selectionStart = codeBox.selectionEnd = start + 2;
      }
      updateGutterAndStats();
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      $('save-sc-btn').click();
    } else if (e.key === 'Escape' && $('editor-card').classList.contains('zen')) {
      $('editor-card').classList.remove('zen');
      $('zen-btn').textContent = 'Phóng to';
    }
  });

  /* Snippets */
  var SNIPPETS = {
    reply: '\nawait reply("Nội dung phản hồi", { parse_mode: "markdown" });\n',
    vietqr: '\nconst qrUrl = "https://img.vietqr.io/image/970422-0123456789-compact2.png?amount=50000&addInfo=NAP1024";\nawait api.sendPhoto(event.chatId, qrUrl, "Quét mã VietQR để thanh toán");\n',
    file: '\nawait api.sendFile(event.chatId, "https://www.w3.org/WAI/ER/tests/xhtml/testfiles/resources/pdf/dummy.pdf", "tailieu.pdf", "Tài liệu của bạn");\n',
    kv: '\nconst count = ((await kv.get("count:" + event.senderId)) || 0) + 1;\nawait kv.set("count:" + event.senderId, count);\n',
    money: '\nif (event.eventName === "MONEY_RECEIVED") {\n  const { amount, orderCode, txId } = event.money || {};\n  await kv.set("paid:" + (orderCode || txId), { amount, txId, at: new Date().toISOString() });\n  return reply("Đã duyệt tự động đơn " + (orderCode || txId) + " (+" + amount + "đ)");\n}\n',
    gemini: '\nconst url = "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=" + encodeURIComponent(env.GEMINI_API_KEY || "");\nconst ai = await http.fetchJson(url, { method: "POST", body: { contents: [{ parts: [{ text: event.text }] }] } });\nreturn reply(ai.data?.candidates?.[0]?.content?.parts?.[0]?.text || "Không có phản hồi");\n'
  };
  document.querySelectorAll('[data-snip]').forEach(function (btn) {
    btn.onclick = function () {
      var snip = SNIPPETS[btn.getAttribute('data-snip')] || '';
      var start = codeBox.selectionStart || codeBox.value.length;
      var end = codeBox.selectionEnd || start;
      codeBox.value = codeBox.value.slice(0, start) + snip + codeBox.value.slice(end);
      codeBox.focus();
      updateGutterAndStats();
    };
  });

  /* Tabs */
  document.querySelectorAll('.tab-btn').forEach(function (btn) {
    btn.onclick = function () {
      document.querySelectorAll('.tab-btn').forEach(function (b) { b.classList.remove('active'); });
      document.querySelectorAll('.tab-pane').forEach(function (p) { p.classList.add('hidden'); });
      btn.classList.add('active');
      var target = btn.getAttribute('data-tab');
      $(target).classList.remove('hidden');
      if (target === 'tab-kv') loadKv();
      if (target === 'tab-logs') loadLogsOnly();
    };
  });

  /* Simulator */
  $('t-event').onchange = function (e) {
    var isMoney = e.target.value === 'MONEY_RECEIVED';
    $('t-amount').classList.toggle('hidden', !isMoney);
    $('t-order').classList.toggle('hidden', !isMoney);
    $('t-text').placeholder = isMoney
      ? 'Nội dung biến động số dư (VD: TK 0123xxx +50,000VND ND: NAP1024)'
      : 'Tin nhắn thử nghiệm (/help, /qr 50000 NAP1024...)';
  };
  $('test-btn').onclick = function () {
    $('test-out').textContent = 'Đang chạy VM Sandbox...';
    $('test-meta').textContent = '';
    var evName = $('t-event').value;
    var btn = $('test-btn');
    btn.disabled = true;
    apiReq('/api/bots/' + encodeURIComponent(selectedBotId) + '/test', {
      method: 'POST',
      body: JSON.stringify({
        eventName: evName,
        chatType: $('t-chattype').value,
        senderId: $('t-sender').value,
        chatId: $('t-chat').value,
        text: $('t-text').value,
        money: evName === 'MONEY_RECEIVED' ? {
          txId: 'sim-tx-' + Date.now(),
          amount: parseInt($('t-amount').value || '50000', 10),
          orderCode: $('t-order').value,
          packageName: 'com.mbmobile',
          timestamp: String(Date.now())
        } : null,
        dryRun: $('t-dry').checked,
        codeOverride: $('s-code').value,
        scriptId: $('s-id').value.trim() || 'test-script'
      })
    }).then(function (r) {
      $('test-meta').textContent = (r.ok ? 'OK' : 'ERROR') + ' • ' + (r.durationMs || 0) + ' ms • ' + (r.apiCallCount || 0) + ' API calls';
      $('test-out').textContent = JSON.stringify(r, null, 2);
      loadKv();
    }).catch(function (e) {
      $('test-out').textContent = e.message;
    }).finally(function () {
      btn.disabled = false;
    });
  };

  /* Bank Hook Tester */
  $('bk-send-btn').onclick = function () {
    var out = $('bk-out');
    out.textContent = 'Đang gửi Bank Hook...';
    var endpoint = selectedBotId === 'default' ? '/api/money-received' : ('/api/money-received/' + encodeURIComponent(selectedBotId));
    var txId = $('bk-txid').value.trim() || ('sim-tx-' + Date.now());
    var secret = $('bk-secret').value.trim() || savedBotSecret;
    fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-webhook-secret': secret
      },
      body: JSON.stringify({
        txId: txId,
        packageName: $('bk-pkg').value.trim(),
        title: $('bk-title').value.trim(),
        content: $('bk-content').value.trim(),
        timestamp: String(Date.now()),
        parsed: {
          amount: parseInt($('bk-amount').value || '0', 10),
          orderCode: $('bk-order').value.trim()
        }
      })
    }).then(function (resp) {
      return resp.text().then(function (raw) {
        var parsed = raw;
        try { parsed = JSON.stringify(JSON.parse(raw), null, 2); } catch (e) {}
        out.textContent = 'HTTP ' + resp.status + '\n' + parsed;
        showToast(resp.ok ? 'Đã bắn Bank Hook (HTTP ' + resp.status + ')' : ('Lỗi HTTP ' + resp.status), resp.ok ? 'ok' : 'err');
        loadLogsOnly();
        if ($('kv-scope').value === '__bank__') loadKv();
      });
    }).catch(function (e) {
      out.textContent = e.message;
      showToast(e.message, 'err');
    });
  };

  /* KV & Logs */
  $('kv-scope').onchange = loadKv;
  $('kv-search').oninput = renderKvList;
  $('refresh-kv-btn').onclick = loadKv;
  $('refresh-btn').onclick = loadLogsOnly;
  $('log-filter').onchange = renderLogs;
  $('log-search').oninput = renderLogs;
  $('auto-refresh-logs').onchange = function (e) {
    clearInterval(autoRefreshTimer);
    autoRefreshTimer = null;
    if (e.target.checked) {
      autoRefreshTimer = setInterval(loadLogsOnly, 5000);
      showToast('Đã bật tự làm mới logs mỗi 5s (không ghi đè editor)', 'info');
    }
  };

  /* Backup & Restore Modal */
  $('backup-btn').onclick = function () {
    apiReq('/api/backup').then(function (r) {
      var blob = new Blob([JSON.stringify(r.data, null, 2)], { type: 'application/json' });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = 'zalo-bot-backup-' + new Date().toISOString().slice(0, 10) + '.json';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
      showToast('Đã xuất file Backup JSON', 'ok');
    }).catch(function (e) { showToast(e.message, 'err'); });
  };

  function closeRestoreModal() { $('modal-restore').classList.add('hidden'); }
  function previewRestoreJson() {
    var txt = $('rs-text').value.trim();
    $('rs-err').textContent = '';
    $('rs-preview').textContent = '';
    if (!txt) return;
    try {
      var obj = JSON.parse(txt);
      var data = obj.data || obj;
      if (!Array.isArray(data.bots) || !Array.isArray(data.scripts)) throw new Error('Thiếu mảng bots hoặc scripts');
      $('rs-preview').textContent = 'Hợp lệ: ' + data.bots.length + ' bot • ' + data.scripts.length + ' script • ' + ((data.kv_store && data.kv_store.length) || 0) + ' KV • ' + ((data.execution_logs && data.execution_logs.length) || 0) + ' logs';
    } catch (e) {
      $('rs-err').textContent = 'JSON lỗi: ' + e.message;
    }
  }
  $('restore-btn').onclick = function () {
    $('rs-file').value = '';
    $('rs-text').value = '';
    $('rs-preview').textContent = '';
    $('rs-err').textContent = '';
    $('modal-restore').classList.remove('hidden');
  };
  $('rs-file').onchange = function (e) {
    var f = e.target.files && e.target.files[0];
    if (!f) return;
    var reader = new FileReader();
    reader.onload = function () {
      $('rs-text').value = String(reader.result || '');
      previewRestoreJson();
    };
    reader.readAsText(f);
  };
  $('rs-text').oninput = previewRestoreJson;
  $('rs-close').onclick = closeRestoreModal;
  $('rs-cancel').onclick = closeRestoreModal;
  $('modal-restore').onclick = function (e) { if (e.target === $('modal-restore')) closeRestoreModal(); };
  $('rs-confirm').onclick = function () {
    var txt = $('rs-text').value.trim();
    if (!txt) { $('rs-err').textContent = 'Chưa có dữ liệu JSON'; return; }
    try { JSON.parse(txt); } catch (e) { $('rs-err').textContent = 'JSON không hợp lệ: ' + e.message; return; }
    apiReq('/api/restore', { method: 'POST', body: txt })
      .then(function () {
        closeRestoreModal();
        selectedScriptId = '';
        showToast('Restore dữ liệu thành công', 'ok');
        loadOverview(false);
      })
      .catch(function (e) { $('rs-err').textContent = e.message; });
  };

  /* Init */
  if (adminKey) loadOverview(false).catch(function () {});
})();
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
