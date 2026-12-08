const express = require('express');
const { query } = require('../db/pool');
const { decryptToken, safeEqual } = require('../utils/crypto');
const { normalizeEvent, dispatchReplies } = require('../services/platforms');
const { runBotInSandbox } = require('../services/sandbox');
const { recordLog } = require('../services/logger');

const router = express.Router();

/**
 * GET /webhook/:slug - Supports webhook verification challenges (e.g. hub.challenge / challenge)
 */
router.get('/webhook/:slug', async (req, res) => {
  const { slug } = req.params;
  const { rows } = await query('SELECT id, slug, is_active FROM bots WHERE slug = $1', [slug]);
  if (!rows[0]) {
    return res.status(404).json({ ok: false, error: 'Bot not found' });
  }
  const challenge = req.query.challenge || req.query['hub.challenge'];
  if (challenge) {
    return res.status(200).send(String(challenge));
  }
  return res.json({ ok: true, slug: rows[0].slug, active: rows[0].is_active });
});

/**
 * POST /webhook/:slug - Main isolated event routing & execution pipeline
 */
router.post('/webhook/:slug', async (req, res) => {
  const { slug } = req.params;
  const startedAt = Date.now();

  try {
    const { rows } = await query('SELECT * FROM bots WHERE slug = $1', [slug]);
    const bot = rows[0];

    if (!bot) {
      return res.status(404).json({ ok: false, error: 'Bot endpoint not found' });
    }

    // Verify optional webhook secret token (Zalo uses X-Bot-Api-Secret-Token)
    if (bot.secret_token) {
      const providedSecret =
        req.get('x-bot-api-secret-token') ||
        req.get('x-bot-secret') ||
        req.get('x-telegram-bot-api-secret-token') ||
        req.query.secret ||
        '';
      if (!safeEqual(providedSecret, bot.secret_token)) {
        await recordLog({
          botId: bot.id,
          botSlug: bot.slug,
          eventType: 'webhook',
          status: 'error',
          durationMs: Date.now() - startedAt,
          requestPayload: req.body,
          errorMessage: 'Invalid webhook secret token',
        });
        return res.status(403).json({ ok: false, error: 'Invalid webhook secret' });
      }
    }

    // Check active state
    if (!bot.is_active) {
      await recordLog({
        botId: bot.id,
        botSlug: bot.slug,
        eventType: 'webhook',
        status: 'ignored',
        durationMs: Date.now() - startedAt,
        requestPayload: req.body,
        responsePayload: { reason: 'bot_inactive' },
      });
      return res.status(200).json({ ok: false, ignored: true, reason: 'Bot is currently disabled' });
    }

    const event = normalizeEvent(bot.platform, req.body);
    const execResult = await runBotInSandbox({ bot, event });

    let token = '';
    try {
      token = bot.token_encrypted ? decryptToken(bot.token_encrypted) : '';
    } catch (err) {
      execResult.ok = false;
      execResult.error = `Token decryption error: ${err.message}`;
    }

    const dispatchResult = execResult.ok
      ? await dispatchReplies({
          platform: bot.platform,
          token,
          event,
          replies: execResult.replies,
          dryRun: false,
        })
      : { sent: 0, results: [] };

    const responsePayload = {
      ok: execResult.ok,
      replies: execResult.replies,
      dispatch: dispatchResult,
    };

    await recordLog({
      botId: bot.id,
      botSlug: bot.slug,
      eventType: 'webhook',
      status: execResult.ok ? 'success' : 'error',
      durationMs: execResult.durationMs,
      requestPayload: req.body,
      responsePayload,
      consoleOutput: execResult.consoleOutput,
      errorMessage: execResult.error || '',
    });

    if (!execResult.ok) {
      return res.status(500).json({
        ok: false,
        error: execResult.error,
        durationMs: execResult.durationMs,
      });
    }

    return res.status(200).json({
      ok: true,
      slug: bot.slug,
      platform: bot.platform,
      durationMs: execResult.durationMs,
      replies: execResult.replies,
      dispatch: dispatchResult,
    });
  } catch (err) {
    console.error('[Webhook] Unexpected error:', err);
    await recordLog({
      botSlug: slug,
      eventType: 'error',
      status: 'error',
      durationMs: Date.now() - startedAt,
      requestPayload: req.body,
      errorMessage: err.message,
    });
    return res.status(500).json({ ok: false, error: 'Internal server error' });
  }
});

module.exports = router;
