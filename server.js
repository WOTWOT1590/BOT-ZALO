'use strict';

/**
 * ZALO BOT RUNNER v3.0.0
 * Node.js >=20 | Express 4 | PostgreSQL or local JSON
 * Dashboard is embedded in this file. Only trusted administrator-authored scripts
 * should be executed: Node.js vm is NOT a security boundary for hostile code.
 */
const express = require('express');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const vm = require('node:vm');
const { Pool } = require('pg');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: '2mb' }));

const PORT = Number(process.env.PORT || 3000);
const ADMIN_PASS = process.env.ADMIN_PASS;
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/$/, '');
const OWNER_ADMIN_UID = process.env.OWNER_ADMIN_UID || 'fddd835f9800715e2811';
const BANK_WEBHOOK_SECRET = process.env.BANK_WEBHOOK_SECRET || '';
const processedTxCache = new Map();
const processingTx = new Set();
const SYSTEM_KV_SCRIPT_ID = '__system_bank_hook__';
const DATABASE_URL = process.env.DATABASE_URL || '';
const DATA_DIR = path.join(process.cwd(), 'data');
const JSON_FILE = path.join(DATA_DIR, 'bot_manager.json');
const ZALO_BASE = 'https://bot-api.zaloplatforms.com/bot';
const MAX_TEXT = 2000;
const MAX_LOGS_PER_BOT = 200;
const DEDUPE_TTL = 10 * 60 * 1000;
const seenMessages = new Map();

if (!ADMIN_PASS || ADMIN_PASS.length < 16) {
  console.error('[FATAL] Set ADMIN_PASS to a random secret of at least 16 characters.');
  process.exit(1);
}

const pool = DATABASE_URL ? new Pool({
  connectionString: DATABASE_URL,
  ssl: process.env.PGSSLMODE === 'disable' ? false : { rejectUnauthorized: false },
  max: 5,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
}) : null;

const emptyState = () => ({
  bots: [{
    id: 'default',
    name: 'Default Bot',
    bot_token: '',
    secret_token: crypto.randomBytes(24).toString('hex'),
    active_script_id: null,
    enabled: true,
    env_json: {},
    updated_at: new Date().toISOString()
  }],
  scripts: [],
  kv_store: [],
  execution_logs: []
});

class Storage {
  constructor() {
    this.state = emptyState();
    this.writeQueue = Promise.resolve();
  }

  async init() {
    if (pool) {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS bots (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          bot_token TEXT NOT NULL DEFAULT '',
          secret_token TEXT NOT NULL,
          active_script_id TEXT,
          enabled BOOLEAN NOT NULL DEFAULT TRUE,
          env_json JSONB NOT NULL DEFAULT '{}'::jsonb,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );

        CREATE TABLE IF NOT EXISTS scripts (
          id TEXT PRIMARY KEY,
          bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
          title TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          code TEXT NOT NULL,
          version INTEGER NOT NULL DEFAULT 1,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );

        CREATE TABLE IF NOT EXISTS kv_store (
          bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
          script_id TEXT NOT NULL,
          k TEXT NOT NULL,
          v JSONB,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          PRIMARY KEY(bot_id, script_id, k)
        );

        CREATE TABLE IF NOT EXISTS execution_logs (
          id BIGSERIAL PRIMARY KEY,
          bot_id TEXT NOT NULL,
          script_id TEXT,
          script_title TEXT,
          status TEXT NOT NULL,
          duration_ms INTEGER NOT NULL DEFAULT 0,
          detail JSONB NOT NULL DEFAULT '{}'::jsonb,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );

        CREATE INDEX IF NOT EXISTS idx_logs_bot_created
        ON execution_logs(bot_id, created_at DESC);
      `);

      const { rows } = await pool.query(
        'SELECT COUNT(*)::int AS n FROM bots'
      );

      if (!rows[0].n) {
        const b = this.state.bots[0];

        await pool.query(
          `INSERT INTO bots
          (id,name,bot_token,secret_token,enabled,env_json)
          VALUES($1,$2,$3,$4,$5,$6)`,
          [
            b.id,
            b.name,
            process.env.DEFAULT_BOT_TOKEN || '',
            process.env.DEFAULT_SECRET_TOKEN || b.secret_token,
            true,
            {}
          ]
        );
      }
    } else {
      await fs.mkdir(DATA_DIR, { recursive: true });

      try {
        const raw = await fs.readFile(JSON_FILE, 'utf8');
        const parsed = JSON.parse(raw);
        this.state = { ...emptyState(), ...parsed };
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;

        if (process.env.DEFAULT_BOT_TOKEN) {
          this.state.bots[0].bot_token = process.env.DEFAULT_BOT_TOKEN;
        }

        if (process.env.DEFAULT_SECRET_TOKEN) {
          this.state.bots[0].secret_token = process.env.DEFAULT_SECRET_TOKEN;
        }

        await this.flush();
      }
    }
  }

  async flush() {
    if (pool) return;

    this.writeQueue = this.writeQueue.then(async () => {
      const tmp = `${JSON_FILE}.tmp`;

      await fs.writeFile(
        tmp,
        JSON.stringify(this.state, null, 2),
        { mode: 0o600 }
      );

      await fs.rename(tmp, JSON_FILE);
    });

    return this.writeQueue;
  }

  async all(table) {
    if (pool) {
      const sql = {
        bots: 'SELECT * FROM bots ORDER BY id',
        scripts: 'SELECT * FROM scripts ORDER BY updated_at DESC',
        execution_logs: 'SELECT * FROM execution_logs ORDER BY created_at DESC LIMIT 1000',
        kv_store: 'SELECT * FROM kv_store'
      }[table];

      const { rows } = await pool.query(sql);

      return rows.map(r => ({
        ...r,
        ...(table === 'bots'
          ? { env_json: parseJson(r.env_json, {}) }
          : {}),
        ...(table === 'execution_logs'
          ? { detail: parseJson(r.detail, {}) }
          : {}),
        ...(table === 'kv_store'
          ? { v: parseJson(r.v, null) }
          : {})
      }));
    }

    return structuredClone(this.state[table] || []);
  }

  async getBot(id) {
    if (pool) {
      const { rows } = await pool.query(
        'SELECT * FROM bots WHERE id=$1',
        [id]
      );

      return rows[0]
        ? { ...rows[0], env_json: parseJson(rows[0].env_json, {}) }
        : null;
    }

    return this.state.bots.find(x => x.id === id) || null;
  }

  async getScript(id) {
    if (pool) {
      const { rows } = await pool.query(
        'SELECT * FROM scripts WHERE id=$1',
        [id]
      );

      return rows[0] || null;
    }

    return this.state.scripts.find(x => x.id === id) || null;
  }

  async saveBot(b) {
    b.updated_at = new Date().toISOString();

    if (pool) {
      await pool.query(
        `INSERT INTO bots
        (id,name,bot_token,secret_token,active_script_id,enabled,env_json,updated_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,NOW())
        ON CONFLICT(id) DO UPDATE SET
          name=EXCLUDED.name,
          bot_token=EXCLUDED.bot_token,
          secret_token=EXCLUDED.secret_token,
          active_script_id=EXCLUDED.active_script_id,
          enabled=EXCLUDED.enabled,
          env_json=EXCLUDED.env_json,
          updated_at=NOW()`,
        [
          b.id,
          b.name,
          b.bot_token,
          b.secret_token,
          b.active_script_id,
          b.enabled,
          b.env_json || {}
        ]
      );
    } else {
      const i = this.state.bots.findIndex(x => x.id === b.id);

      if (i < 0) this.state.bots.push(b);
      else this.state.bots[i] = b;

      await this.flush();
    }

    return b;
  }

  async deleteBot(id) {
    if (pool) {
      await pool.query('DELETE FROM bots WHERE id=$1', [id]);
    } else {
      this.state.bots = this.state.bots.filter(x => x.id !== id);
      this.state.scripts = this.state.scripts.filter(x => x.bot_id !== id);
      this.state.kv_store = this.state.kv_store.filter(x => x.bot_id !== id);
      this.state.execution_logs = this.state.execution_logs.filter(x => x.bot_id !== id);
      await this.flush();
    }
  }

  async saveScript(s) {
    if (pool) {
      const { rows } = await pool.query(
        `INSERT INTO scripts
        (id,bot_id,title,description,code,version,updated_at)
        VALUES($1,$2,$3,$4,$5,1,NOW())
        ON CONFLICT(id) DO UPDATE SET
          title=EXCLUDED.title,
          description=EXCLUDED.description,
          code=EXCLUDED.code,
          version=scripts.version+1,
          updated_at=NOW()
        RETURNING *`,
        [s.id, s.bot_id, s.title, s.description, s.code]
      );

      return rows[0];
    }

    const i = this.state.scripts.findIndex(x => x.id === s.id);

    s.version = i < 0 ? 1 : this.state.scripts[i].version + 1;
    s.updated_at = new Date().toISOString();

    if (i < 0) this.state.scripts.push(s);
    else this.state.scripts[i] = s;

    await this.flush();
    return s;
  }

  async deleteScript(id) {
    if (pool) {
      await pool.query('DELETE FROM kv_store WHERE script_id=$1', [id]);
      await pool.query('DELETE FROM scripts WHERE id=$1', [id]);
    } else {
      this.state.scripts = this.state.scripts.filter(x => x.id !== id);
      this.state.kv_store = this.state.kv_store.filter(x => x.script_id !== id);

      for (const b of this.state.bots) {
        if (b.active_script_id === id) b.active_script_id = null;
      }

      await this.flush();
    }

    const bots = await this.all('bots');

    for (const b of bots) {
      if (b.active_script_id === id) {
        b.active_script_id = null;
        await this.saveBot(b);
      }
    }
  }

  async setActiveScript(botId, scriptId) {
    const b = await this.getBot(botId);

    if (!b) throw new Error('Bot không tồn tại');

    if (scriptId) {
      const s = await this.getScript(scriptId);

      if (!s || s.bot_id !== botId) {
        throw new Error('Script không thuộc Bot này');
      }
    }

    b.active_script_id = scriptId || null;
    return this.saveBot(b);
  }

  async kvGet(botId, scriptId, key) {
    if (pool) {
      const { rows } = await pool.query(
        'SELECT v FROM kv_store WHERE bot_id=$1 AND script_id=$2 AND k=$3',
        [botId, scriptId, key]
      );

      return rows.length ? parseJson(rows[0].v, null) : null;
    }

    const r = this.state.kv_store.find(
      x => x.bot_id === botId &&
        x.script_id === scriptId &&
        x.k === key
    );

    return r ? r.v : null;
  }

  async kvSet(botId, scriptId, key, value) {
    if (pool) {
      await pool.query(
        `INSERT INTO kv_store
        (bot_id,script_id,k,v,updated_at)
        VALUES($1,$2,$3,$4,NOW())
        ON CONFLICT(bot_id,script_id,k)
        DO UPDATE SET v=EXCLUDED.v,updated_at=NOW()`,
        [botId, scriptId, key, value]
      );
    } else {
      const i = this.state.kv_store.findIndex(
        x => x.bot_id === botId &&
          x.script_id === scriptId &&
          x.k === key
      );

      const r = {
        bot_id: botId,
        script_id: scriptId,
        k: key,
        v: value,
        updated_at: new Date().toISOString()
      };

      if (i < 0) this.state.kv_store.push(r);
      else this.state.kv_store[i] = r;

      await this.flush();
    }
  }

  async kvDelete(botId, scriptId, key) {
    if (pool) {
      await pool.query(
        'DELETE FROM kv_store WHERE bot_id=$1 AND script_id=$2 AND k=$3',
        [botId, scriptId, key]
      );
    } else {
      this.state.kv_store = this.state.kv_store.filter(
        x => !(x.bot_id === botId &&
          x.script_id === scriptId &&
          x.k === key)
      );

      await this.flush();
    }
  }

  async kvList(botId, scriptId) {
    if (pool) {
      const { rows } = await pool.query(
        'SELECT k,v,updated_at FROM kv_store WHERE bot_id=$1 AND script_id=$2 ORDER BY k',
        [botId, scriptId]
      );

      return rows.map(x => ({ ...x, v: parseJson(x.v, null) }));
    }

    return this.state.kv_store.filter(
      x => x.bot_id === botId && x.script_id === scriptId
    );
  }

  async addLog(log) {
    if (pool) {
      await pool.query(
        `INSERT INTO execution_logs
        (bot_id,script_id,script_title,status,duration_ms,detail)
        VALUES($1,$2,$3,$4,$5,$6)`,
        [
          log.bot_id,
          log.script_id,
          log.script_title,
          log.status,
          log.duration_ms,
          log.detail || {}
        ]
      );

      await pool.query(
        `DELETE FROM execution_logs
        WHERE bot_id=$1 AND id NOT IN (
          SELECT id FROM execution_logs
          WHERE bot_id=$1
          ORDER BY created_at DESC
          LIMIT $2
        )`,
        [log.bot_id, MAX_LOGS_PER_BOT]
      );
    } else {
      this.state.execution_logs.unshift({
        ...log,
        id: crypto.randomUUID(),
        created_at: new Date().toISOString()
      });

      const counts = {};

      this.state.execution_logs = this.state.execution_logs.filter(x => {
        counts[x.bot_id] = (counts[x.bot_id] || 0) + 1;
        return counts[x.bot_id] <= MAX_LOGS_PER_BOT;
      });

      await this.flush();
    }
  }

  async claimTransaction(botId, txId, value) {
    const key = `tx:${txId}`;

    if (pool) {
      const r = await pool.query(
        `INSERT INTO kv_store
        (bot_id,script_id,k,v,updated_at)
        VALUES($1,$2,$3,$4,NOW())
        ON CONFLICT(bot_id,script_id,k) DO NOTHING
        RETURNING k`,
        [botId, SYSTEM_KV_SCRIPT_ID, key, value]
      );

      return r.rowCount === 1;
    }

    if (this.state.kv_store.some(
      x => x.bot_id === botId &&
        x.script_id === SYSTEM_KV_SCRIPT_ID &&
        x.k === key
    )) {
      return false;
    }

    this.state.kv_store.push({
      bot_id: botId,
      script_id: SYSTEM_KV_SCRIPT_ID,
      k: key,
      v: value,
      updated_at: new Date().toISOString()
    });

    await this.flush();
    return true;
  }

  async backup() {
    return {
      bots: await this.all('bots'),
      scripts: await this.all('scripts'),
      kv_store: await this.all('kv_store'),
      created_at: new Date().toISOString(),
      format: 'zalo-bot-runner-backup-v1'
    };
  }
}

const db = new Storage();

function parseJson(v, fallback) {
  if (v == null) return fallback;
  if (typeof v === 'object') return v;

  try {
    return JSON.parse(v);
  } catch {
    return fallback;
  }
}

function safeId(v) {
  return typeof v === 'string' &&
    /^[a-zA-Z0-9_-]{1,64}$/.test(v);
}

function truncate(s, n = MAX_TEXT) {
  return String(s ?? '').slice(0, n);
}

function timingSafeEqualString(a, b) {
  const aa = crypto.createHash('sha256').update(String(a || '')).digest();
  const bb = crypto.createHash('sha256').update(String(b || '')).digest();
  return crypto.timingSafeEqual(aa, bb);
}

function adminAuth(req, res, next) {
  const key = req.get('x-admin-key') ||
    (req.get('authorization') || '').replace(/^Bearer\s+/i, '');

  if (!key || !timingSafeEqualString(key, ADMIN_PASS)) {
    return res.status(401).json({
      ok: false,
      error: 'Unauthorized'
    });
  }

  next();
}

async function zaloCall(bot, method, payload = {}) {
  if (!bot?.bot_token) {
    throw new Error(`Bot ${bot?.id || ''} chưa cấu hình bot_token`);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);

  try {
    const r = await fetch(
      `${ZALO_BASE}${encodeURIComponent(bot.bot_token)}/${method}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal
      }
    );

    const data = await r.json().catch(() => ({
      ok: false,
      description: `HTTP ${r.status}`
    }));

    if (!r.ok || data.ok === false) {
      throw new Error(
        data.description ||
        data.message ||
        `Zalo API HTTP ${r.status}`
      );
    }

    return data;
  } finally {
    clearTimeout(timer);
  }
}

function normalizeEvent(body) {
  const root = body || {};
  const raw = root.event || root.data || root.result || root;
  const message = raw.message || raw.result?.message || root.message || raw;
  const chat = raw.chat || message.chat || root.chat || {};
  const from = raw.from || message.from || raw.sender || message.sender || {};

  const type = String(
    raw.event_name ||
    raw.eventName ||
    root.event_name ||
    message.message_type ||
    message.type ||
    'message.text.received'
  ).toLowerCase();

  const content =
    message.text ??
    raw.text ??
    message.caption ??
    root.text ??
    '';

  const media = {
    photo_url: message.photo?.url || message.photo_url || raw.photo_url || null,
    sticker: message.sticker?.id || message.sticker_id || raw.sticker_id || null,
    sticker_url: message.sticker?.url || message.sticker_url || null,
    voice_url: message.voice?.url || message.voice_url || null,
    file_url: message.file?.url || message.file_url || null,
    file_name: message.file?.name || message.file_name || null,
    file_size: message.file?.size || message.file_size || null,
    link_url: message.link?.url || message.link_url || null,
    title: message.link?.title || message.title || null,
    description: message.link?.description || message.description || null,
    thumbnail_url: message.link?.thumbnail_url || message.thumbnail_url || null
  };

  const aliases = {
    chat_text: 'message.text.received',
    chat_photo: 'message.image.received',
    chat_sticker: 'message.sticker.received',
    chat_voice: 'message.voice.received',
    chat_file: 'message.file.received',
    chat_link: 'message.link.received'
  };

  const eventName = type.includes('.') ? type : (aliases[type] || type);

  return {
    eventName,
    messageType: message.message_type || raw.message_type || null,
    messageId: String(
      message.message_id ||
      message.id ||
      raw.message_id ||
      root.message_id ||
      raw.update_id ||
      ''
    ),
    chatId: String(
      chat.chat_id ||
      chat.id ||
      message.chat_id ||
      raw.chat_id ||
      root.chat_id ||
      ''
    ),
    chatType: String(
      chat.type ||
      message.chat_type ||
      raw.chat_type ||
      'PRIVATE'
    ).toUpperCase(),
    senderId: String(
      from.id ||
      from.user_id ||
      message.sender_id ||
      raw.sender_id ||
      root.sender_id ||
      ''
    ),
    senderName: String(
      from.display_name ||
      from.name ||
      message.sender_name ||
      raw.sender_name ||
      ''
    ),
    text: String(content || ''),
    media,
    isBot: Boolean(from.is_bot || raw.is_bot || false),
    raw: root
  };
}

async function runScript(bot, script, event, dryRun = false) {
  const started = Date.now();
  let outboundCalls = 0;
  let replied = false;

  const env = Object.freeze({ ...parseJson(bot.env_json, {}) });

  const outbound = async (method, payload = {}) => {
    outboundCalls++;

    if (dryRun) {
      return {
        ok: true,
        dry_run: true,
        method,
        payload
      };
    }

    return zaloCall(bot, method, payload);
  };

  const api = {
    getMe: () => zaloCall(bot, 'getMe', {}),
    getUpdates: (opts = {}) => zaloCall(bot, 'getUpdates', opts),
    setWebhook: (url, secret) =>
      zaloCall(bot, 'setWebhook', {
        url,
        secret_token: secret
      }),
    testWebhook: () => zaloCall(bot, 'testWebhook', {}),
    deleteWebhook: () => zaloCall(bot, 'deleteWebhook', {}),
    getWebhookInfo: () => zaloCall(bot, 'getWebhookInfo', {}),

    call: (method, payload = {}) => {
      const allowed = new Set([
        'sendMessage',
        'sendPhoto',
        'sendSticker',
        'sendVoice',
        'sendFile',
        'sendChatAction',
        'getMe',
        'getWebhookInfo',
        'setWebhook',
        'deleteWebhook',
        'testWebhook'
      ]);

      if (!allowed.has(String(method))) {
        throw new Error('Zalo method không được cho phép');
      }

      return outbound(String(method), payload);
    },

    sendMessage: (chatId, text, extra = {}) =>
      outbound('sendMessage', {
        chat_id: String(chatId),
        text: truncate(text),
        ...extra
      }),

    sendPhoto: (chatId, url, caption = '') =>
      outbound('sendPhoto', {
        chat_id: String(chatId),
        photo: url,
        caption: truncate(caption)
      }),

    sendSticker: (chatId, stickerId) =>
      outbound('sendSticker', {
        chat_id: String(chatId),
        sticker: String(stickerId)
      }),

    sendVoice: (chatId, voiceUrl) =>
      outbound('sendVoice', {
        chat_id: String(chatId),
        voice_url: voiceUrl
      }),

    sendFile: (chatId, url, fileName = '', caption = '') =>
      outbound('sendFile', {
        chat_id: String(chatId),
        file_url: url,
        file_name: truncate(fileName, 255),
        caption: truncate(caption)
      }),

    sendChatAction: (chatId, action = 'typing') =>
      outbound('sendChatAction', {
        chat_id: String(chatId),
        action
      })
  };

  const kv = {
    get: k => db.kvGet(bot.id, script.id, String(k)),
    set: (k, v) => db.kvSet(bot.id, script.id, String(k), v),
    del: k => db.kvDelete(bot.id, script.id, String(k)),
    delete: k => db.kvDelete(bot.id, script.id, String(k))
  };

  const safeFetch = async (url, opts = {}) => {
    const u = new URL(url);

    if (u.protocol !== 'https:') {
      throw new Error('Chỉ cho phép HTTPS');
    }

    const signal = AbortSignal.timeout(10000);
    return fetch(u, { ...opts, signal });
  };

  const reply = async (text, extra = {}) => {
    if (replied) {
      return {
        ok: true,
        duplicate_reply_ignored: true
      };
    }

    replied = true;
    return api.sendMessage(event.chatId, text, extra);
  };

  const sandbox = {
    api,
    kv,
    env,
    event,
    fetch: safeFetch,
    http: Object.freeze({ fetch: safeFetch }),
    console: Object.freeze({
      log: (...a) => console.log('[SCRIPT]', ...a),
      error: (...a) => console.error('[SCRIPT]', ...a)
    }),
    reply
  };

  const context = vm.createContext(sandbox, {
    name: `bot-${bot.id}-script-${script.id}`,
    codeGeneration: {
      strings: false,
      wasm: false
    }
  });

  const wrapped = `(async () => {\n${script.code}\n})()`;

  let timeout;

  try {
    const compiled = new vm.Script(wrapped, {
      filename: `${script.id}.vm.js`
    });

    const promise = compiled.runInContext(context, {
      timeout: 5000,
      breakOnSigint: true
    });

    await Promise.race([
      promise,
      new Promise((_, reject) => {
        timeout = setTimeout(
          () => reject(new Error('Async execution timeout (10s)')),
          10000
        );
      })
    ]);

    await db.addLog({
      bot_id: bot.id,
      script_id: script.id,
      script_title: script.title,
      status: dryRun ? 'dry_run' : 'success',
      duration_ms: Date.now() - started,
      detail: { outboundCalls }
    });

    return {
      ok: true,
      outboundCalls,
      duration_ms: Date.now() - started
    };
  } catch (e) {
    await db.addLog({
      bot_id: bot.id,
      script_id: script.id,
      script_title: script.title,
      status: 'error',
      duration_ms: Date.now() - started,
      detail: {
        error: String(e.message || e),
        outboundCalls
      }
    });

    throw e;
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

async function handleWebhook(req, res, botId) {
  try {
    const bot = await db.getBot(botId);

    if (
      !bot ||
      !timingSafeEqualString(
        req.get('x-bot-api-secret-token') || '',
        bot.secret_token || ''
      )
    ) {
      return res.status(401).json({ ok: false });
    }

    const event = normalizeEvent(req.body);

    res.status(200).json({ ok: true });

    setImmediate(async () => {
      try {
        if (event.isBot || !event.chatId) return;

        const key = event.messageId ||
          crypto.createHash('sha256')
            .update(JSON.stringify(req.body))
            .digest('hex');

        const now = Date.now();

        for (const [k, t] of seenMessages) {
          if (now - t > DEDUPE_TTL) seenMessages.delete(k);
        }

        if (seenMessages.has(`${botId}:${key}`)) return;

        seenMessages.set(`${botId}:${key}`, now);

        if (seenMessages.size > 500) {
          seenMessages.delete(seenMessages.keys().next().value);
        }

        if (!bot.enabled) return;

        if (
          OWNER_ADMIN_UID &&
          event.senderId === OWNER_ADMIN_UID &&
          event.text.trim() === '/scripts'
        ) {
          const scripts = (await db.all('scripts'))
            .filter(s => s.bot_id === botId);

          const lines = scripts.map(s =>
            `${s.id === bot.active_script_id ? '[ĐANG BẬT] ' : '[TẮT] '}${s.title} (${s.id})`
          );

          await zaloCall(bot, 'sendMessage', {
            chat_id: event.chatId,
            text: truncate(lines.join('\n') || 'Chưa có script.')
          });

          return;
        }

        if (
          OWNER_ADMIN_UID &&
          event.senderId === OWNER_ADMIN_UID &&
          event.text.trim().startsWith('/switch ')
        ) {
          const id = event.text.trim().slice(8).trim();
          const s = await db.getScript(id);

          if (s && s.bot_id === botId) {
            await db.setActiveScript(botId, id);

            await zaloCall(bot, 'sendMessage', {
              chat_id: event.chatId,
              text: `Đã bật script: ${s.title}`
            });
          } else {
            await zaloCall(bot, 'sendMessage', {
              chat_id: event.chatId,
              text: 'Không tìm thấy script thuộc bot này.'
            });
          }

          return;
        }

        if (!bot.active_script_id) return;

        const script = await db.getScript(bot.active_script_id);

        if (!script || script.bot_id !== botId) return;

        await runScript(bot, script, event, false);
      } catch (e) {
        console.error(`[WEBHOOK ${botId}]`, e);
      }
    });
  } catch (e) {
    console.error('Webhook ingress error:', e);

    if (!res.headersSent) {
      res.status(500).json({ ok: false });
    }
  }
}

async function handleMoneyReceived(req, res, botId = 'default') {
  const started = Date.now();

  try {
    const bot = await db.getBot(botId);

    if (!bot || !bot.enabled) {
      return res.status(404).json({
        ok: false,
        error: 'Bot not found or disabled'
      });
    }

    const secret = req.get('x-webhook-secret') || '';
    const expected = BANK_WEBHOOK_SECRET || bot.secret_token || '';

    if (!expected || !timingSafeEqualString(secret, expected)) {
      return res.status(401).json({
        ok: false,
        error: 'Invalid webhook secret'
      });
    }

    const body = req.body || {};
    const txId = String(body.txId || '').trim();
    const amount = Number(body.parsed?.amount);

    if (
      !txId ||
      txId.length > 128 ||
      !Number.isSafeInteger(amount) ||
      amount <= 0
    ) {
      return res.status(400).json({
        ok: false,
        error: 'Invalid payload or amount <= 0'
      });
    }

    if (
      processedTxCache.has(`${botId}:${txId}`) ||
      processingTx.has(`${botId}:${txId}`)
    ) {
      return res.status(200).json({
        ok: true,
        txId,
        duplicate: true
      });
    }

    const transaction = {
      txId,
      amount,
      orderCode: String(body.parsed?.orderCode || ''),
      packageName: String(body.packageName || ''),
      title: String(body.title || ''),
      content: truncate(body.content || '', MAX_TEXT),
      timestamp: String(body.timestamp || Date.now())
    };

    const claimed = await db.claimTransaction(botId, txId, transaction);

    if (!claimed) {
      processedTxCache.set(`${botId}:${txId}`, Date.now());

      return res.status(200).json({
        ok: true,
        txId,
        duplicate: true
      });
    }

    processingTx.add(`${botId}:${txId}`);

    const recipientUid = String(
      parseJson(bot.env_json, {}).ALERT_ADMIN_UID ||
      OWNER_ADMIN_UID ||
      'fddd835f9800715e2811'
    );

    let zaloSent = false;
    let scriptExecuted = false;

    const alertText = [
      '💰 BIẾN ĐỘNG SỐ DƯ',
      `Số tiền: +${amount.toLocaleString('vi-VN')} VNĐ`,
      `Mã đơn: ${transaction.orderCode || 'Không có'}`,
      `Nguồn: ${transaction.packageName || transaction.title || 'Không rõ'}`,
      `Thời gian: ${transaction.timestamp}`,
      `Nội dung: ${transaction.content}`
    ].join('\n');

    try {
      await zaloCall(bot, 'sendMessage', {
        chat_id: recipientUid,
        text: truncate(alertText)
      });

      zaloSent = true;
    } catch (e) {
      await db.kvDelete(
        botId,
        SYSTEM_KV_SCRIPT_ID,
        `tx:${txId}`
      );

      return res.status(502).json({
        ok: false,
        error: 'Failed to deliver message to Zalo Bot API'
      });
    }

    const script = bot.active_script_id
      ? await db.getScript(bot.active_script_id)
      : null;

    if (script && script.bot_id === botId) {
      const event = {
        eventName: 'MONEY_RECEIVED',
        messageType: 'MONEY_RECEIVED',
        messageId: `money-${txId}`,
        chatId: recipientUid,
        chatType: 'PRIVATE',
        senderId: recipientUid,
        senderName: 'Bank Watcher',
        text: alertText,
        media: {},
        money: transaction,
        isBot: false,
        raw: body
      };

      try {
        await runScript(bot, script, event, false);
        scriptExecuted = true;
      } catch (e) {
        console.error('[MONEY SCRIPT]', e.message);
      }
    }

    processedTxCache.set(`${botId}:${txId}`, Date.now());

    while (processedTxCache.size > 1000) {
      processedTxCache.delete(
        processedTxCache.keys().next().value
      );
    }

    await db.addLog({
      bot_id: botId,
      script_id: script?.id || null,
      script_title: 'Bank Money Received Hook',
      status: 'success',
      duration_ms: Date.now() - started,
      detail: {
        txId,
        amount,
        orderCode: transaction.orderCode,
        zaloSent,
        scriptExecuted
      }
    });

    return res.status(200).json({
      ok: true,
      txId,
      duplicate: false,
      zaloSent,
      scriptExecuted
    });
  } catch (e) {
    console.error('[MONEY RECEIVED]', e);

    return res.status(500).json({
      ok: false,
      error: 'Internal server error'
    });
  } finally {
    const txId = String(req.body?.txId || '');

    if (txId) {
      processingTx.delete(`${botId}:${txId}`);
    }
  }
}

app.post('/api/money-received', (req, res) =>
  handleMoneyReceived(req, res, 'default')
);

app.post('/api/money-received/:botId', (req, res) =>
  handleMoneyReceived(req, res, req.params.botId)
);

app.get('/health', async (_req, res) => {
  res.json({
    ok: true,
    uptime: process.uptime(),
    storage: pool ? 'postgres' : 'json',
    version: '3.0.0'
  });
});

app.post('/webhook', (req, res) =>
  handleWebhook(req, res, 'default')
);

app.post('/webhook/:botId', (req, res) =>
  handleWebhook(req, res, req.params.botId)
);

// Admin API
app.use('/api', adminAuth);

app.get('/api/overview', async (req, res) => {
  const bots = await db.all('bots');
  const botId = req.query.botId || bots[0]?.id;

  const scripts = (await db.all('scripts'))
    .filter(s => s.bot_id === botId);

  const logs = (await db.all('execution_logs'))
    .filter(l => l.bot_id === botId)
    .slice(0, 100);

  res.json({
    ok: true,
    bots,
    scripts,
    logs,
    selectedBotId: botId,
    storage: pool ? 'postgres' : 'json'
  });
});

app.post('/api/bots', async (req, res) => {
  const x = req.body || {};
  const id = x.id || `bot_${crypto.randomBytes(5).toString('hex')}`;

  if (!safeId(id)) {
    return res.status(400).json({
      ok: false,
      error: 'bot id chỉ gồm chữ, số, _ hoặc -; tối đa 64 ký tự'
    });
  }

  const old = await db.getBot(id);

  const b = {
    id,
    name: truncate(x.name || id, 100),
    bot_token: String(x.bot_token ?? old?.bot_token ?? ''),
    secret_token: String(
      x.secret_token ??
      old?.secret_token ??
      crypto.randomBytes(24).toString('hex')
    ),
    active_script_id: old?.active_script_id || null,
    enabled: x.enabled !== false,
    env_json: parseJson(x.env_json ?? old?.env_json ?? {}, {})
  };

  if (b.secret_token.length < 8 || b.secret_token.length > 256) {
    return res.status(400).json({
      ok: false,
      error: 'secret_token phải dài 8–256 ký tự'
    });
  }

  await db.saveBot(b);

  res.json({
    ok: true,
    bot: {
      ...b,
      bot_token: b.bot_token ? '[configured]' : ''
    }
  });
});

app.delete('/api/bots/:botId', async (req, res) => {
  if (req.params.botId === 'default') {
    return res.status(400).json({
      ok: false,
      error: 'Không xóa bot default'
    });
  }

  await db.deleteBot(req.params.botId);
  res.json({ ok: true });
});

app.post('/api/bots/:botId/zalo-sync', async (req, res) => {
  const bot = await db.getBot(req.params.botId);

  if (!bot) {
    return res.status(404).json({
      ok: false,
      error: 'Bot not found'
    });
  }

  const base = PUBLIC_URL || `${req.protocol}://${req.get('host')}`;

  if (!base.startsWith('https://')) {
    return res.status(400).json({
      ok: false,
      error: 'PUBLIC_URL phải là HTTPS public trên production'
    });
  }

  const me = await zaloCall(bot, 'getMe', {});

  const webhook = await zaloCall(bot, 'setWebhook', {
    url: `${base}/webhook/${encodeURIComponent(bot.id)}`,
    secret_token: bot.secret_token
  });

  res.json({ ok: true, me, webhook });
});

app.post('/api/scripts', async (req, res) => {
  const x = req.body || {};

  if (!safeId(x.bot_id) || !x.title || typeof x.code !== 'string') {
    return res.status(400).json({
      ok: false,
      error: 'Thiếu bot_id/title/code'
    });
  }

  const bot = await db.getBot(x.bot_id);

  if (!bot) {
    return res.status(404).json({
      ok: false,
      error: 'Bot not found'
    });
  }

  const id = x.id || `scr_${crypto.randomBytes(5).toString('hex')}`;

  if (!safeId(id)) {
    return res.status(400).json({
      ok: false,
      error: 'Script id không hợp lệ'
    });
  }

  if (x.code.length > 100000) {
    return res.status(413).json({
      ok: false,
      error: 'Script quá 100KB'
    });
  }

  const script = await db.saveScript({
    id,
    bot_id: x.bot_id,
    title: truncate(x.title, 120),
    description: truncate(x.description || '', 500),
    code: x.code
  });

  res.json({ ok: true, script });
});

app.delete('/api/scripts/:scriptId', async (req, res) => {
  await db.deleteScript(req.params.scriptId);
  res.json({ ok: true });
});

app.post('/api/bots/:botId/activate', async (req, res) => {
  const b = await db.setActiveScript(
    req.params.botId,
    req.body?.scriptId
  );

  res.json({ ok: true, bot: b });
});

app.post('/api/bots/:botId/test', async (req, res) => {
  const bot = await db.getBot(req.params.botId);

  if (!bot) {
    return res.status(404).json({
      ok: false,
      error: 'Bot not found'
    });
  }

  const script = req.body?.scriptId
    ? await db.getScript(req.body.scriptId)
    : await db.getScript(bot.active_script_id);

  if (!script || script.bot_id !== bot.id) {
    return res.status(404).json({
      ok: false,
      error: 'Script not found'
    });
  }

  const event = {
    eventName: 'message.text.received',
    messageType: 'CHAT_TEXT',
    messageId: 'dry-run',
    chatId: String(req.body.chatId || 'dry-run-chat'),
    chatType: String(req.body.chatType || 'PRIVATE'),
    senderId: String(req.body.senderId || 'dry-run-user'),
    senderName: 'Dry Run',
    text: String(req.body.text || 'Xin chào'),
    media: {},
    isBot: false,
    raw: {}
  };

  try {
    res.json({
      ok: true,
      result: await runScript(
        bot,
        script,
        event,
        req.body?.dryRun !== false
      )
    });
  } catch (e) {
    res.status(400).json({
      ok: false,
      error: e.message
    });
  }
});

app.get('/api/kv/:botId/:scriptId', async (req, res) => {
  res.json({
    ok: true,
    items: await db.kvList(
      req.params.botId,
      req.params.scriptId
    )
  });
});

app.delete('/api/kv/:botId/:scriptId/:key', async (req, res) => {
  await db.kvDelete(
    req.params.botId,
    req.params.scriptId,
    req.params.key
  );

  res.json({ ok: true });
});

app.get('/api/backup', async (_req, res) => {
  res.setHeader(
    'content-disposition',
    'attachment; filename="zalo-bot-backup.json"'
  );

  res.json(await db.backup());
});

app.post('/api/restore', async (req, res) => {
  const x = req.body;

  if (
    !x ||
    !Array.isArray(x.bots) ||
    !Array.isArray(x.scripts) ||
    !Array.isArray(x.kv_store)
  ) {
    return res.status(400).json({
      ok: false,
      error: 'Backup payload không hợp lệ'
    });
  }

  // Restore is merge/upsert; secrets and tokens remain sensitive.
  // Validate IDs before writing.
  for (const b of x.bots) {
    if (!safeId(b.id) || !b.secret_token) continue;

    await db.saveBot({
      ...b,
      env_json: parseJson(b.env_json, {})
    });
  }

  for (const s of x.scripts) {
    if (
      !safeId(s.id) ||
      !safeId(s.bot_id) ||
      typeof s.code !== 'string' ||
      !(await db.getBot(s.bot_id))
    ) {
      continue;
    }

    await db.saveScript(s);
  }

  for (const k of x.kv_store) {
    if (
      safeId(k.bot_id) &&
      safeId(k.script_id) &&
      typeof k.k === 'string'
    ) {
      await db.kvSet(k.bot_id, k.script_id, k.k, k.v);
    }
  }

  res.json({ ok: true });
});

const dashboard = String.raw`<!doctype html>
<html lang="vi">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Zalo Bot Runner</title>
<style>
:root{
  color-scheme:dark;
  --bg:#0b1020;
  --panel:#121a2b;
  --line:#26344d;
  --muted:#9aabc4;
  --text:#edf3ff;
  --blue:#6d9eff;
  --green:#45c99a;
  --red:#ff7373
}
*{box-sizing:border-box}
body{
  margin:0;
  background:var(--bg);
  color:var(--text);
  font:14px system-ui,Segoe UI,sans-serif
}
header{
  padding:18px 22px;
  border-bottom:1px solid var(--line);
  display:flex;
  gap:12px;
  align-items:center;
  justify-content:space-between;
  flex-wrap:wrap
}
h1{font-size:19px;margin:0}
main{
  max-width:1300px;
  margin:auto;
  padding:18px;
  display:grid;
  grid-template-columns:300px 1fr;
  gap:16px
}
.panel{
  background:var(--panel);
  border:1px solid var(--line);
  border-radius:12px;
  padding:14px;
  min-width:0
}
.stack{display:grid;gap:10px}
.row{
  display:flex;
  gap:8px;
  align-items:center;
  flex-wrap:wrap
}
input,textarea,select{
  width:100%;
  background:#0a1221;
  color:var(--text);
  border:1px solid var(--line);
  border-radius:8px;
  padding:10px;
  font:inherit
}
textarea{
  min-height:190px;
  resize:vertical;
  font:13px ui-monospace,monospace
}
button{
  background:#284d88;
  color:white;
  border:0;
  border-radius:8px;
  padding:9px 12px;
  font-weight:650;
  cursor:pointer
}
button.secondary{background:#26344d}
button.danger{background:#853e4a}
.muted{color:var(--muted)}
.item{
  padding:10px;
  border:1px solid var(--line);
  border-radius:8px;
  cursor:pointer;
  margin-top:8px
}
.item.active{
  border-color:var(--blue);
  background:#172642
}
.tabs{
  display:flex;
  gap:8px;
  flex-wrap:wrap;
  margin-bottom:12px
}
.tab{background:#202c41}
.tab.on{background:#315b9a}
.hidden{display:none}
.status{color:var(--green)}
pre{
  white-space:pre-wrap;
  overflow-wrap:anywhere;
  background:#0a1221;
  padding:10px;
  border-radius:8px;
  max-height:260px;
  overflow:auto
}
.grid2{
  display:grid;
  grid-template-columns:1fr 1fr;
  gap:10px
}
@media(max-width:800px){
  main{
    grid-template-columns:1fr;
    padding:10px
  }
  .grid2{grid-template-columns:1fr}
}
</style>
</head>
<body>
<header>
  <div>
    <h1>🤖 Zalo Bot Runner <span class="muted">v3.0.0</span></h1>
    <div class="muted">
      Multi-Bot · Multi-Script · Webhook · VM Runner · Bank Hook
    </div>
  </div>

  <div class="row">
    <input id="key" placeholder="ADMIN_PASS" style="width:210px">
    <button onclick="saveKey()">Kết nối</button>
    <button class="secondary" onclick="backup()">Backup JSON</button>
  </div>
</header>

<main>
  <aside class="panel">
    <div class="row" style="justify-content:space-between">
      <b>Danh sách Bot</b>
      <button onclick="newBot()">+ Bot</button>
    </div>

    <div id="bots"></div>

    <hr style="border-color:var(--line);margin:16px 0">

    <b>Script</b>
    <div id="scripts"></div>

    <button
      style="width:100%;margin-top:10px"
      onclick="newScript()"
    >+ Tạo script</button>
  </aside>

  <section class="panel">
    <div class="tabs">
      <button class="tab on" data-tab="editor"
        onclick="tab('editor',this)">Code Editor</button>

      <button class="tab" data-tab="bot"
        onclick="tab('bot',this)">Cấu hình Bot</button>

      <button class="tab" data-tab="test"
        onclick="tab('test',this)">Dry Run</button>

      <button class="tab" data-tab="logs"
        onclick="tab('logs',this)">Logs</button>

      <button class="tab" data-tab="kv"
        onclick="tab('kv',this)">KV</button>
    </div>

    <div id="notice" class="muted">Chưa kết nối.</div>

    <div id="editor" class="stack">
      <div class="grid2">
        <input id="scriptTitle" placeholder="Tên script">
        <input id="scriptId" placeholder="Script ID (tự tạo nếu trống)">
      </div>

      <input id="scriptDesc" placeholder="Mô tả">

      <textarea
        id="code"
        spellcheck="false"
        placeholder="// event, api, kv, env, fetch, reply được cung cấp"
      ></textarea>

      <div class="row">
        <button onclick="saveScript()">Lưu script</button>
        <button class="secondary" onclick="activate()">Kích hoạt</button>
        <button class="danger" onclick="deleteScript()">Xóa script</button>
      </div>

      <div class="muted">
        SDK: api.sendMessage(chatId,text), api.sendPhoto(...),
        api.sendSticker(...), api.sendFile(...), api.sendVoice(...),
        api.sendChatAction(...), kv.get/set/delete, reply(text).
        Chỉ chạy script do bạn tin cậy.
      </div>
    </div>

    <div id="bot" class="stack hidden">
      <input id="botId" placeholder="Bot ID">
      <input id="botName" placeholder="Tên Bot">
      <input id="botToken" placeholder="Zalo Bot Token">
      <input id="secretToken" placeholder="Webhook secret (8–256 ký tự)">

      <textarea
        id="envJson"
        placeholder='{"GEMINI_API_KEY":"..."}'
        style="min-height:90px"
      ></textarea>

      <label>
        <input
          type="checkbox"
          id="botEnabled"
          checked
          style="width:auto"
        >
        Bot đang bật
      </label>

      <div class="row">
        <button onclick="saveBot()">Lưu cấu hình</button>
        <button class="secondary" onclick="syncBot()">Zalo Sync</button>
        <button class="danger" onclick="deleteBot()">Xóa Bot</button>
      </div>

      <div class="muted">
        Webhook: <code>/webhook/&lt;botId&gt;</code>.
        Không chia sẻ Token hoặc Admin Key.
      </div>
    </div>

    <div id="test" class="stack hidden">
      <textarea
        id="testText"
        style="min-height:100px"
        placeholder="Nội dung giả lập"
      ></textarea>

      <input id="testChat" placeholder="Chat ID giả lập (tùy chọn)">

      <label>
        <input
          type="checkbox"
          id="dryRun"
          checked
          style="width:auto"
        >
        Dry Run (chặn gửi thật)
      </label>

      <button onclick="runTest()">Chạy thử</button>
      <pre id="testResult"></pre>
    </div>

    <div id="logs" class="stack hidden">
      <button onclick="refresh()">Tải logs</button>
      <pre id="logResult"></pre>
    </div>

    <div id="kv" class="stack hidden">
      <button onclick="loadKv()">Tải KV</button>
      <pre id="kvResult"></pre>
    </div>
  </section>
</main>

<script>
let K = sessionStorage.getItem('zbr_key') || '';
let data = null;
let botId = 'default';
let scriptId = null;

const $ = id => document.getElementById(id);

function saveKey() {
  K = $('key').value.trim();
  sessionStorage.setItem('zbr_key', K);
  refresh();
}

async function req(url, method = 'GET', body) {
  const r = await fetch(url, {
    method,
    headers: {
      'content-type': 'application/json',
      'x-admin-key': K
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });

  const j = await r.json().catch(() => ({
    error: 'Invalid response'
  }));

  if (!r.ok) throw Error(j.error || r.statusText);

  return j;
}

function msg(s) {
  $('notice').textContent = s;
}

async function refresh() {
  try {
    if (K) $('key').value = K;

    data = await req(
      '/api/overview?botId=' + encodeURIComponent(botId)
    );

    botId = data.selectedBotId || botId;

    render();
    msg('Đã kết nối · ' + data.storage);
  } catch (e) {
    msg('Lỗi: ' + e.message);
  }
}

function render() {
  $('bots').innerHTML = '';

  for (const b of data.bots) {
    const d = document.createElement('div');

    d.className = 'item ' + (b.id === botId ? 'active' : '');
    d.textContent =
      (b.enabled ? '🟢 ' : '⚪ ') + b.name + ' · ' + b.id;

    d.onclick = () => {
      botId = b.id;
      scriptId = null;
      refresh();
    };

    $('bots').append(d);
  }

  $('scripts').innerHTML = '';

  for (const s of data.scripts) {
    const d = document.createElement('div');

    d.className = 'item ' + (s.id === scriptId ? 'active' : '');

    d.textContent =
      (s.id === data.bots.find(b => b.id === botId)?.active_script_id
        ? '▶ '
        : '') +
      s.title +
      ' · ' +
      s.id;

    d.onclick = () => selectScript(s);

    $('scripts').append(d);
  }

  $('logResult').textContent = JSON.stringify(data.logs, null, 2);

  const b = data.bots.find(x => x.id === botId);

  if (b) fillBot(b);
}

function selectScript(s) {
  scriptId = s.id;
  $('scriptId').value = s.id;
  $('scriptTitle').value = s.title;
  $('scriptDesc').value = s.description || '';
  $('code').value = s.code;
  render();
}

function fillBot(b) {
  $('botId').value = b.id;
  $('botName').value = b.name;
  $('botToken').value = '';

  $('botToken').placeholder = b.bot_token
    ? 'Token đã lưu (để trống để giữ nguyên)'
    : 'Zalo Bot Token';

  $('secretToken').value = b.secret_token;
  $('envJson').value = JSON.stringify(b.env_json || {}, null, 2);
  $('botEnabled').checked = b.enabled;
}

function tab(id, el) {
  document.querySelectorAll('[data-tab]').forEach(x => {
    x.classList.remove('on');
  });

  el.classList.add('on');

  ['editor', 'bot', 'test', 'logs', 'kv'].forEach(x => {
    $(x).classList.toggle('hidden', x !== id);
  });
}

async function newBot() {
  const id = prompt('Bot ID (a-z, 0-9, _ -):');

  if (!id) return;

  await req('/api/bots', 'POST', {
    id,
    name: id,
    bot_token: '',
    secret_token: crypto.randomUUID().replaceAll('-', ''),
    enabled: true,
    env_json: {}
  });

  botId = id;
  refresh();
}

function newScript() {
  scriptId = null;
  $('scriptId').value = '';
  $('scriptTitle').value = '';
  $('scriptDesc').value = '';

  $('code').value =
    '// Ví dụ:\nawait reply("Xin chào! Tôi là bot.");';
}

async function saveScript() {
  const j = await req('/api/scripts', 'POST', {
    id: $('scriptId').value || undefined,
    bot_id: botId,
    title: $('scriptTitle').value,
    description: $('scriptDesc').value,
    code: $('code').value
  });

  scriptId = j.script.id;
  $('scriptId').value = scriptId;

  msg('Đã lưu script ' + scriptId);
  await refresh();
}

async function activate() {
  if (!scriptId) {
    throw msg('Hãy lưu script trước');
  }

  await req('/api/bots/' + botId + '/activate', 'POST', {
    scriptId
  });

  msg('Đã kích hoạt');
  refresh();
}

async function deleteScript() {
  if (!scriptId || !confirm('Xóa script?')) return;

  await req('/api/scripts/' + scriptId, 'DELETE');

  scriptId = null;
  newScript();
  refresh();
}

async function saveBot() {
  let env;

  try {
    env = JSON.parse($('envJson').value || '{}');
  } catch {
    throw msg('env_json không hợp lệ');
  }

  const old = data.bots.find(x => x.id === botId);

  await req('/api/bots', 'POST', {
    id: $('botId').value,
    name: $('botName').value,
    bot_token: $('botToken').value || old?.bot_token || '',
    secret_token: $('secretToken').value,
    enabled: $('botEnabled').checked,
    env_json: env
  });

  botId = $('botId').value;

  msg('Đã lưu bot');
  refresh();
}

async function syncBot() {
  try {
    const j = await req(
      '/api/bots/' + botId + '/zalo-sync',
      'POST',
      {}
    );

    msg(
      'Zalo Sync thành công: ' +
      JSON.stringify(j.webhook?.result?.verification || j.webhook)
    );
  } catch (e) {
    msg('Sync lỗi: ' + e.message);
  }
}

async function deleteBot() {
  if (
    botId === 'default' ||
    !confirm('Xóa bot và toàn bộ script/KV/log?')
  ) {
    return;
  }

  await req('/api/bots/' + botId, 'DELETE');

  botId = 'default';
  refresh();
}

async function runTest() {
  try {
    $('testResult').textContent = JSON.stringify(
      await req('/api/bots/' + botId + '/test', 'POST', {
        scriptId,
        text: $('testText').value,
        chatId: $('testChat').value,
        dryRun: $('dryRun').checked
      }),
      null,
      2
    );
  } catch (e) {
    $('testResult').textContent = e.message;
  }
}

async function loadKv() {
  $('kvResult').textContent = JSON.stringify(
    await req('/api/kv/' + botId + '/' + scriptId),
    null,
    2
  );
}

async function backup() {
  try {
    const r = await fetch('/api/backup', {
      headers: { 'x-admin-key': K }
    });

    if (!r.ok) throw Error('Backup failed');

    const blob = await r.blob();
    const a = document.createElement('a');

    a.href = URL.createObjectURL(blob);
    a.download = 'zalo-bot-backup.json';
    a.click();

    URL.revokeObjectURL(a.href);
  } catch (e) {
    msg(e.message);
  }
}

if (K) refresh();
</script>
</body>
</html>`;

app.get('/', (_req, res) => {
  res.type('html').send(dashboard);
});

app.use((err, _req, res, _next) => {
  console.error(err);

  res.status(500).json({
    ok: false,
    error: 'Internal server error'
  });
});

(async () => {
  await db.init();

  app.listen(PORT, '0.0.0.0', () => {
    console.log(
      `Zalo Bot Runner v3.0.0 listening on ${PORT}; storage=${pool ? 'postgres' : 'json'}`
    );
  });
})().catch(e => {
  console.error('Startup failed:', e);
  process.exit(1);
});

process.on('SIGTERM', async () => {
  try {
    if (pool) await pool.end();
  } finally {
    process.exit(0);
  }
});
