#!/usr/bin/env node
'use strict';
/**
 * ZALO BOT VM RUNNER — server.js v2.2 (Multi-Bot & Multi-Script, Event-Driven VM Runner)
 * Node.js >= 20 · Express · PostgreSQL (pg) hoặc JSON local · vm Sandbox (chạy trong worker thread có timeout cứng)
 *
 *  Control Plane : REST /api/* (header x-admin-key) + giao diện public/index.html (đa bot, code editor, dry-run, KV, log)
 *  Data Plane    : POST /webhook , /webhook/:botId  (X-Bot-Api-Secret-Token) → trả 200 ngay → chạy script active trong sandbox
 *  TTS proxy     : GET /tts/google.aac (Google Translate TTS → ffmpeg → ADTS AAC) cho Zalo sendVoice
 *
 *  ENV:  PORT (3000) · DATABASE_URL (trống = lưu data/bot_manager.json) · ADMIN_PASS (mặc định NMT-BOT-ZALO-11) · OWNER_ADMIN_UID ·
 *        PUBLIC_URL (mặc định RENDER_EXTERNAL_URL) · DEFAULT_BOT_TOKEN · DEFAULT_SECRET_TOKEN (alias: ZALO_BOT_TOKEN / ZALO_SECRET_TOKEN) ·
 *        GEMINI_API_KEY (tự đưa vào env_json của bot default) · ENCRYPTION_KEY (tuỳ chọn: mã hóa token/secret/env khi lưu) · DATA_DIR · PGSSL=on|off
 */
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');
const vm = require('vm');
const crypto = require('crypto');
const dns = require('dns');
const net = require('net');
const http = require('http');
const https = require('https');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const VERSION = '2.2.0';
const SYNC_TIMEOUT_MS = 5000, ASYNC_TIMEOUT_MS = 15000;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const clamp = (n, lo, hi, def) => { n = Number(n); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, Math.floor(n))) : def; };
const sha256 = s => crypto.createHash('sha256').update(String(s)).digest();
/** So sánh hằng-thời-gian (băm SHA-256 hai vế rồi timingSafeEqual → không lộ độ dài). */
const safeEq = (a, b) => crypto.timingSafeEqual(sha256(a), sha256(b));
const randHex = n => crypto.randomBytes(n).toString('hex');
const redact = (text, secrets) => { let s = String(text); for (const x of secrets) if (x && String(x).length >= 6) s = s.split(String(x)).join('***'); return s; };
const truncateZaloText = (t, n = 2000) => { t = String(t == null ? '' : t); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
const MASK = '********';
const maskToken = t => (t ? '••••' + String(t).slice(-4) : '');
const isMasked = v => typeof v === 'string' && (v === MASK || v.startsWith('••••'));
const ID_RE = /^[a-z0-9][a-z0-9_-]{1,39}$/;

// ═══════════════════════════ CẤU HÌNH ═══════════════════════════
function loadConfig() {
  return {
    port: Number(process.env.PORT) || 3000,
    adminPass: process.env.ADMIN_PASS || process.env.ADMIN_KEY || 'NMT-BOT-ZALO-11',
    adminPassIsDefault: !process.env.ADMIN_PASS && !process.env.ADMIN_KEY,
    ownerUid: process.env.OWNER_ADMIN_UID || 'fddd835f9800715e2811',
    publicUrl: String(process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/+$/, ''),
    defaultToken: (process.env.DEFAULT_BOT_TOKEN || process.env.ZALO_BOT_TOKEN || '').trim(),
    defaultSecret: (process.env.DEFAULT_SECRET_TOKEN || process.env.ZALO_SECRET_TOKEN || '').trim(),
    geminiKey: (process.env.GEMINI_API_KEY || '').trim(),
  };
}
/** Thư mục dữ liệu JSON: tự lùi nếu không ghi được (tránh sập EACCES khi cấu hình sai). */
function pickDataDir(notes) {
  const cands = [process.env.DATA_DIR, path.join(__dirname, 'data'), path.join(os.tmpdir(), 'zalo-bot-runner')].filter(Boolean);
  for (const d of cands) {
    try { fs.mkdirSync(d, { recursive: true }); const t = path.join(d, '.w'); fs.writeFileSync(t, '1'); fs.unlinkSync(t); if (d !== cands[0]) notes.push(`Không ghi được ${cands[0]} → dùng ${d}`); return d; }
    catch (e) { notes.push(`Không ghi được ${d} (${e.code || e.message})`); }
  }
  throw new Error('Không có thư mục nào ghi được để lưu dữ liệu JSON.');
}

// ═══════════════════════════ MÃ HÓA KHI LƯU (tuỳ chọn, bật bằng ENCRYPTION_KEY) ═══════════════════════════
let ENC_KEY = null;
if (process.env.ENCRYPTION_KEY && process.env.ENCRYPTION_KEY.length >= 16) ENC_KEY = crypto.scryptSync(process.env.ENCRYPTION_KEY, 'zalo-bot-runner/v1', 32);
function seal(plain) {
  plain = plain == null ? '' : String(plain); if (!ENC_KEY || plain === '') return plain;
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', ENC_KEY, iv), enc = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return 'enc:v1:' + [iv, c.getAuthTag(), enc].map(b => b.toString('base64')).join(':');
}
function open(blob) {
  blob = blob == null ? '' : String(blob); if (!blob.startsWith('enc:v1:')) return blob;
  if (!ENC_KEY) throw new Error('Dữ liệu đã mã hóa nhưng thiếu ENCRYPTION_KEY');
  const [, , iv, tag, enc] = blob.split(':'), d = crypto.createDecipheriv('aes-256-gcm', ENC_KEY, Buffer.from(iv, 'base64')); d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(enc, 'base64')), d.final()]).toString('utf8');
}
const parseEnv = s => { try { const o = JSON.parse(s || '{}'); return o && typeof o === 'object' && !Array.isArray(o) ? o : {}; } catch (e) { return {}; } };

// ═══════════════════════════ STORAGE ENGINE: PostgreSQL / JSON local ═══════════════════════════
// Mọi hàm trả về đối tượng "thô" (token đã giải mã). Lớp API tự che (mask) trước khi gửi ra giao diện.
const PG_SCHEMA = `
CREATE TABLE IF NOT EXISTS bots (
  id TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', bot_token TEXT NOT NULL DEFAULT '', secret_token TEXT NOT NULL DEFAULT '',
  active_script_id TEXT, enabled BOOLEAN NOT NULL DEFAULT true, env_json TEXT NOT NULL DEFAULT '{}', updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS scripts (
  id TEXT PRIMARY KEY, bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE, title TEXT NOT NULL DEFAULT '', description TEXT NOT NULL DEFAULT '',
  code TEXT NOT NULL DEFAULT '', version INT NOT NULL DEFAULT 1, updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS scripts_bot_idx ON scripts (bot_id);
CREATE TABLE IF NOT EXISTS kv_store (
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE, script_id TEXT NOT NULL, k TEXT NOT NULL, v JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (bot_id, script_id, k));
CREATE TABLE IF NOT EXISTS execution_logs (
  id BIGSERIAL PRIMARY KEY, bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE, script_id TEXT, script_title TEXT,
  status TEXT NOT NULL, duration_ms INT NOT NULL DEFAULT 0, detail TEXT NOT NULL DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS execution_logs_bot_idx ON execution_logs (bot_id, id DESC);`;
const KV_MAX_BYTES = 65536, KV_MAX_KEYS = 5000, LOG_KEEP = 200;

class PgStorage {
  constructor(url) {
    const { Pool } = require('pg');
    this.pool = new Pool({ connectionString: url, ssl: process.env.PGSSL === 'off' ? false : (process.env.PGSSL === 'on' || /\.(render|neon|supabase)\.|sslmode=require/i.test(url) ? { rejectUnauthorized: false } : false), max: Number(process.env.PG_POOL_MAX) || 10, idleTimeoutMillis: 30000 });
    this.pool.on('error', e => console.error('[pg]', e.message)); this.kind = 'postgres'; this.logCount = new Map();
  }
  q(t, p) { return this.pool.query(t, p); }
  async init() { await this.q(PG_SCHEMA); }
  async close() { await this.pool.end(); }
  botFrom(r) { return r && { id: r.id, name: r.name, bot_token: open(r.bot_token), secret_token: open(r.secret_token), active_script_id: r.active_script_id, enabled: r.enabled, env_json: open(r.env_json), updated_at: r.updated_at }; }
  async listBots() { return (await this.q('SELECT * FROM bots ORDER BY id')).rows.map(r => this.botFrom(r)); }
  async getBot(id) { return this.botFrom((await this.q('SELECT * FROM bots WHERE id=$1', [id])).rows[0]); }
  async saveBot(b) {
    await this.q(`INSERT INTO bots(id,name,bot_token,secret_token,active_script_id,enabled,env_json,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,now())
      ON CONFLICT (id) DO UPDATE SET name=EXCLUDED.name, bot_token=EXCLUDED.bot_token, secret_token=EXCLUDED.secret_token, active_script_id=EXCLUDED.active_script_id, enabled=EXCLUDED.enabled, env_json=EXCLUDED.env_json, updated_at=now()`,
    [b.id, b.name || '', seal(b.bot_token), seal(b.secret_token), b.active_script_id || null, b.enabled !== false, seal(b.env_json || '{}')]);
  }
  async deleteBot(id) { await this.q('DELETE FROM bots WHERE id=$1', [id]); }
  async listScripts(botId) { return (await this.q('SELECT * FROM scripts WHERE bot_id=$1 ORDER BY updated_at DESC', [botId])).rows; }
  async getScript(id) { return (await this.q('SELECT * FROM scripts WHERE id=$1', [id])).rows[0] || null; }
  async saveScript(s) {
    return (await this.q(`INSERT INTO scripts(id,bot_id,title,description,code,version,updated_at) VALUES($1,$2,$3,$4,$5,1,now())
      ON CONFLICT (id) DO UPDATE SET title=EXCLUDED.title, description=EXCLUDED.description, code=EXCLUDED.code, version=scripts.version+1, updated_at=now() RETURNING *`,
    [s.id, s.bot_id, s.title || '', s.description || '', s.code || ''])).rows[0];
  }
  async deleteScript(id) { const s = await this.getScript(id); if (!s) return false; await this.q('DELETE FROM kv_store WHERE bot_id=$1 AND script_id=$2', [s.bot_id, id]); await this.q('DELETE FROM scripts WHERE id=$1', [id]); return true; }
  async kvGet(b, s, k) { const r = await this.q('SELECT v FROM kv_store WHERE bot_id=$1 AND script_id=$2 AND k=$3', [b, s, k]); return r.rows[0] ? r.rows[0].v : undefined; }
  async kvSet(b, s, k, v) { await this.q('INSERT INTO kv_store(bot_id,script_id,k,v) VALUES($1,$2,$3,$4::jsonb) ON CONFLICT (bot_id,script_id,k) DO UPDATE SET v=EXCLUDED.v, updated_at=now()', [b, s, k, JSON.stringify(v === undefined ? null : v)]); }
  async kvDel(b, s, k) { const r = await this.q('DELETE FROM kv_store WHERE bot_id=$1 AND script_id=$2 AND k=$3', [b, s, k]); return r.rowCount > 0; }
  async kvCount(b, s) { return (await this.q('SELECT count(*)::int AS n FROM kv_store WHERE bot_id=$1 AND script_id=$2', [b, s])).rows[0].n; }
  async kvList(b, s, prefix) { const like = String(prefix || '').replace(/[\\%_]/g, m => '\\' + m) + '%'; return (await this.q("SELECT k FROM kv_store WHERE bot_id=$1 AND script_id=$2 AND k LIKE $3 ESCAPE '\\' ORDER BY k LIMIT 200", [b, s, like])).rows.map(r => r.k); }
  async kvAll(b, s) { return (await this.q('SELECT k, v, updated_at FROM kv_store WHERE bot_id=$1 AND script_id=$2 ORDER BY updated_at DESC LIMIT 500', [b, s])).rows; }
  async addLog(l) {
    await this.q('INSERT INTO execution_logs(bot_id,script_id,script_title,status,duration_ms,detail) VALUES($1,$2,$3,$4,$5,$6)', [l.bot_id, l.script_id || null, l.script_title || '', l.status, l.duration_ms | 0, String(l.detail || '').slice(0, 4000)]);
    const n = (this.logCount.get(l.bot_id) || 0) + 1; this.logCount.set(l.bot_id, n);
    if (n % 20 === 0) await this.q('DELETE FROM execution_logs WHERE bot_id=$1 AND id NOT IN (SELECT id FROM execution_logs WHERE bot_id=$1 ORDER BY id DESC LIMIT $2)', [l.bot_id, LOG_KEEP]);
  }
  async getLogs(botId, limit = LOG_KEEP) { return (await this.q('SELECT id, script_id, script_title, status, duration_ms, detail, created_at FROM execution_logs WHERE bot_id=$1 ORDER BY id DESC LIMIT $2', [botId, Math.min(LOG_KEEP, limit)])).rows; }
  async exportAll() {
    const bots = await this.listBots(), scripts = (await this.q('SELECT * FROM scripts ORDER BY id')).rows, kv = (await this.q('SELECT bot_id, script_id, k, v FROM kv_store')).rows;
    return { bots, scripts, kv };
  }
  async importAll(p) {
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      for (const b of p.bots) await c.query(`INSERT INTO bots(id,name,bot_token,secret_token,active_script_id,enabled,env_json,updated_at) VALUES($1,$2,$3,$4,NULL,$5,$6,now())
        ON CONFLICT (id) DO UPDATE SET name=EXCLUDED.name, bot_token=EXCLUDED.bot_token, secret_token=EXCLUDED.secret_token, enabled=EXCLUDED.enabled, env_json=EXCLUDED.env_json, updated_at=now()`, [b.id, b.name || '', seal(b.bot_token || ''), seal(b.secret_token || ''), b.enabled !== false, seal(b.env_json || '{}')]);
      for (const s of p.scripts) await c.query(`INSERT INTO scripts(id,bot_id,title,description,code,version,updated_at) VALUES($1,$2,$3,$4,$5,$6,now())
        ON CONFLICT (id) DO UPDATE SET bot_id=EXCLUDED.bot_id, title=EXCLUDED.title, description=EXCLUDED.description, code=EXCLUDED.code, version=EXCLUDED.version, updated_at=now()`, [s.id, s.bot_id, s.title || '', s.description || '', s.code || '', Number(s.version) || 1]);
      for (const b of p.bots) await c.query('UPDATE bots SET active_script_id=$2 WHERE id=$1 AND ($2::text IS NULL OR EXISTS (SELECT 1 FROM scripts WHERE id=$2))', [b.id, b.active_script_id || null]);
      for (const e of p.kv) await c.query('INSERT INTO kv_store(bot_id,script_id,k,v) VALUES($1,$2,$3,$4::jsonb) ON CONFLICT (bot_id,script_id,k) DO UPDATE SET v=EXCLUDED.v, updated_at=now()', [e.bot_id, e.script_id, e.k, JSON.stringify(e.v === undefined ? null : e.v)]);
      await c.query('COMMIT');
    } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
  }
}

class JsonStorage {
  constructor(file) {
    this.file = file; this.kind = 'json'; this.timer = null;
    try { this.d = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { this.d = {}; }
    this.d.bots = this.d.bots || {}; this.d.scripts = this.d.scripts || {}; this.d.kv = this.d.kv || {}; this.d.logs = this.d.logs || {}; this.d.seq = this.d.seq || 0;
  }
  async init() {}
  save() { if (this.timer) return; this.timer = setTimeout(() => { this.timer = null; this.flush(); }, 800); }
  flush() { clearTimeout(this.timer); this.timer = null; try { const t = this.file + '.tmp'; fs.writeFileSync(t, JSON.stringify(this.d)); fs.renameSync(t, this.file); } catch (e) { console.error('[json] ghi lỗi:', e.message); } }
  async close() { this.flush(); }
  botFrom(b) { return b && { id: b.id, name: b.name, bot_token: open(b.bot_token), secret_token: open(b.secret_token), active_script_id: b.active_script_id || null, enabled: b.enabled !== false, env_json: open(b.env_json || '{}'), updated_at: b.updated_at }; }
  async listBots() { return Object.values(this.d.bots).map(b => this.botFrom(b)).sort((a, b) => a.id.localeCompare(b.id)); }
  async getBot(id) { return this.botFrom(this.d.bots[id]); }
  async saveBot(b) { this.d.bots[b.id] = { id: b.id, name: b.name || '', bot_token: seal(b.bot_token), secret_token: seal(b.secret_token), active_script_id: b.active_script_id || null, enabled: b.enabled !== false, env_json: seal(b.env_json || '{}'), updated_at: new Date().toISOString() }; this.save(); }
  async deleteBot(id) {
    delete this.d.bots[id]; for (const s of Object.values(this.d.scripts)) if (s.bot_id === id) delete this.d.scripts[s.id];
    for (const k of Object.keys(this.d.kv)) if (k.startsWith(id + '|')) delete this.d.kv[k]; delete this.d.logs[id]; this.save();
  }
  async listScripts(botId) { return Object.values(this.d.scripts).filter(s => s.bot_id === botId).sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at))); }
  async getScript(id) { return this.d.scripts[id] || null; }
  async saveScript(s) {
    const old = this.d.scripts[s.id]; const row = { id: s.id, bot_id: s.bot_id, title: s.title || '', description: s.description || '', code: s.code || '', version: old ? old.version + 1 : 1, updated_at: new Date().toISOString() };
    this.d.scripts[s.id] = row; this.save(); return row;
  }
  async deleteScript(id) { const s = this.d.scripts[id]; if (!s) return false; delete this.d.scripts[id]; delete this.d.kv[s.bot_id + '|' + id]; this.save(); return true; }
  ns(b, s) { return (this.d.kv[b + '|' + s] = this.d.kv[b + '|' + s] || {}); }
  async kvGet(b, s, k) { const e = this.ns(b, s)[k]; return e ? e.v : undefined; }
  async kvSet(b, s, k, v) { this.ns(b, s)[k] = { v: v === undefined ? null : v, updated_at: new Date().toISOString() }; this.save(); }
  async kvDel(b, s, k) { const n = this.ns(b, s); if (!(k in n)) return false; delete n[k]; this.save(); return true; }
  async kvCount(b, s) { return Object.keys(this.ns(b, s)).length; }
  async kvList(b, s, prefix) { return Object.keys(this.ns(b, s)).filter(k => k.startsWith(prefix || '')).sort().slice(0, 200); }
  async kvAll(b, s) { return Object.entries(this.ns(b, s)).map(([k, e]) => ({ k, v: e.v, updated_at: e.updated_at })).sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at))).slice(0, 500); }
  async addLog(l) { const a = (this.d.logs[l.bot_id] = this.d.logs[l.bot_id] || []); a.push({ id: ++this.d.seq, script_id: l.script_id || null, script_title: l.script_title || '', status: l.status, duration_ms: l.duration_ms | 0, detail: String(l.detail || '').slice(0, 4000), created_at: new Date().toISOString() }); if (a.length > LOG_KEEP) a.splice(0, a.length - LOG_KEEP); this.save(); }
  async getLogs(botId, limit = LOG_KEEP) { return (this.d.logs[botId] || []).slice(-Math.min(LOG_KEEP, limit)).reverse(); }
  async exportAll() {
    const kv = []; for (const [key, ns] of Object.entries(this.d.kv)) { const [b, s] = key.split('|'); for (const [k, e] of Object.entries(ns)) kv.push({ bot_id: b, script_id: s, k, v: e.v }); }
    return { bots: await this.listBots(), scripts: Object.values(this.d.scripts), kv };
  }
  async importAll(p) {
    for (const b of p.bots) await this.saveBot({ ...b, active_script_id: null });
    for (const s of p.scripts) this.d.scripts[s.id] = { id: s.id, bot_id: s.bot_id, title: s.title || '', description: s.description || '', code: s.code || '', version: Number(s.version) || 1, updated_at: new Date().toISOString() };
    for (const b of p.bots) if (b.active_script_id && this.d.scripts[b.active_script_id]) this.d.bots[b.id].active_script_id = b.active_script_id;
    for (const e of p.kv) this.ns(e.bot_id, e.script_id)[e.k] = { v: e.v === undefined ? null : e.v, updated_at: new Date().toISOString() };
    this.save();
  }
}

// ═══════════════════════════ ZALO BOT PLATFORM API ═══════════════════════════
// Base: https://bot-api.zaloplatforms.com/bot${TOKEN}/${METHOD} (POST, JSON; upload file dùng multipart/form-data)
// Phản hồi chuẩn {ok, result}. SDK trả bản mở rộng: { ok, result, data(=result), error(=description), description, error_code, status }.
const zaloBase = () => String(process.env.ZALO_API_BASE || 'https://bot-api.zaloplatforms.com').replace(/\/+$/, '');
function wrapRes(j, status) {
  j = (j && typeof j === 'object') ? j : { ok: false, description: 'Phản hồi lạ' };
  return { ok: !!j.ok, result: j.result === undefined ? null : j.result, data: j.result === undefined ? null : j.result, error: j.ok ? undefined : (j.description || ('HTTP ' + status)), description: j.description, error_code: j.error_code, status };
}
async function zaloCall(token, method, params, form) {
  const ac = new AbortController(), t = setTimeout(() => ac.abort(), form ? 60000 : 20000);
  try {
    const init = form ? { method: 'POST', body: form, signal: ac.signal } : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(params || {}), signal: ac.signal };
    const r = await fetch(`${zaloBase()}/bot${token}/${method}`, init), text = await r.text(); let j;
    try { j = JSON.parse(text); } catch (e) { j = { ok: false, description: 'Phản hồi không phải JSON (HTTP ' + r.status + ')' }; }
    return wrapRes(j, r.status);
  } catch (e) { return { ok: false, result: null, data: null, error: redact((e && e.name === 'AbortError') ? 'Hết thời gian chờ API Zalo' : String((e && e.message) || e), [token]), status: 0 }; }
  finally { clearTimeout(t); }
}
const vietqrUrl = o => 'https://img.vietqr.io/image/' + encodeURIComponent(o.bankId || o.bank || '') + '-' + encodeURIComponent(o.accountNo || o.account || '') + '-' + (o.template || 'compact2') + '.png?amount=' + Math.round(Number(o.amount) || 0) + '&addInfo=' + encodeURIComponent(o.addInfo || o.content || '') + '&accountName=' + encodeURIComponent(o.accountName || o.name || '');
const cleanExtra = x => { const o = {}; if (x && typeof x === 'object') { if (typeof x.parse_mode === 'string' && /^[A-Za-z]{3,12}$/.test(x.parse_mode)) o.parse_mode = x.parse_mode; if (Array.isArray(x.text_styles) && x.text_styles.length <= 100) o.text_styles = x.text_styles; } return o; };
const MUTATING = new Set(['sendMessage', 'sendPhoto', 'sendSticker', 'sendVoice', 'sendFile', 'sendFileBuffer', 'sendChatAction', 'sendVietQR', 'setWebhook', 'deleteWebhook', 'testWebhook']);
/** 13 endpoint chính thức + api.call + sendVietQR. a = tham số đã được cầu JSON chuyển sang. */
async function zaloOp(token, name, a, ttsBase) {
  const chat = String(a.chatId == null ? '' : a.chatId);
  switch (name) {
    case 'getMe': return zaloCall(token, 'getMe', {});
    case 'getUpdates': return zaloCall(token, 'getUpdates', { timeout: clamp(a.timeout, 0, 30, 30) });
    case 'setWebhook': return zaloCall(token, 'setWebhook', { url: String(a.url), secret_token: String(a.secret) });
    case 'testWebhook': return zaloCall(token, 'testWebhook', {});
    case 'deleteWebhook': return zaloCall(token, 'deleteWebhook', {});
    case 'getWebhookInfo': return zaloCall(token, 'getWebhookInfo', {});
    case 'sendMessage': return zaloCall(token, 'sendMessage', Object.assign({ chat_id: chat, text: truncateZaloText(a.text) || ' ' }, cleanExtra(a.extra)));
    case 'sendPhoto': return zaloCall(token, 'sendPhoto', { chat_id: chat, photo: String(a.url), caption: truncateZaloText(a.caption) });
    case 'sendVietQR': { const o = a.o || {}; return zaloCall(token, 'sendPhoto', { chat_id: chat, photo: vietqrUrl(o), caption: truncateZaloText(o.caption) }); }
    case 'sendSticker': return zaloCall(token, 'sendSticker', { chat_id: chat, sticker: String(a.stickerId) });
    case 'sendVoice': return zaloCall(token, 'sendVoice', { chat_id: chat, voice_url: String(a.voiceUrl) });
    case 'sendFile': return zaloCall(token, 'sendFile', { chat_id: chat, file_url: String(a.url), file_name: String(a.fileName || 'file').slice(0, 255), caption: truncateZaloText(a.caption) });
    case 'sendFileBuffer': {
      const buf = Buffer.from(String(a.b64 || ''), 'base64'); if (!buf.length) return { ok: false, error: 'Tệp rỗng' }; if (buf.length > 50 * 1024 * 1024) return { ok: false, error: 'Tệp vượt 50MB' };
      const fd = new FormData(); fd.append('chat_id', chat); fd.append('file', new Blob([buf]), String(a.fileName || 'file').slice(0, 255)); fd.append('file_name', String(a.fileName || 'file').slice(0, 255)); if (a.caption) fd.append('caption', truncateZaloText(a.caption));
      return zaloCall(token, 'sendFile', null, fd);
    }
    case 'sendChatAction': return zaloCall(token, 'sendChatAction', { chat_id: chat, action: String(a.action || 'typing') });
    case 'call': { const m = String(a.method || ''); if (!/^[A-Za-z]{3,40}$/.test(m)) return { ok: false, error: 'Tên method không hợp lệ' }; return zaloCall(token, m, a.body || {}); }
    default: return { ok: false, error: 'Thao tác không hỗ trợ: ' + name };
  }
}

// ── chuẩn hóa webhook Zalo → event cho script ──
// event_name: message.text|image|sticker|voice|file|link|unsupported .received ; message_type: CHAT_TEXT/PHOTO/STICKER/VOICE/FILE/LINK
function normalizeZaloUpdate(body) {
  const r = body && body.result, m = r && r.message; if (!m || typeof m !== 'object') return null;      // testWebhook / sự kiện lạ → bỏ qua
  const en = String(r.event_name || ''), chat = m.chat || {}, from = m.from || {};
  const pick = (...ks) => { for (const k of ks) { const v = m[k]; if (typeof v === 'string' && v) return v; if (v && typeof v === 'object') { const u = v.url || v.link; if (typeof u === 'string' && u) return u; } } return ''; };
  const media = {};
  if (/image|photo/.test(en)) media.photo_url = pick('photo_url', 'photo', 'image_url');
  if (/sticker/.test(en)) { media.sticker = pick('sticker', 'sticker_id'); media.sticker_url = pick('sticker_url'); }
  if (/voice/.test(en)) media.voice_url = pick('voice_url', 'voice');
  if (/file/.test(en)) { media.file_url = pick('file_url', 'url'); media.file_name = String(m.file_name || ''); media.file_size = Number(m.file_size) || 0; }
  if (/link/.test(en)) { media.link_url = pick('link_url', 'url'); media.title = String(m.title || ''); media.description = String(m.description || ''); media.thumbnail_url = pick('thumbnail_url', 'thumbnail'); }
  let raw = null; try { raw = JSON.stringify(body).length <= 100000 ? body : null; } catch (e) {}
  return {
    eventName: en || 'message.text.received', messageType: String(m.message_type || ''), text: String(m.text || m.caption || ''),
    chatId: String(chat.id == null ? '' : chat.id), chatType: String(chat.chat_type || ''), senderId: String(from.id == null ? '' : from.id), senderName: String(from.display_name || ''),
    messageId: String(m.message_id || ''), media, photoUrl: media.photo_url || null, sticker: media.sticker || null, raw,
  };
}

// ═══════════════════════════ HTTP RA NGOÀI CÓ CHẶN SSRF (cho fetch() của script) ═══════════════════════════
function isPrivateIp(ip) {
  if (net.isIPv4(ip)) { const [a, b] = ip.split('.').map(Number); return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224; }
  const s = ip.toLowerCase(); if (s === '::1' || s === '::') return true; if (s.startsWith('::ffff:')) return isPrivateIp(s.slice(7)); return /^f[cd]/.test(s) || /^fe[89ab]/.test(s);
}
/** Không theo redirect tự động? Có — tối đa 3 lần, mỗi lần đều kiểm lại IP đích. Chỉ kết nối tới IP đã kiểm (chống DNS-rebinding). Trả về Buffer. */
function safeRequest({ url, method = 'GET', headers = {}, body, timeoutMs = 12000, maxBytes = 8 * 1024 * 1024, redirects = 3 }) {
  return new Promise((resolve, reject) => {
    let u; try { u = new URL(url); } catch (e) { return reject(new Error('URL không hợp lệ')); }
    const allowPrivate = process.env.SANDBOX_ALLOW_PRIVATE === '1', insecure = process.env.SANDBOX_HTTP_INSECURE === '1';
    if (u.protocol !== 'https:' && !(insecure && u.protocol === 'http:')) return reject(new Error('Chỉ cho phép https://'));
    if (u.username || u.password) return reject(new Error('URL không được chứa user:pass'));
    const host = u.hostname.replace(/^\[|\]$/g, '');
    if (net.isIP(host) && !allowPrivate && isPrivateIp(host)) return reject(new Error('Địa chỉ nội bộ/riêng tư bị chặn'));
    const lookup = (hostname, opts, cb) => dns.lookup(hostname, { all: true }, (err, addrs) => {
      if (err) return cb(err); const ok = addrs.filter(a => allowPrivate || !isPrivateIp(a.address)); if (!ok.length) return cb(new Error('Địa chỉ nội bộ/riêng tư bị chặn'));
      if (opts && opts.all) return cb(null, ok.map(a => ({ address: a.address, family: a.family }))); cb(null, ok[0].address, ok[0].family);
    });
    const h = {}; let n = 0;
    for (const [k, v] of Object.entries(headers || {})) { if (++n > 25) break; const key = String(k).toLowerCase(); if (!/^[a-z0-9-]{1,40}$/.test(key) || ['host', 'content-length', 'connection', 'transfer-encoding'].includes(key)) continue; h[key] = String(v).slice(0, 4000).replace(/[\r\n]/g, ' '); }
    h['user-agent'] = h['user-agent'] || 'ZaloBotRunner/' + VERSION;
    const payload = body == null ? null : (Buffer.isBuffer(body) ? body : Buffer.from(String(body))); if (payload && payload.length > 8 * 1024 * 1024) return reject(new Error('Body quá lớn (tối đa 8MB)'));
    if (payload) h['content-length'] = payload.length;
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request({ protocol: u.protocol, hostname: host, port: u.port || undefined, path: u.pathname + u.search, method, headers: h, lookup, timeout: timeoutMs }, res => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects > 0) {
        res.resume(); let next; try { next = new URL(res.headers.location, u).toString(); } catch (e) { return reject(new Error('Redirect không hợp lệ')); }
        const keep = res.statusCode === 307 || res.statusCode === 308; return resolve(safeRequest({ url: next, method: keep ? method : 'GET', headers, body: keep ? body : undefined, timeoutMs, maxBytes, redirects: redirects - 1 }));
      }
      const chunks = []; let size = 0, truncated = false, done = false;
      const finish = () => { if (done) return; done = true; resolve({ status: res.statusCode, buf: Buffer.concat(chunks), truncated, headers: { 'content-type': String(res.headers['content-type'] || ''), 'content-length': String(res.headers['content-length'] || '') } }); };
      res.on('data', c => { size += c.length; if (size > maxBytes) { truncated = true; res.destroy(); return; } chunks.push(c); });
      res.on('end', finish); res.on('close', finish);
    });
    req.on('timeout', () => req.destroy(new Error('Hết thời gian chờ'))); req.on('error', e => reject(new Error(String((e && e.message) || e).slice(0, 200))));
    if (payload) req.write(payload); req.end();
  });
}

// ═══════════════════════════ TTS: Google Translate → (ffmpeg) → ADTS AAC ═══════════════════════════
const ttsCache = new Map(), TTS_CACHE_MAX = 40; let activeFfmpegJobs = 0;
let FFMPEG = 'ffmpeg'; try { FFMPEG = require('ffmpeg-static') || 'ffmpeg'; } catch (e) { /* dùng ffmpeg của hệ thống nếu có */ }
const ttsSig = (text, tl) => crypto.createHmac('sha256', 'tts|' + (process.env.ADMIN_PASS || process.env.ADMIN_KEY || 'NMT-BOT-ZALO-11')).update(tl + ':' + text).digest('hex').slice(0, 24);
const ttsUrlFor = (base, text, lang) => { const tl = /^[a-z]{2}(-[A-Za-z]{2,4})?$/.test(lang || '') ? lang : 'vi', q = String(text).slice(0, 600); return String(base || '').replace(/\/+$/, '') + '/tts/google.aac?tl=' + encodeURIComponent(tl) + '&q=' + encodeURIComponent(q) + '&sig=' + ttsSig(q, tl); };
function splitForTts(text, max = 180) {
  const out = []; let t = String(text).replace(/\s+/g, ' ').trim();
  while (t.length > max) { let i = Math.max(t.lastIndexOf('. ', max), t.lastIndexOf(', ', max), t.lastIndexOf(' ', max)); if (i < max * 0.4) i = max; out.push(t.slice(0, i + 1).trim()); t = t.slice(i + 1).trim(); }
  if (t) out.push(t); return out.slice(0, 5);
}
async function fetchTtsMp3(text, tl) {
  const base = process.env.TTS_UPSTREAM || 'https://translate.googleapis.com/translate_tts'; const parts = [];
  for (const chunk of splitForTts(text)) {
    const r = await fetch(`${base}${base.includes('?') ? '&' : '?'}ie=UTF-8&client=tw-ob&tl=${encodeURIComponent(tl)}&q=${encodeURIComponent(chunk)}`, { headers: { 'user-agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw new Error('Google TTS lỗi HTTP ' + r.status); parts.push(Buffer.from(await r.arrayBuffer()));
  }
  return Buffer.concat(parts);
}
function toAac(mp3) {
  return new Promise(resolve => {
    if (activeFfmpegJobs >= 2) return resolve(null);                   // quá tải → dùng luồng gốc
    let settled = false; const done = v => { if (settled) return; settled = true; activeFfmpegJobs--; resolve(v); };
    activeFfmpegJobs++;
    let p; try { p = spawn(FFMPEG, ['-loglevel', 'error', '-i', 'pipe:0', '-vn', '-c:a', 'aac', '-b:a', '64k', '-f', 'adts', 'pipe:1'], { stdio: ['pipe', 'pipe', 'ignore'] }); } catch (e) { return done(null); }
    const chunks = [], timer = setTimeout(() => { try { p.kill('SIGKILL'); } catch (e) {} done(null); }, 20000);
    p.on('error', () => { clearTimeout(timer); done(null); });                                 // không có ffmpeg
    p.stdout.on('data', c => chunks.push(c)); p.stdin.on('error', () => {});
    p.on('close', code => { clearTimeout(timer); const out = Buffer.concat(chunks); done(code === 0 && out.length > 100 ? out : null); });
    p.stdin.end(mp3);
  });
}
async function ttsAudio(text, tl) {
  const key = tl + ':' + text, hit = ttsCache.get(key); if (hit) { ttsCache.delete(key); ttsCache.set(key, hit); return hit; }
  const mp3 = await fetchTtsMp3(text, tl), aac = await toAac(mp3), val = { buf: aac || mp3, transcoded: !!aac };
  ttsCache.set(key, val); if (ttsCache.size > TTS_CACHE_MAX) ttsCache.delete(ttsCache.keys().next().value); return val;
}

// ═══════════════════════════ VM SANDBOX ═══════════════════════════
// Mỗi lần chạy = 1 worker thread riêng (RAM giới hạn) + vm context: cấm eval/Function/WASM, không có require/process/timer.
//   • Sync CPU timeout 5000ms (vm) · Async tổng 15000ms (luồng chính terminate() worker — kể cả vòng lặp vô hạn sau await).
//   • Mọi thứ ra ngoài (api, kv, fetch) đi qua cầu JSON tới luồng chính → TOKEN KHÔNG BAO GIỜ vào sandbox.
// TRUNG THỰC: vm của Node không phải ranh giới bảo mật tuyệt đối. Chỉ người TIN CẬY (admin) được sửa script.
const wrapUser = code => '(async function () { "use strict";\n' + code + '\n}).call(undefined).then(function (r) { return JSON.stringify({ ok: true, r: r === undefined ? null : r }); }, function (e) { return JSON.stringify({ ok: false, e: String((e && e.stack) || e).slice(0, 1200) }); })';
function checkSyntax(code) {
  try { new vm.Script(wrapUser(code), { filename: 'script.js' }); return null; }
  catch (e) { const m = /^script\.js:(\d+)/.exec(String(e.stack || '')); return (m ? 'Dòng ' + Math.max(1, Number(m[1]) - 1) + ': ' : '') + String(e.message).slice(0, 200); }
}

function workerMain() {
  'use strict';
  let seq = 0; const pending = new Map();
  parentPort.on('message', m => { if (!m || m.t !== 'ret') return; const p = pending.get(m.id); if (!p) return; pending.delete(m.id); if (m.ok) p.res(m.value); else p.rej(new Error(String(m.error))); });
  const hostCall = (op, args) => new Promise((res, rej) => { const id = ++seq; pending.set(id, { res, rej }); parentPort.postMessage({ t: 'call', id, op, args }); });

  // Được biên dịch LẠI trong context sandbox (toString) → mọi hàm/đối tượng tạo ra thuộc realm sandbox; dữ liệu qua cầu luôn là chuỗi JSON.
  function bootstrap(__call, evJson, envJson, infoJson) {
    'use strict';
    const call = async (op, args) => {
      let r; try { r = await __call(op, JSON.stringify(args === undefined ? null : args)); } catch (e) { throw new Error(String((e && e.message) || e)); }
      return (r === undefined || r === '') ? undefined : JSON.parse(r);
    };
    const def = (n, v) => Object.defineProperty(globalThis, n, { value: v, enumerable: true, writable: false, configurable: false });
    const ABC = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const utf8enc = s => { const o = []; s = String(s); for (let i = 0; i < s.length; i++) { let c = s.charCodeAt(i); if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) { const d = s.charCodeAt(i + 1); if (d >= 0xdc00 && d <= 0xdfff) { c = 0x10000 + ((c - 0xd800) << 10) + (d - 0xdc00); i++; } } if (c < 0x80) o.push(c); else if (c < 0x800) o.push(0xc0 | (c >> 6), 0x80 | (c & 63)); else if (c < 0x10000) o.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63)); else o.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63)); } return new Uint8Array(o); };
    const utf8dec = u => { let s = ''; for (let i = 0; i < u.length;) { const c = u[i++]; if (c < 0x80) s += String.fromCharCode(c); else if (c < 0xe0) s += String.fromCharCode(((c & 31) << 6) | (u[i++] & 63)); else if (c < 0xf0) s += String.fromCharCode(((c & 15) << 12) | ((u[i++] & 63) << 6) | (u[i++] & 63)); else { const x = (((c & 7) << 18) | ((u[i++] & 63) << 12) | ((u[i++] & 63) << 6) | (u[i++] & 63)) - 0x10000; s += String.fromCharCode(0xd800 + (x >> 10), 0xdc00 + (x & 1023)); } } return s; };
    const toBytes = x => (x instanceof Uint8Array ? x : x instanceof ArrayBuffer ? new Uint8Array(x) : (ArrayBuffer.isView(x) ? new Uint8Array(x.buffer, x.byteOffset, x.byteLength) : utf8enc(x)));
    const b64enc = x => { const u = toBytes(x); let s = ''; for (let i = 0; i < u.length; i += 3) { const n = (u[i] << 16) | ((u[i + 1] || 0) << 8) | (u[i + 2] || 0); s += ABC[(n >> 18) & 63] + ABC[(n >> 12) & 63] + (i + 1 < u.length ? ABC[(n >> 6) & 63] : '=') + (i + 2 < u.length ? ABC[n & 63] : '='); } return s; };
    const b64dec = str => { str = String(str).replace(/[^A-Za-z0-9+/]/g, ''); const out = new Uint8Array(Math.floor(str.length * 3 / 4)); let o = 0; for (let i = 0; i < str.length; i += 4) { const a = ABC.indexOf(str[i]), b = ABC.indexOf(str[i + 1]), c = i + 2 < str.length ? ABC.indexOf(str[i + 2]) : -1, d = i + 3 < str.length ? ABC.indexOf(str[i + 3]) : -1; out[o++] = (a << 2) | (b >> 4); if (c >= 0) out[o++] = ((b & 15) << 4) | (c >> 2); if (d >= 0) out[o++] = ((c & 3) << 6) | d; } return out.subarray(0, o); };
    const str = x => (typeof x === 'string' ? x : JSON.stringify(x));
    const ev = JSON.parse(evJson), env = JSON.parse(envJson), info = JSON.parse(infoJson); Object.freeze(env);

    def('event', ev); def('env', env); def('bot', Object.freeze({ id: info.id, name: info.name, script: info.script }));
    const A = (op, args) => call('api.' + op, args);
    def('reply', (text, extra) => A('sendMessage', { chatId: ev.chatId, text: String(text), extra: extra || null }));
    def('api', Object.freeze({
      getMe: () => A('getMe', {}), getUpdates: timeout => A('getUpdates', { timeout }),
      setWebhook: (url, secret) => A('setWebhook', { url: String(url), secret: String(secret) }), testWebhook: () => A('testWebhook', {}), deleteWebhook: () => A('deleteWebhook', {}), getWebhookInfo: () => A('getWebhookInfo', {}),
      sendMessage: (chatId, text, extra) => A('sendMessage', { chatId: String(chatId), text: String(text), extra: extra || null }),
      sendPhoto: (chatId, url, caption) => A('sendPhoto', { chatId: String(chatId), url: String(url), caption: caption == null ? '' : String(caption) }),
      sendSticker: (chatId, stickerId) => A('sendSticker', { chatId: String(chatId), stickerId: String(stickerId) }),
      sendVoice: (chatId, voiceUrl) => A('sendVoice', { chatId: String(chatId), voiceUrl: String(voiceUrl) }),
      sendFile: (chatId, url, fileName, caption) => A('sendFile', { chatId: String(chatId), url: String(url), fileName: fileName == null ? '' : String(fileName), caption: caption == null ? '' : String(caption) }),
      sendFileBuffer: (chatId, buf, fileName, caption) => A('sendFileBuffer', { chatId: String(chatId), b64: b64enc(buf), fileName: fileName == null ? 'file' : String(fileName), caption: caption == null ? '' : String(caption) }),
      sendChatAction: (chatId, action) => A('sendChatAction', { chatId: String(chatId), action: action == null ? 'typing' : String(action) }),
      sendVietQR: (chatId, o) => A('sendVietQR', { chatId: String(chatId), o: o || {} }),
      call: (method, body) => A('call', { method: String(method), body: body || {} }),
      ttsUrl: (text, lang) => A('ttsUrl', { text: String(text), lang: lang == null ? 'vi' : String(lang) }),
    }));
    def('kv', Object.freeze({ get: k => call('kv.get', { k: String(k) }), set: (k, v) => call('kv.set', { k: String(k), v }), del: k => call('kv.del', { k: String(k) }), list: p => call('kv.list', { prefix: p == null ? '' : String(p) }) }));
    const fetchFn = async (url, o) => {
      o = o || {}; const hasBody = o.body !== undefined && o.body !== null;
      const body = hasBody ? (typeof o.body === 'string' ? { t: 's', d: o.body } : { t: 'b', d: b64enc(o.body) }) : undefined;
      const r = await call('fetch', { url: String(url), method: String(o.method || 'GET').toUpperCase(), headers: o.headers || {}, body });
      let bytes = null; const getBytes = () => bytes || (bytes = b64dec(r.b64)); const txt = () => (r.text != null ? r.text : utf8dec(getBytes()));
      return Object.freeze({ ok: r.status >= 200 && r.status < 300, status: r.status, url: String(url), headers: Object.freeze({ get: n => (r.headers[String(n).toLowerCase()] || null) }), text: async () => txt(), json: async () => JSON.parse(txt()), arrayBuffer: async () => { const u = getBytes(); return u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength); } });
    };
    def('fetch', fetchFn);
    def('http', Object.freeze({
      fetchJson: async (url, o) => { o = o || {}; const hasBody = o.body !== undefined; const r = await fetchFn(url, { method: o.method || (hasBody ? 'POST' : 'GET'), headers: Object.assign(hasBody && typeof o.body !== 'string' ? { 'content-type': 'application/json' } : {}, o.headers || {}), body: hasBody ? str(o.body) : undefined }); try { return await r.json(); } catch (e) { throw new Error('Phản hồi không phải JSON (HTTP ' + r.status + ')'); } },
    }));
    def('sleep', ms => call('sleep', { ms: Number(ms) || 0 }));
    const logf = (...a) => { call('log', { text: a.map(str).join(' ') }).catch(() => {}); };
    def('log', logf); def('console', Object.freeze({ log: logf, info: logf, warn: logf, error: logf }));
    def('btoa', s => { s = String(s); const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i) & 255; return b64enc(u); });
    def('atob', s => { const u = b64dec(s); let o = ''; for (let i = 0; i < u.length; i++) o += String.fromCharCode(u[i]); return o; });
    def('TextEncoder', class TextEncoder { encode(s) { return utf8enc(s); } });
    def('TextDecoder', class TextDecoder { decode(u) { return utf8dec(toBytes(u)); } });
    def('util', Object.freeze({
      now: () => Date.now(), pick: a => a[Math.floor(Math.random() * a.length)],
      money: n => Math.round(Number(n) || 0).toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.') + 'đ',
      vietqr: o => 'https://img.vietqr.io/image/' + encodeURIComponent(o.bankId || o.bank || '') + '-' + encodeURIComponent(o.accountNo || o.account || '') + '-' + (o.template || 'compact2') + '.png?amount=' + Math.round(Number(o.amount) || 0) + '&addInfo=' + encodeURIComponent(o.addInfo || o.content || '') + '&accountName=' + encodeURIComponent(o.accountName || o.name || ''),
      base64: b64enc, bytesToBase64: b64enc, base64ToBytes: b64dec, utf8: s => utf8enc(s),
      uuid: () => call('util.uuid'), randomInt: (a, b) => call('util.randomInt', { a: Number(a), b: Number(b) }),
      sha256: s => call('util.sha256', { s: String(s) }), hmac: (k, s) => call('util.hmac', { key: String(k), s: String(s) }),
      genKey: (len, group) => call('util.genKey', { len: len == null ? 16 : Number(len), group: group == null ? 4 : Number(group) }),
    }));
  }

  try {
    const ctx = vm.createContext(Object.create(null), { name: 'zalo-script', codeGeneration: { strings: false, wasm: false } });
    vm.runInContext('(' + bootstrap.toString() + ')', ctx)(hostCall, workerData.eventJson, workerData.envJson, workerData.infoJson);
    const script = new vm.Script(workerData.wrapped, { filename: 'script.js' });
    const p = script.runInContext(ctx, { timeout: workerData.syncTimeout });                   // CPU timeout phần đồng bộ; phần sau await do luồng chính terminate()
    Promise.resolve(p).then(out => parentPort.postMessage({ t: 'done', out: String(out) }), e => parentPort.postMessage({ t: 'fatal', error: String((e && e.message) || e).slice(0, 300) }));
  } catch (e) {
    parentPort.postMessage({ t: 'fatal', error: (e && e.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') ? 'Quá thời gian CPU ' + workerData.syncTimeout + 'ms (vòng lặp vô hạn?)' : String((e && e.stack) || e).slice(0, 600) });
  }
}

// ═══════════════════════════ EXECUTOR (luồng chính) ═══════════════════════════
const LIM = { out: 40, fetch: 12, kv: 300, sleepMs: 8000, fetchBytes: 24 * 1024 * 1024, running: 6 };
let runningWorkers = 0;
/** Chạy 1 script. dryRun: không gửi thật ra Zalo, ghi kv vào bộ nhớ tạm rồi bỏ. Trả về {ok,error,returned,outbound,logs,ms,timedOut}. */
function execute({ bot, script, event, dryRun, storage, cfg }) {
  return new Promise(resolve => {
    const t0 = Date.now(); const out = { ok: false, error: '', returned: null, outbound: [], logs: [], ms: 0, timedOut: false };
    if (runningWorkers >= LIM.running) { out.error = 'Máy chủ đang bận (quá nhiều script chạy đồng thời)'; return resolve(out); }
    const env = Object.assign({}, parseEnv(bot.env_json)); if (!env.PUBLIC_URL && cfg.publicUrl) env.PUBLIC_URL = cfg.publicUrl; if (!env.GEMINI_API_KEY && cfg.geminiKey) env.GEMINI_API_KEY = cfg.geminiKey;
    const token = bot.bot_token, secretVals = [token, bot.secret_token, ...Object.values(env).filter(v => typeof v === 'string')];
    const rd = t => redact(t, secretVals), overlay = dryRun ? new Map() : null, inflight = new Set(), q = { out: 0, fetch: 0, kv: 0, sleep: 0, bytes: 0 };
    let finished = false, w = null, timer = null;
    runningWorkers++;
    const finish = (patch, waitOps) => {
      if (finished) return; finished = true; clearTimeout(timer);
      const wrap = async () => {
        try { w && w.terminate(); } catch (e) {} runningWorkers--;
        Object.assign(out, patch);
        if (out.ok && typeof out.returned === 'string' && out.returned.trim() && event.chatId) { try { const r = await apiOp('sendMessage', { chatId: event.chatId, text: out.returned }); if (r && !r.ok) out.logs.push('⚠️ Gửi trả lời lỗi: ' + rd(r.error)); } catch (e) { out.logs.push('⚠️ ' + rd(e.message)); } }
        out.ms = Date.now() - t0; resolve(out);
      };
      if (waitOps) Promise.allSettled([...inflight]).then(wrap); else wrap();
    };
    const keyOf = k => { k = String(k == null ? '' : k); if (!k || k.length > 200) throw new Error('Khóa kv phải dài 1–200 ký tự'); return k; };
    const note = (name, a) => out.outbound.push({ op: name, chatId: a.chatId == null ? '' : String(a.chatId), text: String(a.text || a.caption || (a.o && a.o.caption) || a.action || a.stickerId || a.method || a.url || '').slice(0, 600), url: String(a.url || a.voiceUrl || (a.o ? vietqrUrl(a.o) : '') || '').slice(0, 400), file: a.fileName ? String(a.fileName) : undefined, dry: !!dryRun });
    const apiOp = async (name, a) => {
      a = a || {};
      if (name === 'ttsUrl') { const base = env.PUBLIC_URL || cfg.publicUrl; if (!base) throw new Error('Thiếu PUBLIC_URL (đặt env PUBLIC_URL hoặc chạy Zalo Sync) để tạo link TTS'); return ttsUrlFor(base, a.text, a.lang); }
      if (!/^[A-Za-z]+$/.test(name)) throw new Error('Thao tác không hợp lệ');
      const mutating = MUTATING.has(name) || (name === 'call' && !/^get/i.test(String(a.method || '')));
      if (++q.out > LIM.out) throw new Error('Vượt giới hạn ' + LIM.out + ' lần gọi API mỗi lần chạy');
      if (['sendMessage', 'sendPhoto', 'sendSticker', 'sendVoice', 'sendFile', 'sendFileBuffer', 'sendChatAction', 'sendVietQR'].includes(name) && !String(a.chatId || '').trim()) throw new Error('Thiếu chat_id');
      if (name === 'sendFileBuffer') { q.bytes += (a.b64 || '').length * 0.75; if (q.bytes > LIM.fetchBytes * 2) throw new Error('Vượt giới hạn dữ liệu upload'); }
      if (mutating) { note(name, name === 'sendFileBuffer' ? Object.assign({}, a, { b64: undefined }) : a); if (dryRun) return { ok: true, result: { dry: true }, data: { dry: true } }; }
      return zaloOp(token, name, a);
    };
    const handleOp = async (op, a) => {
      a = a || {};
      if (op.startsWith('api.')) return apiOp(op.slice(4), a);
      switch (op) {
        case 'kv.get': { if (++q.kv > LIM.kv) throw new Error('Quá nhiều thao tác kv'); const k = keyOf(a.k); if (overlay && overlay.has(k)) return overlay.get(k).v; return storage.kvGet(bot.id, script.id, k); }
        case 'kv.set': {
          if (++q.kv > LIM.kv) throw new Error('Quá nhiều thao tác kv'); const k = keyOf(a.k), s = JSON.stringify(a.v === undefined ? null : a.v); if (s.length > KV_MAX_BYTES) throw new Error('Giá trị kv quá lớn (tối đa 64KB)');
          if (overlay) { overlay.set(k, { v: a.v }); return true; }
          if ((await storage.kvCount(bot.id, script.id)) >= KV_MAX_KEYS && (await storage.kvGet(bot.id, script.id, k)) === undefined) throw new Error('Đã đạt tối đa ' + KV_MAX_KEYS + ' khóa kv');
          await storage.kvSet(bot.id, script.id, k, a.v); return true;
        }
        case 'kv.del': { if (++q.kv > LIM.kv) throw new Error('Quá nhiều thao tác kv'); const k = keyOf(a.k); if (overlay) { overlay.set(k, { v: undefined }); return true; } return storage.kvDel(bot.id, script.id, k); }
        case 'kv.list': {
          if (++q.kv > LIM.kv) throw new Error('Quá nhiều thao tác kv'); const prefix = String(a.prefix || ''); let keys = await storage.kvList(bot.id, script.id, prefix);
          if (overlay) { const set = new Set(keys); for (const [k, v] of overlay) { if (!k.startsWith(prefix)) continue; if (v.v === undefined) set.delete(k); else set.add(k); } keys = [...set].sort().slice(0, 200); }
          return keys;
        }
        case 'fetch': {
          if (++q.fetch > LIM.fetch) throw new Error('Tối đa ' + LIM.fetch + ' request fetch mỗi lần chạy');
          const m = String(a.method || 'GET').toUpperCase(); if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'].includes(m)) throw new Error('Method không hỗ trợ: ' + m);
          const body = a.body ? (a.body.t === 'b' ? Buffer.from(String(a.body.d), 'base64') : String(a.body.d)) : undefined;
          const r = await safeRequest({ url: a.url, method: m, headers: a.headers || {}, body }); q.bytes += r.buf.length; if (q.bytes > LIM.fetchBytes) throw new Error('Vượt giới hạn dữ liệu tải về (24MB/lần chạy)');
          return { status: r.status, headers: r.headers, b64: r.buf.toString('base64'), text: r.buf.length <= 1048576 ? r.buf.toString('utf8') : null };
        }
        case 'sleep': { const ms = clamp(a.ms, 0, 3000, 0); q.sleep += ms; if (q.sleep > LIM.sleepMs) throw new Error('Tổng thời gian sleep vượt giới hạn'); await sleep(ms); return true; }
        case 'log': if (out.logs.length < 60) out.logs.push(rd(String(a.text)).slice(0, 600)); return true;
        case 'util.uuid': return crypto.randomUUID();
        case 'util.randomInt': { const lo = Math.floor(a.a), hi = Math.floor(a.b); if (!Number.isSafeInteger(lo) || !Number.isSafeInteger(hi) || hi < lo || hi - lo > 2 ** 40) throw new Error('randomInt: khoảng không hợp lệ'); return crypto.randomInt(lo, hi + 1); }
        case 'util.sha256': return crypto.createHash('sha256').update(String(a.s)).digest('hex');
        case 'util.hmac': return crypto.createHmac('sha256', String(a.key)).update(String(a.s)).digest('hex');
        case 'util.genKey': { const len = clamp(a.len, 4, 64, 16), grp = clamp(a.group, 0, 16, 4), al = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; let s = ''; for (let i = 0; i < len; i++) { if (grp && i && i % grp === 0) s += '-'; s += al[crypto.randomInt(0, al.length)]; } return s; }
        default: throw new Error('Thao tác không hỗ trợ: ' + op);
      }
    };

    const evJson = (() => { const j = JSON.stringify(event); return j.length > 250000 ? JSON.stringify(Object.assign({}, event, { raw: null })) : j; })();
    try {
      w = new Worker(__filename, {
        workerData: { wrapped: wrapUser(script.code || ''), eventJson: evJson, envJson: JSON.stringify(env), infoJson: JSON.stringify({ id: bot.id, name: bot.name, script: script.title }), syncTimeout: SYNC_TIMEOUT_MS },
        resourceLimits: { maxOldGenerationSizeMb: 160, maxYoungGenerationSizeMb: 24, stackSizeMb: 2 }, env: {}, execArgv: [], stdout: true, stderr: true,
      });
    } catch (e) { runningWorkers--; out.error = 'Không tạo được worker: ' + e.message; out.ms = Date.now() - t0; return resolve(out); }
    w.stdout.resume(); w.stderr.resume();
    timer = setTimeout(() => { out.timedOut = true; finish({ ok: false, error: 'Quá thời gian ' + ASYNC_TIMEOUT_MS + 'ms (async) — đã dừng worker' }, false); }, ASYNC_TIMEOUT_MS);
    w.on('message', m => {
      if (!m || finished) return;
      if (m.t === 'call') {
        let args = null; try { args = JSON.parse(m.args); } catch (e) {}
        const p = handleOp(m.op, args); inflight.add(p);
        p.then(v => ({ ok: true, value: v === undefined ? '' : JSON.stringify(v) }), e => ({ ok: false, error: rd(String((e && e.message) || e)).slice(0, 400) })).then(r => { inflight.delete(p); try { w.postMessage({ t: 'ret', id: m.id, ...r }); } catch (e) {} });
      } else if (m.t === 'done') {
        let r; try { r = JSON.parse(m.out); } catch (e) { r = { ok: false, e: 'Kết quả không hợp lệ' }; }
        finish(r.ok ? { ok: true, returned: r.r } : { ok: false, error: rd(r.e) }, true);
      } else if (m.t === 'fatal') finish({ ok: false, error: rd(m.error), timedOut: /Quá thời gian/.test(m.error) }, false);
    });
    w.on('error', e => finish({ ok: false, error: e && e.code === 'ERR_WORKER_OUT_OF_MEMORY' ? 'Hết bộ nhớ (giới hạn 160MB/lần chạy)' : rd(String((e && e.message) || e)).slice(0, 400) }, false));
    w.on('exit', code => finish({ ok: false, error: 'Worker dừng đột ngột (mã ' + code + ')' }, false));
  });
}

// ═══════════════════════════ SCRIPT MẶC ĐỊNH (viết như hàm thật để kiểm cú pháp; thân hàm được trích làm code) ═══════════════════════════
// Biến có sẵn trong sandbox: event, env, bot, reply(text, extra), api.*, kv.get/set/del/list, fetch(), http.fetchJson(), util.*, sleep(), log()
async function scrMediaAi() {
  // MEDIA AI BOT — Gemini chat + phân tích ảnh + giọng nói TTS (.aac) + bộ công cụ media
  // Cấu hình ở "Cấu hình Bot → env_json":  {"GEMINI_API_KEY":"...", "GEMINI_MODEL":"gemini-2.5-flash"}   (PUBLIC_URL tự có sau khi bấm Zalo Sync)
  const chatId = event.chatId, name = event.senderName || 'bạn', type = event.eventName || '';
  const text = (event.text || '').trim(), media = event.media || {}, isPrivate = event.chatType === 'PRIVATE';
  const MODEL = env.GEMINI_MODEL || 'gemini-2.5-flash';
  const SYSTEM = 'Bạn là trợ lý AI thân thiện trên Zalo. Trả lời ngắn gọn, rõ ràng, bằng tiếng Việt.';
  const HELP = '🤖 MEDIA AI BOT\n• Nhắn bất kỳ nội dung → AI trả lời (nhớ ngữ cảnh)\n• Gửi ảnh → AI phân tích ảnh\n• /ai <câu hỏi>\n• /voice[:en] <nội dung> — đọc thành giọng nói (chat riêng)\n• /aivoice <câu hỏi> — AI trả lời bằng văn bản + giọng nói\n• Gửi sticker → bot gửi lại; /laststicker, /stickers\n• /anh /file /fileurl <url> /link /info /all — bộ công cụ gửi media';

  async function askGemini(question, image) {
    if (!env.GEMINI_API_KEY) return '⚠️ Chưa có GEMINI_API_KEY. Mở Cấu hình Bot → env_json và điền {"GEMINI_API_KEY":"..."}.';
    const histKey = 'hist:' + chatId, hist = (await kv.get(histKey)) || [];
    const parts = [{ text: question }]; if (image) parts.push({ inline_data: { mime_type: image.mime, data: image.b64 } });
    const body = { system_instruction: { parts: [{ text: SYSTEM }] }, contents: hist.concat([{ role: 'user', parts }]) };
    const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models/' + MODEL + ':generateContent', { method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => null);
    if (!r.ok || !j) return '❌ Gemini lỗi (HTTP ' + r.status + '): ' + ((j && j.error && j.error.message) || 'không rõ');
    const answer = ((((j.candidates || [])[0] || {}).content || {}).parts || []).map(p => p.text || '').join('').trim() || '(AI không trả lời)';
    hist.push({ role: 'user', parts: [{ text: question + (image ? ' [kèm ảnh]' : '') }] }); hist.push({ role: 'model', parts: [{ text: answer }] });
    await kv.set(histKey, hist.slice(-12));
    return answer;
  }
  async function speak(txt, lang) {
    if (!isPrivate) return reply('🔊 Zalo chỉ cho gửi voice trong chat riêng (1-1).');
    const r = await api.sendVoice(chatId, await api.ttsUrl(txt.slice(0, 500), lang));
    if (!r.ok) return reply('❌ Gửi voice thất bại: ' + (r.error || JSON.stringify(r.data)));
  }

  await api.sendChatAction(chatId, 'typing');

  if (type === 'message.sticker.received') {
    const id = media.sticker || ''; await kv.set('last_sticker', id);
    const list = (await kv.get('stickers')) || []; if (id && !list.includes(id)) list.push(id); await kv.set('stickers', list.slice(-10));
    if (id) await api.sendSticker(chatId, id);
    return reply('🎨 Sticker ID: ' + (id || '(không có)'));
  }
  if (type === 'message.image.received' && media.photo_url) {
    const img = await fetch(media.photo_url);
    if (!img.ok) return reply('❌ Không tải được ảnh (HTTP ' + img.status + ')');
    const buf = await img.arrayBuffer(); if (buf.byteLength > 6 * 1024 * 1024) return reply('⚠️ Ảnh quá lớn (>6MB).');
    const mime = String(img.headers.get('content-type') || 'image/jpeg').split(';')[0];
    return reply(await askGemini(text || 'Hãy mô tả chi tiết bức ảnh này.', { mime, b64: util.base64(buf) }));
  }
  if (type === 'message.file.received') return reply('📎 Đã nhận file: ' + (media.file_name || '?') + ' (' + (media.file_size || 0) + ' bytes)');
  if (type === 'message.link.received') return reply('🔗 Link: ' + (media.link_url || '') + '\n' + (media.title || ''));

  const m = /^\/(\w+)(?::([a-zA-Z-]+))?(?:@\w+)?\s*([\s\S]*)$/.exec(text);
  if (m) {
    const cmd = m[1].toLowerCase(), lang = m[2] || 'vi', arg = (m[3] || '').trim();
    if (cmd === 'start' || cmd === 'help') return reply(HELP);
    if (cmd === 'ai') return reply(arg ? await askGemini(arg) : 'Cú pháp: /ai <câu hỏi>');
    if (cmd === 'voice') return arg ? speak(arg, lang) : reply('Cú pháp: /voice[:en] <nội dung>');
    if (cmd === 'aivoice') { if (!arg) return reply('Cú pháp: /aivoice <câu hỏi>'); const ans = await askGemini(arg); await reply(ans); return speak(ans, lang); }
    if (cmd === 'laststicker') { const id = await kv.get('last_sticker'); return id ? api.sendSticker(chatId, id) : reply('Chưa có sticker nào.'); }
    if (cmd === 'stickers') { const l = (await kv.get('stickers')) || []; return reply(l.length ? '🎨 Sticker đã lưu:\n' + l.join('\n') : 'Chưa lưu sticker nào.'); }
    if (cmd === 'anh') { const r = await api.sendPhoto(chatId, 'https://picsum.photos/seed/' + Date.now() + '/640/400.jpg', '🖼️ Ảnh ngẫu nhiên'); return r.ok ? undefined : reply('❌ ' + r.error); }
    if (cmd === 'file') {
      const content = 'BÁO CÁO TỰ ĐỘNG\nNgười nhận: ' + name + '\nThời gian: ' + new Date().toISOString() + '\n';
      const r = await api.sendFileBuffer(chatId, new TextEncoder().encode(content), 'bao-cao.txt', '📄 Tệp tạo động từ bot');
      return r.ok ? undefined : reply('❌ Gửi file thất bại: ' + r.error + '\n(Đuôi .txt có thể chưa được Zalo cho phép — thử /fileurl <link pdf>)');
    }
    if (cmd === 'fileurl') {
      const url = arg.split(/\s+/)[0]; if (!/^https:\/\//.test(url || '')) return reply('Cú pháp: /fileurl https://.../tai-lieu.pdf');
      const fname = decodeURIComponent(url.split('?')[0].split('/').pop() || 'file');
      const r = await api.sendFile(chatId, url, fname, '📎 ' + fname); return r.ok ? undefined : reply('❌ ' + r.error);
    }
    if (cmd === 'link') return reply('🔗 Zalo Bot Platform: https://bot.zaloplatforms.com\n📚 Tài liệu: https://bot.zaloplatforms.com/docs');
    if (cmd === 'info' || cmd === 'all') {
      const wh = await api.getWebhookInfo();
      await reply('👤 ' + name + '\n🆔 ' + event.senderId + '\n💬 ' + chatId + ' (' + event.chatType + ')\n🔗 Webhook: ' + ((wh.data && wh.data.url) || wh.error || '?'));
      if (cmd === 'all') { await api.sendPhoto(chatId, 'https://picsum.photos/seed/' + Date.now() + '/640/400.jpg', '🖼️ Ảnh thử'); await reply('🔗 https://bot.zaloplatforms.com'); }
      return;
    }
    return reply('Lệnh không tồn tại. Gõ /help');
  }
  if (text) return reply(await askGemini(text));
}

async function scrSample() {
  // CODE BOT ZALO (Chạy trong VM Sandbox - Sửa trực tiếp trên Web & Lưu ngay)
  // Biến hỗ trợ:
  // - event: { text, chatId, senderId, senderName, chatType, eventName, messageId, photoUrl, sticker, media, raw }
  // - reply(text, { parse_mode: 'markdown' | 'html' })
  // - api.sendMessage / sendPhoto / sendFile / sendVoice / sendSticker / sendChatAction / sendVietQR / call(method, body)
  // - kv.get(k) / kv.set(k, v) / kv.del(k)   ·   http.fetchJson(url, opts)   ·   fetch(url, opts)
  const text = (event.text || '').trim();
  if (!text) return;

  await api.sendChatAction(event.chatId, 'typing');

  if (text === '/start' || text === '/help') {
    return reply(
      '**🤖 ZALO BOT CONTROL ĐANG HOẠT ĐỘNG!**\n' +
      '• /ping — Kiểm tra độ trễ\n' +
      '• /photo — Test gửi ảnh (sendPhoto)\n' +
      '• /file — Test gửi tài liệu (sendFile)\n' +
      '• /info — Xem thông tin người gửi',
      { parse_mode: 'markdown' }
    );
  }
  if (text === '/ping') {
    return reply('🏓 Pong! Bot đang chạy ổn định.');
  }
  if (text === '/info') {
    return reply(
      '👤 Tên: ' + (event.senderName || 'Ẩn danh') + '\n' +
      '🆔 Sender ID: ' + event.senderId + '\n' +
      '💬 Chat ID: ' + event.chatId + ' (' + event.chatType + ')'
    );
  }
  if (text === '/photo' || text.startsWith('/photo ')) {
    const customUrl = text.slice(6).trim();
    const photoUrl = customUrl || 'https://img.vietqr.io/image/MB-0123456789-compact2.png?amount=50000&addInfo=TEST';
    const res = await api.sendPhoto(event.chatId, photoUrl, '🖼️ Ảnh / Mã QR gửi từ Zalo Bot API (sendPhoto)');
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
}

async function scrBanHang() {
  // BOT BÁN HÀNG + MÃ VIETQR.  Đặt trong env_json: {"ADMIN_IDS":"id1,id2","BANK_ID":"MB","ACCOUNT_NO":"0123456789","ACCOUNT_NAME":"NGUYEN VAN A"}
  // Lệnh: /menu · /mua <mã> [sl] · /donhang · /myid · admin: /addsp <mã> <giá> <tên> · /delsp <mã> · /xacnhan <mã đơn>
  const text = (event.text || '').trim(), m = /^\/(\w+)(?:@\w+)?\s*([\s\S]*)$/.exec(text);
  if (!m) return;
  const cmd = m[1].toLowerCase(), a = m[2].trim() ? m[2].trim().split(/\s+/) : [], money = util.money, uid = event.senderId;
  const admins = String(env.ADMIN_IDS || '').split(',').map(s => s.trim()).filter(Boolean), isAdmin = admins.includes(uid);
  const products = (await kv.get('products')) || {};
  if (cmd === 'myid') return reply('ID của bạn: ' + uid);
  if (cmd === 'start' || cmd === 'menu') {
    const lines = Object.keys(products).map(id => '• ' + id + ' — ' + products[id].name + ' — ' + money(products[id].price));
    if (!lines.length) return reply('Cửa hàng chưa có sản phẩm.' + (isAdmin ? '\nThêm: /addsp <mã> <giá> <tên>' : ''));
    return reply('🛒 SẢN PHẨM\n' + lines.join('\n') + '\n\nMua: /mua <mã> [số lượng]\nĐơn của bạn: /donhang');
  }
  if (cmd === 'addsp') {
    if (!isAdmin) return reply('⛔ Chỉ admin (đặt ADMIN_IDS trong env_json, xem ID bằng /myid).');
    const id = (a[0] || '').toLowerCase(), price = parseInt(a[1], 10), pname = a.slice(2).join(' ');
    if (!id || !(price > 0) || !pname) return reply('Cú pháp: /addsp <mã> <giá> <tên>');
    products[id] = { name: pname, price }; await kv.set('products', products); return reply('✅ Đã lưu ' + id + ' — ' + pname + ' — ' + money(price));
  }
  if (cmd === 'delsp') { if (!isAdmin) return reply('⛔ Chỉ admin.'); const id = (a[0] || '').toLowerCase(); if (!products[id]) return reply('Không có mã đó.'); delete products[id]; await kv.set('products', products); return reply('🗑️ Đã xóa ' + id); }
  if (cmd === 'mua') {
    const id = (a[0] || '').toLowerCase(), qty = Math.max(1, Math.min(99, parseInt(a[1] || '1', 10) || 1)), p = products[id];
    if (!p) return reply('Không có sản phẩm "' + id + '". Xem /menu');
    const orderId = String(await util.randomInt(100000, 999999)), total = p.price * qty;
    await kv.set('order:' + orderId, { id: orderId, userId: uid, chatId: event.chatId, product: id, name: p.name, qty, total, status: 'pending', at: Date.now() });
    const mine = (await kv.get('user:' + uid + ':orders')) || []; mine.push(orderId); await kv.set('user:' + uid + ':orders', mine.slice(-30));
    const caption = '🧾 Đơn #' + orderId + '\n' + p.name + ' × ' + qty + '\nTổng: ' + money(total) + '\nNội dung chuyển khoản: DH' + orderId;
    if (env.BANK_ID && env.ACCOUNT_NO) return api.sendVietQR(event.chatId, { bankId: env.BANK_ID, accountNo: env.ACCOUNT_NO, accountName: env.ACCOUNT_NAME, amount: total, addInfo: 'DH' + orderId, caption });
    return reply(caption + '\n(Chưa đặt BANK_ID/ACCOUNT_NO trong env_json nên chưa có mã QR)');
  }
  if (cmd === 'donhang') {
    const ids = (await kv.get('user:' + uid + ':orders')) || []; if (!ids.length) return reply('Bạn chưa có đơn nào.');
    const lines = []; for (const id of ids.slice(-10)) { const o = await kv.get('order:' + id); if (o) lines.push('#' + o.id + ' — ' + o.name + ' × ' + o.qty + ' — ' + money(o.total) + ' — ' + (o.status === 'paid' ? '✅ đã thanh toán' : '⏳ chờ thanh toán')); }
    return reply(lines.join('\n'));
  }
  if (cmd === 'xacnhan') {
    if (!isAdmin) return reply('⛔ Chỉ admin.'); const o = await kv.get('order:' + (a[0] || '')); if (!o) return reply('Không tìm thấy đơn.');
    o.status = 'paid'; await kv.set('order:' + o.id, o); await api.sendMessage(o.chatId, '✅ Đơn #' + o.id + ' đã được xác nhận thanh toán. Cảm ơn bạn!'); return reply('Đã xác nhận đơn #' + o.id);
  }
}

const SEED_SCRIPTS = [
  { key: 'media_ai_bot', title: 'media_ai_bot', description: 'Gemini chat + phân tích ảnh + TTS voice + bộ công cụ media (script chính)', fn: scrMediaAi },
  { key: 'sample_zalo', title: 'mau_zalo_co_ban', description: 'Mẫu cơ bản: /start /ping /info /photo /qr /file', fn: scrSample },
  { key: 'ban_hang', title: 'ban_hang_vietqr', description: 'Bot bán hàng + mã VietQR (kv lưu sản phẩm/đơn)', fn: scrBanHang },
];
function codeOf(fn) { const src = fn.toString(); return src.slice(src.indexOf('{') + 1, src.lastIndexOf('}')).replace(/^\r?\n/, '').replace(/^ {2}/gm, '').replace(/\s+$/, '') + '\n'; }

// Bản dự phòng của public/index.html (dùng khi thư mục public/ không được triển khai cùng server.js)
const EMBEDDED_INDEX = "<!doctype html>\n<html lang=\"vi\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">\n<title>Zalo Bot VM Runner</title>\n<style>\n:root{--bg:#0d0f17;--card:#171a26;--line:#272b3d;--txt:#e7e9f3;--mut:#8b90ab;--acc:#3b82f6;--ok:#34d399;--bad:#f87171;--warn:#fbbf24}\n*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--txt);font:14px/1.5 system-ui,Segoe UI,Roboto,sans-serif}\ncode,pre,textarea.code{font-family:ui-monospace,Consolas,monospace}code{background:#0008;padding:1px 6px;border-radius:4px;font-size:12px;word-break:break-all}\nheader{display:flex;gap:10px;flex-wrap:wrap;align-items:center;padding:12px 16px;border-bottom:1px solid var(--line);background:#0f121c;position:sticky;top:0;z-index:5}\nheader h1{font-size:16px;margin:0 8px 0 0}.chip{padding:2px 10px;border-radius:20px;font-size:11px;background:#222638;color:var(--mut)}.chip.ok{background:#10362a;color:var(--ok)}.chip.bad{background:#3f1d26;color:var(--bad)}.chip.warn{background:#3a2e12;color:var(--warn)}\nmain{max-width:1100px;margin:0 auto;padding:16px}.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:14px 16px;margin-bottom:14px}\n.tabs{display:flex;gap:4px;flex-wrap:wrap;margin-bottom:14px}.tabs button{background:#222638;color:var(--txt)}.tabs button.cur{background:var(--acc);color:#fff}\ninput[type=text],input[type=password],input[type=number],select,textarea{width:100%;padding:8px 10px;border-radius:8px;border:1px solid var(--line);background:#0e111b;color:var(--txt);font:inherit}\ntextarea.code{font-size:13px;line-height:1.45;min-height:480px;white-space:pre;tab-size:2}label{display:block;margin:10px 0 4px;font-size:12px;color:var(--mut)}\nbutton{cursor:pointer;border:0;border-radius:8px;padding:8px 14px;background:var(--acc);color:#fff;font:inherit}button.g{background:#2a2e44;color:var(--txt)}button.ok{background:var(--ok);color:#04281c}button.bad{background:var(--bad);color:#2b0505}button:disabled{opacity:.5;cursor:not-allowed}\n.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:10px}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:10px}.split{display:grid;grid-template-columns:300px 1fr;gap:14px}@media(max-width:800px){.split{grid-template-columns:1fr}}\ntable{width:100%;border-collapse:collapse;font-size:13px}th,td{text-align:left;padding:6px 6px;border-bottom:1px solid var(--line);vertical-align:top}th{color:var(--mut);font-weight:500}\n.item{padding:8px 10px;border:1px solid var(--line);border-radius:8px;margin-bottom:6px;cursor:pointer}.item.cur{border-color:var(--acc);background:#16213a}.item small{color:var(--mut)}\npre{background:#0a0c14;border-radius:8px;padding:10px;white-space:pre-wrap;word-break:break-word;font-size:12.5px;max-height:360px;overflow:auto;margin:6px 0}.mut{color:var(--mut)}.ok{color:var(--ok)}.bad{color:var(--bad)}.warn{color:var(--warn)}\n#toast{position:fixed;right:14px;bottom:14px;max-width:420px;z-index:30}#toast div{padding:10px 14px;border-radius:10px;margin-top:8px;background:#1b2a47;border:1px solid #2e4a7a;white-space:pre-wrap;word-break:break-word}#toast div.e{background:#3a1d27;border-color:#7a2e43}\n#gate{position:fixed;inset:0;background:radial-gradient(circle at 30% 20%,#17306a,#0d0f17 60%);display:flex;align-items:center;justify-content:center;z-index:50}\n#gate form{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:32px 36px;width:380px;text-align:center}#gate input{text-align:center;margin:16px 0 10px;padding:11px}#gate button{width:100%;padding:11px}\n.hide{display:none!important}\n</style>\n</head>\n<body>\n<div id=\"gate\"><form id=\"gateForm\"><div style=\"font-size:40px\">🤖</div><h2 style=\"margin:6px 0\">Zalo Bot VM Runner</h2><div class=\"mut\">Nhập khóa admin để vào bảng điều khiển</div>\n<input type=\"password\" id=\"gateKey\" placeholder=\"x-admin-key\" autocomplete=\"off\" autofocus required><button>Vào bảng điều khiển</button><div id=\"gateErr\" class=\"bad\" style=\"min-height:18px;margin-top:8px;font-size:12px\"></div></form></div>\n\n<header class=\"hide\" id=\"hdr\">\n  <h1>🤖 Zalo Bot VM Runner</h1>\n  <select id=\"botSel\" style=\"width:auto;min-width:180px\"></select>\n  <button class=\"g\" data-act=\"newBot\">➕ Bot mới</button>\n  <button class=\"ok\" data-act=\"sync\">🔄 Zalo Sync</button>\n  <span id=\"chips\"></span>\n  <span style=\"flex:1\"></span>\n  <button class=\"g\" data-act=\"backup\">⬇ Backup</button>\n  <button class=\"g\" data-act=\"restorePick\">⬆ Restore</button><input type=\"file\" id=\"restoreFile\" accept=\"application/json\" class=\"hide\">\n  <button class=\"g\" data-act=\"logout\">Thoát</button>\n</header>\n\n<main class=\"hide\" id=\"app\">\n  <div id=\"warn\"></div>\n  <div class=\"tabs\" id=\"tabs\"></div>\n  <div id=\"view\"></div>\n</main>\n<div id=\"toast\"></div>\n\n<script>\nvar KEY = localStorage.getItem('zbr_key') || '', S = null, CUR = '', TAB = 'cfg', SEL = '', NEWBOT = false, TIMER = null, TESTRES = null;\nvar TABS = [['cfg', '⚙️ Cấu hình Bot'], ['scr', '📝 Kịch bản & Code'], ['test', '🧪 Giả lập'], ['kv', '🗄️ KV Store'], ['log', '📜 Nhật ký']];\nfunction $(id) { return document.getElementById(id); }\nfunction esc(s) { return String(s == null ? '' : s).replace(/[&<>\"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '\"': '&quot;', \"'\": '&#39;' }[c]; }); }\nfunction ft(d) { if (!d) return '—'; try { return new Date(d).toLocaleString('vi-VN', { hour12: false }); } catch (e) { return String(d); } }\nfunction toast(msg, bad) { var d = document.createElement('div'); if (bad) d.className = 'e'; d.textContent = msg; $('toast').appendChild(d); setTimeout(function () { d.remove(); }, bad ? 9000 : 4500); }\nasync function api(method, path, body) {\n  var r = await fetch(path, { method: method, headers: { 'x-admin-key': KEY, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });\n  var j = await r.json().catch(function () { return { ok: false, error: 'Phản hồi không hợp lệ' }; });\n  if (r.status === 401) { logout(true); throw new Error(j.error || 'Sai khóa'); }\n  return j;\n}\nfunction logout(silent) { localStorage.removeItem('zbr_key'); KEY = ''; $('hdr').classList.add('hide'); $('app').classList.add('hide'); $('gate').classList.remove('hide'); if (!silent) $('gateKey').value = ''; clearInterval(TIMER); }\nasync function load(botId) {\n  var j = await api('GET', '/api/overview' + (botId ? '?botId=' + encodeURIComponent(botId) : ''));\n  if (!j.ok) throw new Error(j.error || 'Lỗi tải dữ liệu');\n  S = j; CUR = j.selectedBotId || ''; if (!SEL || !j.scripts.some(function (s) { return s.id === SEL; })) { var a = j.scripts.filter(function (s) { return s.active; })[0]; SEL = a ? a.id : (j.scripts[0] ? j.scripts[0].id : ''); }\n  render();\n}\nfunction curBot() { return S && S.bots.filter(function (b) { return b.id === CUR; })[0] || null; }\nfunction curScript() { return S && S.scripts.filter(function (s) { return s.id === SEL; })[0] || null; }\nfunction render() {\n  $('gate').classList.add('hide'); $('hdr').classList.remove('hide'); $('app').classList.remove('hide');\n  $('botSel').innerHTML = S.bots.map(function (b) { return '<option value=\"' + esc(b.id) + '\"' + (b.id === CUR ? ' selected' : '') + '>' + esc(b.name || b.id) + ' (' + esc(b.id) + ')' + (b.enabled ? '' : ' — TẮT') + '</option>'; }).join('');\n  $('chips').innerHTML = '<span class=\"chip\">' + esc(S.storage) + '</span> <span class=\"chip\">v' + esc(S.version) + '</span>' + (S.encrypted ? ' <span class=\"chip ok\">mã hóa</span>' : '');\n  var w = []; if (S.adminPassIsDefault) w.push('⚠️ Đang dùng khóa admin mặc định. Hãy đặt biến môi trường ADMIN_PASS riêng.'); (S.notes || []).forEach(function (n) { w.push('⚠️ ' + n + ' — dữ liệu có thể mất khi khởi động lại.'); });\n  if (S.storage === 'json') w.push('ℹ️ Đang lưu bằng JSON local. Trên Render (đĩa tạm) dữ liệu sẽ MẤT khi redeploy — hãy đặt DATABASE_URL (PostgreSQL).');\n  $('warn').innerHTML = w.map(function (x) { return '<div class=\"card warn\" style=\"padding:8px 12px\">' + esc(x) + '</div>'; }).join('');\n  $('tabs').innerHTML = TABS.map(function (t) { return '<button class=\"' + (t[0] === TAB ? 'cur' : '') + '\" data-act=\"tab\" data-id=\"' + t[0] + '\">' + t[1] + '</button>'; }).join('');\n  clearInterval(TIMER); var v = $('view');\n  if (TAB === 'cfg') v.innerHTML = viewCfg(); else if (TAB === 'scr') v.innerHTML = viewScr(); else if (TAB === 'test') v.innerHTML = viewTest(); else if (TAB === 'kv') { v.innerHTML = viewKv(); loadKv(); } else { v.innerHTML = viewLog(); TIMER = setInterval(function () { if ($('autoLog') && $('autoLog').checked) refreshLogs(); }, 5000); }\n}\nfunction field(id, label, val, type, ph) { return '<label>' + label + '</label><input type=\"' + (type || 'text') + '\" id=\"' + id + '\" value=\"' + esc(val) + '\"' + (ph ? ' placeholder=\"' + esc(ph) + '\"' : '') + ' autocomplete=\"off\">'; }\nfunction viewCfg() {\n  var b = NEWBOT ? { id: '', name: '', bot_token: '', secret_token: '', enabled: true, env_json: '{}', webhook_url: '' } : curBot();\n  if (!b) return '<div class=\"card\">Chưa có bot. Bấm ➕ Bot mới.</div>';\n  return '<div class=\"card\"><h3 style=\"margin:0 0 8px\">' + (NEWBOT ? 'Tạo bot mới' : 'Cấu hình bot \"' + esc(b.id) + '\"') + '</h3><div class=\"grid\">' +\n    '<div>' + field('f_id', 'ID bot (a-z, 0-9, _ -)' + (NEWBOT ? ' — để trống = tự tạo' : ''), b.id, 'text') + '</div><div>' + field('f_name', 'Tên hiển thị', b.name) + '</div></div>' +\n    '<div class=\"grid\"><div>' + field('f_token', 'Bot Token Zalo (đã lưu: ' + (b.has_token ? 'có' : 'chưa') + ' — để nguyên nếu không đổi)', b.bot_token, 'text') + '</div><div>' + field('f_secret', 'Secret Token webhook (8–256 ký tự; để trống = tự sinh)', b.secret_token, 'text') + '</div></div>' +\n    '<label><input type=\"checkbox\" id=\"f_en\" ' + (b.enabled ? 'checked' : '') + ' style=\"width:auto\"> Bot đang BẬT (xử lý sự kiện webhook)</label>' +\n    '<label>env_json — biến môi trường cho script (vd {\"GEMINI_API_KEY\":\"...\",\"GEMINI_MODEL\":\"gemini-2.5-flash\"}). Giá trị nhạy cảm hiển thị ********, giữ nguyên nếu không sửa.</label><textarea id=\"f_env\" class=\"code\" style=\"min-height:140px;white-space:pre\">' + esc(b.env_json) + '</textarea>' +\n    (NEWBOT ? '' : '<div class=\"mut\" style=\"margin-top:8px\">Webhook URL: <code>' + esc(b.webhook_url) + '</code></div>') +\n    '<div class=\"row\"><button data-act=\"saveBot\">💾 Lưu bot</button>' + (NEWBOT ? '<button class=\"g\" data-act=\"cancelNew\">Hủy</button>' : '<button class=\"ok\" data-act=\"sync\">🔄 Zalo Sync (getMe + setWebhook)</button><button class=\"bad\" data-act=\"delBot\">🗑 Xóa bot</button>') + '</div></div>' +\n    '<div class=\"card mut\" style=\"font-size:12.5px\">Chủ sở hữu (OWNER_ADMIN_UID): <code>' + esc(S.ownerUid) + '</code> — nhắn <code>/scripts</code> và <code>/switch &lt;id&gt;</code> cho bot để đổi script ngay trên Zalo. Công cụ TTS dùng: <code>' + esc(S.ttsFfmpeg) + '</code></div>';\n}\nfunction viewScr() {\n  var b = curBot(); if (!b) return '<div class=\"card\">Chưa có bot.</div>'; var sc = curScript();\n  var list = S.scripts.map(function (s) { return '<div class=\"item' + (s.id === SEL ? ' cur' : '') + '\" data-act=\"pick\" data-id=\"' + esc(s.id) + '\"><b>' + esc(s.title) + '</b> ' + (s.active ? '<span class=\"chip ok\">ĐANG BẬT</span>' : '') + '<br><small>' + esc(s.description || '') + '<br>v' + s.version + ' · ' + ft(s.updated_at) + '</small></div>'; }).join('') || '<div class=\"mut\">Chưa có script.</div>';\n  return '<div class=\"split\"><div class=\"card\"><div class=\"row\" style=\"margin:0 0 10px\"><button data-act=\"newScr\">➕ Script mới</button></div>' + list + '</div>' +\n    '<div class=\"card\">' + (sc ? '<div class=\"grid\"><div>' + field('s_title', 'Tiêu đề', sc.title) + '</div><div>' + field('s_desc', 'Mô tả', sc.description) + '</div></div><label>Code (chạy trong VM sandbox · sync ≤ 5s · async ≤ 15s)</label><textarea id=\"s_code\" class=\"code\" spellcheck=\"false\" wrap=\"off\">' + esc(sc.code) + '</textarea>' +\n      '<div class=\"row\"><button data-act=\"saveScr\">💾 Lưu (áp dụng ngay)</button><button class=\"ok\" data-act=\"activate\">✅ Kích hoạt script này</button><button class=\"g\" data-act=\"testThis\">🧪 Giả lập</button><button class=\"bad\" data-act=\"delScr\">🗑 Xóa</button></div>' +\n      '<details style=\"margin-top:10px\"><summary class=\"mut\">📚 API trong sandbox</summary><pre>' + esc(DOC) + '</pre></details>' : '<div class=\"mut\">Chọn hoặc tạo một script.</div>') + '</div></div>';\n}\nvar DOC = 'event: { eventName, messageType, text, chatId, chatType, senderId, senderName, messageId, media{photo_url,sticker,sticker_url,voice_url,file_url,file_name,file_size,link_url,title,description,thumbnail_url}, photoUrl, sticker, raw }\\n' +\n  'env: object từ env_json (+ PUBLIC_URL, GEMINI_API_KEY nếu có)\\nreply(text, {parse_mode})\\n' +\n  'api.getMe/getUpdates/setWebhook(url,secret)/testWebhook/deleteWebhook/getWebhookInfo\\napi.sendMessage(chatId,text,extra) / sendPhoto(chatId,url,caption) / sendSticker(chatId,id) / sendVoice(chatId,aacUrl)\\n' +\n  'api.sendFile(chatId,url,fileName,caption) / sendFileBuffer(chatId,bytes,fileName,caption) / sendChatAction(chatId,\"typing\") / sendVietQR(chatId,{bankId,accountNo,amount,addInfo,accountName,caption})\\napi.call(method, body) · api.ttsUrl(text, lang)\\n' +\n  'Kết quả api.*: { ok, result, data, error, error_code }\\nkv.get/set/del/list (riêng theo bot+script) · fetch(url,opts) · http.fetchJson(url,opts)\\n' +\n  'util.money/vietqr/pick/now/uuid/randomInt/sha256/hmac/genKey/base64 · sleep(ms) · log(...) · TextEncoder/TextDecoder · btoa/atob\\nreturn \"chuỗi\" → gửi như reply. Luôn dùng await.';\nfunction viewTest() {\n  var b = curBot(); if (!b) return '<div class=\"card\">Chưa có bot.</div>';\n  var opts = S.scripts.map(function (s) { return '<option value=\"' + esc(s.id) + '\"' + (s.id === SEL ? ' selected' : '') + '>' + esc(s.title) + (s.active ? ' (active)' : '') + '</option>'; }).join('');\n  var r = TESTRES;\n  return '<div class=\"card\"><h3 style=\"margin:0 0 6px\">Giả lập sự kiện webhook</h3><div class=\"grid\"><div><label>Script</label><select id=\"t_scr\">' + opts + '</select></div><div><label>Loại chat</label><select id=\"t_ct\"><option>PRIVATE</option><option>GROUP</option></select></div><div>' + field('t_sid', 'Sender ID', 'test-user') + '</div></div>' +\n    '<label>Nội dung tin nhắn</label><input type=\"text\" id=\"t_text\" value=\"/start\"><label><input type=\"checkbox\" id=\"t_dry\" checked style=\"width:auto\"> Dry-run: KHÔNG gửi thật ra Zalo, KHÔNG ghi KV (bỏ chọn = chạy thật!)</label><div class=\"row\"><button data-act=\"runTest\">▶ Chạy</button></div></div>' +\n    (r ? '<div class=\"card\"><h3 style=\"margin:0 0 6px\">Kết quả ' + (r.dryRun ? '(dry-run)' : '<span class=\"bad\">(LIVE)</span>') + ' — ' + (r.result.ok ? '<span class=\"ok\">THÀNH CÔNG</span>' : '<span class=\"bad\">LỖI</span>') + ' · ' + r.result.ms + 'ms</h3>' +\n      (r.result.error ? '<pre class=\"bad\">' + esc(r.result.error) + '</pre>' : '') + '<b>Lệnh gửi ra (' + r.result.outbound.length + ')</b><pre>' + esc(r.result.outbound.map(function (o) { return '[' + o.op + '] → ' + o.chatId + '\\n' + o.text + (o.url ? '\\n' + o.url : '') + (o.file ? '\\nfile: ' + o.file : ''); }).join('\\n──────\\n') || '(không có)') + '</pre><b>log()</b><pre>' + esc(r.result.logs.join('\\n') || '(không có)') + '</pre></div>' : '');\n}\nfunction viewKv() { return '<div class=\"card\"><div class=\"row\" style=\"margin:0 0 8px\"><select id=\"k_scr\" style=\"width:auto\">' + S.scripts.map(function (s) { return '<option value=\"' + esc(s.id) + '\"' + (s.id === SEL ? ' selected' : '') + '>' + esc(s.title) + '</option>'; }).join('') + '</select><button class=\"g\" data-act=\"kvReload\">Tải lại</button></div><div id=\"kvBox\" class=\"mut\">Đang tải...</div></div>'; }\nasync function loadKv() {\n  var sid = $('k_scr') && $('k_scr').value; if (!sid) { $('kvBox').textContent = 'Chưa có script.'; return; }\n  var j = await api('GET', '/api/kv/' + encodeURIComponent(CUR) + '/' + encodeURIComponent(sid));\n  $('kvBox').innerHTML = '<table><thead><tr><th>Khóa</th><th>Giá trị</th><th>Cập nhật</th><th></th></tr></thead><tbody>' + ((j.entries || []).map(function (e) { return '<tr><td><code>' + esc(e.k) + '</code></td><td><code>' + esc(JSON.stringify(e.v).slice(0, 300)) + '</code></td><td class=\"mut\">' + ft(e.updated_at) + '</td><td><button class=\"bad\" data-act=\"kvDel\" data-id=\"' + esc(e.k) + '\">Xóa</button></td></tr>'; }).join('') || '<tr><td colspan=\"4\" class=\"mut\">Trống.</td></tr>') + '</tbody></table>';\n}\nfunction logRows(logs) { return (logs || []).map(function (l) { var d = l.detail; try { d = JSON.stringify(JSON.parse(l.detail)); } catch (e) {} return '<tr><td class=\"mut\" style=\"white-space:nowrap\">' + ft(l.created_at) + '</td><td class=\"' + (l.status === 'ok' ? 'ok' : l.status === 'skipped' ? 'warn' : 'bad') + '\">' + esc(l.status) + '</td><td>' + esc(l.script_title || '') + '</td><td class=\"mut\">' + l.duration_ms + 'ms</td><td style=\"word-break:break-word\">' + esc(String(d).slice(0, 500)) + '</td></tr>'; }).join('') || '<tr><td colspan=\"5\" class=\"mut\">Chưa có nhật ký.</td></tr>'; }\nfunction viewLog() { return '<div class=\"card\"><div class=\"row\" style=\"margin:0 0 8px\"><button class=\"g\" data-act=\"logReload\">Tải lại</button><label style=\"margin:0\"><input type=\"checkbox\" id=\"autoLog\" checked style=\"width:auto\"> Tự làm mới 5s</label></div><table><thead><tr><th>Giờ</th><th>Trạng thái</th><th>Script</th><th>Thời gian</th><th>Chi tiết</th></tr></thead><tbody id=\"logBody\">' + logRows(S.logs) + '</tbody></table></div>'; }\nasync function refreshLogs() { var j = await api('GET', '/api/logs/' + encodeURIComponent(CUR)); if ($('logBody')) $('logBody').innerHTML = logRows(j.logs); }\nasync function run(fn) { try { await fn(); } catch (e) { toast(String(e.message || e), true); } }\ndocument.addEventListener('click', function (ev) {\n  var t = ev.target.closest('[data-act]'); if (!t) return; var act = t.getAttribute('data-act'), id = t.getAttribute('data-id');\n  run(async function () {\n    if (act === 'tab') { TAB = id; render(); return; }\n    if (act === 'logout') return logout();\n    if (act === 'newBot') { NEWBOT = true; TAB = 'cfg'; render(); return; }\n    if (act === 'cancelNew') { NEWBOT = false; render(); return; }\n    if (act === 'saveBot') {\n      var body = { id: $('f_id').value.trim(), name: $('f_name').value, bot_token: $('f_token').value, secret_token: $('f_secret').value, enabled: $('f_en').checked, env_json: $('f_env').value };\n      var j = await api('POST', '/api/bots', body); if (!j.ok) throw new Error(j.error); NEWBOT = false; toast('Đã lưu bot \"' + j.bot.id + '\"'); await load(j.bot.id); return;\n    }\n    if (act === 'delBot') { if (!confirm('Xóa bot \"' + CUR + '\" cùng toàn bộ script, KV, log?')) return; var d = await api('DELETE', '/api/bots/' + encodeURIComponent(CUR)); if (!d.ok) throw new Error(d.error); toast('Đã xóa bot'); await load(''); return; }\n    if (act === 'sync') { var r = await api('POST', '/api/bots/' + encodeURIComponent(CUR) + '/zalo-sync'); if (!r.ok) throw new Error('[' + (r.step || '') + '] ' + r.error); toast('✅ Zalo Sync OK\\nBot: ' + (r.me && (r.me.account_name || r.me.id) || '?') + '\\nWebhook: ' + r.webhook_url); await load(CUR); return; }\n    if (act === 'pick') { SEL = id; render(); return; }\n    if (act === 'newScr') { var nj = await api('POST', '/api/scripts', { bot_id: CUR, title: 'Script mới', description: '', code: \"// Script mới\\nawait reply('Xin chào ' + event.senderName + '!');\\n\" }); if (!nj.ok) throw new Error(nj.error); SEL = nj.script.id; await load(CUR); return; }\n    if (act === 'saveScr') { var sj = await api('POST', '/api/scripts', { id: SEL, bot_id: CUR, title: $('s_title').value, description: $('s_desc').value, code: $('s_code').value }); if (!sj.ok) throw new Error(sj.error); toast('Đã lưu — v' + sj.script.version); await load(CUR); return; }\n    if (act === 'activate') { var aj = await api('POST', '/api/bots/' + encodeURIComponent(CUR) + '/activate', { scriptId: SEL }); if (!aj.ok) throw new Error(aj.error); toast('Đã kích hoạt script'); await load(CUR); return; }\n    if (act === 'delScr') { if (!confirm('Xóa script này và dữ liệu KV của nó?')) return; var dj = await api('DELETE', '/api/scripts/' + encodeURIComponent(SEL)); if (!dj.ok) throw new Error(dj.error); SEL = ''; await load(CUR); return; }\n    if (act === 'testThis') { TAB = 'test'; render(); return; }\n    if (act === 'runTest') {\n      var dry = $('t_dry').checked; if (!dry && !confirm('Chạy THẬT: sẽ gửi tin ra Zalo và ghi KV. Tiếp tục?')) return;\n      var tj = await api('POST', '/api/bots/' + encodeURIComponent(CUR) + '/test', { scriptId: $('t_scr').value, text: $('t_text').value, chatType: $('t_ct').value, senderId: $('t_sid').value, dryRun: dry }); if (!tj.ok) throw new Error(tj.error); TESTRES = tj; render(); return;\n    }\n    if (act === 'kvReload') return loadKv();\n    if (act === 'kvDel') { await api('DELETE', '/api/kv/' + encodeURIComponent(CUR) + '/' + encodeURIComponent($('k_scr').value) + '/' + encodeURIComponent(id)); return loadKv(); }\n    if (act === 'logReload') return refreshLogs();\n    if (act === 'backup') {\n      var br = await fetch('/api/backup', { headers: { 'x-admin-key': KEY } }); if (!br.ok) throw new Error('Backup lỗi'); var blob = await br.blob(); var a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'zalo-bot-runner-backup.json'; a.click(); URL.revokeObjectURL(a.href); return;\n    }\n    if (act === 'restorePick') { $('restoreFile').click(); return; }\n  });\n});\n$('botSel').addEventListener('change', function () { SEL = ''; NEWBOT = false; run(function () { return load($('botSel').value); }); });\n$('restoreFile').addEventListener('change', function () {\n  var f = this.files[0]; this.value = ''; if (!f) return;\n  run(async function () { if (!confirm('Khôi phục từ \"' + f.name + '\"? Bot/script trùng ID sẽ bị GHI ĐÈ.')) return; var p = JSON.parse(await f.text()); var j = await api('POST', '/api/restore', p); if (!j.ok) throw new Error(j.error); toast('Đã khôi phục: ' + j.bots + ' bot, ' + j.scripts + ' script, ' + j.kv + ' khóa KV'); await load(CUR); });\n});\n$('gateForm').addEventListener('submit', function (e) {\n  e.preventDefault(); KEY = $('gateKey').value.trim(); $('gateErr').textContent = '';\n  load('').then(function () { localStorage.setItem('zbr_key', KEY); }).catch(function (er) { $('gateErr').textContent = String(er.message || er); KEY = ''; });\n});\nif (KEY) load('').catch(function () { logout(true); });\n</script>\n</body>\n</html>\n";

// ═══════════════════════════ ỨNG DỤNG EXPRESS ═══════════════════════════
const SECRET_RE = /^[A-Za-z0-9_-]{8,256}$/;
const SENSITIVE_KEY = /key|token|secret|pass|pwd/i;
const slugify = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30);
function maskEnvJson(s) { const o = parseEnv(s), r = {}; for (const [k, v] of Object.entries(o)) r[k] = (typeof v === 'string' && v && SENSITIVE_KEY.test(k)) ? MASK : v; return JSON.stringify(r, null, 2); }
/** Gộp env_json người dùng gửi lên với bản cũ: giá trị "********" = giữ nguyên. Ném lỗi nếu JSON sai. */
function mergeEnvJson(incoming, oldStr) {
  let inc; try { inc = JSON.parse(incoming || '{}'); } catch (e) { throw new Error('env_json không phải JSON hợp lệ: ' + e.message); }
  if (!inc || typeof inc !== 'object' || Array.isArray(inc)) throw new Error('env_json phải là một object JSON');
  const old = parseEnv(oldStr), out = {}; if (Object.keys(inc).length > 60) throw new Error('env_json tối đa 60 khóa');
  for (const [k, v] of Object.entries(inc)) { if (!/^[A-Za-z0-9_]{1,64}$/.test(k)) throw new Error('Tên biến không hợp lệ: ' + k); out[k] = v === MASK ? (old[k] !== undefined ? old[k] : '') : v; }
  return JSON.stringify(out);
}

async function main() {
  const express = require('express');
  const cfg = loadConfig(), notes = [], START = Date.now();
  const storage = process.env.DATABASE_URL ? new PgStorage(process.env.DATABASE_URL) : new JsonStorage(path.join(pickDataDir(notes), 'bot_manager.json'));
  await storage.init(); notes.forEach(n => console.warn('⚠️', n));

  async function seedScripts(botId, activate) {
    let activeId = null;
    for (const s of SEED_SCRIPTS) { const row = await storage.saveScript({ id: `scr_${botId}_${s.key}`.slice(0, 60), bot_id: botId, title: s.title, description: s.description, code: codeOf(s.fn) }); if (s.key === 'media_ai_bot') activeId = row.id; }
    return activate ? activeId : null;
  }
  async function seedDefaults() {
    let bot = await storage.getBot('default');
    if (!bot) {
      bot = { id: 'default', name: 'Zalo Bot (mặc định)', bot_token: cfg.defaultToken, secret_token: SECRET_RE.test(cfg.defaultSecret) ? cfg.defaultSecret : randHex(16), active_script_id: null, enabled: true, env_json: '{}' };
      if (cfg.defaultSecret && !SECRET_RE.test(cfg.defaultSecret)) console.warn('⚠️ DEFAULT_SECRET_TOKEN phải 8–256 ký tự gồm chữ/số/_/- → dùng secret ngẫu nhiên');
      await storage.saveBot(bot); bot.active_script_id = await seedScripts('default', true); await storage.saveBot(bot); console.log('🌱 Đã tạo bot "default" cùng 3 script mẫu');
    } else {
      let dirty = false;
      if (!bot.bot_token && cfg.defaultToken) { bot.bot_token = cfg.defaultToken; dirty = true; }
      if (process.env.ENV_SYNC === '1') { if (cfg.defaultToken && bot.bot_token !== cfg.defaultToken) { bot.bot_token = cfg.defaultToken; dirty = true; } if (SECRET_RE.test(cfg.defaultSecret) && bot.secret_token !== cfg.defaultSecret) { bot.secret_token = cfg.defaultSecret; dirty = true; } }
      if (!(await storage.listScripts('default')).length) { bot.active_script_id = await seedScripts('default', true); dirty = true; }
      if (dirty) await storage.saveBot(bot);
    }
  }
  await seedDefaults();

  const publicBase = req => cfg.publicUrl || (req ? `${req.protocol}://${req.get('host')}` : '');
  const webhookUrlFor = (req, b) => publicBase(req) + '/webhook/' + b.id;
  const pubBot = (req, b) => ({ id: b.id, name: b.name, bot_token: maskToken(b.bot_token), has_token: !!b.bot_token, secret_token: maskToken(b.secret_token), active_script_id: b.active_script_id, enabled: b.enabled, env_json: maskEnvJson(b.env_json), updated_at: b.updated_at, webhook_url: webhookUrlFor(req, b) });
  const pubScript = (s, bot) => ({ id: s.id, bot_id: s.bot_id, title: s.title, description: s.description, version: s.version, updated_at: s.updated_at, code: s.code, active: !!bot && bot.active_script_id === s.id });

  // ── hàng đợi xử lý + chống trùng ──
  const queue = []; let active = 0;
  function pump() { while (active < LIM.running && queue.length) { const fn = queue.shift(); active++; fn().catch(e => console.error('[job]', e && e.message)).finally(() => { active--; pump(); }); } }
  const enqueue = fn => { if (queue.length >= 200) return false; queue.push(fn); pump(); return true; };
  const seen = new Map();
  function isDup(key) { const now = Date.now(); for (const [k, t] of seen) { if (now - t > 600000 || seen.size > 500) seen.delete(k); else break; } if (seen.has(key)) return true; seen.set(key, now); return false; }
  const throttleMap = new Map(); const throttle = (k, ms) => { const n = Date.now(); if ((throttleMap.get(k) || 0) > n - ms) return false; throttleMap.set(k, n); if (throttleMap.size > 2000) throttleMap.clear(); return true; };
  const logSafe = l => storage.addLog(l).catch(e => console.error('[log]', e.message));

  async function runAndLog(bot, script, ev, dryRun, tag) {
    const res = await execute({ bot, script, event: ev, dryRun, storage, cfg });
    const status = res.ok ? 'ok' : (res.timedOut ? 'timeout' : 'error');
    await logSafe({ bot_id: bot.id, script_id: script.id, script_title: script.title, status, duration_ms: res.ms, detail: JSON.stringify({ tag: tag || undefined, event: ev.eventName, text: String(ev.text || '').slice(0, 160), sender: ev.senderId, outbound: res.outbound.length, error: res.error || undefined, logs: res.logs.slice(0, 10) }) });
    return res;
  }
  async function ownerCommand(bot, ev) {
    const [cmd, ...rest] = ev.text.trim().split(/\s+/), arg = rest.join(' ').trim(), scripts = await storage.listScripts(bot.id); let text;
    if (cmd.toLowerCase() === '/scripts') text = '📜 SCRIPTS của bot "' + bot.id + '":\n' + (scripts.map((s, i) => `${i + 1}. ${s.title} (id: ${s.id}) v${s.version}${s.id === bot.active_script_id ? ' ✅ ĐANG BẬT' : ''}`).join('\n') || '(chưa có)') + '\n\nĐổi: /switch <id|số thứ tự>';
    else { const s = scripts.find(x => x.id === arg || x.title === arg) || (/^\d+$/.test(arg) ? scripts[Number(arg) - 1] : null); if (!s) text = '❌ Không tìm thấy script. Gõ /scripts để xem danh sách.'; else { bot.active_script_id = s.id; await storage.saveBot(bot); text = '✅ Đã chuyển sang script: ' + s.title; await logSafe({ bot_id: bot.id, script_id: s.id, script_title: s.title, status: 'ok', duration_ms: 0, detail: JSON.stringify({ tag: 'owner /switch', sender: ev.senderId }) }); } }
    await zaloOp(bot.bot_token, 'sendMessage', { chatId: ev.chatId, text });
  }
  async function processUpdate(bot, body) {
    const ev = normalizeZaloUpdate(body); if (!ev) return;
    if (ev.messageId && isDup(bot.id + ':' + ev.messageId)) return;
    if (!bot.enabled) { if (throttle('off:' + bot.id, 60000)) logSafe({ bot_id: bot.id, status: 'skipped', detail: 'Bot đang TẮT — bỏ qua sự kiện' }); return; }
    if (cfg.ownerUid && ev.senderId === cfg.ownerUid && /^\/(scripts|switch)(\s|$)/i.test(ev.text.trim())) return ownerCommand(bot, ev);
    const script = bot.active_script_id ? await storage.getScript(bot.active_script_id) : null;
    if (!script) { if (throttle('noscript:' + bot.id, 60000)) logSafe({ bot_id: bot.id, status: 'skipped', detail: 'Chưa có script active' }); return; }
    if (!enqueue(() => runAndLog(bot, script, ev, false))) logSafe({ bot_id: bot.id, script_id: script.id, script_title: script.title, status: 'skipped', detail: 'Hàng đợi đầy — bỏ sự kiện' });
  }
  async function zaloSync(bot, base) {
    if (!bot.bot_token) return { ok: false, step: 'token', error: 'Bot chưa có Bot Token.' };
    if (!SECRET_RE.test(bot.secret_token || '')) return { ok: false, step: 'secret', error: 'Secret token phải 8–256 ký tự gồm chữ/số/_/-.' };
    if (!/^https:\/\//.test(base) && process.env.ALLOW_HTTP_WEBHOOK !== '1') return { ok: false, step: 'url', error: 'Cần địa chỉ HTTPS công khai (đặt PUBLIC_URL hoặc mở panel qua HTTPS). Hiện tại: ' + (base || '(trống)') };
    const me = await zaloCall(bot.bot_token, 'getMe', {}); if (!me.ok) return { ok: false, step: 'getMe', error: me.error };
    const url = base + '/webhook/' + bot.id, sw = await zaloOp(bot.bot_token, 'setWebhook', { url, secret: bot.secret_token });
    const env = parseEnv(bot.env_json); env.PUBLIC_URL = base; bot.env_json = JSON.stringify(env); await storage.saveBot(bot);
    return { ok: sw.ok, step: 'setWebhook', me: me.result, webhook_url: url, result: sw.result, error: sw.error };
  }

  // ── Express ──
  const app = express(); app.set('trust proxy', 1); app.disable('x-powered-by');
  app.use(express.json({ limit: '8mb' })); app.use(express.urlencoded({ extended: false, limit: '1mb' }));
  app.use((req, res, next) => { res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Referrer-Policy', 'no-referrer'); if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store'); next(); });

  app.get('/health', (req, res) => res.json({ ok: true, version: VERSION, storage: storage.kind, uptime_s: Math.floor((Date.now() - START) / 1000) }));

  // ── DATA PLANE: webhook (Zalo gọi với header X-Bot-Api-Secret-Token) ──
  app.post(['/webhook', '/webhook/:botId'], async (req, res) => {
    let bot; try { bot = await storage.getBot(String(req.params.botId || 'default').toLowerCase()); } catch (e) { return res.status(500).json({ ok: false, message: 'DB error' }); }
    if (!bot) return res.status(404).json({ ok: false, message: 'Bot not found' });
    const got = req.get('x-bot-api-secret-token') || '';
    if (!bot.secret_token || !got || !safeEq(got, bot.secret_token)) return res.status(403).json({ ok: false, message: 'Forbidden' });
    res.status(200).json({ ok: true, message: 'Success' });                                       // 200 ngay để Zalo không retry, xử lý nền
    setImmediate(() => processUpdate(bot, req.body).catch(e => console.error('[webhook]', e && e.message)));
  });

  // ── TTS proxy: GET /tts/google.aac?q=&tl=&sig= ──
  const ttsHits = new Map();
  app.get('/tts/google.aac', async (req, res) => {
    const q = String(req.query.q || '').trim().slice(0, 600), tl = /^[a-z]{2}(-[A-Za-z]{2,4})?$/.test(String(req.query.tl || '')) ? String(req.query.tl) : 'vi', sig = String(req.query.sig || '');
    if (!q) return res.status(400).json({ ok: false, error: 'Thiếu q' });
    const signed = !!sig && safeEq(sig, ttsSig(q, tl)); if (sig && !signed) return res.status(403).json({ ok: false, error: 'Chữ ký không hợp lệ' });
    const now = Date.now(), k = req.ip + (signed ? ':s' : ':u'); let h = ttsHits.get(k); if (!h || now > h.reset) h = { n: 0, reset: now + 60000 }; ttsHits.set(k, h);
    if (++h.n > (signed ? 40 : 6)) return res.status(429).json({ ok: false, error: 'Quá nhiều yêu cầu' }); if (ttsHits.size > 5000) ttsHits.clear();
    try { const a = await ttsAudio(q, tl); res.set({ 'Content-Type': a.transcoded ? 'audio/aac' : 'audio/mpeg', 'Content-Length': a.buf.length, 'Cache-Control': 'public, max-age=3600', 'X-Transcoded': a.transcoded ? '1' : '0' }); res.send(a.buf); }
    catch (e) { res.status(502).json({ ok: false, error: 'TTS lỗi: ' + String(e.message).slice(0, 160) }); }
  });

  // ── giao diện ──
  let indexHtml = null;
  app.get('/', (req, res) => {
    if (!indexHtml) { try { indexHtml = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8'); } catch (e) { indexHtml = EMBEDDED_INDEX; } }
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    res.setHeader('Cache-Control', 'no-store'); res.type('html').send(indexHtml);
  });
  app.get('/favicon.ico', (req, res) => res.status(204).end());

  // ── CONTROL PLANE: /api/* cần header x-admin-key ──
  const fails = new Map();
  app.use('/api', (req, res, next) => {
    const now = Date.now(); let f = fails.get(req.ip); if (!f || now > f.reset) f = { n: 0, reset: now + 600000 }; fails.set(req.ip, f); if (fails.size > 2000) fails.clear();
    if (f.n >= 20) return res.status(429).json({ ok: false, error: 'Thử sai quá nhiều, chờ 10 phút.' });
    const key = req.get('x-admin-key') || ''; if (!key || !safeEq(key, cfg.adminPass)) { f.n++; return res.status(401).json({ ok: false, error: 'Sai khóa admin (header x-admin-key).' }); }
    next();
  });
  const wrap = fn => async (req, res) => { try { const r = await fn(req, res); if (r !== undefined && !res.headersSent) res.json(r); } catch (e) { res.status(e.status || 500).json({ ok: false, error: String((e && e.message) || e).slice(0, 400) }); } };
  const bad = (msg, status) => { const e = new Error(msg); e.status = status || 400; return e; };
  const needBot = async id => { const b = await storage.getBot(String(id || '').toLowerCase()); if (!b) throw bad('Không tìm thấy bot', 404); return b; };

  app.get('/api/overview', wrap(async req => {
    const bots = await storage.listBots(), sel = bots.find(b => b.id === String(req.query.botId || '').toLowerCase()) || bots[0] || null;
    const scripts = sel ? await storage.listScripts(sel.id) : [], logs = sel ? await storage.getLogs(sel.id, 200) : [];
    return { ok: true, version: VERSION, storage: storage.kind, publicUrl: publicBase(req), ownerUid: cfg.ownerUid, ttsFfmpeg: FFMPEG, adminPassIsDefault: cfg.adminPassIsDefault, encrypted: !!ENC_KEY, notes, bots: bots.map(b => pubBot(req, b)), selectedBotId: sel ? sel.id : null, scripts: scripts.map(s => pubScript(s, sel)), logs };
  }));
  app.post('/api/bots', wrap(async req => {
    const b = req.body || {}; let id = String(b.id || '').trim().toLowerCase(), cur = id ? await storage.getBot(id) : null; const isNew = !cur;
    if (isNew) { if (!id) id = (slugify(b.name) || 'bot') + '-' + randHex(2); if (!ID_RE.test(id)) throw bad('ID bot phải 2–40 ký tự a-z, 0-9, _ hoặc -'); if (await storage.getBot(id)) throw bad('ID bot đã tồn tại'); }
    const next = cur ? { ...cur } : { id, name: '', bot_token: '', secret_token: '', active_script_id: null, enabled: true, env_json: '{}' };
    if (b.name !== undefined) next.name = String(b.name).trim().slice(0, 80);
    if (b.bot_token !== undefined && !isMasked(b.bot_token) && String(b.bot_token).trim()) { const t = String(b.bot_token).trim(); if (t.length < 10 || t.length > 300 || /\s/.test(t)) throw bad('Bot Token không hợp lệ'); next.bot_token = t; }
    if (b.secret_token !== undefined && !isMasked(b.secret_token) && String(b.secret_token).trim()) { const t = String(b.secret_token).trim(); if (!SECRET_RE.test(t)) throw bad('Secret token phải 8–256 ký tự gồm chữ/số/_/-'); next.secret_token = t; }
    if (!next.secret_token) next.secret_token = randHex(16);
    if (b.enabled !== undefined) next.enabled = b.enabled === true || b.enabled === 'true' || b.enabled === 'on';
    if (b.env_json !== undefined) next.env_json = mergeEnvJson(b.env_json, cur ? cur.env_json : '{}');
    await storage.saveBot(next);
    if (isNew) { next.active_script_id = await seedScripts(id, true); await storage.saveBot(next); }
    return { ok: true, bot: pubBot(req, await storage.getBot(id)) };
  }));
  app.delete('/api/bots/:botId', wrap(async req => { const b = await needBot(req.params.botId); if (b.id === 'default') throw bad('Không thể xóa bot "default"'); await storage.deleteBot(b.id); return { ok: true }; }));
  app.post('/api/bots/:botId/zalo-sync', wrap(async req => { const b = await needBot(req.params.botId); const r = await zaloSync(b, publicBase(req)); if (!r.ok) { const e = bad(r.error || 'Đồng bộ thất bại', 400); e.step = r.step; throw e; } return r; }));
  app.post('/api/bots/:botId/activate', wrap(async req => { const b = await needBot(req.params.botId), s = await storage.getScript(String((req.body || {}).scriptId || '')); if (!s || s.bot_id !== b.id) throw bad('Script không thuộc bot này', 404); b.active_script_id = s.id; await storage.saveBot(b); return { ok: true, active_script_id: s.id }; }));
  app.post('/api/bots/:botId/test', wrap(async req => {
    const b = await needBot(req.params.botId), body = req.body || {}, s = await storage.getScript(String(body.scriptId || b.active_script_id || ''));
    if (!s || s.bot_id !== b.id) throw bad('Chưa chọn script hợp lệ', 404);
    const dry = body.dryRun !== false, groups = String(body.chatType || 'PRIVATE').toUpperCase() === 'GROUP', sender = String(body.senderId || 'test-user').slice(0, 100), text = String(body.text || '').slice(0, 4000), media = (body.media && typeof body.media === 'object') ? body.media : {};
    const ev = { eventName: String(body.eventName || 'message.text.received').slice(0, 80), messageType: 'CHAT_TEXT', text, chatId: groups ? 'test-group' : sender, chatType: groups ? 'GROUP' : 'PRIVATE', senderId: sender, senderName: String(body.senderName || 'Tester').slice(0, 80), messageId: 'test-' + Date.now(), media, photoUrl: media.photo_url || null, sticker: media.sticker || null, raw: null };
    return { ok: true, dryRun: dry, result: await runAndLog(b, s, ev, dry, dry ? 'TEST dry-run' : 'TEST LIVE') };
  }));
  app.post('/api/scripts', wrap(async req => {
    const b = req.body || {}, bot = await needBot(b.bot_id), code = String(b.code == null ? '' : b.code).replace(/\r\n/g, '\n');
    if (code.length > 300000) throw bad('Code quá lớn (tối đa 300KB)'); const err = checkSyntax(code); if (err) throw bad('Lỗi cú pháp — chưa lưu. ' + err);
    let id = String(b.id || '').trim(); if (id) { const old = await storage.getScript(id); if (old && old.bot_id !== bot.id) throw bad('ID script thuộc bot khác'); if (!/^[A-Za-z0-9_-]{3,60}$/.test(id)) throw bad('ID script không hợp lệ'); } else id = 'scr_' + randHex(5);
    const row = await storage.saveScript({ id, bot_id: bot.id, title: String(b.title || 'Script mới').slice(0, 80), description: String(b.description || '').slice(0, 300), code });
    if (!bot.active_script_id) { bot.active_script_id = id; await storage.saveBot(bot); }
    return { ok: true, script: pubScript(row, await storage.getBot(bot.id)) };
  }));
  app.delete('/api/scripts/:scriptId', wrap(async req => { const s = await storage.getScript(req.params.scriptId); if (!s) throw bad('Không tìm thấy script', 404); const bot = await storage.getBot(s.bot_id); await storage.deleteScript(s.id); if (bot && bot.active_script_id === s.id) { bot.active_script_id = null; await storage.saveBot(bot); } return { ok: true }; }));
  app.get('/api/kv/:botId/:scriptId', wrap(async req => { const b = await needBot(req.params.botId); return { ok: true, entries: await storage.kvAll(b.id, req.params.scriptId) }; }));
  app.delete('/api/kv/:botId/:scriptId/:key', wrap(async req => { const b = await needBot(req.params.botId); return { ok: await storage.kvDel(b.id, req.params.scriptId, decodeURIComponent(req.params.key)) }; }));
  app.get('/api/logs/:botId', wrap(async req => { const b = await needBot(req.params.botId); return { ok: true, logs: await storage.getLogs(b.id, 200) }; }));
  app.get('/api/backup', wrap(async (req, res) => {
    const d = await storage.exportAll(); res.setHeader('Content-Disposition', `attachment; filename="zalo-bot-runner-backup-${new Date().toISOString().slice(0, 10)}.json"`);
    res.json({ format: 'zalo-bot-runner-backup', version: VERSION, exported_at: new Date().toISOString(), ...d });
  }));
  app.post('/api/restore', wrap(async req => {
    const p = req.body || {}; if (!Array.isArray(p.bots) || !Array.isArray(p.scripts) || !Array.isArray(p.kv)) throw bad('File sao lưu không hợp lệ (cần bots, scripts, kv)');
    if (p.bots.length > 200 || p.scripts.length > 2000 || p.kv.length > 100000) throw bad('File sao lưu quá lớn');
    const botIds = new Set(); for (const b of p.bots) { if (!b || !ID_RE.test(String(b.id || ''))) throw bad('ID bot không hợp lệ: ' + (b && b.id)); if (b.env_json !== undefined && typeof b.env_json !== 'string') b.env_json = JSON.stringify(b.env_json || {}); botIds.add(b.id); }
    for (const s of p.scripts) { if (!s || !/^[A-Za-z0-9_-]{3,60}$/.test(String(s.id || '')) || !botIds.has(s.bot_id)) throw bad('Script không hợp lệ: ' + (s && s.id)); if (checkSyntax(String(s.code || ''))) throw bad('Script có lỗi cú pháp: ' + s.id); }
    for (const e of p.kv) if (!e || !botIds.has(e.bot_id) || typeof e.script_id !== 'string' || typeof e.k !== 'string') throw bad('Dữ liệu kv không hợp lệ');
    await storage.importAll(p); return { ok: true, bots: p.bots.length, scripts: p.scripts.length, kv: p.kv.length };
  }));
  app.use('/api', (req, res) => res.status(404).json({ ok: false, error: 'Không có endpoint này' }));
  app.use((err, req, res, next) => {
    if (err && err.type === 'entity.parse.failed') return res.status(400).json({ ok: false, message: 'Bad JSON' });
    if (err && err.type === 'entity.too.large') return res.status(413).json({ ok: false, message: 'Too large' });
    console.error('[error]', err && err.stack || err); if (!res.headersSent) res.status(500).json({ ok: false, message: 'Internal error' });
  });

  const server = app.listen(cfg.port, () => {
    console.log(`🚀 Zalo Bot VM Runner v${VERSION} — cổng ${cfg.port} — lưu trữ: ${storage.kind}${ENC_KEY ? ' (mã hóa token)' : ''}`);
    if (cfg.adminPassIsDefault) console.log('⚠️ ADMIN_PASS chưa đặt → dùng khóa mặc định NMT-BOT-ZALO-11. Nên đặt ADMIN_PASS riêng trên Render.');
    const base = cfg.publicUrl;
    if (process.env.AUTO_WEBHOOK !== 'off' && base) setTimeout(async () => {
      try { const b = await storage.getBot('default'); if (b && b.bot_token) { const r = await zaloSync(b, base); console.log(r.ok ? `🔗 Đã tự đặt webhook: ${r.webhook_url}` : `⚠️ Tự đặt webhook thất bại (${r.step}): ${r.error}`); } }
      catch (e) { console.log('⚠️ Tự đặt webhook lỗi:', String(e.message).slice(0, 200)); }
    }, 2500);
    else if (!base) console.log('ℹ️ Chưa có PUBLIC_URL/RENDER_EXTERNAL_URL → vào panel bấm "Zalo Sync" để đặt webhook.');
  });
  const bye = async () => { server.close(); try { await storage.close(); } catch (e) {} process.exit(0); };
  process.on('SIGTERM', bye); process.on('SIGINT', bye);
  process.on('unhandledRejection', e => console.error('[unhandledRejection]', e && e.message || e));
}

if (!isMainThread) workerMain();
else main().catch(e => { console.error('❌ Không khởi động được:', e && e.message || e); process.exit(1); });
