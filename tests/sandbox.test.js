const test = require('node:test');
const assert = require('node:assert/strict');

const { encryptToken, decryptToken, maskToken, safeEqual } = require('../src/utils/crypto');
const { normalizeEvent } = require('../src/services/platforms');
const { runBotInSandbox } = require('../src/services/sandbox');

test('AES-256-GCM token encryption round-trip and masking', () => {
  const raw = 'zalo-secret-token-1234567890';
  const encrypted = encryptToken(raw);
  assert.notEqual(encrypted, raw);
  assert.equal(encrypted.split(':').length, 3);
  assert.equal(decryptToken(encrypted), raw);
  assert.equal(maskToken(raw), 'zalo••••••••7890');
  assert.equal(encryptToken(''), '');
  assert.equal(decryptToken(''), '');
});

test('safeEqual performs constant-time comparison', () => {
  assert.equal(safeEqual('admin123', 'admin123'), true);
  assert.equal(safeEqual('admin123', 'admin124'), false);
  assert.equal(safeEqual('short', 'longer-string'), false);
});

test('normalizeEvent handles Zalo Bot, Zalo OA, Telegram, and generic webhook', () => {
  const zaloEvt = normalizeEvent('zalo', {
    message: { text: '/gia', from: { id: 'u1', display_name: 'Nam' }, chat: { id: 'c1' } },
  });
  assert.equal(zaloEvt.text, '/gia');
  assert.equal(zaloEvt.senderId, 'u1');
  assert.equal(zaloEvt.chatId, 'c1');

  const oaEvt = normalizeEvent('zalo_oa', {
    event_name: 'user_send_text',
    sender: { id: 'oa-user-9' },
    message: { text: 'hello oa' },
  });
  assert.equal(oaEvt.text, 'hello oa');
  assert.equal(oaEvt.senderId, 'oa-user-9');

  const tgEvt = normalizeEvent('telegram', {
    message: { text: '/warn', from: { id: 42, username: 'alice' }, chat: { id: -100 } },
  });
  assert.equal(tgEvt.text, '/warn');
  assert.equal(tgEvt.senderId, '42');
  assert.equal(tgEvt.chatId, '-100');
});

test('VM sandbox executes bot code with kv, utils.buildVietQR, and console capture', async () => {
  const memoryKv = new Map();
  const bot = {
    id: 1,
    slug: 'test-shop',
    timeout_ms: 1500,
    code: `
      const key = utils.randomKey('DH', 6);
      await kv.set('last', key);
      const saved = await kv.get('last');
      const qr = utils.buildVietQR({ bankId: 'MB', accountNo: '012345', amount: 50000, addInfo: saved });
      console.log('Generated', saved);
      return reply('OK ' + saved + ' ' + qr);
    `,
  };
  const event = normalizeEvent('zalo', { message: { text: '/mua' }, sender: { id: 'u1' } });
  const res = await runBotInSandbox({ bot, event, memoryKv });

  assert.equal(res.ok, true);
  assert.equal(res.replies.length, 1);
  assert.match(res.replies[0].text, /^OK DH-[A-Z0-9]{6} https:\/\/img\.vietqr\.io/);
  assert.match(res.consoleOutput, /\[LOG\] Generated DH-/);
});

test('VM sandbox blocks process/require access and enforces timeout on infinite loop', async () => {
  const memoryKv = new Map();
  const escapeRes = await runBotInSandbox({
    bot: {
      id: 2,
      slug: 'escape-test',
      timeout_ms: 500,
      code: `
        const hasProcess = typeof process !== 'undefined';
        const hasRequire = typeof require !== 'undefined';
        return reply(JSON.stringify({ hasProcess, hasRequire }));
      `,
    },
    event: normalizeEvent('webhook', { text: 'hi' }),
    memoryKv,
  });
  assert.equal(escapeRes.ok, true);
  assert.equal(escapeRes.replies[0].text, '{"hasProcess":false,"hasRequire":false}');

  const loopRes = await runBotInSandbox({
    bot: {
      id: 3,
      slug: 'loop-test',
      timeout_ms: 250,
      code: `while (true) {}`,
    },
    event: normalizeEvent('webhook', { text: 'hi' }),
    memoryKv,
  });
  assert.equal(loopRes.ok, false);
  assert.match(loopRes.error, /timed out/i);
});
