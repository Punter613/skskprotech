'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const checker = path.resolve(__dirname, '../scripts/check-js-syntax.js');
for (const kind of ['missing', 'valid', 'invalid', 'directory-link', 'dangling-link', 'file-link', 'fifo']) {
  test('syntax checker: ' + kind, t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sksk-syntax-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const api = path.join(root, 'api');
    if (kind !== 'missing') fs.mkdirSync(api);
    if (kind === 'valid' || kind === 'invalid') {
      fs.writeFileSync(path.join(api, 'x.js'), kind === 'valid' ? 'const x = 1;' : 'const =');
    } else if (kind === 'directory-link') {
      fs.symlinkSync('.', path.join(api, 'link'), 'dir');
    } else if (kind === 'dangling-link') {
      fs.symlinkSync('absent', path.join(api, 'link'));
    } else if (kind === 'file-link') {
      fs.writeFileSync(path.join(root, 'target.js'), 'const x = 1;');
      fs.symlinkSync('../target.js', path.join(api, 'link.js'));
    } else if (kind === 'fifo') {
      const fifo = spawnSync('mkfifo', [path.join(api, 'fifo')], { cwd: root, timeout: 5000 });
      assert.ifError(fifo.error);
      assert.equal(fifo.status, 0);
      assert.ok(fs.lstatSync(path.join(api, 'fifo')).isFIFO());
    }
    const result = spawnSync(process.execPath, [checker], { cwd: root, encoding: 'utf8', timeout: 10000 });
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    assert.equal(result.status, ['missing', 'valid'].includes(kind) ? 0 : 1, result.stderr);
    if (kind.endsWith('-link')) assert.ok(result.stderr.includes('Symbolic link: ' + path.join('api', kind === 'file-link' ? 'link.js' : 'link')), result.stderr);
    if (kind === 'missing' || kind === 'valid') assert.match(result.stdout, new RegExp('passed for ' + (kind === 'missing' ? 0 : 1) + ' JavaScript'));
    if (kind === 'invalid') assert.match(result.stderr, /Syntax check failed for 1 JavaScript/);
    if (kind === 'fifo') {
      assert.ok(result.stderr.includes('Unsupported filesystem entry: ' + path.join('api', 'fifo')), result.stderr);
      assert.equal(result.status, 1);
    }
  });
}

test('syntax checker: child timeout', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sksk-syntax-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'api'));
  fs.writeFileSync(path.join(root, 'api', 'x.js'), 'const x = 1;');
  const preload = path.join(root, 'preload.cjs');
  fs.writeFileSync(preload, `
    const assert = require('node:assert/strict');
    require('node:child_process').spawnSync = (cmd, args, opts) => {
      assert.equal(cmd, process.execPath);
      assert.deepEqual(args, ['--check', 'api/x.js']);
      assert.equal(opts.timeout, 10000);
      return { status: null, signal: 'SIGTERM',
        error: Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }) };
    };
  `);
  const result = spawnSync(process.execPath, ['--require', preload, checker],
    { cwd: root, encoding: 'utf8', timeout: 10000 });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Syntax check failed for 1 JavaScript/);
});
