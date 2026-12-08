const { query } = require('./pool');

const SAMPLE_BOTS = [
  {
    name: 'Bot Bán Hàng Zalo',
    slug: 'zalo-ban-hang',
    platform: 'zalo',
    description: 'Tự động báo giá, tạo mã thanh toán VietQR và kiểm tra đơn hàng.',
    is_active: true,
    code: `// Bot Bán Hàng - Zalo Bot Manager
// Hỗ trợ: /gia, /mua <mã_sp>, /vietqr <số_tiền> <nội_dung>
const text = (event.text || '').trim();
const cmd = text.split(/\\s+/)[0].toLowerCase();
const args = text.split(/\\s+/).slice(1);

if (cmd === '/start' || cmd === '/help') {
  return reply(
    'Chào mừng đến với Shop! Các lệnh hỗ trợ:\\n' +
    '• /gia - Xem bảng giá sản phẩm\\n' +
    '• /mua <mã> - Tạo đơn & mã QR thanh toán\\n' +
    '• /vietqr <tiền> <nội_dung> - Tạo link VietQR nhanh'
  );
}

if (cmd === '/gia') {
  return reply(
    '📦 BẢNG GIÁ DỊCH VỤ:\\n' +
    '1. KEY_PRO (30 ngày) - 50.000đ\\n' +
    '2. KEY_VIP (90 ngày) - 120.000đ\\n' +
    'Gõ /mua KEY_PRO để đặt hàng ngay!'
  );
}

if (cmd === '/mua') {
  const sku = (args[0] || 'KEY_PRO').toUpperCase();
  const prices = { KEY_PRO: 50000, KEY_VIP: 120000 };
  const amount = prices[sku];
  if (!amount) {
    return reply('❌ Không tìm thấy sản phẩm ' + sku + '. Gõ /gia để xem danh sách.');
  }
  const orderCode = utils.randomKey('DH', 6);
  await kv.set('order:' + orderCode, {
    sku,
    amount,
    buyer: event.senderId,
    status: 'pending',
    createdAt: new Date().toISOString()
  });
  const qrUrl = utils.buildVietQR({
    bankId: 'MB',
    accountNo: '0123456789',
    amount,
    addInfo: orderCode,
    accountName: 'ZALO BOT SHOP'
  });
  console.log('Created order', orderCode, sku, amount);
  return reply(
    '✅ Đã tạo đơn ' + orderCode + ' (' + sku + ')\\n' +
    '💰 Số tiền: ' + utils.formatVND(amount) + '\\n' +
    '🏦 Quét VietQR: ' + qrUrl
  );
}

if (cmd === '/vietqr') {
  const amount = parseInt(args[0] || '50000', 10);
  const info = args.slice(1).join(' ') || 'THANH TOAN';
  const qrUrl = utils.buildVietQR({
    bankId: 'VCB',
    accountNo: '9999888877',
    amount: Number.isFinite(amount) ? amount : 50000,
    addInfo: info
  });
  return reply('🔗 Link VietQR của bạn:\\n' + qrUrl);
}

return reply('Gõ /help để xem hướng dẫn mua hàng.');`,
  },
  {
    name: 'Bot Tạo Tool & Key',
    slug: 'zalo-tao-tool',
    platform: 'zalo',
    description: 'Cấp phát license key, kiểm tra hạn sử dụng và quản lý tool.',
    is_active: true,
    code: `// Bot Tạo Tool & Cấp Key
// Lệnh: /taokey <tên_tool>, /checkkey <mã_key>
const text = (event.text || '').trim();
const [rawCmd, ...args] = text.split(/\\s+/);
const cmd = (rawCmd || '').toLowerCase();

if (cmd === '/taokey') {
  const toolName = args[0] || 'TOOL-A';
  const key = utils.randomKey('KEY', 10);
  const record = {
    toolName,
    owner: event.senderId,
    active: true,
    createdAt: new Date().toISOString()
  };
  await kv.set('license:' + key, record);
  console.log('Issued key:', key, 'for', toolName);
  return reply('🔑 Key mới cho ' + toolName + ':\\n' + key);
}

if (cmd === '/checkkey') {
  const key = args[0];
  if (!key) return reply('Vui lòng nhập: /checkkey <mã_key>');
  const data = await kv.get('license:' + key);
  if (!data) return reply('❌ Key không tồn tại hoặc đã bị thu hồi.');
  return reply('✅ Key hợp lệ! Tool: ' + data.toolName + ' | Tạo lúc: ' + data.createdAt);
}

return reply('Bot Tạo Tool sẵn sàng! Dùng /taokey <tên> hoặc /checkkey <key>.');`,
  },
  {
    name: 'Bot Quản Lý Nhóm',
    slug: 'zalo-quan-ly-nhom',
    platform: 'telegram',
    description: 'Quản trị nhóm: xem nội quy, cảnh cáo thành viên (/warn), thống kê vi phạm.',
    is_active: false,
    code: `// Bot Quản Lý Nhóm (Zalo / Telegram)
// Lệnh: /rules, /warn <userId>, /warns <userId>
const text = (event.text || '').trim();
const [rawCmd, ...args] = text.split(/\\s+/);
const cmd = (rawCmd || '').toLowerCase();

if (cmd === '/rules') {
  return reply('📜 NỘI QUY NHÓM:\\n1. Không spam link.\\n2. Tôn trọng thành viên.\\n3. Quá 3 cảnh cáo sẽ bị mời ra khỏi nhóm.');
}

if (cmd === '/warn') {
  const target = args[0] || event.senderId;
  const key = 'warn:' + event.chatId + ':' + target;
  const current = (await kv.get(key)) || { count: 0 };
  current.count += 1;
  await kv.set(key, current);
  console.warn('Warned', target, 'count=', current.count);
  if (current.count >= 3) {
    return reply('🚫 Thành viên ' + target + ' đã đủ 3/3 cảnh cáo! Đề nghị quản trị viên xử lý.');
  }
  return reply('⚠️ Đã cảnh cáo ' + target + ' (' + current.count + '/3).');
}

if (cmd === '/warns') {
  const target = args[0] || event.senderId;
  const data = await kv.get('warn:' + event.chatId + ':' + target);
  return reply('📊 Số lần cảnh cáo của ' + target + ': ' + (data ? data.count : 0) + '/3');
}

return reply('Bot Quản Lý Nhóm đang hoạt động. Gõ /rules để xem nội quy.');`,
  },
];

async function seedIfEmpty() {
  const { rows } = await query('SELECT COUNT(*)::int AS count FROM bots');
  if (rows[0].count > 0) return;

  for (const bot of SAMPLE_BOTS) {
    await query(
      `INSERT INTO bots (name, slug, platform, is_active, code, description)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (slug) DO NOTHING`,
      [bot.name, bot.slug, bot.platform, bot.is_active, bot.code, bot.description]
    );
  }
  console.log('[Seed] Inserted 3 sample bots into PostgreSQL.');
}

module.exports = { seedIfEmpty };
