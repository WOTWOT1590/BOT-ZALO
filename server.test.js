const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zbm-render-test-'));
process.env.DATA_DIR = tmpDir;
process.env.DATA_FILE = path.join(tmpDir, 'bot_manager.json');
process.env.ADMIN_PASS = 'NMT-BOT-ZALO-11';
process.env.DATABASE_URL = '';
process.env.VM_TIMEOUT_MS = '300';

const { bootstrap, executeScriptInVm, safeEqual } = require('./server');

test('Multi-Bot & Multi-Script Runner full lifecycle', async (t) => {
  const { app, storage } = await bootstrap();
  const server = app.listen(0);
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(() => {
    server.closeAllConnections?.();
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const adminHeaders = {
    'Content-Type': 'application/json',
    'x-admin-key': 'NMT-BOT-ZALO-11',
  };

  // 1. Storage initialized with default bot & scripts
  assert.equal(storage.mode, 'json');
  const overviewRes = await fetch(`${baseUrl}/api/overview`, { headers: adminHeaders });
  assert.equal(overviewRes.status, 200);
  const overview = await overviewRes.json();
  assert.equal(overview.bots[0].id, 'default');
  assert.ok(overview.scripts.length >= 3);

  // Unauthorized without x-admin-key
  const unauthRes = await fetch(`${baseUrl}/api/overview`);
  assert.equal(unauthRes.status, 401);

  // 2. Webhook secret verification (401 on wrong secret, 200 on valid secret)
  const badWh = await fetch(`${baseUrl}/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-bot-api-secret-token': 'wrong' },
    body: JSON.stringify({ message: { message_id: 'm1', text: '/help', from: { id: 'u1' }, chat: { id: 'c1' } } }),
  });
  assert.equal(badWh.status, 401);

  const okWh = await fetch(`${baseUrl}/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-bot-api-secret-token': 'zalo-secret-2026' },
    body: JSON.stringify({ message: { message_id: 'm1', text: '/gia', from: { id: 'u1' }, chat: { id: 'c1' } } }),
  });
  assert.equal(okWh.status, 200);

  // Duplicate message_id should be ignored cleanly (still 200 OK, no double execution)
  const dupWh = await fetch(`${baseUrl}/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-bot-api-secret-token': 'zalo-secret-2026' },
    body: JSON.stringify({ message: { message_id: 'm1', text: '/gia', from: { id: 'u1' }, chat: { id: 'c1' } } }),
  });
  assert.equal(dupWh.status, 200);

  // OWNER_ADMIN_UID /switch command updates active_script_id
  const ownerSwitch = await fetch(`${baseUrl}/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-bot-api-secret-token': 'zalo-secret-2026' },
    body: JSON.stringify({
      message: {
        message_id: 'm-owner-1',
        text: '/switch tool-key-manager',
        from: { id: 'fddd835f9800715e2811' },
        chat: { id: 'c1' },
      },
    }),
  });
  assert.equal(ownerSwitch.status, 200);
  await new Promise((r) => setTimeout(r, 150));
  const defaultBotAfterSwitch = await storage.getBot('default');
  assert.equal(defaultBotAfterSwitch.active_script_id, 'tool-key-manager');

  // 3. Cannot delete default bot
  const delDefault = await fetch(`${baseUrl}/api/bots/default`, { method: 'DELETE', headers: adminHeaders });
  assert.equal(delDefault.status, 400);

  // 4. Create second bot, script, activate, test dryRun, check KV isolation
  const botRes = await fetch(`${baseUrl}/api/bots`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ id: 'shop-2', name: 'Shop 2', secret_token: 'sec-shop-2' }),
  });
  assert.equal(botRes.status, 200);

  await fetch(`${baseUrl}/api/scripts`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({
      id: 'sc-alpha',
      bot_id: 'shop-2',
      title: 'Alpha',
      code: `await kv.set('k1', 'val-alpha'); await reply('first'); await reply('dup');`,
    }),
  });

  await fetch(`${baseUrl}/api/bots/shop-2/activate`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ scriptId: 'sc-alpha' }),
  });

  const testRes = await fetch(`${baseUrl}/api/bots/shop-2/test`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ text: 'hi', dryRun: true, scriptId: 'sc-alpha' }),
  });
  const testData = await testRes.json();
  assert.equal(testData.ok, true);
  // reply() anti-duplicate flag ensures only 1 sendMessage call
  assert.equal(testData.actions.length, 1);
  assert.equal(testData.actions[0].payload.text, 'first');

  const kvRes = await fetch(`${baseUrl}/api/kv/shop-2/sc-alpha`, { headers: adminHeaders });
  const kvData = await kvRes.json();
  assert.equal(kvData.items.length, 1);
  assert.equal(kvData.items[0].v, 'val-alpha');

  // 5. Deleting active script clears active_script_id
  await fetch(`${baseUrl}/api/scripts/sc-alpha`, { method: 'DELETE', headers: adminHeaders });
  const shop2After = await storage.getBot('shop-2');
  assert.equal(shop2After.active_script_id, '');

  // 6. VM Sandbox security & infinite loop timeout
  const secRes = await executeScriptInVm({
    storage,
    bot: shop2After,
    script: {
      id: 'sec',
      code: `await reply(JSON.stringify({ p: typeof process, r: typeof require, m: typeof module }));`,
    },
    event: { chatId: 'c1', senderId: 'u1', text: 'x' },
    dryRun: true,
  });
  assert.equal(secRes.ok, true);
  assert.equal(secRes.actions[0].payload.text, '{"p":"undefined","r":"undefined","m":"undefined"}');

  const loopRes = await executeScriptInVm({
    storage,
    bot: shop2After,
    script: { id: 'loop', code: `while(true){}` },
    event: { chatId: 'c1', senderId: 'u1', text: 'x' },
    dryRun: true,
  });
  assert.equal(loopRes.ok, false);
  assert.match(loopRes.error, /timed out|Timeout/i);

  // 7. Backup & Restore
  const bkRes = await fetch(`${baseUrl}/api/backup`, { headers: adminHeaders });
  const bkData = await bkRes.json();
  assert.equal(bkData.ok, true);
  const rstRes = await fetch(`${baseUrl}/api/restore`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ data: bkData.data }),
  });
  assert.equal(rstRes.status, 200);

  // 8. safeEqual check
  assert.equal(safeEqual('abc', 'abc'), true);
  assert.equal(safeEqual('abc', 'abd'), false);

  // 9. External Bank Ingestion API (POST /api/money-received)
  // 404 on unknown bot
  const bank404 = await fetch(`${baseUrl}/api/money-received/unknown-bot`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-webhook-secret': 'zalo-secret-2026' },
    body: JSON.stringify({ txId: 'tx-1', parsed: { amount: 50000 } }),
  });
  assert.equal(bank404.status, 404);

  // 401 on wrong secret
  const bank401 = await fetch(`${baseUrl}/api/money-received`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-webhook-secret': 'wrong-secret' },
    body: JSON.stringify({ txId: 'tx-1', parsed: { amount: 50000 } }),
  });
  assert.equal(bank401.status, 401);

  // 400 on invalid amount <= 0
  const bank400 = await fetch(`${baseUrl}/api/money-received`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-webhook-secret': 'zalo-secret-2026' },
    body: JSON.stringify({ txId: 'tx-1', parsed: { amount: 0 } }),
  });
  assert.equal(bank400.status, 400);

  // 502 when bot_token is empty / Zalo delivery fails
  const bank502 = await fetch(`${baseUrl}/api/money-received`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-webhook-secret': 'zalo-secret-2026' },
    body: JSON.stringify({ txId: 'tx-502', parsed: { amount: 50000 } }),
  });
  assert.equal(bank502.status, 502);

  // 200 OK + 2-tier deduplication + VM MONEY_RECEIVED execution (mock Zalo API fetch)
  await storage.upsertBot({ id: 'default', bot_token: 'mock-token-123' });
  const origFetch = globalThis.fetch;
  let zaloCallCount = 0;
  globalThis.fetch = async (url, opts) => {
    if (String(url).startsWith('https://bot-api.zaloplatforms.com/')) {
      zaloCallCount += 1;
      return new Response(JSON.stringify({ ok: true, result: { message_id: 'z-1' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return origFetch(url, opts);
  };
  try {
    const payload = {
      txId: 'sha256_tx_unique_001',
      packageName: 'com.vc.mb',
      title: 'Agribank',
      content: 'TK 3100xxxx123 +50,000VND. ND: NAP1024',
      timestamp: '1765851000000',
      parsed: { amount: 50000, orderCode: 'NAP1024' },
    };

    const bank200 = await origFetch(`${baseUrl}/api/money-received`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-webhook-secret': 'zalo-secret-2026' },
      body: JSON.stringify(payload),
    });
    assert.equal(bank200.status, 200);
    const bankData1 = await bank200.json();
    assert.deepEqual(bankData1, {
      ok: true,
      txId: 'sha256_tx_unique_001',
      duplicate: false,
      zaloSent: true,
      scriptExecuted: true,
    });
    assert.equal(zaloCallCount, 2);

    // Second call with same txId -> duplicate: true, Zalo NOT called again
    const bankDup = await origFetch(`${baseUrl}/api/money-received`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-webhook-secret': 'zalo-secret-2026' },
      body: JSON.stringify(payload),
    });
    assert.equal(bankDup.status, 200);
    const bankData2 = await bankDup.json();
    assert.deepEqual(bankData2, { ok: true, txId: 'sha256_tx_unique_001', duplicate: true });
    assert.equal(zaloCallCount, 2);
  } finally {
    globalThis.fetch = origFetch;
  }

  // 10. Dashboard HTML & Simulator MONEY_RECEIVED mode
  const dashRes = await fetch(`${baseUrl}/`);
  assert.equal(dashRes.status, 200);
  const dashHtml = await dashRes.text();
  assert.match(dashHtml, /Test Bank Hook/);
  assert.match(dashHtml, /Chèn nhanh mẫu SDK/);

  const simMoneyRes = await fetch(`${baseUrl}/api/bots/default/test`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({
      eventName: 'MONEY_RECEIVED',
      dryRun: true,
      money: { txId: 'sim-1', amount: 100000, orderCode: 'NAP999' },
      codeOverride: `if (event.eventName === 'MONEY_RECEIVED') return reply('OK ' + event.money.orderCode + ' ' + event.money.amount);`,
    }),
  });
  const simMoneyData = await simMoneyRes.json();
  assert.equal(simMoneyData.ok, true);
  assert.equal(simMoneyData.actions[0].payload.text, 'OK NAP999 100000');
});
