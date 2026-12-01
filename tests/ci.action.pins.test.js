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
