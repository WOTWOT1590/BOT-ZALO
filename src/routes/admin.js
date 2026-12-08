const express = require('express');
const { query } = require('../db/pool');
const { requireAuth } = require('../middleware/auth');
const { encryptToken, decryptToken, maskToken } = require('../utils/crypto');
const { normalizeEvent, registerPlatformWebhook } = require('../services/platforms');
const { runBotInSandbox } = require('../services/sandbox');
const { recordLog } = require('../services/logger');
const config = require('../config/env');

const router = express.Router();
router.use(requireAuth);

const PLATFORMS = [
  { id: 'zalo', label: 'Zalo Bot API' },
  { id: 'zalo_oa', label: 'Zalo OA v3' },
  { id: 'telegram', label: 'Telegram Bot API' },
  { id: 'webhook', label: 'Generic Webhook' },
];

function sanitizeSlug(raw) {
  return String(raw || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9-_]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
}

function getBaseUrl(req) {
  if (config.baseUrl) return config.baseUrl.replace(/\/+$/, '');
  const proto = req.get('x-forwarded-proto') || req.protocol || 'http';
  return `${proto}://${req.get('host')}`;
}

/**
 * Dashboard
 */
router.get('/', async (req, res, next) => {
  try {
    const [botsRes, statsRes, logsRes] = await Promise.all([
      query(
        `SELECT b.*,
          (SELECT COUNT(*)::int FROM bot_logs l WHERE l.bot_id = b.id AND l.event_type = 'webhook') AS total_hits,
          (SELECT COUNT(*)::int FROM bot_logs l WHERE l.bot_id = b.id AND l.status = 'error') AS error_hits
         FROM bots b
         ORDER BY b.created_at DESC`
      ),
      query(
        `SELECT
           (SELECT COUNT(*)::int FROM bots) AS total_bots,
           (SELECT COUNT(*)::int FROM bots WHERE is_active = TRUE) AS active_bots,
           (SELECT COUNT(*)::int FROM bot_logs WHERE created_at > NOW() - INTERVAL '24 hours') AS logs_24h,
           (SELECT COUNT(*)::int FROM bot_logs WHERE status = 'error' AND created_at > NOW() - INTERVAL '24 hours') AS errors_24h`
      ),
      query(
        `SELECT id, bot_id, bot_slug, event_type, status, duration_ms, error_message, created_at
         FROM bot_logs
         ORDER BY created_at DESC
         LIMIT 12`
      ),
    ]);

    const baseUrl = getBaseUrl(req);
    const bots = botsRes.rows.map((b) => {
      let masked = '(chưa cấu hình)';
      try {
        masked = b.token_encrypted ? maskToken(decryptToken(b.token_encrypted)) : '(chưa cấu hình)';
      } catch {
        masked = '(lỗi giải mã)';
      }
      return { ...b, maskedToken: masked };
    });

    res.render('dashboard', {
      title: 'Dashboard',
      bots,
      stats: statsRes.rows[0],
      recentLogs: logsRes.rows,
      baseUrl,
      platforms: PLATFORMS,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * New Bot Form
 */
router.get('/bots/new', (req, res) => {
  res.render('bot-form', {
    title: 'Tạo Bot Mới',
    platforms: PLATFORMS,
    error: null,
    form: {
      name: '',
      slug: '',
      platform: 'zalo',
      description: '',
      timeout_ms: config.vmDefaultTimeoutMs,
      is_active: true,
      code: `// Xử lý sự kiện tin nhắn trong VM Sandbox\nconst text = (event.text || '').trim();\n\nif (text === '/start' || text === '/help') {\n  return reply('Xin chào! Bot đã sẵn sàng.');\n}\n\nreturn reply('Bạn vừa gửi: ' + text);`,
    },
  });
});

/**
 * Create Bot
 */
router.post('/bots', async (req, res, next) => {
  try {
    const {
      name = '',
      slug = '',
      platform = 'zalo',
      token = '',
      secret_token = '',
      description = '',
      timeout_ms = config.vmDefaultTimeoutMs,
      code = '',
      is_active,
    } = req.body || {};

    const cleanSlug = sanitizeSlug(slug || name);
    const validPlatform = PLATFORMS.some((p) => p.id === platform) ? platform : 'zalo';
    const boundedTimeout = Math.min(
      Math.max(parseInt(timeout_ms, 10) || config.vmDefaultTimeoutMs, 200),
      config.vmMaxTimeoutMs
    );

    if (!name.trim() || !cleanSlug) {
      return res.status(400).render('bot-form', {
        title: 'Tạo Bot Mới',
        platforms: PLATFORMS,
        error: 'Tên bot và slug endpoint không được để trống.',
        form: req.body,
      });
    }

    const tokenEncrypted = token.trim() ? encryptToken(token.trim()) : '';

    const { rows } = await query(
      `INSERT INTO bots (name, slug, platform, token_encrypted, secret_token, is_active, code, description, timeout_ms)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING id, slug`,
      [
        name.trim(),
        cleanSlug,
        validPlatform,
        tokenEncrypted,
        secret_token.trim(),
        is_active === 'on' || is_active === 'true' || is_active === true,
        code,
        description.trim(),
        boundedTimeout,
      ]
    );

    await recordLog({
      botId: rows[0].id,
      botSlug: rows[0].slug,
      eventType: 'code_update',
      status: 'info',
      responsePayload: { action: 'created' },
    });

    return res.redirect(`/bots/${rows[0].id}?saved=1`);
  } catch (err) {
    if (err.code === '23505') {
      return res.status(400).render('bot-form', {
        title: 'Tạo Bot Mới',
        platforms: PLATFORMS,
        error: 'Slug endpoint này đã tồn tại. Vui lòng chọn slug khác.',
        form: req.body,
      });
    }
    return next(err);
  }
});

/**
 * Bot Detail & Live Code Editor
 */
router.get('/bots/:id', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isFinite(id)) return res.status(404).send('Bot not found');

    const [botRes, logsRes] = await Promise.all([
      query('SELECT * FROM bots WHERE id = $1', [id]),
      query(
        `SELECT id, event_type, status, duration_ms, request_payload, response_payload, console_output, error_message, created_at
         FROM bot_logs
         WHERE bot_id = $1
         ORDER BY created_at DESC
         LIMIT 25`,
        [id]
      ),
    ]);

    const bot = botRes.rows[0];
    if (!bot) return res.status(404).send('Bot not found');

    let maskedToken = '(chưa cấu hình)';
    try {
      maskedToken = bot.token_encrypted ? maskToken(decryptToken(bot.token_encrypted)) : '(chưa cấu hình)';
    } catch {
      maskedToken = '(lỗi giải mã)';
    }

    res.render('bot-detail', {
      title: bot.name,
      bot,
      maskedToken,
      logs: logsRes.rows,
      platforms: PLATFORMS,
      webhookUrl: `${getBaseUrl(req)}/webhook/${bot.slug}`,
      saved: req.query.saved === '1',
      webhookMsg: req.query.webhook_msg || null,
      webhookOk: req.query.webhook_ok === '1',
      error: null,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * Update Bot Config & Code
 */
router.post('/bots/:id', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const existingRes = await query('SELECT * FROM bots WHERE id = $1', [id]);
    const existing = existingRes.rows[0];
    if (!existing) return res.status(404).send('Bot not found');

    const {
      name = existing.name,
      slug = existing.slug,
      platform = existing.platform,
      token = '',
      clear_token = '',
      secret_token = existing.secret_token,
      description = existing.description,
      timeout_ms = existing.timeout_ms,
      code = existing.code,
      is_active,
    } = req.body || {};

    const cleanSlug = sanitizeSlug(slug) || existing.slug;
    const validPlatform = PLATFORMS.some((p) => p.id === platform) ? platform : existing.platform;
    const boundedTimeout = Math.min(
      Math.max(parseInt(timeout_ms, 10) || config.vmDefaultTimeoutMs, 200),
      config.vmMaxTimeoutMs
    );

    let tokenEncrypted = existing.token_encrypted;
    if (clear_token === 'on') {
      tokenEncrypted = '';
    } else if (token.trim()) {
      tokenEncrypted = encryptToken(token.trim());
    }

    const activeBool = is_active === 'on' || is_active === 'true' || is_active === true;

    await query(
      `UPDATE bots
       SET name = $1, slug = $2, platform = $3, token_encrypted = $4,
           secret_token = $5, is_active = $6, code = $7, description = $8,
           timeout_ms = $9, updated_at = NOW()
       WHERE id = $10`,
      [
        name.trim() || existing.name,
        cleanSlug,
        validPlatform,
        tokenEncrypted,
        secret_token.trim(),
        activeBool,
        code,
        description.trim(),
        boundedTimeout,
        id,
      ]
    );

    await recordLog({
      botId: id,
      botSlug: cleanSlug,
      eventType: 'code_update',
      status: 'info',
      responsePayload: { action: 'updated', active: activeBool, platform: validPlatform },
    });

    return res.redirect(`/bots/${id}?saved=1`);
  } catch (err) {
    if (err.code === '23505') {
      return res.status(400).send('Slug đã tồn tại ở bot khác.');
    }
    return next(err);
  }
});

/**
 * Instant Toggle Active/Inactive
 */
router.post('/bots/:id/toggle', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const { rows } = await query(
      `UPDATE bots SET is_active = NOT is_active, updated_at = NOW()
       WHERE id = $1
       RETURNING id, slug, is_active`,
      [id]
    );
    if (!rows[0]) return res.status(404).json({ ok: false, error: 'Bot not found' });

    await recordLog({
      botId: rows[0].id,
      botSlug: rows[0].slug,
      eventType: 'toggle',
      status: 'info',
      responsePayload: { is_active: rows[0].is_active },
    });

    if (req.headers.accept && req.headers.accept.includes('application/json')) {
      return res.json({ ok: true, is_active: rows[0].is_active });
    }
    const back = req.get('referer') || '/';
    return res.redirect(back);
  } catch (err) {
    return next(err);
  }
});

/**
 * Register Webhook with Zalo Bot Platform / Telegram
 */
router.post('/bots/:id/set-webhook', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const { rows } = await query('SELECT * FROM bots WHERE id = $1', [id]);
    const bot = rows[0];
    if (!bot) return res.status(404).send('Bot not found');

    const token = bot.token_encrypted ? decryptToken(bot.token_encrypted) : '';
    const webhookUrl = `${getBaseUrl(req)}/webhook/${bot.slug}`;
    const result = await registerPlatformWebhook({
      platform: bot.platform,
      token,
      webhookUrl,
      secretToken: bot.secret_token || '',
    });

    await recordLog({
      botId: bot.id,
      botSlug: bot.slug,
      eventType: 'code_update',
      status: result.ok ? 'success' : 'error',
      responsePayload: result,
      errorMessage: result.ok ? '' : JSON.stringify(result.data),
    });

    const msg = encodeURIComponent(
      result.ok
        ? `Đã đăng ký Webhook thành công tới ${webhookUrl}`
        : `Lỗi setWebhook (${result.status}): ${JSON.stringify(result.data)}`
    );
    return res.redirect(`/bots/${id}?webhook_ok=${result.ok ? '1' : '0'}&webhook_msg=${msg}`);
  } catch (err) {
    const msg = encodeURIComponent(err.message);
    return res.redirect(`/bots/${req.params.id}?webhook_ok=0&webhook_msg=${msg}`);
  }
});

/**
 * Live Test Simulator (Dry Run in VM Sandbox)
 */
router.post('/bots/:id/test', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const { rows } = await query('SELECT * FROM bots WHERE id = $1', [id]);
    const bot = rows[0];
    if (!bot) return res.status(404).json({ ok: false, error: 'Bot not found' });

    const { text = '/help', senderId = 'test-user-01', codeOverride } = req.body || {};
    const testBot = codeOverride !== undefined ? { ...bot, code: codeOverride } : bot;

    const samplePayload =
      bot.platform === 'telegram'
        ? { message: { text, from: { id: senderId, username: 'tester' }, chat: { id: senderId } } }
        : { event_name: 'user_send_text', sender: { id: senderId, name: 'Tester' }, message: { text } };

    const event = normalizeEvent(bot.platform, samplePayload);
    const result = await runBotInSandbox({ bot: testBot, event });

    await recordLog({
      botId: bot.id,
      botSlug: bot.slug,
      eventType: 'test',
      status: result.ok ? 'success' : 'error',
      durationMs: result.durationMs,
      requestPayload: samplePayload,
      responsePayload: { replies: result.replies },
      consoleOutput: result.consoleOutput,
      errorMessage: result.error || '',
    });

    return res.json(result);
  } catch (err) {
    return next(err);
  }
});

/**
 * Delete Bot
 */
router.post('/bots/:id/delete', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    await query('DELETE FROM bots WHERE id = $1', [id]);
    return res.redirect('/');
  } catch (err) {
    return next(err);
  }
});

/**
 * Global Logs Viewer
 */
router.get('/logs', async (req, res, next) => {
  try {
    const botId = req.query.bot_id ? parseInt(req.query.bot_id, 10) : null;
    const status = req.query.status || '';

    const conditions = [];
    const params = [];

    if (Number.isFinite(botId)) {
      params.push(botId);
      conditions.push(`bot_id = $${params.length}`);
    }
    if (status) {
      params.push(status);
      conditions.push(`status = $${params.length}`);
    }

    const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const [logsRes, botsRes] = await Promise.all([
      query(
        `SELECT * FROM bot_logs ${whereClause} ORDER BY created_at DESC LIMIT 100`,
        params
      ),
      query('SELECT id, name, slug FROM bots ORDER BY name ASC'),
    ]);

    res.render('logs', {
      title: 'Nhật ký thực thi',
      logs: logsRes.rows,
      bots: botsRes.rows,
      filters: { bot_id: botId || '', status },
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
