/**
 * Platform adapters for normalizing incoming webhook payloads and sending replies.
 * Supports:
 * - zalo      : Zalo Bot Platform (https://bot-api.zaloplatforms.com/bot<token>/sendMessage)
 * - zalo_oa   : Zalo OA v3 API (https://openapi.zalo.me/v3.0/oa/message/cs)
 * - telegram  : Telegram Bot API (https://api.telegram.org/bot<token>/sendMessage)
 * - webhook   : Generic JSON webhook (returns replies directly in HTTP response)
 */

function normalizeEvent(platform, body = {}) {
  if (platform === 'telegram') {
    const msg = body.message || body.edited_message || body.channel_post || {};
    const cb = body.callback_query || {};
    const text = msg.text || cb.data || body.text || '';
    const chatId = String(msg.chat?.id ?? cb.message?.chat?.id ?? body.chatId ?? '');
    const senderId = String(msg.from?.id ?? cb.from?.id ?? body.senderId ?? chatId);
    const senderName = msg.from?.username || msg.from?.first_name || '';
    return {
      platform,
      eventName: body.callback_query ? 'callback_query' : 'message',
      text: String(text),
      senderId,
      senderName,
      chatId,
      raw: body,
    };
  }

  if (platform === 'zalo_oa') {
    const senderId = String(body.sender?.id ?? body.user_id ?? body.senderId ?? '');
    const text = body.message?.text ?? body.text ?? '';
    return {
      platform,
      eventName: body.event_name || 'user_send_text',
      text: String(text),
      senderId,
      senderName: body.sender?.name || '',
      chatId: senderId,
      raw: body,
    };
  }

  if (platform === 'zalo') {
    // Zalo Bot API / Zapps / custom Zalo webhook format
    const msg = body.message || body.result?.message || {};
    const text = msg.text ?? body.text ?? body.message_text ?? '';
    const chatId = String(
      msg.chat?.id ?? body.chat_id ?? body.chatId ?? body.sender?.id ?? body.user_id ?? ''
    );
    const senderId = String(
      msg.from?.id ?? body.sender?.id ?? body.user_id ?? body.senderId ?? chatId
    );
    return {
      platform,
      eventName: body.event_name || 'message',
      text: String(text),
      senderId,
      senderName: msg.from?.display_name || msg.from?.name || body.sender?.name || '',
      chatId,
      raw: body,
    };
  }

  // Generic webhook
  return {
    platform: platform || 'webhook',
    eventName: body.event || body.event_name || 'webhook',
    text: String(body.text ?? body.message?.text ?? ''),
    senderId: String(body.senderId ?? body.sender?.id ?? 'anonymous'),
    senderName: String(body.senderName ?? ''),
    chatId: String(body.chatId ?? body.senderId ?? 'default'),
    raw: body,
  };
}

async function dispatchReplies({ platform, token, event, replies, dryRun = false }) {
  if (!replies || replies.length === 0) {
    return { sent: 0, results: [] };
  }

  if (dryRun || platform === 'webhook') {
    return {
      sent: replies.length,
      dryRun,
      results: replies.map((r) => ({ ok: true, mode: dryRun ? 'dry_run' : 'webhook_inline', payload: r })),
    };
  }

  if (!token) {
    return {
      sent: 0,
      results: replies.map((r) => ({
        ok: false,
        error: 'Bot token chưa được cấu hình trên server',
        payload: r,
      })),
    };
  }

  const results = [];
  for (const item of replies) {
    try {
      if (platform === 'zalo') {
        const url = `https://bot-api.zaloplatforms.com/bot${encodeURIComponent(token)}/sendMessage`;
        const body = {
          chat_id: item.extra?.chat_id || event.chatId || event.senderId,
          text: item.text,
          ...(item.extra || {}),
        };
        const resp = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(5000),
        });
        const data = await resp.json().catch(() => ({ status: resp.status }));
        results.push({ ok: resp.ok && data.ok !== false, status: resp.status, data });
      } else if (platform === 'zalo_oa') {
        const url = 'https://openapi.zalo.me/v3.0/oa/message/cs';
        const body = {
          recipient: { user_id: item.extra?.user_id || event.senderId },
          message: { text: item.text, ...(item.extra?.message || {}) },
        };
        const resp = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            access_token: token,
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(5000),
        });
        const data = await resp.json().catch(() => ({ status: resp.status }));
        results.push({ ok: resp.ok && data.error === 0, status: resp.status, data });
      } else if (platform === 'telegram') {
        const url = `https://api.telegram.org/bot${encodeURIComponent(token)}/sendMessage`;
        const body = {
          chat_id: item.extra?.chat_id || event.chatId || event.senderId,
          text: item.text,
          ...(item.extra || {}),
        };
        const resp = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(5000),
        });
        const data = await resp.json().catch(() => ({ status: resp.status }));
        results.push({ ok: resp.ok && data.ok !== false, status: resp.status, data });
      }
    } catch (err) {
      results.push({ ok: false, error: err.message });
    }
  }

  return {
    sent: results.filter((r) => r.ok).length,
    results,
  };
}

async function registerPlatformWebhook({ platform, token, webhookUrl, secretToken = '' }) {
  if (!token) throw new Error('Bot token chưa được cấu hình');
  if (platform === 'zalo') {
    const apiUrl = `https://bot-api.zaloplatforms.com/bot${encodeURIComponent(token)}/setWebhook`;
    const body = { url: webhookUrl };
    if (secretToken) body.secret_token = secretToken;
    const resp = await fetch(apiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    });
    const data = await resp.json().catch(() => ({ status: resp.status }));
    return { ok: resp.ok && data.ok !== false, status: resp.status, data };
  }
  if (platform === 'telegram') {
    const apiUrl = `https://api.telegram.org/bot${encodeURIComponent(token)}/setWebhook`;
    const body = { url: webhookUrl };
    if (secretToken) body.secret_token = secretToken;
    const resp = await fetch(apiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    });
    const data = await resp.json().catch(() => ({ status: resp.status }));
    return { ok: resp.ok && data.ok !== false, status: resp.status, data };
  }
  throw new Error(`Nền tảng ${platform} không hỗ trợ setWebhook tự động.`);
}

module.exports = {
  normalizeEvent,
  dispatchReplies,
  registerPlatformWebhook,
};
