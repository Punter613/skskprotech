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

});

// Fail closed: CI tools must be installed from the committed lockfile,
// not resolved by npx (even a versioned npx can fetch unlocked transitives).
function mutableToolReferences(source) {
  return source.split('\n').flatMap((line, i) => {
    if (/^\s*#/.test(line)) return [];
    const bad = /\b(?:npx|bunx|dlx)\b|\bnpm\s+(?:exec|x)\b/.test(line) || /\brustup\s+(?:default|toolchain\s+install)\s+(?!\d+\.\d+\.\d+(?:\s|$))\S+/.test(line);
    return bad ? [`line ${i+1}: ${line.trim()}`] : [];
  });
}
test('workflow tools use lockfile installs and exact Rust toolchains', () => {
  const files = ['workflows','actions'].flatMap(d => walk(path.join(root,'.github',d))).filter(f => /\.ya?ml$/.test(f));
  assert.deepEqual(files.flatMap(f => mutableToolReferences(fs.readFileSync(f,'utf8')).map(m => `${path.relative(root,f)}: ${m}`)), []);
  const scraper = fs.readFileSync(path.join(root,'.github/workflows/lemon_scraper.yaml'),'utf8');
  assert.match(scraper, /run: rustup default \d+\.\d+\.\d+\s*$/m);
});
test('mutable tool guard rejects synthetic invocations', () => {
  for (const sample of ['run: npx foo','run: npx @scope/tool','run: |\n  npx \\\n    --package foo tool','run: npm exec -- npx foo','run: npm exec -- foo','run: npm x foo','run: pnpm dlx foo','run: yarn dlx foo','run: bunx foo','run: rustup default stable','run: rustup toolchain install nightly']) {
    assert.ok(mutableToolReferences(sample).length, sample);
  }
  assert.deepEqual(mutableToolReferences('run: ./node_modules/.bin/spectral lint openapi.yaml\nrun: rustup default 1.100.0'), []);
});


test('all workflows declare explicit read-only repository permissions', () => {
  const files = walk(path.join(root,'.github/workflows')).filter(f => /\.ya?ml$/.test(f));
  assert.ok(files.length > 0);
  const bad = files.filter(f => {
    const source = fs.readFileSync(f,'utf8');
    const blocks = [...source.matchAll(/^permissions:[ \t]*\n((?:[ \t]+[^\n]+\n)*)/gm)];
    return blocks.length !== 1 || blocks[0][1].trim() !== 'contents: read' || /^[ \t]+permissions:/m.test(source);
  });
  assert.deepEqual(bad.map(f => path.relative(root,f)), []);
});
