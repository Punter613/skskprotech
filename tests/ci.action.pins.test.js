const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = process.env.SKSK_ACTION_PIN_ROOT || path.resolve(__dirname, '..');
function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(dir,e.name)) : [path.join(dir,e.name)]);
}
test('external workflow and composite action references are immutable', () => {
  const files = ['workflows','actions'].flatMap(d => walk(path.join(root,'.github',d))).filter(f => /\.ya?ml$/.test(f));
  const bad = []; let count = 0;
  for (const file of files) {
    for (const m of fs.readFileSync(file,'utf8').matchAll(/^\s*(?:-\s*)?uses:\s*['"]?([^\s'"#]+)['"]?/gm)) {
      if (m[1].startsWith('./')) continue;
      count++;
      if (!/^[^@]+@[0-9a-f]{40}$/.test(m[1])) bad.push(`${path.relative(root,file)}: ${m[1]}`);
    }
  }
  assert.ok(count > 0, 'no external actions scanned');
  assert.deepEqual(bad, []);
});

test('Spectral is an exact lockfile dependency invoked locally in CI', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root,'package.json'),'utf8'));
  const lock = JSON.parse(fs.readFileSync(path.join(root,'package-lock.json'),'utf8'));
  const version = pkg.devDependencies?.['@stoplight/spectral-cli'];
  assert.match(version || '', /^\d+\.\d+\.\d+$/);
  assert.equal(lock.packages[''].devDependencies['@stoplight/spectral-cli'], version);
  const entry = lock.packages['node_modules/@stoplight/spectral-cli'];
  assert.equal(entry.version, version);
  assert.match(entry.integrity, /^sha512-/);
  const ci = fs.readFileSync(path.join(root,'.github/workflows/ci.yaml'),'utf8');
  assert.match(ci, /run: \.\/node_modules\/\.bin\/spectral lint openapi\.yaml --ruleset \.spectral\.yaml --format pretty/);
  assert.doesNotMatch(ci, /\bnpx\b[^\n]*spectral/);
});
