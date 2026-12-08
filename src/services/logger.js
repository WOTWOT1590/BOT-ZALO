const { query } = require('../db/pool');

async function recordLog({
  botId = null,
  botSlug,
  eventType,
  status,
  durationMs = 0,
  requestPayload = null,
  responsePayload = null,
  consoleOutput = '',
  errorMessage = '',
}) {
  try {
    await query(
      `INSERT INTO bot_logs
        (bot_id, bot_slug, event_type, status, duration_ms, request_payload, response_payload, console_output, error_message)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        botId,
        botSlug || 'unknown',
        eventType,
        status,
        Math.max(0, Math.round(durationMs)),
        requestPayload ? JSON.stringify(requestPayload) : null,
        responsePayload ? JSON.stringify(responsePayload) : null,
        String(consoleOutput || '').slice(0, 8000),
        String(errorMessage || '').slice(0, 2000),
      ]
    );
  } catch (err) {
    console.error('[Logger] Failed to write bot_logs:', err.message);
  }
}

module.exports = { recordLog };
