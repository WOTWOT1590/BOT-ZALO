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
} catch {
  sharp = null;
}

// ============================================================================
// 1. CẤU HÌNH MÔI TRƯỜNG & HẰNG SỐ
// ============================================================================
const PORT = parseInt(process.env.PORT || '3000', 10);
const ADMIN_PASS = process.env.ADMIN_PASS || process.env.ADMIN_KEY || 'NMT-BOT-ZALO-11';
const OWNER_ADMIN_UID = process.env.OWNER_ADMIN_UID || 'fddd835f9800715e2811';
const DATABASE_URL = process.env.DATABASE_URL || '';
const BASE_URL = (process.env.BASE_URL || '').replace(/\/+$/, '');
const VM_TIMEOUT_MS = parseInt(process.env.VM_TIMEOUT_MS || '5000', 10);
const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), 'data');
const DATA_FILE = process.env.DATA_FILE || path.join(DATA_DIR, 'bot_manager.json');
const MAX_LOGS_PER_BOT = 200;
const DEDUP_MAX_SIZE = 500;
const DEDUP_TTL_MS = 10 * 60 * 1000;
const TX_CACHE_MAX_SIZE = 1000;

function sha256(str) {
  return crypto.createHash('sha256').update(String(str || ''), 'utf8').digest();
}

function safeEqual(a, b) {
  return crypto.timingSafeEqual(sha256(a), sha256(b));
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
        db.scripts[idx] = {
          ...cur,
          bot_id: input.bot_id || cur.bot_id,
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
      // Tự động xử lý nếu DB Render còn bảng bots kiểu cũ (id INTEGER) từ phiên bản trước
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
      const { rows } = await pool.query('SELECT * FROM bots ORDER BY (id = \'default\') DESC, updated_at DESC');
      return rows;
    },
    async getBot(botId) {
      const { rows } = await pool.query('SELECT * FROM bots WHERE id = $1', [botId]);
      return rows[0] || null;
    },
    async upsertBot(input) {
      const existing = await this.getBot(input.id);
      const normalizeEnv = (val, fallback = '{}') => {
        if (val === undefined || val === null) return fallback;
        if (typeof val === 'object') return JSON.stringify(val, null, 2);
        const s = String(val).trim();
        if (!s || s === '[object Object]') return fallback;
        JSON.parse(s); // validate JSON
        return s;
      };
      if (existing) {
        const existingEnv = typeof existing.env_json === 'object' ? JSON.stringify(existing.env_json, null, 2) : (existing.env_json || '{}');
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
            normalizeEnv(input.env_json, existingEnv),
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
          normalizeEnv(input.env_json, '{}'),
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
        `UPDATE bots SET active_script_id = '', updated_at = NOW() WHERE id = $1 AND active_script_id = $2`,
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
        `UPDATE bots SET active_script_id = $2, updated_at = NOW() WHERE id = $1 RETURNING *`,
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
      // Cắt tỉa giữ tối đa 200 log gần nhất mỗi bot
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
            [b.id, b.name, b.bot_token || '', b.secret_token || '', b.active_script_id || '', b.enabled !== false, b.env_json || '{}', b.updated_at || null]
          );
        }
        for (const s of payload.scripts) {
          await client.query(
            `INSERT INTO scripts (id, bot_id, title, description, code, version, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7::timestamptz, NOW()))`,
            [s.id, s.bot_id, s.title, s.description || '', s.code || '', s.version || 1, s.updated_at || null]
          );
        }
        for (const kv of payload.kv_store || []) {
          await client.query(
            `INSERT INTO kv_store (bot_id, script_id, k, v, updated_at)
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
  const dl = await fetch(fileUrl, {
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
  // Dọn các mục hết hạn trước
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

// Cache tầng 1 trên RAM cho Bank Money Received Hook (tối đa 1000 txId)
const processedTxCache = new Map();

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
    consoleLogs.push(`[${lvl}] ` + args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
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
    const execPromise = compiled.runInContext(context, { timeout: VM_TIMEOUT_MS });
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
  app.use(express.json({ limit: '2mb' }));
  app.use(express.urlencoded({ extended: true, limit: '2mb' }));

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
    const provided = req.get('x-admin-key') || '';
    if (!provided || !safeEqual(provided, ADMIN_PASS)) {
      return res.status(401).json({ ok: false, error: 'Unauthorized: invalid x-admin-key' });
    }
    return next();
  }

  app.get('/health', (_req, res) => {
    res.json({ ok: true, storage: storage.mode });
  });

  // --- GIAI ĐOẠN 2 & 3: INGRESS WEBHOOK ---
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

        // Lệnh điều khiển hệ thống từ OWNER_ADMIN_UID
        if (event.senderId === OWNER_ADMIN_UID) {
          const trimmed = event.text.trim();
          if (trimmed === '/scripts') {
            const scripts = await storage.listScripts(bot.id);
            const lines = scripts.map(
              (s) => `• ${s.id} (${s.title})${s.id === bot.active_script_id ? ' [ĐANG BẬT]' : ''}`
            );
            await callZaloApi(bot.bot_token, 'sendMessage', {
              chat_id: event.chatId,
              text: `📜 Kịch bản của bot "${bot.id}":\n${lines.join('\n') || '(trống)'}`,
            });
            await storage.addLog({ bot_id: bot.id, status: 'info', detail: 'OWNER_ADMIN /scripts' });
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
        const apiErrs = result.actions
          .filter((a) => a.res && !a.res.ok)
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

  // --- GIAI ĐOẠN 3.C: EXTERNAL BANK INGESTION API ---
  async function handleMoneyReceived(req, res, botId) {
    const startedAt = Date.now();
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
      if (!txId || txId.length > 128 || !Number.isInteger(amount) || amount <= 0) {
        return res.status(400).json({ ok: false, error: 'Invalid payload or amount <= 0' });
      }

      const orderCode = String(body.parsed?.orderCode || '').trim();
      const packageName = String(body.packageName || '').trim();
      const title = String(body.title || '').trim();
      const content = String(body.content || '').trim();
      const timestamp = String(body.timestamp || Date.now());

      // Chống trùng 2 tầng: Tầng 1 (RAM) -> Tầng 2 (DB/JSON kv_store)
      const txKey = `${bot.id}:${txId}`;
      if (processedTxCache.has(txKey)) {
        return res.status(200).json({ ok: true, txId, duplicate: true });
      }
      const existingTx = await storage.kvGet(bot.id, '__bank__', `tx:${txId}`);
      if (existingTx) {
        rememberTxInRam(txKey);
        return res.status(200).json({ ok: true, txId, duplicate: true });
      }

      let parsedEnv = {};
      try {
        parsedEnv = typeof bot.env_json === 'string'
          ? (bot.env_json ? JSON.parse(bot.env_json) : {})
          : (bot.env_json || {});
      } catch {
        parsedEnv = {};
      }
      const recipientUid = String(parsedEnv.ALERT_ADMIN_UID || OWNER_ADMIN_UID);

      const timeStr = Number.isFinite(Number(timestamp))
        ? new Date(Number(timestamp)).toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' })
        : timestamp;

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

      // Đánh dấu đã xử lý vào cả DB/JSON lẫn RAM
      await storage.kvSet(bot.id, '__bank__', `tx:${txId}`, {
        txId,
        amount,
        orderCode,
        packageName,
        timestamp,
        processedAt: new Date().toISOString(),
      });
      rememberTxInRam(txKey);

      // Kích hoạt VM Sandbox nếu bot đang bật kịch bản
      let scriptExecuted = false;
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
          await executeScriptInVm({ storage, bot, script, event: vmEvent, dryRun: false });
          scriptExecuted = true;
        }
      }

      await storage.addLog({
        bot_id: bot.id,
        script_id: bot.active_script_id || '',
        script_title: 'Bank Money Received Hook',
        status: 'success',
        duration_ms: Date.now() - startedAt,
        detail: `txId=${txId} | +${amount} VNĐ | order=${orderCode || '-'} | scriptExecuted=${scriptExecuted}`,
      });

      return res.status(200).json({
        ok: true,
        txId,
        duplicate: false,
        zaloSent: true,
        scriptExecuted,
      });
    } catch (err) {
      return next(err);
    }
  }

  app.post('/api/money-received', (req, res, next) => handleMoneyReceived(req, res, 'default').catch(next));
  app.post('/api/money-received/:botId', (req, res, next) => handleMoneyReceived(req, res, req.params.botId).catch(next));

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
      const bot = await storage.upsertBot({
        id: cleanId,
        name: name || cleanId,
        bot_token,
        secret_token,
        active_script_id,
        enabled,
        env_json,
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
      const { id, bot_id = 'default', title, description, code } = req.body || {};
      const cleanId = String(id || '')
        .toLowerCase()
        .replace(/[^a-z0-9-_]+/g, '-')
        .replace(/^-+|-+$/g, '');
      if (!cleanId) return res.status(400).json({ ok: false, error: 'Thiếu script id hợp lệ' });
      const script = await storage.saveScript({ id: cleanId, bot_id, title, description, code });
      res.json({ ok: true, script });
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

  app.post('/api/bots/:botId/activate', requireAdminKey, async (req, res, next) => {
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
        eventName = 'message.text.received',
        money = null,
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
              packageName: 'com.vc.mb',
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

  app.post('/api/restore', requireAdminKey, async (req, res, next) => {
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
<title>Zalo Multi-Bot & Script Control Panel</title>
<style>
  :root{--bg:#090e1a;--card:#111827;--card2:#0b1220;--bd:#263248;--tx:#f1f5f9;--mu:#94a3b8;--pri:#3b82f6;--pri-h:#2563eb;--ok:#10b981;--warn:#f59e0b;--err:#ef4444;--r:10px}
  *{box-sizing:border-box}
  body{margin:0;background:var(--bg);color:var(--tx);font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;padding:16px;font-size:13px;line-height:1.45}
  .wrap{max-width:1400px;margin:0 auto}
  .bar{display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px;margin-bottom:14px;padding:14px 18px;background:var(--card);border:1px solid var(--bd);border-radius:var(--r)}
  .grid{display:grid;grid-template-columns:360px 1fr;gap:16px;align-items:start}
  @media(max-width:1024px){.grid{grid-template-columns:1fr}}
  .card{background:var(--card);border:1px solid var(--bd);border-radius:var(--r);padding:15px;margin-bottom:14px}
  h3{margin:0 0 10px;font-size:14.5px;display:flex;justify-content:space-between;align-items:center;gap:8px}
  label.lbl{display:block;font-size:11.5px;color:var(--mu);margin:8px 0 3px;font-weight:600;text-transform:uppercase;letter-spacing:.03em}
  input,select,textarea,button{padding:8px 10px;border-radius:7px;border:1px solid var(--bd);background:var(--card2);color:var(--tx);font-size:13px;font-family:inherit}
  input,select,textarea{width:100%}
  input:focus,select:focus,textarea:focus{outline:none;border-color:var(--pri)}
  textarea.code{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;min-height:420px;line-height:1.5;tab-size:2;font-size:12.5px;resize:vertical}
  button{background:var(--pri);border:none;font-weight:600;cursor:pointer;width:auto;display:inline-flex;align-items:center;gap:5px;transition:filter .15s}
  button:hover{filter:brightness(1.12)}
  button.ok{background:var(--ok);color:#042f2e}
  button.warn{background:var(--warn);color:#111}
  button.err{background:var(--err);color:#fff}
  button.sec{background:#1e293b;border:1px solid var(--bd);color:var(--tx)}
  button.sm{padding:4px 9px;font-size:11.5px}
  .row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
  .item{padding:9px 11px;border:1px solid var(--bd);border-radius:8px;margin-bottom:8px;cursor:pointer;background:var(--card2);transition:border-color .15s}
  .item:hover{border-color:#475569}
  .item.active{border-color:var(--ok);background:rgba(16,185,129,.1)}
  .badge{font-size:11px;padding:2px 8px;border-radius:999px;background:#1e293b;color:#cbd5e1;font-weight:600}
  .badge.on{background:#065f46;color:#6ee7b7}
  .badge.off{background:#7f1d1d;color:#fca5a5}
  .badge.warn{background:#78350f;color:#fcd34d}
  .mono{font-family:ui-monospace,Consolas,monospace;font-size:12px}
  .endpoint-box{display:flex;align-items:center;gap:6px;background:var(--card2);border:1px solid var(--bd);padding:6px 9px;border-radius:7px;margin-top:4px}
  .endpoint-box code{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11.5px;color:#93c5fd}
  .tabs{display:flex;gap:6px;border-bottom:1px solid var(--bd);padding-bottom:10px;margin-bottom:12px;flex-wrap:wrap}
  .tab-btn{background:var(--card2);border:1px solid var(--bd);color:var(--mu);padding:6px 12px;border-radius:7px;font-size:12.5px}
  .tab-btn.active{background:var(--pri);border-color:var(--pri);color:#fff}
  .snippet-bar{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px}
  .editor-meta{display:flex;justify-content:space-between;align-items:center;font-size:11.5px;color:var(--mu);margin-top:6px;flex-wrap:wrap;gap:8px}
  table{width:100%;border-collapse:collapse;font-size:12px}
  th,td{padding:7px 8px;border-bottom:1px solid #1e293b;text-align:left;vertical-align:top}
  th{color:var(--mu);font-size:11px;text-transform:uppercase}
  pre{background:#020617;border:1px solid #1e293b;padding:10px;border-radius:8px;overflow:auto;max-height:260px;font-size:12px;margin:8px 0 0;white-space:pre-wrap;word-break:break-word}
  .hidden{display:none!important}
  #toast{position:fixed;bottom:20px;right:20px;z-index:999;padding:10px 16px;border-radius:8px;font-weight:600;box-shadow:0 8px 24px rgba(0,0,0,.45);display:none}
</style>
</head>
<body>
<div id="toast"></div>

<div id="login-box" class="wrap" style="max-width:400px;margin-top:90px">
  <div class="card">
    <h3>🔐 Đăng nhập Bảng Điều Khiển Bot</h3>
    <p style="color:var(--mu);margin:0 0 12px">Multi-Bot &amp; Multi-Script Event-Driven Runner</p>
    <label class="lbl">Access Key (ADMIN_PASS)</label>
    <input id="admin-key-in" type="password" placeholder="Nhập khóa quản trị (VD: NMT-BOT-ZALO-11)" autofocus />
    <div id="login-err" style="color:#f87171;font-size:12px;margin-top:6px"></div>
    <button id="login-btn" style="width:100%;margin-top:12px;justify-content:center">Mở Bảng Điều Khiển</button>
  </div>
</div>

<div id="app" class="wrap hidden">
  <div class="bar">
    <div>
      <div class="row">
        <b style="font-size:18px">⚡ Multi-Bot &amp; Multi-Script Control Panel</b>
        <span id="storage-badge" class="badge">STORAGE</span>
        <span id="bot-status-badge" class="badge">STATUS</span>
      </div>
      <div id="sys-info" class="mono" style="color:var(--mu);margin-top:4px"></div>
    </div>
    <div class="row">
      <select id="bot-select" style="width:220px"></select>
      <button id="new-bot-btn" class="sec">+ Bot mới</button>
      <button id="backup-btn" class="sec">⬇ Backup</button>
      <button id="restore-btn" class="sec">⬆ Restore</button>
      <button id="logout-btn" class="err">Thoát</button>
    </div>
  </div>

  <div class="grid">
    <!-- CỘT TRÁI: CẤU HÌNH BOT & DANH SÁCH KỊCH BẢN -->
    <div>
      <div class="card">
        <h3>
          <span>🤖 Cấu hình Bot</span>
          <button id="del-bot-btn" class="err sm">Xóa Bot</button>
        </h3>
        <label class="lbl">Bot ID</label>
        <input id="b-id" />
        <label class="lbl">Tên Bot</label>
        <input id="b-name" />

        <label class="lbl">Bot Token (Zalo Bot Creator)</label>
        <div class="row">
          <input id="b-token" type="password" placeholder="123456:abc-xyz..." style="flex:1" />
          <button id="toggle-token-btn" type="button" class="sec sm">👁</button>
        </div>

        <label class="lbl">Secret Token (X-Bot-Api-Secret-Token / x-webhook-secret)</label>
        <div class="row">
          <input id="b-secret" style="flex:1" />
          <button id="gen-secret-btn" type="button" class="sec sm">🎲 Tạo</button>
        </div>

        <label class="lbl">Env JSON (BANK_BIN, ACCOUNT_NO, GEMINI_API_KEY, ALERT_ADMIN_UID...)</label>
        <textarea id="b-env" class="mono" style="min-height:92px"></textarea>

        <label class="row" style="margin-top:10px;cursor:pointer">
          <input id="b-enabled" type="checkbox" style="width:auto" />
          <span><b>Kích hoạt Bot</b> (cho phép nhận Webhook &amp; Bank Hook)</span>
        </label>

        <div class="row" style="margin-top:12px">
          <button id="save-bot-btn" style="flex:1;justify-content:center">💾 Lưu Bot</button>
          <button id="sync-zalo-btn" class="ok" style="flex:1;justify-content:center">🔗 Đồng bộ Zalo</button>
        </div>

        <label class="lbl" style="margin-top:12px">Webhook Endpoint</label>
        <div class="endpoint-box">
          <code id="wh-url-txt"></code>
          <button id="copy-wh-btn" type="button" class="sec sm">Copy</button>
        </div>
        <label class="lbl">Bank Money Hook Endpoint</label>
        <div class="endpoint-box">
          <code id="bank-url-txt"></code>
          <button id="copy-bank-btn" type="button" class="sec sm">Copy</button>
        </div>
        <pre id="sync-out" class="hidden"></pre>
      </div>

      <div class="card">
        <h3>
          <span>📜 Kịch bản của Bot (<span id="sc-count">0</span>)</span>
          <button id="new-sc-btn" class="ok sm">+ Kịch bản</button>
        </h3>
        <div id="script-list"></div>
      </div>
    </div>

    <!-- CỘT PHẢI: TRÌNH SỬA CODE & BẢNG KIỂM TRA ĐA TAB -->
    <div>
      <div class="card">
        <h3>
          <span>✍️ Trình sửa Code Kịch bản <span id="dirty-badge" class="badge warn hidden">Chưa lưu</span></span>
          <span class="row">
            <button id="activate-sc-btn" class="ok sm">▶ Kích hoạt kịch bản</button>
            <button id="del-sc-btn" class="err sm">🗑 Xóa</button>
          </span>
        </h3>
        <div class="row" style="margin-bottom:8px">
          <div style="flex:1;min-width:140px">
            <label class="lbl" style="margin-top:0">Script ID</label>
            <input id="s-id" placeholder="script-id" />
          </div>
          <div style="flex:1.4;min-width:180px">
            <label class="lbl" style="margin-top:0">Tên Kịch bản</label>
            <input id="s-title" placeholder="Tên kịch bản" />
          </div>
          <div style="flex:2;min-width:200px">
            <label class="lbl" style="margin-top:0">Mô tả</label>
            <input id="s-desc" placeholder="Mô tả ngắn gọn" />
          </div>
        </div>

        <label class="lbl">Chèn nhanh mẫu SDK</label>
        <div class="snippet-bar">
          <button type="button" class="sec sm" data-snip="reply">+ reply()</button>
          <button type="button" class="sec sm" data-snip="vietqr">+ VietQR PNG</button>
          <button type="button" class="sec sm" data-snip="file">+ sendFile()</button>
          <button type="button" class="sec sm" data-snip="kv">+ kv.get/set</button>
          <button type="button" class="sec sm" data-snip="money">+ MONEY_RECEIVED</button>
          <button type="button" class="sec sm" data-snip="gemini">+ Gemini AI</button>
        </div>

        <textarea id="s-code" class="code" spellcheck="false"></textarea>

        <div class="editor-meta">
          <span id="code-stats" class="mono">0 dòng | 0 ký tự | Phím tắt: Tab (thụt lề), Ctrl+S (lưu)</span>
          <button id="save-sc-btn">💾 Lưu Code Kịch Bản (Ctrl+S)</button>
        </div>
      </div>

      <div class="card">
        <div class="tabs">
          <button type="button" class="tab-btn active" data-tab="tab-sim">🧪 Test Simulator (VM)</button>
          <button type="button" class="tab-btn" data-tab="tab-bank">🏦 Test Bank Hook</button>
          <button type="button" class="tab-btn" data-tab="tab-kv">🗄️ KV Store</button>
          <button type="button" class="tab-btn" data-tab="tab-logs">📡 Execution Logs</button>
          <button type="button" class="tab-btn" data-tab="tab-sdk">📚 SDK Docs</button>
        </div>

        <!-- TAB 1: TEST SIMULATOR -->
        <div id="tab-sim" class="tab-pane">
          <div class="row" style="margin-bottom:8px">
            <select id="t-event" style="width:185px">
              <option value="message.text.received">message.text.received</option>
              <option value="MONEY_RECEIVED">MONEY_RECEIVED (Bank)</option>
            </select>
            <select id="t-chattype" style="width:110px">
              <option value="PRIVATE">PRIVATE</option>
              <option value="GROUP">GROUP</option>
            </select>
            <input id="t-sender" value="test-user-01" placeholder="Sender ID" style="flex:1;min-width:130px" />
            <input id="t-chat" value="test-chat-01" placeholder="Chat ID" style="flex:1;min-width:130px" />
          </div>
          <div class="row">
            <input id="t-text" value="/help" placeholder="Tin nhắn (/help, /qr 50000 NAP1024, /taokey...)" style="flex:2;min-width:220px" />
            <input id="t-amount" type="number" value="50000" placeholder="Số tiền (nếu MONEY_RECEIVED)" class="hidden" style="width:130px" />
            <input id="t-order" value="NAP1024" placeholder="Mã đơn" class="hidden" style="width:120px" />
            <label class="row" style="font-size:12px;cursor:pointer"><input id="t-dry" type="checkbox" checked style="width:auto" /> Dry-Run (không gửi thật)</label>
            <button id="test-btn" class="ok">▶ Chạy Test</button>
          </div>
          <pre id="test-out">Nhấn "Chạy Test" để thực thi kịch bản trong VM Sandbox.</pre>
        </div>

        <!-- TAB 2: TEST BANK HOOK -->
        <div id="tab-bank" class="tab-pane hidden">
          <div class="row">
            <input id="bk-txid" placeholder="txId (để trống = tự sinh ngẫu nhiên)" style="flex:1.5;min-width:200px" />
            <input id="bk-amount" type="number" value="50000" placeholder="Số tiền (VNĐ)" style="width:130px" />
            <input id="bk-order" value="NAP1024" placeholder="Mã đơn (orderCode)" style="width:140px" />
            <button id="bk-send-btn" class="warn">⚡ Bắn POST /api/money-received</button>
          </div>
          <div class="row" style="margin-top:8px">
            <input id="bk-pkg" value="com.vc.mb" placeholder="packageName" style="flex:1" />
            <input id="bk-title" value="Agribank" placeholder="Ngân hàng" style="flex:1" />
            <input id="bk-content" value="TK 3100xxxx123 +50,000VND. ND: NAP1024" placeholder="Nội dung gốc" style="flex:2" />
          </div>
          <pre id="bk-out">Kiểm tra luồng chống trùng 2 tầng, gửi thông báo Zalo Admin và chạy kịch bản MONEY_RECEIVED.</pre>
        </div>

        <!-- TAB 3: KV STORE -->
        <div id="tab-kv" class="tab-pane hidden">
          <div class="row" style="margin-bottom:8px;justify-content:space-between">
            <div class="row">
              <select id="kv-scope" style="width:240px">
                <option value="script">Scope: Kịch bản đang chọn</option>
                <option value="__bank__">Scope: __bank__ (Giao dịch Bank)</option>
              </select>
              <button id="refresh-kv-btn" class="sec sm">↻ Tải lại KV</button>
            </div>
            <span id="kv-count" class="badge">0 keys</span>
          </div>
          <div id="kv-list" style="max-height:260px;overflow:auto"></div>
        </div>

        <!-- TAB 4: EXECUTION LOGS -->
        <div id="tab-logs" class="tab-pane hidden">
          <div class="row" style="margin-bottom:8px;justify-content:space-between">
            <div class="row">
              <select id="log-filter" style="width:140px">
                <option value="">Tất cả trạng thái</option>
                <option value="success">success</option>
                <option value="error">error</option>
                <option value="ignored">ignored</option>
                <option value="info">info</option>
              </select>
              <input id="log-search" placeholder="Tìm theo chi tiết hoặc script..." style="width:220px" />
            </div>
            <div class="row">
              <label class="row" style="font-size:12px;cursor:pointer"><input id="auto-refresh-logs" type="checkbox" style="width:auto" /> Tự làm mới (5s)</label>
              <button id="refresh-btn" class="sec sm">↻ Làm mới</button>
            </div>
          </div>
          <div style="overflow:auto;max-height:300px">
            <table>
              <thead><tr><th>Thời gian</th><th>Kịch bản</th><th>Trạng thái</th><th>ms</th><th>Chi tiết</th></tr></thead>
              <tbody id="logs-body"></tbody>
            </table>
          </div>
        </div>

        <!-- TAB 5: SDK DOCS -->
        <div id="tab-sdk" class="tab-pane hidden">
          <pre style="max-height:320px">SDK có sẵn bên trong VM Sandbox (không dùng require/process/fs):
• event: { text, chatId, senderId, senderName, chatType, messageId, eventName, money?, raw }
• reply(text, { parse_mode?: 'markdown' | 'html' })  // Chống gửi trùng 2 lần trong 1 lượt chạy
• api.sendMessage(chatId, text, opts?)                // Tự cắt mỗi tin tối đa 2000 ký tự
• api.sendPhoto(chatId, photoUrl, caption?, opts?)    // Tự chuyển SVG (VietQR) -> PNG thật + multipart
• api.sendFile(chatId, fileUrl, fileName?, caption?)  // Gửi PDF/DOCX/ZIP...
• api.sendVoice(chatId, voiceUrl)                     // Gửi file .aac
• api.sendSticker(chatId, stickerId)                  // Sticker ID từ stickers.zaloapp.com
• api.sendChatAction(chatId, 'typing')
• api.call(methodName, jsonBody)                      // Gọi mọi endpoint bot-api.zaloplatforms.com
• await kv.get(k) / await kv.set(k, v) / await kv.del(k)  // Lưu tách biệt theo (bot_id, script_id)
• await http.fetchJson(url, opts) / await http.fetchText(url, opts) / await fetch(url, opts)
• env                                                 // Parse từ Env JSON của Bot
• Lệnh Owner Admin (UID gốc): /scripts và /switch &lt;script_id&gt;</pre>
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
let savedCodeSnapshot = '';
let autoRefreshTimer = null;

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

function showToast(msg, type = 'ok') {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.style.background = type === 'err' ? '#991b1b' : type === 'warn' ? '#92400e' : '#065f46';
  el.style.color = '#fff';
  el.style.display = 'block';
  clearTimeout(el._t);
  el._t = setTimeout(() => { el.style.display = 'none'; }, 2800);
}

async function apiReq(url, opts = {}) {
  const res = await fetch(url, {
    ...opts,
    headers: { 'Content-Type': 'application/json', 'x-admin-key': adminKey, ...(opts.headers || {}) }
  });
  const data = await res.json();
  if (res.status === 401 && url.startsWith('/api/overview')) {
    localStorage.removeItem(storeKey);
    document.getElementById('app').classList.add('hidden');
    document.getElementById('login-box').classList.remove('hidden');
    throw new Error('Sai Access Key');
  }
  if (!res.ok && data && data.error) throw new Error(data.error);
  return data;
}

function updateCodeStats() {
  const code = document.getElementById('s-code').value;
  const lines = code ? code.split('\\n').length : 0;
  document.getElementById('code-stats').textContent = lines + ' dòng | ' + code.length + ' ký tự | Tab: thụt lề, Ctrl+S: lưu';
  document.getElementById('dirty-badge').classList.toggle('hidden', code === savedCodeSnapshot);
}

async function loadOverview() {
  const data = await apiReq('/api/overview?botId=' + encodeURIComponent(selectedBotId));
  stateData = data;
  selectedBotId = data.selectedBotId;
  document.getElementById('login-box').classList.add('hidden');
  document.getElementById('app').classList.remove('hidden');

  const bot = data.bots.find(b => b.id === selectedBotId) || data.bots[0];
  const whUrl = bot.id === 'default' ? data.webhookBaseUrl : data.webhookBaseUrl + '/' + bot.id;
  const bankBase = data.webhookBaseUrl.replace(/\\/webhook$/, '/api/money-received');
  const bankUrl = bot.id === 'default' ? bankBase : bankBase + '/' + bot.id;

  document.getElementById('storage-badge').textContent = 'DB: ' + data.storage.toUpperCase();
  const stBadge = document.getElementById('bot-status-badge');
  stBadge.textContent = bot.enabled ? 'BOT ĐANG BẬT' : 'BOT ĐANG TẮT';
  stBadge.className = 'badge ' + (bot.enabled ? 'on' : 'off');
  document.getElementById('sys-info').textContent = 'Owner Admin UID: ' + data.ownerAdminUid + ' | Active Script: ' + (bot.active_script_id || '(chưa bật)');
  document.getElementById('wh-url-txt').textContent = whUrl;
  document.getElementById('bank-url-txt').textContent = bankUrl;

  const sel = document.getElementById('bot-select');
  sel.innerHTML = data.bots.map(b => '<option value="' + esc(b.id) + '"' + (b.id === bot.id ? ' selected' : '') + '>' + esc(b.name) + ' (' + esc(b.id) + ')</option>').join('');

  document.getElementById('b-id').value = bot.id;
  document.getElementById('b-name').value = bot.name;
  document.getElementById('b-token').value = bot.bot_token || '';
  document.getElementById('b-secret').value = bot.secret_token || '';
  document.getElementById('b-env').value = typeof bot.env_json === 'string' ? (bot.env_json || '{}') : JSON.stringify(bot.env_json || {}, null, 2);
  document.getElementById('b-enabled').checked = Boolean(bot.enabled);

  if (!selectedScriptId || !data.scripts.some(s => s.id === selectedScriptId)) {
    selectedScriptId = bot.active_script_id || data.scripts[0]?.id || '';
  }

  document.getElementById('sc-count').textContent = String(data.scripts.length);
  document.getElementById('script-list').innerHTML = data.scripts.map(s => {
    const isOn = s.id === bot.active_script_id;
    const isSel = s.id === selectedScriptId;
    return '<div class="item' + (isSel ? ' active' : '') + '" data-sid="' + esc(s.id) + '">' +
      '<div class="row" style="justify-content:space-between"><b>' + esc(s.title) + '</b>' +
      (isOn ? '<span class="badge on">ĐANG BẬT</span>' : '<span class="badge">v' + s.version + '</span>') + '</div>' +
      '<div class="mono" style="font-size:11px;color:var(--mu);margin-top:2px">' + esc(s.id) + '</div></div>';
  }).join('') || '<div style="color:var(--mu)">Chưa có kịch bản nào.</div>';

  document.querySelectorAll('[data-sid]').forEach(el => {
    el.onclick = () => { selectedScriptId = el.getAttribute('data-sid'); renderScriptEditor(); loadKv(); loadOverview(); };
  });

  renderScriptEditor();
  renderLogs();
  loadKv();
}

function renderScriptEditor() {
  const sc = (stateData?.scripts || []).find(s => s.id === selectedScriptId);
  if (!sc) return;
  document.getElementById('s-id').value = sc.id;
  document.getElementById('s-title').value = sc.title;
  document.getElementById('s-desc').value = sc.description || '';
  document.getElementById('s-code').value = sc.code || '';
  savedCodeSnapshot = sc.code || '';
  updateCodeStats();
}

function renderLogs() {
  const filterStatus = document.getElementById('log-filter').value;
  const q = document.getElementById('log-search').value.toLowerCase().trim();
  const rows = (stateData?.logs || []).filter(l => {
    if (filterStatus && l.status !== filterStatus) return false;
    if (q && !String(l.detail || '').toLowerCase().includes(q) && !String(l.script_id || '').toLowerCase().includes(q)) return false;
    return true;
  });
  document.getElementById('logs-body').innerHTML = rows.map(l => {
    const cls = l.status === 'success' ? 'on' : l.status === 'error' ? 'off' : l.status === 'ignored' ? 'warn' : '';
    return '<tr><td class="mono">' + esc(new Date(l.created_at).toLocaleTimeString('vi-VN')) + '</td>' +
      '<td class="mono">' + esc(l.script_id || l.script_title || '-') + '</td>' +
      '<td><span class="badge ' + cls + '">' + esc(l.status) + '</span></td>' +
      '<td class="mono">' + l.duration_ms + '</td>' +
      '<td style="word-break:break-word">' + esc(l.detail) + '</td></tr>';
  }).join('') || '<tr><td colspan="5" style="color:var(--mu)">Không có log phù hợp.</td></tr>';
}

async function loadKv() {
  const scopeVal = document.getElementById('kv-scope').value;
  const scopeId = scopeVal === '__bank__' ? '__bank__' : selectedScriptId;
  if (!scopeId) {
    document.getElementById('kv-list').innerHTML = '<div style="color:var(--mu)">Chưa chọn kịch bản.</div>';
    document.getElementById('kv-count').textContent = '0 keys';
    return;
  }
  const res = await apiReq('/api/kv/' + encodeURIComponent(selectedBotId) + '/' + encodeURIComponent(scopeId));
  document.getElementById('kv-count').textContent = res.items.length + ' keys';
  document.getElementById('kv-list').innerHTML = res.items.map(it =>
    '<div class="row" style="justify-content:space-between;border-bottom:1px solid #1e293b;padding:6px 0">' +
    '<div style="flex:1;word-break:break-all"><b class="mono">' + esc(it.k) + '</b>: <span class="mono" style="color:#93c5fd">' + esc(JSON.stringify(it.v)) + '</span></div>' +
    '<button class="err sm" data-kv-del="' + encodeURIComponent(it.k) + '">Xóa</button></div>'
  ).join('') || '<div style="color:var(--mu)">(trống)</div>';
  document.querySelectorAll('[data-kv-del]').forEach(b => {
    b.onclick = async () => {
      await apiReq('/api/kv/' + encodeURIComponent(selectedBotId) + '/' + encodeURIComponent(scopeId) + '/' + b.getAttribute('data-kv-del'), { method: 'DELETE' });
      showToast('Đã xóa key');
      loadKv();
    };
  });
}

// Tabs
document.querySelectorAll('.tab-btn').forEach(btn => {
  btn.onclick = () => {
    document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
    document.querySelectorAll('.tab-pane').forEach(p => p.classList.add('hidden'));
    btn.classList.add('active');
    document.getElementById(btn.getAttribute('data-tab')).classList.remove('hidden');
  };
});

// Snippets
const SNIPPETS = {
  reply: '\\nawait reply("Nội dung phản hồi", { parse_mode: "markdown" });\\n',
  vietqr: '\\nconst qrUrl = "https://img.vietqr.io/image/970422-0123456789-compact2.png?amount=50000&addInfo=NAP1024";\\nawait api.sendPhoto(event.chatId, qrUrl, "🏦 Quét mã VietQR để thanh toán");\\n',
  file: '\\nawait api.sendFile(event.chatId, "https://www.w3.org/WAI/ER/tests/xhtml/testfiles/resources/pdf/dummy.pdf", "tailieu.pdf", "📄 Tài liệu của bạn");\\n',
  kv: '\\nconst count = ((await kv.get("count:" + event.senderId)) || 0) + 1;\\nawait kv.set("count:" + event.senderId, count);\\n',
  money: '\\nif (event.eventName === "MONEY_RECEIVED") {\\n  const { amount, orderCode, txId } = event.money || {};\\n  await kv.set("paid:" + (orderCode || txId), { amount, txId, at: new Date().toISOString() });\\n  return reply("✅ Đã duyệt tự động đơn " + (orderCode || txId) + " (+" + amount + "đ)");\\n}\\n',
  gemini: '\\nconst url = "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=" + encodeURIComponent(env.GEMINI_API_KEY || "");\\nconst ai = await http.fetchJson(url, { method: "POST", body: { contents: [{ parts: [{ text: event.text }] }] } });\\nreturn reply(ai.data?.candidates?.[0]?.content?.parts?.[0]?.text || "Không có phản hồi");\\n'
};
document.querySelectorAll('[data-snip]').forEach(btn => {
  btn.onclick = () => {
    const ed = document.getElementById('s-code');
    const snip = SNIPPETS[btn.getAttribute('data-snip')] || '';
    const start = ed.selectionStart || ed.value.length;
    ed.value = ed.value.slice(0, start) + snip + ed.value.slice(ed.selectionEnd || start);
    ed.focus();
    updateCodeStats();
  };
});

// Code Editor shortcuts: Tab & Ctrl+S
const codeBox = document.getElementById('s-code');
codeBox.addEventListener('input', updateCodeStats);
codeBox.addEventListener('keydown', (e) => {
  if (e.key === 'Tab') {
    e.preventDefault();
    const s = codeBox.selectionStart;
    codeBox.value = codeBox.value.slice(0, s) + '  ' + codeBox.value.slice(codeBox.selectionEnd);
    codeBox.selectionStart = codeBox.selectionEnd = s + 2;
    updateCodeStats();
  } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
    e.preventDefault();
    document.getElementById('save-sc-btn').click();
  }
});

// Event Listeners
document.getElementById('login-btn').onclick = async () => {
  adminKey = document.getElementById('admin-key-in').value.trim();
  try { await loadOverview(); localStorage.setItem(storeKey, adminKey); showToast('Đăng nhập thành công'); }
  catch (e) { document.getElementById('login-err').textContent = e.message; }
};
document.getElementById('admin-key-in').addEventListener('keydown', (e) => { if (e.key === 'Enter') document.getElementById('login-btn').click(); });
document.getElementById('logout-btn').onclick = () => { localStorage.removeItem(storeKey); location.reload(); };
document.getElementById('bot-select').onchange = (e) => { selectedBotId = e.target.value; selectedScriptId = ''; loadOverview(); };

document.getElementById('toggle-token-btn').onclick = () => {
  const el = document.getElementById('b-token');
  el.type = el.type === 'password' ? 'text' : 'password';
};
document.getElementById('gen-secret-btn').onclick = () => {
  const arr = new Uint8Array(16);
  crypto.getRandomValues(arr);
  document.getElementById('b-secret').value = Array.from(arr, b => b.toString(16).padStart(2, '0')).join('');
};
document.getElementById('copy-wh-btn').onclick = async () => {
  await navigator.clipboard.writeText(document.getElementById('wh-url-txt').textContent);
  showToast('Đã copy Webhook URL');
};
document.getElementById('copy-bank-btn').onclick = async () => {
  await navigator.clipboard.writeText(document.getElementById('bank-url-txt').textContent);
  showToast('Đã copy Bank Hook URL');
};

document.getElementById('new-bot-btn').onclick = () => {
  const id = prompt('Nhập Bot ID mới (chữ thường, không dấu):');
  if (!id) return;
  apiReq('/api/bots', { method: 'POST', body: JSON.stringify({ id, name: 'Bot ' + id }) })
    .then(r => { selectedBotId = r.bot.id; showToast('Đã tạo bot ' + r.bot.id); loadOverview(); })
    .catch(e => showToast(e.message, 'err'));
};

document.getElementById('save-bot-btn').onclick = async () => {
  const envStr = document.getElementById('b-env').value.trim() || '{}';
  try { JSON.parse(envStr); } catch (e) { return showToast('Env JSON không hợp lệ: ' + e.message, 'err'); }
  try {
    await apiReq('/api/bots', {
      method: 'POST',
      body: JSON.stringify({
        id: document.getElementById('b-id').value,
        name: document.getElementById('b-name').value,
        bot_token: document.getElementById('b-token').value,
        secret_token: document.getElementById('b-secret').value,
        env_json: envStr,
        enabled: document.getElementById('b-enabled').checked
      })
    });
    showToast('Đã lưu cấu hình Bot');
    loadOverview();
  } catch (e) { showToast(e.message, 'err'); }
};

document.getElementById('del-bot-btn').onclick = async () => {
  if (!confirm('Xóa bot ' + selectedBotId + '?')) return;
  try {
    await apiReq('/api/bots/' + encodeURIComponent(selectedBotId), { method: 'DELETE' });
    selectedBotId = 'default';
    showToast('Đã xóa bot');
    loadOverview();
  } catch (e) { showToast(e.message, 'err'); }
};

document.getElementById('sync-zalo-btn').onclick = async () => {
  const out = document.getElementById('sync-out');
  out.classList.remove('hidden');
  out.textContent = 'Đang gọi getMe & setWebhook lên Zalo...';
  try {
    const r = await apiReq('/api/bots/' + encodeURIComponent(selectedBotId) + '/zalo-sync', { method: 'POST' });
    out.textContent = JSON.stringify(r, null, 2);
    showToast(r.ok ? 'Đồng bộ Zalo thành công!' : 'Đồng bộ có lỗi, xem chi tiết bên dưới', r.ok ? 'ok' : 'warn');
    loadOverview();
  } catch (e) { out.textContent = e.message; showToast(e.message, 'err'); }
};

document.getElementById('new-sc-btn').onclick = () => {
  document.getElementById('s-id').value = 'script-' + Date.now().toString().slice(-4);
  document.getElementById('s-title').value = 'Kịch bản mới';
  document.getElementById('s-desc').value = '';
  document.getElementById('s-code').value = 'return reply("Xin chào từ kịch bản mới!");';
  savedCodeSnapshot = '';
  updateCodeStats();
};

document.getElementById('save-sc-btn').onclick = async () => {
  try {
    const r = await apiReq('/api/scripts', {
      method: 'POST',
      body: JSON.stringify({
        id: document.getElementById('s-id').value,
        bot_id: selectedBotId,
        title: document.getElementById('s-title').value,
        description: document.getElementById('s-desc').value,
        code: document.getElementById('s-code').value
      })
    });
    selectedScriptId = r.script.id;
    savedCodeSnapshot = r.script.code;
    updateCodeStats();
    showToast('Đã lưu ' + r.script.id + ' (v' + r.script.version + ')');
    loadOverview();
  } catch (e) { showToast(e.message, 'err'); }
};

document.getElementById('activate-sc-btn').onclick = async () => {
  try {
    await apiReq('/api/bots/' + encodeURIComponent(selectedBotId) + '/activate', { method: 'POST', body: JSON.stringify({ scriptId: selectedScriptId }) });
    showToast('Đã kích hoạt kịch bản: ' + selectedScriptId);
    loadOverview();
  } catch (e) { showToast(e.message, 'err'); }
};

document.getElementById('del-sc-btn').onclick = async () => {
  if (!confirm('Xóa kịch bản ' + selectedScriptId + '?')) return;
  try {
    await apiReq('/api/scripts/' + encodeURIComponent(selectedScriptId), { method: 'DELETE' });
    selectedScriptId = '';
    showToast('Đã xóa kịch bản');
    loadOverview();
  } catch (e) { showToast(e.message, 'err'); }
};

document.getElementById('t-event').onchange = (e) => {
  const isMoney = e.target.value === 'MONEY_RECEIVED';
  document.getElementById('t-amount').classList.toggle('hidden', !isMoney);
  document.getElementById('t-order').classList.toggle('hidden', !isMoney);
};

document.getElementById('test-btn').onclick = async () => {
  document.getElementById('test-out').textContent = 'Đang chạy VM Sandbox...';
  const evName = document.getElementById('t-event').value;
  try {
    const r = await apiReq('/api/bots/' + encodeURIComponent(selectedBotId) + '/test', {
      method: 'POST',
      body: JSON.stringify({
        eventName: evName,
        chatType: document.getElementById('t-chattype').value,
        senderId: document.getElementById('t-sender').value,
        chatId: document.getElementById('t-chat').value,
        text: document.getElementById('t-text').value,
        money: evName === 'MONEY_RECEIVED' ? {
          txId: 'sim-tx-' + Date.now(),
          amount: parseInt(document.getElementById('t-amount').value || '50000', 10),
          orderCode: document.getElementById('t-order').value,
          packageName: 'com.vc.mb',
          timestamp: String(Date.now())
        } : null,
        dryRun: document.getElementById('t-dry').checked,
        codeOverride: document.getElementById('s-code').value,
        scriptId: document.getElementById('s-id').value
      })
    });
    document.getElementById('test-out').textContent = JSON.stringify(r, null, 2);
    loadKv();
  } catch (e) { document.getElementById('test-out').textContent = e.message; }
};

document.getElementById('bk-send-btn').onclick = async () => {
  const out = document.getElementById('bk-out');
  out.textContent = 'Đang gửi Bank Hook...';
  const endpoint = selectedBotId === 'default' ? '/api/money-received' : '/api/money-received/' + encodeURIComponent(selectedBotId);
  const txId = document.getElementById('bk-txid').value.trim() || ('sim-tx-' + Date.now());
  try {
    const resp = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-webhook-secret': document.getElementById('b-secret').value
      },
      body: JSON.stringify({
        txId,
        packageName: document.getElementById('bk-pkg').value,
        title: document.getElementById('bk-title').value,
        content: document.getElementById('bk-content').value,
        timestamp: String(Date.now()),
        parsed: {
          amount: parseInt(document.getElementById('bk-amount').value || '0', 10),
          orderCode: document.getElementById('bk-order').value
        }
      })
    });
    out.textContent = 'HTTP ' + resp.status + '\\n' + JSON.stringify(await resp.json(), null, 2);
    loadOverview();
  } catch (e) { out.textContent = e.message; }
};

document.getElementById('kv-scope').onchange = loadKv;
document.getElementById('refresh-kv-btn').onclick = loadKv;
document.getElementById('refresh-btn').onclick = loadOverview;
document.getElementById('log-filter').onchange = renderLogs;
document.getElementById('log-search').oninput = renderLogs;
document.getElementById('auto-refresh-logs').onchange = (e) => {
  clearInterval(autoRefreshTimer);
  if (e.target.checked) autoRefreshTimer = setInterval(() => loadOverview().catch(() => {}), 5000);
};

document.getElementById('backup-btn').onclick = async () => {
  const r = await apiReq('/api/backup');
  const blob = new Blob([JSON.stringify(r.data, null, 2)], { type: 'application/json' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'bot-manager-backup.json'; a.click();
  showToast('Đã xuất Backup JSON');
};
document.getElementById('restore-btn').onclick = async () => {
  const txt = prompt('Dán nội dung JSON backup vào đây:');
  if (!txt) return;
  try {
    await apiReq('/api/restore', { method: 'POST', body: txt });
    showToast('Đã Restore thành công');
    loadOverview();
  } catch (e) { showToast(e.message, 'err'); }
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
