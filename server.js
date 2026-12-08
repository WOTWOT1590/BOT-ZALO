const express = require('express');
const crypto = require('crypto');
const vm = require('vm');
const { Pool } = require('pg');

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));

const PORT = process.env.PORT || 3000;
const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ADMIN_PASS = process.env.ADMIN_PASS || '';

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false
});

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS bots (
      id SERIAL PRIMARY KEY,
      name VARCHAR(100) NOT NULL,
      platform VARCHAR(30) NOT NULL DEFAULT 'zalo',
      slug VARCHAR(100) UNIQUE NOT NULL,
      bot_token TEXT NOT NULL,
      is_active BOOLEAN NOT NULL DEFAULT true,
      handler_code TEXT NOT NULL,
      updated_at TIMESTAMP NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS bot_logs (
      id SERIAL PRIMARY KEY,
      bot_id INTEGER REFERENCES bots(id) ON DELETE CASCADE,
      event_type VARCHAR(50) NOT NULL,
      detail TEXT NOT NULL,
      created_at TIMESTAMP NOT NULL DEFAULT NOW()
    );
  `);
}

function requireAdminAuth(req, res, next) {
  if (!ADMIN_PASS) return next();

  const authHeader = req.headers.authorization || '';
  if (!authHeader.startsWith('Basic ')) {
    res.set('WWW-Authenticate', 'Basic realm="Multi-Bot Manager"');
    return res.status(401).send('Yêu cầu xác thực quản trị.');
  }

  const decoded = Buffer.from(authHeader.slice(6), 'base64').toString('utf8');
  const idx = decoded.indexOf(':');
  const user = idx >= 0 ? decoded.slice(0, idx) : '';
  const pass = idx >= 0 ? decoded.slice(idx + 1) : '';

  const userOk =
    user.length === ADMIN_USER.length &&
    crypto.timingSafeEqual(Buffer.from(user), Buffer.from(ADMIN_USER));
  const passOk =
    pass.length === ADMIN_PASS.length &&
    crypto.timingSafeEqual(Buffer.from(pass), Buffer.from(ADMIN_PASS));

  if (!userOk || !passOk) {
    res.set('WWW-Authenticate', 'Basic realm="Multi-Bot Manager"');
    return res.status(401).send('Sai tài khoản hoặc mật khẩu.');
  }
  return next();
}

async function runBotCode(handlerCode, contextData) {
  const replies = [];
  const sandbox = {
    payload: contextData.payload,
    bot: {
      id: contextData.bot.id,
      name: contextData.bot.name,
      platform: contextData.bot.platform,
      slug: contextData.bot.slug
    },
    reply: (msg) => {
      replies.push(typeof msg === 'string' ? msg : JSON.stringify(msg));
    },
    fetch,
    URL,
    URLSearchParams,
    console: {
      log: (...args) => replies.push('[LOG] ' + args.join(' ')),
      warn: (...args) => replies.push('[WARN] ' + args.join(' ')),
      error: (...args) => replies.push('[ERR] ' + args.join(' '))
    }
  };

  const script = new vm.Script(`
    (async () => {
      ${handlerCode}
    })();
  `);

  const vmContext = vm.createContext(sandbox);
  await script.runInContext(vmContext, { timeout: 3000 });
  return replies;
}

const DEFAULT_HANDLER = `
const text = String(payload?.text || payload?.message?.text || '').trim();
if (!text) {
  reply('Không có nội dung văn bản.');
} else if (text === '/ping') {
  reply('Pong từ ' + bot.name + ' (' + bot.platform + ')');
} else {
  reply('[' + bot.name + '] Nhận: ' + text);
}
`.trim();

function slugify(str) {
  return (
    String(str || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || `bot-${Date.now()}`
  );
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

app.get('/health', (req, res) => {
  res.status(200).json({ ok: true, service: 'multi-bot-manager' });
});

app.get('/', requireAdminAuth, async (req, res) => {
  try {
    const editId = Number(req.query.edit || 0);
    const [botsRes, logsRes] = await Promise.all([
      pool.query('SELECT id, name, platform, slug, is_active, handler_code, updated_at FROM bots ORDER BY id ASC'),
      pool.query(`
        SELECT l.id, b.name AS bot_name, l.event_type, l.detail, l.created_at
        FROM bot_logs l
        LEFT JOIN bots b ON b.id = l.bot_id
        ORDER BY l.id DESC
        LIMIT 25
      `)
    ]);

    const bots = botsRes.rows;
    const editing = bots.find((b) => b.id === editId) || null;

    const botListHtml = bots.length
      ? bots
          .map(
            (b) => `
          <div style="border:1px solid #334155;border-radius:8px;padding:12px;margin-bottom:10px;background:#0f172a;">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
              <div>
                <strong>${escapeHtml(b.name)}</strong>
                <span style="font-size:12px;color:#94a3b8;">[${escapeHtml(b.platform)}] /webhook/${escapeHtml(b.slug)}</span>
                <span style="margin-left:8px;padding:2px 8px;border-radius:999px;font-size:12px;background:${b.is_active ? '#14532d' : '#451a03'};color:${b.is_active ? '#86efac' : '#fdba74'};">
                  ${b.is_active ? 'ĐANG BẬT' : 'ĐÃ TẮT'}
                </span>
              </div>
              <div style="display:flex;gap:8px;align-items:center;">
                <form method="POST" action="/bots/${b.id}/toggle" style="margin:0;">
                  <button type="submit">${b.is_active ? 'Tắt' : 'Bật'}</button>
                </form>
                <a href="/?edit=${b.id}" style="color:#38bdf8;text-decoration:none;padding:4px 8px;">Sửa code</a>
                <form method="POST" action="/bots/${b.id}/delete" style="margin:0;" onsubmit="return confirm('Xóa bot này?');">
                  <button type="submit">Xóa</button>
                </form>
              </div>
            </div>
          </div>
        `
          )
          .join('')
      : '<p style="color:#94a3b8;">Chưa có bot nào.</p>';

    const logsHtml = logsRes.rows
      .map(
        (l) => `
      <div style="font-size:13px;padding:6px 0;border-bottom:1px solid #1e293b;word-break:break-word;">
        <span style="color:#94a3b8;">[${escapeHtml(l.bot_name || 'System')}]</span>
        <strong>${escapeHtml(l.event_type)}</strong>: ${escapeHtml(l.detail)}
      </div>
    `
      )
      .join('');

    res.send(`
      <!DOCTYPE html>
      <html lang="vi">
      <head>
        <meta charset="UTF-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1.0" />
        <title>Multi-Bot Manager</title>
        <style>
          body { font-family: Arial, sans-serif; background: #020617; color: #e2e8f0; margin: 0; padding: 20px; }
          .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(340px, 1fr)); gap: 20px; max-width: 1200px; margin: 0 auto; }
          .card { background: #1e293b; border-radius: 10px; padding: 16px; }
          input, select, textarea { width: 100%; box-sizing: border-box; margin-top: 6px; margin-bottom: 12px; padding: 8px; border-radius: 6px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; font-family: monospace; }
          button { cursor: pointer; padding: 6px 12px; border-radius: 6px; border: 1px solid #64748b; background: #334155; color: #fff; }
          button:hover { background: #475569; }
        </style>
      </head>
      <body>
        <div class="grid">
          <div class="card">
            <h2>${editing ? 'Sửa Bot #' + editing.id : 'Tạo Bot Mới'}</h2>
            <form method="POST" action="${editing ? '/bots/' + editing.id + '/update' : '/bots'}">
              <label>Tên bot</label>
              <input type="text" name="name" required placeholder="VD: Bot Bán Hàng Zalo" value="${editing ? escapeHtml(editing.name) : ''}" />

              <label>Nền tảng</label>
              <select name="platform">
                ${['zalo', 'telegram', 'custom']
                  .map(
                    (p) => `
                  <option value="${p}" ${(editing?.platform || 'zalo') === p ? 'selected' : ''}>${p.toUpperCase()}</option>
                `
                  )
                  .join('')}
              </select>

              <label>Slug webhook (tùy chọn)</label>
              <input type="text" name="slug" placeholder="VD: ban-hang-zalo" value="${editing ? escapeHtml(editing.slug) : ''}" />

              ${
                !editing
                  ? `
                <label>Bot Token</label>
                <input type="text" name="bot_token" required placeholder="Nhập token của bot" />
              `
                  : ''
              }

              <label>Code xử lý (JS — dùng biến payload, bot và hàm reply(text))</label>
              <textarea name="handler_code" rows="13" required>${editing ? escapeHtml(editing.handler_code) : escapeHtml(DEFAULT_HANDLER)}</textarea>

              <button type="submit">${editing ? 'Lưu cập nhật' : 'Tạo bot'}</button>
              ${editing ? '<a href="/" style="margin-left:10px;color:#cbd5e1;">Hủy</a>' : ''}
            </form>
          </div>

          <div>
            <div class="card" style="margin-bottom:20px;">
              <h2>Danh sách Bot (${bots.length})</h2>
              ${botListHtml}
            </div>
            <div class="card">
              <h3>Log thực thi gần nhất</h3>
              ${logsHtml || '<p style="color:#94a3b8;">Chưa có log.</p>'}
            </div>
          </div>
        </div>
      </body>
      </html>
    `);
  } catch (err) {
    res.status(500).send('Lỗi giao diện: ' + err.message);
  }
});

app.post('/bots', requireAdminAuth, async (req, res) => {
  try {
    const name = String(req.body.name || '').trim();
    const platform = ['zalo', 'telegram', 'custom'].includes(req.body.platform) ? req.body.platform : 'zalo';
    const slug = slugify(req.body.slug || name);
    const botToken = String(req.body.bot_token || '').trim();
    const handlerCode = String(req.body.handler_code || '').trim();

    if (!name || !botToken || !handlerCode) {
      return res.status(400).send('Thiếu tên bot, token hoặc code xử lý.');
    }

    await pool.query(
      'INSERT INTO bots (name, platform, slug, bot_token, is_active, handler_code) VALUES ($1, $2, $3, $4, true, $5)',
      [name, platform, slug, botToken, handlerCode]
    );
    return res.redirect('/');
  } catch (err) {
    return res.status(500).send('Lỗi tạo bot: ' + err.message);
  }
});

app.post('/bots/:id/update', requireAdminAuth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const name = String(req.body.name || '').trim();
    const platform = ['zalo', 'telegram', 'custom'].includes(req.body.platform) ? req.body.platform : 'zalo';
    const slug = slugify(req.body.slug || name);
    const handlerCode = String(req.body.handler_code || '').trim();

    await pool.query(
      'UPDATE bots SET name = $1, platform = $2, slug = $3, handler_code = $4, updated_at = NOW() WHERE id = $5',
      [name, platform, slug, handlerCode, id]
    );
    return res.redirect('/');
  } catch (err) {
    return res.status(500).send('Lỗi cập nhật bot: ' + err.message);
  }
});

app.post('/bots/:id/toggle', requireAdminAuth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    await pool.query('UPDATE bots SET is_active = NOT is_active, updated_at = NOW() WHERE id = $1', [id]);
    return res.redirect('/');
  } catch (err) {
    return res.status(500).send('Lỗi đổi trạng thái: ' + err.message);
  }
});

app.post('/bots/:id/delete', requireAdminAuth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    await pool.query('DELETE FROM bots WHERE id = $1', [id]);
    return res.redirect('/');
  } catch (err) {
    return res.status(500).send('Lỗi xóa bot: ' + err.message);
  }
});

app.post('/webhook/:slug', async (req, res) => {
  const slug = String(req.params.slug || '');
  try {
    const found = await pool.query('SELECT * FROM bots WHERE slug = $1 LIMIT 1', [slug]);
    const bot = found.rows[0];
    if (!bot) {
      return res.status(404).json({ ok: false, error: 'Bot not found' });
    }

    if (!bot.is_active) {
      await pool.query(
        'INSERT INTO bot_logs (bot_id, event_type, detail) VALUES ($1, $2, $3)',
        [bot.id, 'disabled', 'Bot đang tắt']
      );
      return res.status(200).json({ ok: true, status: 'disabled' });
    }

    const replies = await runBotCode(bot.handler_code, { bot, payload: req.body || {} });
    await pool.query(
      'INSERT INTO bot_logs (bot_id, event_type, detail) VALUES ($1, $2, $3)',
      [bot.id, 'executed', JSON.stringify(replies).slice(0, 2000)]
    );

    return res.status(200).json({ ok: true, bot: bot.name, replies });
  } catch (err) {
    return res.status(200).json({ ok: false, error: err.message });
  }
});

initDb()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`Server listening on port ${PORT}`);
    });
  })
  .catch((err) => {
    console.error('Failed to init DB:', err);
    process.exit(1);
  });
