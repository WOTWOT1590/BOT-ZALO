const vm = require('node:vm');
const crypto = require('node:crypto');
const config = require('../config/env');
const { query } = require('../db/pool');

function isPrivateOrLocalHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '0.0.0.0' ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }
  // Private IPv4 ranges: 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 169.254.0.0/16
  if (/^10\./.test(host) || /^192\.168\./.test(host) || /^169\.254\./.test(host)) {
    return true;
  }
  const m172 = host.match(/^172\.(\d+)\./);
  if (m172) {
    const second = parseInt(m172[1], 10);
    if (second >= 16 && second <= 31) return true;
  }
  return false;
}

function createBotUtils() {
  return Object.freeze({
    randomKey(prefix = 'KEY', length = 8) {
      const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
      const bytes = crypto.randomBytes(Math.min(Math.max(length, 4), 32));
      let out = '';
      for (let i = 0; i < bytes.length; i++) {
        out += chars[bytes[i] % chars.length];
      }
      return prefix ? `${prefix}-${out}` : out;
    },
    formatVND(amount) {
      return `${Number(amount || 0).toLocaleString('vi-VN')}đ`;
    },
    buildVietQR({ bankId = 'MB', accountNo = '', amount = 0, addInfo = '', accountName = '' } = {}) {
      const params = new URLSearchParams();
      if (amount) params.set('amount', String(amount));
      if (addInfo) params.set('addInfo', String(addInfo));
      if (accountName) params.set('accountName', String(accountName));
      const cleanBank = encodeURIComponent(String(bankId).trim());
      const cleanAcc = encodeURIComponent(String(accountNo).trim());
      return `https://img.vietqr.io/image/${cleanBank}-${cleanAcc}-compact2.png?${params.toString()}`;
    },
    sha256(data) {
      return crypto.createHash('sha256').update(String(data)).digest('hex');
    },
    hmacSha256(secret, data) {
      return crypto.createHmac('sha256', String(secret)).update(String(data)).digest('hex');
    },
  });
}

function createKvStore(botId, memoryFallback = null) {
  if (memoryFallback) {
    return Object.freeze({
      async get(key) {
        return memoryFallback.has(key) ? structuredClone(memoryFallback.get(key)) : null;
      },
      async set(key, value) {
        memoryFallback.set(String(key), structuredClone(value));
        return true;
      },
      async del(key) {
        return memoryFallback.delete(String(key));
      },
    });
  }

  return Object.freeze({
    async get(key) {
      const { rows } = await query(
        'SELECT value FROM bot_kv WHERE bot_id = $1 AND key = $2',
        [botId, String(key).slice(0, 200)]
      );
      return rows[0] ? rows[0].value : null;
    },
    async set(key, value) {
      await query(
        `INSERT INTO bot_kv (bot_id, key, value, updated_at)
         VALUES ($1, $2, $3::jsonb, NOW())
         ON CONFLICT (bot_id, key)
         DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
        [botId, String(key).slice(0, 200), JSON.stringify(value ?? null)]
      );
      return true;
    },
    async del(key) {
      await query('DELETE FROM bot_kv WHERE bot_id = $1 AND key = $2', [
        botId,
        String(key).slice(0, 200),
      ]);
      return true;
    },
  });
}

function createSafeHttp() {
  return Object.freeze({
    async fetchJson(url, options = {}) {
      const parsed = new URL(String(url));
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        throw new Error('Only http/https protocols are allowed');
      }
      if (isPrivateOrLocalHost(parsed.hostname)) {
        throw new Error('Access to local/private network hosts is blocked');
      }
      const method = (options.method || 'GET').toUpperCase();
      const headers = { ...(options.headers || {}) };
      let body = options.body;
      if (body && typeof body === 'object') {
        body = JSON.stringify(body);
        if (!headers['Content-Type'] && !headers['content-type']) {
          headers['Content-Type'] = 'application/json';
        }
      }
      const resp = await fetch(parsed.toString(), {
        method,
        headers,
        body,
        signal: AbortSignal.timeout(Math.min(Number(options.timeoutMs) || 3000, 5000)),
      });
      const text = await resp.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
      return { ok: resp.ok, status: resp.status, data: json ?? text };
    },
  });
}

/**
 * Executes bot handler code inside an isolated node:vm sandbox.
 */
async function runBotInSandbox({ bot, event, memoryKv = null }) {
  const startedAt = Date.now();
  const timeoutMs = Math.min(
    Math.max(Number(bot.timeout_ms) || config.vmDefaultTimeoutMs, 200),
    config.vmMaxTimeoutMs
  );

  const replies = [];
  const logs = [];

  const captureLog = (level) => (...args) => {
    const line = args
      .map((a) => {
        if (typeof a === 'string') return a;
        try {
          return JSON.stringify(a);
        } catch {
          return String(a);
        }
      })
      .join(' ');
    logs.push(`[${level}] ${line}`);
  };

  const sandboxConsole = Object.freeze({
    log: captureLog('LOG'),
    info: captureLog('INFO'),
    warn: captureLog('WARN'),
    error: captureLog('ERROR'),
  });

  const reply = (text, extra = undefined) => {
    const entry = { text: String(text ?? '') };
    if (extra && typeof extra === 'object') {
      entry.extra = extra;
    }
    replies.push(entry);
    return entry;
  };

  const sandboxGlobal = {
    event: structuredClone(event),
    reply,
    kv: createKvStore(bot.id, memoryKv),
    utils: createBotUtils(),
    http: createSafeHttp(),
    console: sandboxConsole,
    JSON,
    Math,
    Date,
    URL,
    URLSearchParams,
    setTimeout: undefined,
    setInterval: undefined,
    process: undefined,
    require: undefined,
    global: undefined,
    globalThis: undefined,
  };

  const context = vm.createContext(sandboxGlobal, {
    name: `bot:${bot.slug || 'sandbox'}`,
    codeGeneration: { strings: false, wasm: false },
  });

  const wrappedCode = `
    (async function __botHandler() {
      "use strict";
      ${bot.code || ''}
    })()
  `;

  try {
    const script = new vm.Script(wrappedCode, {
      filename: `bot-${bot.slug || 'handler'}.js`,
    });
    const execPromise = script.runInContext(context, { timeout: timeoutMs });

    let timerId;
    const timeoutPromise = new Promise((_, reject) => {
      timerId = setTimeout(() => {
        reject(new Error(`Bot execution timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    });

    const returnValue = await Promise.race([execPromise, timeoutPromise]).finally(() => {
      clearTimeout(timerId);
    });

    return {
      ok: true,
      replies,
      returnValue: returnValue === undefined ? null : returnValue,
      consoleOutput: logs.join('\n'),
      durationMs: Date.now() - startedAt,
    };
  } catch (err) {
    return {
      ok: false,
      replies,
      consoleOutput: logs.join('\n'),
      error: err.message || String(err),
      durationMs: Date.now() - startedAt,
    };
  }
}

module.exports = {
  runBotInSandbox,
  createBotUtils,
};
