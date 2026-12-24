'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const bootstrap = `
const Module = require('node:module');
const load = Module._load;
Module._load = function(id, parent, ...rest) {
  if (id === 'dotenv') return { config() {} };
  if (id === '../src/services/db_keepawake') return { startKeepAwakeLoop() {} };
  return load.call(this, id, parent, ...rest);
};
const http = require('node:http');
const listen = http.Server.prototype.listen;
http.Server.prototype.listen = function(port, cb) {
  return listen.call(this, 0, '127.0.0.1', () => { console.log('TEST_PORT=' + this.address().port); if (cb) cb(); });
};
require('./api/server.js');
`;

test('PR-F: the real server redirects legacy /index.html to /lifecycle and never serves it', async () => {
  const env = { PATH: process.env.PATH || '', NODE_ENV: 'test', PORT: '0', SKSK_REQUIRE_AUTH: 'true',
    SKSK_API_KEYS: 'synthetic-shop-key', SKSK_SHOP_KEY_BINDINGS: '{"synthetic-shop-key":"shop_test"}' };
  const child = spawn(process.execPath, ['-e', bootstrap], { cwd: root, env });
  let output = '';
  child.stdout.on('data', d => { output += d; });
  child.stderr.on('data', d => { output += d; });
  const closed = new Promise(resolve => child.once('close', resolve));
  try {
    const port = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('startup timeout: ' + output)), 15000);
      const check = () => { const m = output.match(/TEST_PORT=([0-9]+)/); if (m) { clearTimeout(timer); resolve(m[1]); } };
      child.stdout.on('data', check);
      child.once('exit', () => { clearTimeout(timer); reject(new Error('exited: ' + output)); });
      check();
    });
    const base = 'http://127.0.0.1:' + port;
    // Literal, percent-encoded and trailing-slash forms (Dot, PR-F-01) never
    // serve the legacy page or its diag-estimate-lifecycle.js handler.
    for (const legacyPath of ['/index.html', '/%69ndex.html', '/index%2ehtml', '/INDEX.HTML', '/%69ndex%2Ehtml', '/index.html/', '/index.html?job=1']) {
      const legacy = await fetch(base + legacyPath, { redirect: 'manual' });
      const body = await legacy.text();
      assert.doesNotMatch(body, /diag-estimate-lifecycle/, legacyPath);
      assert.ok([301, 404].includes(legacy.status), legacyPath + ' -> ' + legacy.status);
      if (legacy.status === 301) assert.equal(legacy.headers.get('location'), '/lifecycle', legacyPath);
    }
    const literal = await fetch(base + '/index.html', { redirect: 'manual' });
    assert.equal(literal.status, 301);
    const front = await fetch(base + '/lifecycle');
    assert.equal(front.status, 200);
    assert.match(await front.text(), /id="jobBadge"/);
  } finally {
    child.kill('SIGKILL');
    await closed;
  }
});

test('PR-F: Pages has a 404 page, so unknown paths stop falling back to the legacy index.html', () => {
  const page = fs.readFileSync(path.join(root, 'public/404.html'), 'utf8');
  assert.match(page, /href="\/lifecycle"/);
  assert.doesNotMatch(page, /<script/i);
});

test('PR-F: the Pages redirect sends /index.html to /lifecycle before any other rule', () => {
  const rules = fs.readFileSync(path.join(root, 'public/_redirects'), 'utf8')
    .split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#'));
  assert.equal(rules[0], '/index.html /lifecycle 301');
});
