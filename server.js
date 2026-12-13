'use strict';

const express = require('express');
const path = require('path');
const fs = require('fs');
const fsp = require('fs/promises');
const crypto = require('crypto');
const vm = require('vm');
const { Pool } = require('pg');

const PORT = Number(process.env.PORT) || 3000;
const DATABASE_URL = (process.env.DATABASE_URL || '').trim();
const ADMIN_PASS = (process.env.ADMIN_PASS || 'admin123').trim();
const OWNER_ADMIN_UID = (process.env.OWNER_ADMIN_UID || 'fddd835f9800715e2811').trim();
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/+$/, '');
const ZALO_API_BASE = 'https://bot-api.zaloplatforms.com';

const DATA_DIR = path.join(__dirname, 'data');
const JSON_DB_PATH = path.join(DATA_DIR, 'bot_manager.json');
const MAX_LOGS_PER_BOT = 200;
const DEDUP_MAX_SIZE = 500;
const DEDUP_TTL_MS = 10 * 60 * 1000;
const VM_SYNC_TIMEOUT_MS = 5000;
const VM_ASYNC_TIMEOUT_MS = 15000;
const FETCH_TIMEOUT_MS = 10000;

if (!process.env.ADMIN_PASS) {
  console.warn('[WARN] ADMIN_PASS chưa được đặt trong ENV, đang dùng mật khẩu mặc định "admin123".');
}

/* ============================================================================
 * 1. BẢO MẬT & TIỆN ÍCH CHUNG
 * ========================================================================== */

function sha256Buffer(input) {
  return crypto.createHash('sha256').update(String(input || ''), 'utf8').digest();
}

function safeCompareSecret(provided, expected) {
  if (!expected) return false;
  if (!provided || typeof provided !== 'string') return false;
  return crypto.timingSafeEqual(sha256Buffer(provided), sha256Buffer(expected));
}

function truncateZaloText(str, maxLen = 2000) {
  const s = String(str ?? '');
  if (s.length <= maxLen) return s;
  return s.slice(0, maxLen - 3) + '...';
}

function nowIso() {
  return new Date().toISOString().replace('T', ' ').slice(0, 19);
}

/* Bộ lọc chống trùng lặp Webhook (Idempotency Cache: tối đa 500 ID / 10 phút) */
const processedMessageIds = new Map();

function isDuplicateMessage(messageId) {
  if (!messageId) return false;
  const now = Date.now();
  for (const [id, ts] of processedMessageIds.entries()) {
    if (now - ts > DEDUP_TTL_MS) processedMessageIds.delete(id);
  }
  if (processedMessageIds.has(messageId)) return true;
  if (processedMessageIds.size >= DEDUP_MAX_SIZE) {
    const oldestKey = processedMessageIds.keys().next().value;
    processedMessageIds.delete(oldestKey);
  }
  processedMessageIds.set(messageId, now);
  return false;
}

/* ============================================================================
 * 2. TẦNG LƯU TRỮ KÉP (POSTGRESQL & JSON LOCAL VỚI WRITE QUEUE)
 * ========================================================================== */

const DEFAULT_SAMPLE_CODE = `// Kịch bản mẫu chạy trong VM Sandbox cô lập (timeout 5000ms)
const text = (event.text || '').trim();

if (text === '/start' || text === '/help') {
  await reply(
    'Xin chào ' + event.senderName + '!\\n' +
    '• Gõ /qr <số_tiền> để tạo mã VietQR\\n' +
    '• Gõ /thoitiet <thành_phố> để xem thời tiết\\n' +
    '• Nhắn bất kỳ để đếm số lượt tương tác trong KV Store'
  );
  return;
}

if (text.startsWith('/qr ')) {
  const amount = Math.max(1000, parseInt(text.replace('/qr ', ''), 10) || 50000);
  const bankBin = env.BANK_BIN || '970422';
  const accNo = env.ACCOUNT_NO || '0123456789';
  const qrUrl = \`https://img.vietqr.io/image/\${bankBin}-\${accNo}-compact.png?amount=\${amount}\`;
  await api.sendPhoto(event.chatId, qrUrl, \`Quét mã VietQR thanh toán \${amount.toLocaleString('vi-VN')}đ\`);
  return;
}

if (text.startsWith('/thoitiet')) {
  const city = encodeURIComponent(text.replace('/thoitiet', '').trim() || 'Hanoi');
  const res = await fetch(\`https://wttr.in/\${city}?format=j1\`);
  const data = await res.json();
  const cur = data.current_condition?.[0];
  await reply(\`Thời tiết \${decodeURIComponent(city)}: \${cur?.temp_C || '?'}°C, độ ẩm \${cur?.humidity || '?'}%\`);
  return;
}

const counterKey = \`hits:\${event.senderId}\`;
const hits = (await kv.get(counterKey)) || 0;
await kv.set(counterKey, hits + 1);
await reply(\`[\${event.chatType}] Chào \${event.senderName}, đây là tin nhắn thứ \${hits + 1} của bạn.\`);
`;

function createInitialSeedData() {
  const ts = nowIso();
  return {
    bots: [
      {
        id: 'default',
        name: 'Bot Mặc Định (Default)',
        bot_token: process.env.DEFAULT_BOT_TOKEN || '',
        secret_token: process.env.DEFAULT_SECRET_TOKEN || crypto.randomBytes(16).toString('hex'),
        active_script_id: 'starter_assistant',
        enabled: true,
        env_json: {
          GEMINI_API_KEY: '',
          BANK_BIN: '970422',
          ACCOUNT_NO: '0123456789'
        },
        updated_at: ts
      }
    ],
    scripts: [
      {
        id: 'starter_assistant',
        bot_id: 'default',
        title: 'Trợ lý Đa Năng (VietQR + Thời tiết + KV)',
        description: 'Kịch bản khởi tạo mặc định kiểm thử đầy đủ SDK nội bộ',
        code: DEFAULT_SAMPLE_CODE,
        version: 1,
        updated_at: ts
      }
    ],
    kv_store: [],
    execution_logs: []
  };
}

class StorageEngine {
  constructor() {
    this.usePg = Boolean(DATABASE_URL);
    this.pool = null;
    this.mem = null;
    this.writeQueue = Promise.resolve();
    this.nextLogId = 1;
  }

  getModeLabel() {
    return this.usePg ? 'PostgreSQL (pg.Pool)' : 'JSON Local (data/bot_manager.json)';
  }

  async init() {
    if (this.usePg) {
      this.pool = new Pool({
        connectionString: DATABASE_URL,
        ssl: DATABASE_URL.includes('localhost') || DATABASE_URL.includes('127.0.0.1')
          ? false
          : { rejectUnauthorized: false }
      });

      await this.pool.query(`
        CREATE TABLE IF NOT EXISTS bots (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          bot_token TEXT NOT NULL DEFAULT '',
          secret_token TEXT NOT NULL DEFAULT '',
          active_script_id TEXT NOT NULL DEFAULT '',
          enabled BOOLEAN NOT NULL DEFAULT TRUE,
          env_json JSONB NOT NULL DEFAULT '{}'::jsonb,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS scripts (
          id TEXT PRIMARY KEY,
          bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
          title TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          code TEXT NOT NULL DEFAULT '',
          version INTEGER NOT NULL DEFAULT 1,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS kv_store (
          bot_id TEXT NOT NULL,
          script_id TEXT NOT NULL,
          k TEXT NOT NULL,
          v JSONB,
          updated_at TEXT NOT NULL,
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
          created_at TEXT NOT NULL
        );
      `);

      const { rows } = await this.pool.query('SELECT COUNT(*)::int AS cnt FROM bots');
      if (rows[0].cnt === 0) {
        const seed = createInitialSeedData();
        const b = seed.bots[0];
        const s = seed.scripts[0];
        await this.pool.query(
          `INSERT INTO bots (id, name, bot_token, secret_token, active_script_id, enabled, env_json, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)`,
          [b.id, b.name, b.bot_token, b.secret_token, b.active_script_id, b.enabled, JSON.stringify(b.env_json), b.updated_at]
        );
        await this.pool.query(
          `INSERT INTO scripts (id, bot_id, title, description, code, version, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [s.id, s.bot_id, s.title, s.description, s.code, s.version, s.updated_at]
        );
      }
      return;
    }

    await fsp.mkdir(DATA_DIR, { recursive: true });
    if (!fs.existsSync(JSON_DB_PATH)) {
      this.mem = createInitialSeedData();
      await this.flushJson();
    } else {
      const raw = await fsp.readFile(JSON_DB_PATH, 'utf8');
      this.mem = JSON.parse(raw);
      this.mem.bots ||= [];
      this.mem.scripts ||= [];
      this.mem.kv_store ||= [];
      this.mem.execution_logs ||= [];
    }
    const maxId = this.mem.execution_logs.reduce((m, item) => Math.max(m, Number(item.id) || 0), 0);
    this.nextLogId = maxId + 1;
  }

  flushJson() {
    if (this.usePg) return Promise.resolve();
    const snapshot = JSON.stringify(this.mem, null, 2);
    this.writeQueue = this.writeQueue.then(() => fsp.writeFile(JSON_DB_PATH, snapshot, 'utf8'));
    return this.writeQueue;
  }

  async listBots() {
    if (this.usePg) {
      const { rows } = await this.pool.query('SELECT * FROM bots ORDER BY (id = \'default\') DESC, id ASC');
      return rows;
    }
    return [...this.mem.bots].sort((a, b) => (a.id === 'default' ? -1 : b.id === 'default' ? 1 : a.id.localeCompare(b.id)));
  }

  async getBot(botId) {
    if (this.usePg) {
      const { rows } = await this.pool.query('SELECT * FROM bots WHERE id = $1', [botId]);
      return rows[0] || null;
    }
    return this.mem.bots.find((b) => b.id === botId) || null;
  }

  async upsertBot(payload) {
    const id = String(payload.id || '').trim();
    if (!id) throw new Error('Bot ID không được để trống');
    const existing = await this.getBot(id);
    const bot = {
      id,
      name: String(payload.name || id).trim(),
      bot_token: String(payload.bot_token ?? existing?.bot_token ?? '').trim(),
      secret_token: String(payload.secret_token ?? existing?.secret_token ?? '').trim(),
      active_script_id: String(payload.active_script_id ?? existing?.active_script_id ?? '').trim(),
      enabled: payload.enabled !== undefined ? Boolean(payload.enabled) : (existing ? Boolean(existing.enabled) : true),
      env_json: typeof payload.env_json === 'object' && payload.env_json !== null ? payload.env_json : (existing?.env_json || {}),
      updated_at: nowIso()
    };

    if (this.usePg) {
      await this.pool.query(
        `INSERT INTO bots (id, name, bot_token, secret_token, active_script_id, enabled, env_json, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)
         ON CONFLICT (id) DO UPDATE SET
           name = EXCLUDED.name,
           bot_token = EXCLUDED.bot_token,
           secret_token = EXCLUDED.secret_token,
           active_script_id = EXCLUDED.active_script_id,
           enabled = EXCLUDED.enabled,
           env_json = EXCLUDED.env_json,
           updated_at = EXCLUDED.updated_at`,
        [bot.id, bot.name, bot.bot_token, bot.secret_token, bot.active_script_id, bot.enabled, JSON.stringify(bot.env_json), bot.updated_at]
      );
    } else {
      const idx = this.mem.bots.findIndex((b) => b.id === id);
      if (idx >= 0) this.mem.bots[idx] = bot;
      else this.mem.bots.push(bot);
      await this.flushJson();
    }
    return bot;
  }

  async deleteBot(botId) {
    if (botId === 'default') throw new Error('Không được phép xóa bot mặc định (default)');
    if (this.usePg) {
      await this.pool.query('DELETE FROM kv_store WHERE bot_id = $1', [botId]);
      await this.pool.query('DELETE FROM execution_logs WHERE bot_id = $1', [botId]);
      await this.pool.query('DELETE FROM bots WHERE id = $1', [botId]);
    } else {
      this.mem.bots = this.mem.bots.filter((b) => b.id !== botId);
      this.mem.scripts = this.mem.scripts.filter((s) => s.bot_id !== botId);
      this.mem.kv_store = this.mem.kv_store.filter((k) => k.bot_id !== botId);
      this.mem.execution_logs = this.mem.execution_logs.filter((l) => l.bot_id !== botId);
      await this.flushJson();
    }
  }

  async setActiveScript(botId, scriptId) {
    const bot = await this.getBot(botId);
    if (!bot) throw new Error(`Không tìm thấy bot "${botId}"`);
    if (scriptId) {
      const script = await this.getScript(scriptId);
      if (!script || script.bot_id !== botId) {
        throw new Error(`Script "${scriptId}" không thuộc về bot "${botId}"`);
      }
    }
    return this.upsertBot({ ...bot, active_script_id: scriptId || '' });
  }

  async listScripts(botId) {
    if (this.usePg) {
      const { rows } = await this.pool.query(
        'SELECT * FROM scripts WHERE bot_id = $1 ORDER BY updated_at DESC, id ASC',
        [botId]
      );
      return rows;
    }
    return this.mem.scripts.filter((s) => s.bot_id === botId);
  }

  async getScript(scriptId) {
    if (this.usePg) {
      const { rows } = await this.pool.query('SELECT * FROM scripts WHERE id = $1', [scriptId]);
      return rows[0] || null;
    }
    return this.mem.scripts.find((s) => s.id === scriptId) || null;
  }

  async upsertScript(payload) {
    const id = String(payload.id || '').trim();
    const botId = String(payload.bot_id || '').trim();
    if (!id || !botId) throw new Error('Thiếu script id hoặc bot_id');
    const existing = await this.getScript(id);
    const nextVersion = existing ? Number(existing.version || 1) + 1 : 1;
    const record = {
      id,
      bot_id: botId,
      title: String(payload.title || id).trim(),
      description: String(payload.description || '').trim(),
      code: String(payload.code || ''),
      version: nextVersion,
      updated_at: nowIso()
    };

    if (this.usePg) {
      await this.pool.query(
        `INSERT INTO scripts (id, bot_id, title, description, code, version, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (id) DO UPDATE SET
           bot_id = EXCLUDED.bot_id,
           title = EXCLUDED.title,
           description = EXCLUDED.description,
           code = EXCLUDED.code,
           version = EXCLUDED.version,
           updated_at = EXCLUDED.updated_at`,
        [record.id, record.bot_id, record.title, record.description, record.code, record.version, record.updated_at]
      );
    } else {
      const idx = this.mem.scripts.findIndex((s) => s.id === id);
      if (idx >= 0) this.mem.scripts[idx] = record;
      else this.mem.scripts.unshift(record);
      await this.flushJson();
    }
    return record;
  }

  async deleteScript(scriptId) {
    const script = await this.getScript(scriptId);
    if (!script) return;
    if (this.usePg) {
      await this.pool.query('DELETE FROM scripts WHERE id = $1', [scriptId]);
      await this.pool.query(
        `UPDATE bots SET active_script_id = '', updated_at = $1 WHERE id = $2 AND active_script_id = $3`,
        [nowIso(), script.bot_id, scriptId]
      );
    } else {
      this.mem.scripts = this.mem.scripts.filter((s) => s.id !== scriptId);
      const bot = this.mem.bots.find((b) => b.id === script.bot_id);
      if (bot && bot.active_script_id === scriptId) {
        bot.active_script_id = '';
        bot.updated_at = nowIso();
      }
      await this.flushJson();
    }
  }

  /* KV Store phân tách theo (bot_id, script_id, k) */
  async kvGet(botId, scriptId, key) {
    if (this.usePg) {
      const { rows } = await this.pool.query(
        'SELECT v FROM kv_store WHERE bot_id = $1 AND script_id = $2 AND k = $3',
        [botId, scriptId, String(key)]
      );
      return rows[0] ? rows[0].v : null;
    }
    const found = this.mem.kv_store.find((x) => x.bot_id === botId && x.script_id === scriptId && x.k === String(key));
    return found ? found.v : null;
  }

  async kvSet(botId, scriptId, key, val) {
    const k = String(key);
    const ts = nowIso();
    if (this.usePg) {
      await this.pool.query(
        `INSERT INTO kv_store (bot_id, script_id, k, v, updated_at)
         VALUES ($1, $2, $3, $4::jsonb, $5)
         ON CONFLICT (bot_id, script_id, k) DO UPDATE SET v = EXCLUDED.v, updated_at = EXCLUDED.updated_at`,
        [botId, scriptId, k, JSON.stringify(val ?? null), ts]
      );
    } else {
      const idx = this.mem.kv_store.findIndex((x) => x.bot_id === botId && x.script_id === scriptId && x.k === k);
      const entry = { bot_id: botId, script_id: scriptId, k, v: val ?? null, updated_at: ts };
      if (idx >= 0) this.mem.kv_store[idx] = entry;
      else this.mem.kv_store.push(entry);
      await this.flushJson();
    }
  }

  async kvDel(botId, scriptId, key) {
    const k = String(key);
    if (this.usePg) {
      await this.pool.query('DELETE FROM kv_store WHERE bot_id = $1 AND script_id = $2 AND k = $3', [botId, scriptId, k]);
    } else {
      this.mem.kv_store = this.mem.kv_store.filter((x) => !(x.bot_id === botId && x.script_id === scriptId && x.k === k));
      await this.flushJson();
    }
  }

  async kvList(botId, scriptId) {
    if (this.usePg) {
      const { rows } = await this.pool.query(
        'SELECT bot_id, script_id, k, v, updated_at FROM kv_store WHERE bot_id = $1 AND script_id = $2 ORDER BY k ASC',
        [botId, scriptId]
      );
      return rows;
    }
    return this.mem.kv_store.filter((x) => x.bot_id === botId && x.script_id === scriptId);
  }

  /* Execution Logs (tự cắt tỉa giữ tối đa 200 dòng mỗi bot) */
  async addLog({ bot_id, script_id = '', script_title = '', status, duration_ms = 0, detail = '' }) {
    const created_at = nowIso();
    if (this.usePg) {
      await this.pool.query(
        `INSERT INTO execution_logs (bot_id, script_id, script_title, status, duration_ms, detail, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [bot_id, script_id, script_title, status, Math.round(duration_ms), String(detail).slice(0, 1000), created_at]
      );
      await this.pool.query(
        `DELETE FROM execution_logs WHERE bot_id = $1 AND id NOT IN (
           SELECT id FROM execution_logs WHERE bot_id = $1 ORDER BY id DESC LIMIT $2
         )`,
        [bot_id, MAX_LOGS_PER_BOT]
      );
    } else {
      this.mem.execution_logs.unshift({
        id: this.nextLogId++,
        bot_id,
        script_id,
        script_title,
        status,
        duration_ms: Math.round(duration_ms),
        detail: String(detail).slice(0, 1000),
        created_at
      });
      const perBot = this.mem.execution_logs.filter((l) => l.bot_id === bot_id);
      if (perBot.length > MAX_LOGS_PER_BOT) {
        const keepIds = new Set(perBot.slice(0, MAX_LOGS_PER_BOT).map((l) => l.id));
        this.mem.execution_logs = this.mem.execution_logs.filter((l) => l.bot_id !== bot_id || keepIds.has(l.id));
      }
      await this.flushJson();
    }
  }

  async listLogs(botId) {
    if (this.usePg) {
      const { rows } = await this.pool.query(
        'SELECT * FROM execution_logs WHERE bot_id = $1 ORDER BY id DESC LIMIT $2',
        [botId, MAX_LOGS_PER_BOT]
      );
      return rows;
    }
    return this.mem.execution_logs.filter((l) => l.bot_id === botId).slice(0, MAX_LOGS_PER_BOT);
  }

  async exportBackup() {
    if (this.usePg) {
      const [bots, scripts, kv] = await Promise.all([
        this.pool.query('SELECT * FROM bots'),
        this.pool.query('SELECT * FROM scripts'),
        this.pool.query('SELECT * FROM kv_store')
      ]);
      return { exported_at: nowIso(), bots: bots.rows, scripts: scripts.rows, kv_store: kv.rows };
    }
    return {
      exported_at: nowIso(),
      bots: this.mem.bots,
      scripts: this.mem.scripts,
      kv_store: this.mem.kv_store
    };
  }

  async importBackup(data) {
    if (!data || !Array.isArray(data.bots)) throw new Error('File backup JSON không hợp lệ');
    for (const b of data.bots) {
      await this.upsertBot(b);
    }
    if (Array.isArray(data.scripts)) {
      for (const s of data.scripts) {
        await this.upsertScript(s);
      }
    }
    if (Array.isArray(data.kv_store)) {
      for (const item of data.kv_store) {
        await this.kvSet(item.bot_id, item.script_id, item.k, item.v);
      }
    }
  }
}

const db = new StorageEngine();

/* ============================================================================
 * 3. OUTBOUND ZALO BOT PLATFORM CLIENT (ĐẦY ĐỦ 12 API REFERENCE)
 * ========================================================================== */

async function callZaloBotApi(botToken, method, payload = {}, { dryRun = false, recorder = null } = {}) {
  const cleanBody = { ...payload };
  if (typeof cleanBody.text === 'string') {
    cleanBody.text = truncateZaloText(cleanBody.text, 2000);
  }
  if (typeof cleanBody.caption === 'string') {
    cleanBody.caption = truncateZaloText(cleanBody.caption, 2000);
  }

  if (recorder) {
    recorder.push({ method, payload: cleanBody, dryRun });
  }

  if (dryRun) {
    return {
      ok: true,
      dry_run: true,
      result: { message_id: `dry_${Date.now()}`, date: Date.now() }
    };
  }

  if (!botToken) {
    throw new Error(`Bot chưa cấu hình bot_token khi gọi ${method}`);
  }

  const endpoint = `${ZALO_API_BASE}/bot${encodeURIComponent(botToken)}/${encodeURIComponent(method)}`;
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(cleanBody),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
  });

  const json = await res.json().catch(() => ({ ok: false, description: `Invalid JSON (HTTP ${res.status})` }));
  if (!res.ok || json.ok === false) {
    throw new Error(`Zalo API ${method} lỗi (${json.error_code || res.status}): ${json.description || 'Unknown error'}`);
  }
  return json;
}

function buildZaloSdk(bot, opts = {}) {
  const exec = (method, body) => callZaloBotApi(bot.bot_token, method, body, opts);
  return {
    /* Bot & Webhook Management */
    getMe: () => exec('getMe', {}),
    getUpdates: (params = {}) => exec('getUpdates', { timeout: 30, ...params }),
    setWebhook: (url, secretToken) => exec('setWebhook', { url, secret_token: secretToken }),
    testWebhook: () => exec('testWebhook', {}),
    deleteWebhook: () => exec('deleteWebhook', {}),
    getWebhookInfo: () => exec('getWebhookInfo', {}),

    /* Messaging & Media */
    sendMessage: (chatId, text, extra = {}) => exec('sendMessage', { chat_id: String(chatId), text, ...extra }),
    sendPhoto: (chatId, photoUrl, caption = '', extra = {}) =>
      exec('sendPhoto', { chat_id: String(chatId), photo: photoUrl, ...(caption ? { caption } : {}), ...extra }),
    sendSticker: (chatId, stickerId, extra = {}) =>
      exec('sendSticker', { chat_id: String(chatId), sticker: String(stickerId), ...extra }),
    sendVoice: (chatId, voiceUrl, extra = {}) =>
      exec('sendVoice', { chat_id: String(chatId), voice_url: voiceUrl, ...extra }),
    sendFile: (chatId, fileUrl, fileName = '', caption = '', extra = {}) =>
      exec('sendFile', {
        chat_id: String(chatId),
        file_url: fileUrl,
        ...(fileName ? { file_name: fileName } : {}),
        ...(caption ? { caption } : {}),
        ...extra
      }),
    sendFileBuffer: async (chatId, buffer, fileName, caption = '') => {
      const meta = {
        chat_id: String(chatId),
        file_name: fileName,
        caption: truncateZaloText(caption, 2000),
        multipart: true
      };
      if (opts.recorder) opts.recorder.push({ method: 'sendFile(multipart)', payload: meta, dryRun: Boolean(opts.dryRun) });
      if (opts.dryRun) return { ok: true, dry_run: true, result: { message_id: `dry_${Date.now()}` } };
      if (!bot.bot_token) throw new Error('Bot chưa cấu hình bot_token khi gọi sendFile');

      const form = new FormData();
      form.append('chat_id', String(chatId));
      form.append('file', new Blob([buffer]), fileName);
      if (fileName) form.append('file_name', fileName);
      if (caption) form.append('caption', truncateZaloText(caption, 2000));

      const res = await fetch(`${ZALO_API_BASE}/bot${encodeURIComponent(bot.bot_token)}/sendFile`, {
        method: 'POST',
        body: form,
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
      });
      const json = await res.json().catch(() => ({ ok: false, description: `HTTP ${res.status}` }));
      if (!res.ok || json.ok === false) {
        throw new Error(`Zalo API sendFile lỗi (${json.error_code || res.status}): ${json.description || 'Unknown error'}`);
      }
      return json;
    },
    sendChatAction: (chatId, action = 'typing') =>
      exec('sendChatAction', { chat_id: String(chatId), action }),

    /* Generic Extensible Call */
    call: (method, body = {}) => exec(method, body)
  };
}

/* ============================================================================
 * 4. CHUẨN HÓA PAYLOAD WEBHOOK & THỰC THI VM SANDBOX
 * ========================================================================== */

function normalizeZaloEvent(rawBody) {
  const body = rawBody && typeof rawBody === 'object' ? rawBody : {};
  const msg = body.message || body.result?.message || body.data?.message || body;
  const from = msg.from || body.from || {};
  const chat = msg.chat || body.chat || {};

  const senderId = String(from.id || msg.sender_id || body.sender_id || '');
  const chatId = String(chat.id || msg.chat_id || senderId || '');
  const rawChatType = String(chat.chat_type || msg.chat_type || 'PRIVATE').toUpperCase();
  const chatType = rawChatType === 'GROUP' ? 'GROUP' : 'PRIVATE';

  return {
    eventName: String(body.event_name || body.result?.event_name || 'message.text.received'),
    messageId: String(msg.message_id || body.message_id || ''),
    messageType: String(msg.message_type || 'CHAT_TEXT'),
    date: Number(msg.date || Date.now()),
    text: String(msg.text ?? msg.caption ?? ''),
    chatId,
    senderId,
    senderName: String(from.display_name || from.name || 'Người dùng Zalo'),
    isBot: Boolean(from.is_bot),
    chatType,
    media: {
      photo_url: msg.photo_url || null,
      sticker: msg.sticker || null,
      sticker_url: msg.sticker_url || null,
      voice_url: msg.voice_url || null,
      file_url: msg.file_url || null,
      file_name: msg.file_name || null,
      file_size: msg.file_size || null,
      link_url: msg.link_url || null,
      title: msg.title || null,
      description: msg.description || null,
      thumbnail_url: msg.thumbnail_url || null
    },
    raw: body
  };
}

async function runScriptInSandbox(bot, script, event, { dryRun = false } = {}) {
  const outboundCalls = [];
  const consoleLogs = [];
  const baseSdk = buildZaloSdk(bot, { dryRun, recorder: outboundCalls });
  const sdk = {
    ...baseSdk,
    sendVoice: (chatId, voiceUrl, extra = {}) => {
      if (event.chatType === 'GROUP') {
        consoleLogs.push('[WARN] Zalo sendVoice chỉ hỗ trợ chat 1-1 (PRIVATE), có thể không hiển thị trong GROUP.');
      }
      return baseSdk.sendVoice(chatId, voiceUrl, extra);
    }
  };
  let replied = false;

  const safeFetch = (url, init = {}) => {
    const signals = [AbortSignal.timeout(FETCH_TIMEOUT_MS)];
    if (init.signal) signals.push(init.signal);
    return fetch(url, { ...init, signal: AbortSignal.any(signals) });
  };

  const sandbox = Object.create(null);
  sandbox.event = Object.freeze({ ...event, media: Object.freeze({ ...event.media }) });
  sandbox.api = Object.freeze(sdk);
  sandbox.kv = Object.freeze({
    get: (k) => db.kvGet(bot.id, script.id, k),
    set: (k, v) => db.kvSet(bot.id, script.id, k, v),
    del: (k) => db.kvDel(bot.id, script.id, k)
  });
  sandbox.env = Object.freeze({ ...(bot.env_json || {}) });
  sandbox.fetch = safeFetch;
  sandbox.http = Object.freeze({
    get: (url, headers = {}) => safeFetch(url, { method: 'GET', headers }),
    post: (url, body, headers = {}) =>
      safeFetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: typeof body === 'string' ? body : JSON.stringify(body)
      })
  });
  sandbox.reply = async (text, extra = {}) => {
    if (replied) return null;
    replied = true;
    return sdk.sendMessage(event.chatId, text, extra);
  };
  sandbox.console = Object.freeze({
    log: (...args) => consoleLogs.push(args.map((a) => (typeof a === 'object' ? JSON.stringify(a) : String(a))).join(' ')),
    warn: (...args) => consoleLogs.push('[WARN] ' + args.join(' ')),
    error: (...args) => consoleLogs.push('[ERR] ' + args.join(' '))
  });
  sandbox.JSON = JSON;
  sandbox.Math = Math;
  sandbox.Date = Date;
  sandbox.URL = URL;
  sandbox.URLSearchParams = URLSearchParams;
  sandbox.encodeURIComponent = encodeURIComponent;
  sandbox.decodeURIComponent = decodeURIComponent;
  sandbox.setTimeout = setTimeout;
  sandbox.clearTimeout = clearTimeout;
  sandbox.process = undefined;
  sandbox.require = undefined;
  sandbox.module = undefined;
  sandbox.exports = undefined;
  sandbox.__dirname = undefined;
  sandbox.__filename = undefined;

  const context = vm.createContext(sandbox, {
    codeGeneration: { strings: false, wasm: false }
  });

  const wrappedCode = `(async () => {\n${script.code}\n})()`;
  const compiled = new vm.Script(wrappedCode, { filename: `${bot.id}/${script.id}.js` });

  const start = performance.now();
  const promiseResult = compiled.runInContext(context, { timeout: VM_SYNC_TIMEOUT_MS });

  let asyncTimer;
  try {
    await Promise.race([
      promiseResult,
      new Promise((_, reject) => {
        asyncTimer = setTimeout(() => reject(new Error(`VM Async Execution Timeout (>${VM_ASYNC_TIMEOUT_MS}ms)`)), VM_ASYNC_TIMEOUT_MS);
      })
    ]);
  } finally {
    clearTimeout(asyncTimer);
  }

  return {
    duration_ms: Math.round(performance.now() - start),
    outboundCalls,
    consoleLogs
  };
}

async function processWebhookEvent(botId, rawBody) {
  const start = performance.now();
  const bot = await db.getBot(botId);
  if (!bot) return;

  const event = normalizeZaloEvent(rawBody);
  if (event.isBot) return;

  if (isDuplicateMessage(event.messageId)) {
    return;
  }

  if (!bot.enabled) {
    await db.addLog({
      bot_id: bot.id,
      status: 'skipped',
      duration_ms: performance.now() - start,
      detail: 'Bot đang ở trạng thái tắt (enabled=false)'
    });
    return;
  }

  const trimmedText = event.text.trim();

  /* Lệnh điều khiển trực tiếp từ OWNER_ADMIN_UID */
  if (OWNER_ADMIN_UID && event.senderId === OWNER_ADMIN_UID && (trimmedText === '/scripts' || trimmedText.startsWith('/switch '))) {
    const sdk = buildZaloSdk(bot);
    try {
      if (trimmedText === '/scripts') {
        const scripts = await db.listScripts(bot.id);
        const lines = scripts.length
          ? scripts.map((s) => `• ${s.id} — ${s.title} ${s.id === bot.active_script_id ? '[ĐANG BẬT]' : ''}`)
          : ['(Bot chưa có kịch bản nào)'];
        await sdk.sendMessage(event.chatId, `Danh sách kịch bản của [${bot.name}]:\n${lines.join('\n')}`);
        await db.addLog({
          bot_id: bot.id,
          script_title: 'Admin Command',
          status: 'success',
          duration_ms: performance.now() - start,
          detail: 'OWNER_ADMIN_UID executed /scripts'
        });
        return;
      }

      if (trimmedText.startsWith('/switch ')) {
        const targetId = trimmedText.slice('/switch '.length).trim();
        await db.setActiveScript(bot.id, targetId);
        await sdk.sendMessage(event.chatId, `Đã chuyển kịch bản đang bật của [${bot.name}] sang: ${targetId}`);
        await db.addLog({
          bot_id: bot.id,
          script_id: targetId,
          script_title: 'Admin Command',
          status: 'success',
          duration_ms: performance.now() - start,
          detail: `OWNER_ADMIN_UID switched active script -> ${targetId}`
        });
        return;
      }
    } catch (err) {
      await sdk.sendMessage(event.chatId, `Lỗi lệnh Admin: ${err.message}`).catch(() => {});
      await db.addLog({
        bot_id: bot.id,
        script_title: 'Admin Command',
        status: 'error',
        duration_ms: performance.now() - start,
        detail: err.message
      });
      return;
    }
  }

  if (!bot.active_script_id) {
    await db.addLog({
      bot_id: bot.id,
      status: 'skipped',
      duration_ms: performance.now() - start,
      detail: 'Bot chưa kích hoạt kịch bản nào (active_script_id trống)'
    });
    return;
  }

  const script = await db.getScript(bot.active_script_id);
  if (!script) {
    await db.addLog({
      bot_id: bot.id,
      script_id: bot.active_script_id,
      status: 'error',
      duration_ms: performance.now() - start,
      detail: `Không tìm thấy kịch bản "${bot.active_script_id}"`
    });
    return;
  }

  try {
    const result = await runScriptInSandbox(bot, script, event, { dryRun: false });
    await db.addLog({
      bot_id: bot.id,
      script_id: script.id,
      script_title: script.title,
      status: 'success',
      duration_ms: result.duration_ms,
      detail: `API calls: ${result.outboundCalls.length} · ${event.eventName} (${event.chatType})`
    });
  } catch (err) {
    await db.addLog({
      bot_id: bot.id,
      script_id: script.id,
      script_title: script.title,
      status: 'error',
      duration_ms: performance.now() - start,
      detail: err.message
    });
  }
}

/* ============================================================================
 * 5. EXPRESS SERVER, WEBHOOK INGRESS & INTERNAL REST API
 * ========================================================================== */

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.get('/', (req, res) => {
  const publicHtml = path.join(__dirname, 'public', 'index.html');
  const rootHtml = path.join(__dirname, 'index.html');
  if (fs.existsSync(publicHtml)) return res.sendFile(publicHtml);
  if (fs.existsSync(rootHtml)) return res.sendFile(rootHtml);
  res.status(404).type('html').send(
    '<h3>Chưa tìm thấy file giao diện!</h3>' +
    '<p>Hãy lưu code giao diện vào <code>public/index.html</code> rồi tải lại trang.</p>'
  );
});

app.get('/health', (req, res) => {
  res.json({ ok: true, uptime: Math.round(process.uptime()), storage: db.getModeLabel() });
});

/* Middleware xác thực x-admin-key cho toàn bộ /api/* */
function requireAdminAuth(req, res, next) {
  const key = req.headers['x-admin-key'];
  if (!safeCompareSecret(String(key || ''), ADMIN_PASS)) {
    return res.status(401).json({ ok: false, error: 'Unauthorized: Sai khóa x-admin-key' });
  }
  next();
}

/* Zalo Webhook Ingress: /webhook (bot default) & /webhook/:botId */
async function handleZaloWebhook(req, res) {
  const botId = req.params.botId || 'default';
  const bot = await db.getBot(botId);
  if (!bot) {
    return res.status(404).json({ ok: false, error: 'Bot not found' });
  }

  const incomingSecret = req.headers['x-bot-api-secret-token'];
  if (!safeCompareSecret(String(incomingSecret || ''), bot.secret_token)) {
    return res.status(401).json({ ok: false, error: 'Invalid X-Bot-Api-Secret-Token' });
  }

  /* Phản hồi 200 OK ngay lập tức để chống Zalo retry lặp webhook */
  res.status(200).json({ ok: true });

  setImmediate(() => {
    processWebhookEvent(botId, req.body).catch((err) => {
      console.error(`[Webhook Error][${botId}]`, err);
    });
  });
}

app.post('/webhook', handleZaloWebhook);
app.post('/webhook/:botId', handleZaloWebhook);

/* Internal Management APIs */
app.get('/api/overview', requireAdminAuth, async (req, res) => {
  try {
    const bots = await db.listBots();
    const requestedBotId = String(req.query.botId || 'default');
    const activeBot = bots.find((b) => b.id === requestedBotId) || bots[0];
    const botId = activeBot ? activeBot.id : 'default';
    const [scripts, logs] = await Promise.all([
      db.listScripts(botId),
      db.listLogs(botId)
    ]);
    res.json({
      ok: true,
      storageMode: db.getModeLabel(),
      bots,
      scripts,
      logs
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/bots', requireAdminAuth, async (req, res) => {
  try {
    const bot = await db.upsertBot(req.body);
    res.json({ ok: true, bot });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.delete('/api/bots/:botId', requireAdminAuth, async (req, res) => {
  try {
    await db.deleteBot(req.params.botId);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.post('/api/bots/:botId/zalo-sync', requireAdminAuth, async (req, res) => {
  try {
    const bot = await db.getBot(req.params.botId);
    if (!bot) return res.status(404).json({ ok: false, error: 'Không tìm thấy bot' });

    const sdk = buildZaloSdk(bot);
    const me = await sdk.getMe();

    const baseUrl = PUBLIC_URL || `${req.protocol}://${req.get('host')}`;
    const hookPath = bot.id === 'default' ? '/webhook' : `/webhook/${encodeURIComponent(bot.id)}`;
    const webhookUrl = `${baseUrl}${hookPath}`;

    let secret = bot.secret_token;
    if (!secret || secret.length < 8) {
      secret = crypto.randomBytes(16).toString('hex');
      await db.upsertBot({ ...bot, secret_token: secret });
    }

    const hookRes = await sdk.setWebhook(webhookUrl, secret);
    res.json({
      ok: true,
      botInfo: me.result || me,
      webhookUrl,
      webhook: hookRes.result || hookRes
    });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.post('/api/scripts', requireAdminAuth, async (req, res) => {
  try {
    const script = await db.upsertScript(req.body);
    res.json({ ok: true, script });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.delete('/api/scripts/:scriptId', requireAdminAuth, async (req, res) => {
  try {
    await db.deleteScript(req.params.scriptId);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.post('/api/bots/:botId/activate', requireAdminAuth, async (req, res) => {
  try {
    const bot = await db.setActiveScript(req.params.botId, req.body?.scriptId || '');
    res.json({ ok: true, bot });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.post('/api/bots/:botId/test', requireAdminAuth, async (req, res) => {
  try {
    const bot = await db.getBot(req.params.botId);
    if (!bot) return res.status(404).json({ ok: false, error: 'Không tìm thấy bot' });

    const targetScriptId = String(req.body?.scriptId || bot.active_script_id || '').trim();
    if (!targetScriptId) return res.status(400).json({ ok: false, error: 'Bot chưa chọn hoặc bật kịch bản nào' });

    const script = await db.getScript(targetScriptId);
    if (!script) return res.status(404).json({ ok: false, error: `Không tìm thấy kịch bản "${targetScriptId}"` });

    const dryRun = req.body?.dryRun !== false;
    const senderId = String(req.body?.senderId || 'user_test_8899');
    const mockEvent = normalizeZaloEvent({
      event_name: 'message.text.received',
      message: {
        message_id: `test_${Date.now()}`,
        date: Date.now(),
        message_type: 'CHAT_TEXT',
        from: { id: senderId, display_name: req.body?.senderName || 'Tester', is_bot: false },
        chat: { id: senderId, chat_type: req.body?.chatType || 'PRIVATE' },
        text: String(req.body?.text || '/start')
      }
    });

    const result = await runScriptInSandbox(bot, script, mockEvent, { dryRun });
    await db.addLog({
      bot_id: bot.id,
      script_id: script.id,
      script_title: script.title,
      status: 'success',
      duration_ms: result.duration_ms,
      detail: `[TEST dryRun=${dryRun}] Calls: ${result.outboundCalls.length}`
    });

    res.json({ ok: true, dryRun, ...result });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.get('/api/kv/:botId/:scriptId', requireAdminAuth, async (req, res) => {
  try {
    const items = await db.kvList(req.params.botId, req.params.scriptId);
    res.json({ ok: true, items });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.delete('/api/kv/:botId/:scriptId/:key', requireAdminAuth, async (req, res) => {
  try {
    await db.kvDel(req.params.botId, req.params.scriptId, req.params.key);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/backup', requireAdminAuth, async (req, res) => {
  try {
    const backup = await db.exportBackup();
    res.json(backup);
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/restore', requireAdminAuth, async (req, res) => {
  try {
    await db.importBackup(req.body);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

db.init()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`[ZALO-VM-RUNNER] Running on http://localhost:${PORT} | Storage: ${db.getModeLabel()}`);
    });
  })
  .catch((err) => {
    console.error('[FATAL] Không thể khởi tạo lưu trữ:', err);
    process.exit(1);
  });
