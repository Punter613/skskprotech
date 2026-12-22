'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { requireApiAccess, createRateLimiter } = require('../src/middleware/api.access');

function req(headers = {}, ip = '127.0.0.1') {
  const normalized = Object.fromEntries(Object.entries(headers).map(([k,v]) => [k.toLowerCase(), v]));
  return { ip, get(name) { return normalized[String(name).toLowerCase()] || ''; } };
}

function res() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader(k,v) { this.headers[k] = v; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }
  };
}


test('authentication defaults to fail-closed even if SKSK_REQUIRE_AUTH=false', async () => {
  const saved = Object.fromEntries(['NODE_ENV','SKSK_SKIP_AUTH','SKSK_REQUIRE_AUTH','SKSK_API_KEYS','SKSK_API_KEY','SKSK_SHOP_KEY_BINDINGS','SUPABASE_URL','SUPABASE_ANON_KEY'].map(k => [k, process.env[k]]));
  Object.assign(process.env, { NODE_ENV: 'production', SKSK_REQUIRE_AUTH: 'false' });
  delete process.env.SKSK_SKIP_AUTH;
  delete process.env.SKSK_API_KEYS;
  delete process.env.SKSK_API_KEY;
  delete process.env.SKSK_SHOP_KEY_BINDINGS;
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_ANON_KEY;
  try {
    let ran = false;
    const response = res();
    await requireApiAccess(req(), response, () => { ran = true; });
    assert.equal(ran, false);
    assert.equal(response.statusCode, 503);
  } finally {
    for (const [k,v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

test('only explicit isolated test mode can bypass authentication', async () => {
  const saved = Object.fromEntries(['NODE_ENV','SKSK_SKIP_AUTH','SKSK_REQUIRE_AUTH'].map(k => [k, process.env[k]]));
  try {
    process.env.NODE_ENV = 'test';
    process.env.SKSK_SKIP_AUTH = 'true';
    process.env.SKSK_REQUIRE_AUTH = 'false';
    let ran = false;
    await requireApiAccess(req(), res(), () => { ran = true; });
    assert.equal(ran, true);
  } finally {
    for (const [k,v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

test('AI access rejects missing and invalid credentials before route execution', async () => {
  const oldRequired = process.env.SKSK_REQUIRE_AUTH;
  const oldKeys = process.env.SKSK_API_KEYS;
  const oldBindings = process.env.SKSK_SHOP_KEY_BINDINGS;
  process.env.SKSK_REQUIRE_AUTH = 'true';
  process.env.SKSK_API_KEYS = 'shop-secret';
  process.env.SKSK_SHOP_KEY_BINDINGS = JSON.stringify({'shop-secret':'shop_test'});
  try {
    for (const headers of [{}, { Authorization: 'Bearer wrong' }]) {
      const response = res();
      let ran = false;
      await requireApiAccess(req(headers), response, () => { ran = true; });
      assert.equal(ran, false);
      assert.equal(response.statusCode, 401);
      assert.equal(response.body.error, 'Authentication required');
    }
  } finally {
    if (oldRequired === undefined) delete process.env.SKSK_REQUIRE_AUTH; else process.env.SKSK_REQUIRE_AUTH = oldRequired;
    if (oldKeys === undefined) delete process.env.SKSK_API_KEYS; else process.env.SKSK_API_KEYS = oldKeys;
    if (oldBindings === undefined) delete process.env.SKSK_SHOP_KEY_BINDINGS; else process.env.SKSK_SHOP_KEY_BINDINGS = oldBindings;
  }
});

test('AI access accepts bearer and explicit SKSK key headers', async () => {
  const oldRequired = process.env.SKSK_REQUIRE_AUTH;
  const oldKeys = process.env.SKSK_API_KEYS;
  const oldBindings = process.env.SKSK_SHOP_KEY_BINDINGS;
  process.env.SKSK_REQUIRE_AUTH = 'true';
  process.env.SKSK_API_KEYS = 'shop-secret,rotated-secret';
  process.env.SKSK_SHOP_KEY_BINDINGS = JSON.stringify({'shop-secret':'shop_test','rotated-secret':'shop_rotated'});
  try {
    for (const headers of [
      { Authorization: 'Bearer shop-secret' },
      { 'X-SKSK-API-Key': 'rotated-secret' }
    ]) {
      const response = res();
      let ran = false;
      const request = req(headers);
      await requireApiAccess(request, response, () => { ran = true; });
      assert.equal(ran, true);
      assert.equal(response.statusCode, 200);
      assert.equal(request.auth.type, 'shop_key');
      assert.ok(['shop_test','shop_rotated'].includes(request.auth.id));
      assert.equal(JSON.stringify(request.auth).includes('secret'), false);
    }
  } finally {
    if (oldRequired === undefined) delete process.env.SKSK_REQUIRE_AUTH; else process.env.SKSK_REQUIRE_AUTH = oldRequired;
    if (oldKeys === undefined) delete process.env.SKSK_API_KEYS; else process.env.SKSK_API_KEYS = oldKeys;
    if (oldBindings === undefined) delete process.env.SKSK_SHOP_KEY_BINDINGS; else process.env.SKSK_SHOP_KEY_BINDINGS = oldBindings;
  }
});

test('required auth fails closed when server key configuration is missing', async () => {
  const oldRequired = process.env.SKSK_REQUIRE_AUTH;
  const oldKeys = process.env.SKSK_API_KEYS;
  const oldBindings = process.env.SKSK_SHOP_KEY_BINDINGS;
  const oldKey = process.env.SKSK_API_KEY;
  delete process.env.SKSK_SHOP_KEY_BINDINGS;
  process.env.SKSK_REQUIRE_AUTH = 'true';
  delete process.env.SKSK_API_KEYS;
  delete process.env.SKSK_API_KEY;
  try {
    const response = res();
    let ran = false;
    await requireApiAccess(req({ Authorization: 'Bearer anything' }), response, () => { ran = true; });
    assert.equal(ran, false);
    assert.equal(response.statusCode, 503);
  } finally {
    if (oldRequired === undefined) delete process.env.SKSK_REQUIRE_AUTH; else process.env.SKSK_REQUIRE_AUTH = oldRequired;
    if (oldKeys === undefined) delete process.env.SKSK_API_KEYS; else process.env.SKSK_API_KEYS = oldKeys;
    if (oldBindings === undefined) delete process.env.SKSK_SHOP_KEY_BINDINGS; else process.env.SKSK_SHOP_KEY_BINDINGS = oldBindings;
    if (oldKey === undefined) delete process.env.SKSK_API_KEY; else process.env.SKSK_API_KEY = oldKey;
  }
});

test('required auth does not require a legacy shop key when Supabase identity is configured', async () => {
  const saved = {
    required: process.env.SKSK_REQUIRE_AUTH,
    keys: process.env.SKSK_API_KEYS,
    key: process.env.SKSK_API_KEY,
    url: process.env.SUPABASE_URL,
    anon: process.env.SUPABASE_ANON_KEY,
    bindings: process.env.SKSK_SHOP_KEY_BINDINGS
  };
  process.env.SKSK_REQUIRE_AUTH = 'true';
  delete process.env.SKSK_API_KEYS;
  delete process.env.SKSK_API_KEY;
  process.env.SUPABASE_URL = 'https://example.supabase.co';
  process.env.SUPABASE_ANON_KEY = 'anon-test-key';
  try {
    const response = res();
    let ran = false;
    await requireApiAccess(req({}), response, () => { ran = true; });
    assert.equal(ran, false);
    assert.equal(response.statusCode, 401, 'configured identity should reach authentication, not configuration failure');
  } finally {
    for (const [name, value] of [['SKSK_REQUIRE_AUTH', saved.required], ['SKSK_API_KEYS', saved.keys], ['SKSK_API_KEY', saved.key], ['SUPABASE_URL', saved.url], ['SUPABASE_ANON_KEY', saved.anon], ['SKSK_SHOP_KEY_BINDINGS', saved.bindings]]) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
});

test('AI limiter isolates authenticated principals without hashing raw bearer sessions', () => {
  const limiter = createRateLimiter({ windowMs: 60_000, max: 2, maxBuckets: 20, sweepMs: 60_000 });
  try {
    const userA = req({ Authorization: 'Bearer bearer-a' }, '203.0.113.10');
    userA.auth = { type: 'supabase_user', id: 'user_a', shopId: 'shop-a' };
    const userB = req({ Authorization: 'Bearer bearer-b' }, '203.0.113.10');
    userB.auth = { type: 'supabase_user', id: 'user_b', shopId: 'shop-a' };

    for (let i = 0; i < 2; i++) {
      const response = res(); let ran = false;
      limiter(userA, response, () => { ran = true; });
      assert.equal(ran, true);
    }
    const blocked = res(); let blockedRan = false;
    limiter(userA, blocked, () => { blockedRan = true; });
    assert.equal(blockedRan, false);
    assert.equal(blocked.statusCode, 429);

    const separate = res(); let separateRan = false;
    limiter(userB, separate, () => { separateRan = true; });
    assert.equal(separateRan, true, 'another verified principal on the same IP must have its own bucket');
    assert.equal(limiter.bucketCount(), 2);
  } finally {
    limiter.close();
  }
});


test('same verified user shares one AI bucket across IP addresses', () => {
  const limiter = createRateLimiter({ windowMs: 60_000, max: 2, maxBuckets: 20, sweepMs: 60_000 });
  try {
    for (const ip of ['203.0.113.10', '198.51.100.20']) {
      const request = req({ Authorization: 'Bearer session-token' }, ip);
      request.auth = { type: 'supabase_user', id: 'user_same', shopId: 'shop-a' };
      const response = res(); let ran = false;
      limiter(request, response, () => { ran = true; });
      assert.equal(ran, true);
    }
    const request = req({ Authorization: 'Bearer session-token' }, '192.0.2.30');
    request.auth = { type: 'supabase_user', id: 'user_same', shopId: 'shop-a' };
    const blocked = res(); let ran = false;
    limiter(request, blocked, () => { ran = true; });
    assert.equal(ran, false);
    assert.equal(blocked.statusCode, 429);
    assert.equal(limiter.bucketCount(), 1);
  } finally { limiter.close(); }
});

test('same authenticated shop-key principal shares one AI bucket across IP addresses', () => {
  const limiter = createRateLimiter({ windowMs: 60_000, max: 2, maxBuckets: 20, sweepMs: 60_000 });
  try {
    for (const ip of ['203.0.113.40', '198.51.100.50']) {
      const request = req({ Authorization: 'Bearer transitional-key' }, ip);
      request.auth = { type: 'shop_key', id: 'shop_key_1' };
      const response = res(); let ran = false;
      limiter(request, response, () => { ran = true; });
      assert.equal(ran, true);
    }
    const request = req({ Authorization: 'Bearer transitional-key' }, '192.0.2.60');
    request.auth = { type: 'shop_key', id: 'shop_key_1' };
    const blocked = res(); let ran = false;
    limiter(request, blocked, () => { ran = true; });
    assert.equal(ran, false);
    assert.equal(blocked.statusCode, 429);
    assert.equal(limiter.bucketCount(), 1);
  } finally { limiter.close(); }
});

test('AI limiter returns 429 after the configured burst', () => {
  const limiter = createRateLimiter({ windowMs: 60_000, max: 2 });
  const request = req({ Authorization: 'Bearer shop-secret' });
  for (let i = 0; i < 2; i++) {
    const response = res();
    let ran = false;
    limiter(request, response, () => { ran = true; });
    assert.equal(ran, true);
  }
  const response = res();
  let ran = false;
  limiter(request, response, () => { ran = true; });
  assert.equal(ran, false);
  assert.equal(response.statusCode, 429);
  assert.match(response.body.error, /Too many AI requests/);
  assert.ok(response.headers['Retry-After']);
});

test('production server mounts access control before costly AI handlers', () => {
  const server = fs.readFileSync(path.join(__dirname, '../api/server.js'), 'utf8');
  assert.ok(server.includes("app.use('/api/diagnose', ...protectAi, diagnosisLifecycle, diagnose);"));
  assert.ok(server.includes("app.use('/api/quick-ask', ...protectAi, quickAskRouter);"));
  assert.ok(server.includes("app.use('/api/translate', ...protectAi, require('../src/routes/translate'));"));
  assert.ok(server.includes("app.use('/api/intelligence', ...protectAi, require('../src/routes/intelligence.routes'));"));
  assert.ok(server.includes("'X-SKSK-API-Key'"));
});

test('shared frontend auth keeps shop credential session-scoped and retries a 401 once', () => {
  const html = fs.readFileSync(path.join(__dirname, '../public/lifecycle.html'), 'utf8');
  const auth = fs.readFileSync(path.join(__dirname, '../public/js/sksk-auth.js'), 'utf8');
  assert.ok(html.includes('<script src="/js/sksk-auth.js"></script>'));
  assert.ok(html.includes('SKSKAuth.request(API+path'));
  assert.ok(auth.includes("global.sessionStorage.getItem(STORAGE_KEY)"));
  assert.ok(auth.includes("next.set(KEY_HEADER, key)"));
  assert.ok(auth.includes("global.sessionStorage.setItem(STORAGE_KEY, key)"));
  assert.equal(auth.includes('localStorage'), false);
});


test('testing key is isolated from shop routes and accepted only by dedicated test access', async () => {
  process.env.SKSK_REQUIRE_AUTH = 'true';
  process.env.SKSK_API_KEYS = 'real-shop-key';
  process.env.SKSK_SHOP_KEY_BINDINGS = JSON.stringify({'real-shop-key':'shop_real'});
  process.env.SKSK_TEST_API_KEYS = 'test-only-key';
  process.env.SKSK_ALLOW_TEST_KEYS = 'true';

  const { requireApiAccess, requireTestAccess } = require('../src/middleware/api.access');
  const req = { get: name => name.toLowerCase() === 'x-sksk-api-key' ? 'test-only-key' : '' };

  let shopStatus = null;
  await requireApiAccess(req, { setHeader() {}, status(code) { shopStatus = code; return this; }, json() {} }, () => assert.fail('test key must not enter shop route'));
  assert.equal(shopStatus, 401);

  let nextCalled = false;
  requireTestAccess(req, { setHeader() {}, status() { return this; }, json() {} }, () => { nextCalled = true; });
  assert.equal(nextCalled, true);
  assert.deepEqual(req.auth, { type: 'test_key', id: 'test_key_1' });
});


test('production server protects stateful shop routes with the shared auth contract', () => {
  const server = fs.readFileSync(path.join(__dirname, '../api/server.js'), 'utf8');
  for (const route of [
    "app.use('/api/jobs', requireApiAccess, jobsRouter);",
    "app.use('/api/estimateHeuristic', requireApiAccess, estimateLifecycle, estimateHeuristic);",
    "app.use('/api/fleet', requireApiAccess, fleetRouter);",
  ]) assert.ok(server.includes(route), route);
  assert.equal(server.includes("app.use('/api/invoice'"), false, 'retired generic invoice route must stay unmounted');
});


test('rate limiter HTTP boundary resists fake credentials and forwarded-for prefix spoofing', async () => {
  const express = require('express');
  const oldKeys = process.env.SKSK_API_KEYS;
  const oldBindings = process.env.SKSK_SHOP_KEY_BINDINGS;
  process.env.SKSK_API_KEYS = 'valid-shop-key';
  process.env.SKSK_SHOP_KEY_BINDINGS = JSON.stringify({'valid-shop-key':'shop_valid'});
  const limiter = createRateLimiter({ windowMs: 60_000, max: 3, maxBuckets: 32, sweepMs: 60_000 });
  const app = express();
  app.set('trust proxy', 1);
  app.get('/limited', limiter, (request, response) => response.json({ ok: true, ip: request.ip }));
  const server = await new Promise(resolve => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  const base = `http://127.0.0.1:${server.address().port}/limited`;
  try {
    const fakeStatuses = [];
    for (let i = 0; i < 4; i++) {
      const response = await fetch(base, { headers: { Authorization: `Bearer fake-${i}`, 'X-Forwarded-For': `spoof-${i}, 203.0.113.9` } });
      fakeStatuses.push(response.status);
    }
    assert.deepEqual(fakeStatuses, [200, 200, 200, 429]);

    const validStatuses = [];
    for (let i = 0; i < 3; i++) {
      const response = await fetch(base, { headers: { Authorization: 'Bearer valid-shop-key', 'X-Forwarded-For': 'different-prefix, 203.0.113.9' } });
      validStatuses.push(response.status);
    }
    assert.deepEqual(validStatuses, [200, 200, 200], 'validated shop key must have its own bucket');
  } finally {
    limiter.close();
    await new Promise(resolve => server.close(resolve));
    if (oldKeys === undefined) delete process.env.SKSK_API_KEYS; else process.env.SKSK_API_KEYS = oldKeys;
    if (oldBindings === undefined) delete process.env.SKSK_SHOP_KEY_BINDINGS; else process.env.SKSK_SHOP_KEY_BINDINGS = oldBindings;
  }
});

test('rate limiter prunes expired buckets and keeps its map bounded', async () => {
  const oldKeys = process.env.SKSK_API_KEYS;
  const oldBindings = process.env.SKSK_SHOP_KEY_BINDINGS;
  delete process.env.SKSK_API_KEYS;
  const limiter = createRateLimiter({ windowMs: 20, max: 100, maxBuckets: 5, sweepMs: 10 });
  try {
    for (let i = 0; i < 30; i++) {
      limiter(req({}, `198.51.100.${i}`), res(), () => {});
    }
    assert.ok(limiter.bucketCount() <= 5, `bucket count ${limiter.bucketCount()} exceeded cap`);
    await new Promise(resolve => setTimeout(resolve, 35));
    limiter.pruneExpired();
    assert.equal(limiter.bucketCount(), 0);
  } finally {
    limiter.close();
    if (oldKeys === undefined) delete process.env.SKSK_API_KEYS; else process.env.SKSK_API_KEYS = oldKeys;
    if (oldBindings === undefined) delete process.env.SKSK_SHOP_KEY_BINDINGS; else process.env.SKSK_SHOP_KEY_BINDINGS = oldBindings;
  }
});

test('production server trusts exactly one proxy hop', () => {
  const server = fs.readFileSync(path.join(__dirname, '../api/server.js'), 'utf8');
  assert.ok(server.includes("app.set('trust proxy', 1);"));
  assert.equal(server.includes("app.set('trust proxy', true);"), false);
});


test('valid credentials bypass overflow contention and IPv6 addresses share a /64 bucket', () => {
  const oldKeys = process.env.SKSK_API_KEYS;
  const oldBindings = process.env.SKSK_SHOP_KEY_BINDINGS;
  process.env.SKSK_API_KEYS = 'valid-shop-key';
  process.env.SKSK_SHOP_KEY_BINDINGS = JSON.stringify({'valid-shop-key':'shop_valid'});
  const limiter = createRateLimiter({ windowMs: 60_000, max: 3, maxBuckets: 6, sweepMs: 60_000 });
  try {
    for (let i = 1; i <= 10; i++) limiter(req({}, `198.51.100.${i}`), res(), () => {});
    assert.ok(limiter.bucketCount() <= 6);

    for (let i = 0; i < 3; i++) {
      const response = res();
      let ran = false;
      limiter(req({ Authorization: 'Bearer valid-shop-key' }, '203.0.113.250'), response, () => { ran = true; });
      assert.equal(ran, true, 'validated credential must not be forced into overflow');
      assert.equal(response.statusCode, 200);
    }

    const ipv6Limiter = createRateLimiter({ windowMs: 60_000, max: 3, maxBuckets: 20, sweepMs: 60_000 });
    try {
      const addresses = ['2001:db8:abcd:12::1', '2001:db8:abcd:12::2', '2001:db8:abcd:12:ffff::1'];
      const statuses = [];
      for (const ip of addresses) {
        const response = res(); let ran = false;
        ipv6Limiter(req({}, ip), response, () => { ran = true; });
        statuses.push(ran ? 200 : response.statusCode);
      }
      const blocked = res(); let ran = false;
      ipv6Limiter(req({}, '2001:db8:abcd:12:1234::9'), blocked, () => { ran = true; });
      statuses.push(ran ? 200 : blocked.statusCode);
      assert.deepEqual(statuses, [200, 200, 200, 429], 'same IPv6 /64 must share one bucket');
      assert.equal(ipv6Limiter.bucketCount(), 1);
    } finally {
      ipv6Limiter.close();
    }
  } finally {
    limiter.close();
    if (oldKeys === undefined) delete process.env.SKSK_API_KEYS; else process.env.SKSK_API_KEYS = oldKeys;
    if (oldBindings === undefined) delete process.env.SKSK_SHOP_KEY_BINDINGS; else process.env.SKSK_SHOP_KEY_BINDINGS = oldBindings;
  }
});


test('IPv4-mapped IPv6 shares equivalent IPv4 buckets without collapsing clients', () => {
  const limiter = createRateLimiter({ windowMs: 60_000, max: 2, maxBuckets: 20, sweepMs: 60_000 });
  try {
    for (const ip of ['::ffff:203.0.113.1', '203.0.113.1']) {
      const response = res(); let ran = false;
      limiter(req({}, ip), response, () => { ran = true; });
      assert.equal(ran, true);
    }
    const blocked = res(); let blockedRan = false;
    limiter(req({}, '::ffff:203.0.113.1'), blocked, () => { blockedRan = true; });
    assert.equal(blockedRan, false);
    assert.equal(blocked.statusCode, 429);
    const distinct = res(); let distinctRan = false;
    limiter(req({}, '::ffff:203.0.113.2'), distinct, () => { distinctRan = true; });
    assert.equal(distinctRan, true);
    assert.equal(limiter.bucketCount(), 2);
  } finally { limiter.close(); }
});

test('shared auth bridge retries 401 only once and does not reprompt on a second 401', async () => {
  const storage = new Map();
  const requests = [];
  let promptCount = 0;
  const window = {
    sessionStorage: {
      getItem: key => storage.get(key) || null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key)
    },
    prompt: () => { promptCount++; return 'replacement-key'; },
    fetch: async (_url, options) => {
      requests.push(options.headers.get('X-SKSK-API-Key'));
      return { status: 401 };
    }
  };
  const source = fs.readFileSync(path.join(__dirname, '../public/js/sksk-auth.js'), 'utf8');
  vm.runInNewContext(source, { window, Headers });
  window.SKSKAuth.setKey('old-key');
  const response = await window.SKSKAuth.request('/api/fleet/roster');
  assert.equal(response.status, 401);
  assert.equal(promptCount, 1);
  assert.deepEqual(requests, ['old-key', 'replacement-key']);
});

// Queue item 3 (Dec 22 2026): an invalid AI_RATE_LIMIT_MAX used to disable
// limiting (0 of 50 blocked). It must fall back to the safe default of 20.
test('AI limiter fails closed on an invalid AI_RATE_LIMIT_MAX', () => {
  const saved = { max: process.env.AI_RATE_LIMIT_MAX, win: process.env.AI_RATE_LIMIT_WINDOW_MS };
  for (const bad of ['abc', '0', '-5', 'Infinity', 'NaN']) {
    process.env.AI_RATE_LIMIT_MAX = bad;
    process.env.AI_RATE_LIMIT_WINDOW_MS = 'garbage';
    const limiter = createRateLimiter();
    try {
      const request = req({ Authorization: 'Bearer shop-secret' });
      let blocked = 0;
      for (let i = 0; i < 50; i++) {
        const response = res();
        limiter(request, response, () => {});
        if (response.statusCode === 429) blocked += 1;
      }
      assert.equal(blocked, 30, `AI_RATE_LIMIT_MAX=${bad} should use the default 20`);
    } finally { limiter.close(); }
  }
  if (saved.max === undefined) delete process.env.AI_RATE_LIMIT_MAX; else process.env.AI_RATE_LIMIT_MAX = saved.max;
  if (saved.win === undefined) delete process.env.AI_RATE_LIMIT_WINDOW_MS; else process.env.AI_RATE_LIMIT_WINDOW_MS = saved.win;
});

test('AI limiter still honors a valid AI_RATE_LIMIT_MAX from the environment', () => {
  const saved = process.env.AI_RATE_LIMIT_MAX;
  process.env.AI_RATE_LIMIT_MAX = '3';
  const limiter = createRateLimiter();
  try {
    const request = req({ Authorization: 'Bearer shop-secret' });
    const codes = [];
    for (let i = 0; i < 5; i++) { const response = res(); limiter(request, response, () => {}); codes.push(response.statusCode === 429); }
    assert.deepEqual(codes, [false, false, false, true, true]);
  } finally {
    limiter.close();
    if (saved === undefined) delete process.env.AI_RATE_LIMIT_MAX; else process.env.AI_RATE_LIMIT_MAX = saved;
  }
});
