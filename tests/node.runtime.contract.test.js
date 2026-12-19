'use strict';
// WF-006 / INF-003: the declared Node runtime must cover every locked production dependency.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const readJson = rel => JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'));

// Smallest Node version a range admits, as [major, minor, patch]. Fails closed on unknown syntax.
function minVersion(range) {
  const alts = String(range).split('||').map(alt => {
    const m = /^\s*(?:>=|\^|~|=)?\s*v?(\d+)(?:\.(\d+|x|\*))?(?:\.(\d+|x|\*))?(?:\s+<\S+)?\s*$/.exec(alt);
    if (!m) throw new Error('Unsupported engines.node range: ' + range);
    const n = s => (s === undefined || s === 'x' || s === '*') ? 0 : Number(s);
    return [Number(m[1]), n(m[2]), n(m[3])];
  });
  return alts.sort(cmp)[0];
}
function cmp(a, b) { for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i]; return 0; }
const fmt = v => v.join('.');

const pkg = readJson('package.json');
const lock = readJson('package-lock.json');
const declared = minVersion(pkg.engines && pkg.engines.node);
const manifests = ['package.json', 'api/package.json'].filter(f => fs.existsSync(path.join(root, f)));

function productionFloor() {
  let floor = [0, 0, 0]; const setters = [];
  for (const [key, entry] of Object.entries(lock.packages || {})) {
    if (!key || entry.dev || entry.link) continue;
    const node = entry.engines && !Array.isArray(entry.engines) ? entry.engines.node : undefined;
    if (!node) continue;
    const min = minVersion(node);
    const c = cmp(min, floor);
    if (c > 0) { floor = min; setters.length = 0; }
    if (c >= 0) setters.push(key.replace(/^.*node_modules\//, '') + '@' + entry.version);
  }
  return { floor, setters };
}

test('range parser reads lower bounds and fails closed', () => {
  assert.deepEqual(minVersion('>=22.0.0'), [22, 0, 0]);
  assert.deepEqual(minVersion('>= 0.10'), [0, 10, 0]);
  assert.deepEqual(minVersion('^20.19.0 || >=22.12.0'), [20, 19, 0]);
  assert.deepEqual(minVersion('>=14.0'), [14, 0, 0]);
  assert.throws(() => minVersion('latest'), /Unsupported/);
});

test('lockfile v3 root metadata matches package.json engines', () => {
  assert.ok(lock.lockfileVersion >= 2, 'lockfile must carry a packages map');
  assert.deepEqual(lock.packages[''].engines, pkg.engines);
  for (const dep of Object.keys(pkg.dependencies || {})) assert.ok(lock.packages['node_modules/' + dep], 'unlocked dependency ' + dep);
});

test('engines.node covers every locked production dependency', () => {
  const { floor, setters } = productionFloor();
  assert.ok(floor[0] >= 22, 'expected the Supabase client to set a Node 22 floor, got ' + fmt(floor));
  for (const f of manifests) {
    const min = minVersion(readJson(f).engines && readJson(f).engines.node);
    assert.ok(cmp(min, floor) >= 0, `${f} engines.node ${fmt(min)} is below ${fmt(floor)} required by ${setters.join(', ')}`);
  }
});

test('version files and README agree with engines.node', () => {
  for (const f of ['.nvmrc', '.node-version']) {
    const file = path.join(root, f);
    if (!fs.existsSync(file)) continue;
    assert.ok(cmp(minVersion(fs.readFileSync(file, 'utf8').trim()), declared) >= 0, f + ' is below engines.node');
  }
  const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
  const m = /Runtime: Node\.js (>=\d+\.\d+\.\d+)/.exec(readme);
  assert.ok(m, 'README must state the Node runtime');
  assert.equal(m[1], pkg.engines.node);
});

test('CI installs are frozen and deterministic runtime lanes explicitly select Node 22', () => {
  const dir = path.join(root, '.github', 'workflows');
  for (const file of fs.readdirSync(dir).filter(f => /\.ya?ml$/.test(f))) {
    const source = fs.readFileSync(path.join(dir, file), 'utf8');
    assert.doesNotMatch(source, /\bnpm\s+(?:install|i|add|update|up)\b/, file + ': non-frozen install');
    if (/\bnpm\s+ci\b/.test(source)) {
      assert.match(source, /node-version:\s*['"]?22['"]?\s*$/m, file + ': explicit Node 22');
      assert.doesNotMatch(source, /npm\s+ci[^\n]*\|\|/, file + ': install fallback');
    }
  }
  const action = fs.readFileSync(path.join(root, '.github/actions/ci-runtime/action.yml'), 'utf8');
  assert.match(action, /node-version:\s*['"]?22['"]?\s*$/m);
  assert.match(action, /run: npm ci --ignore-scripts/);
  assert.doesNotMatch(action, /\bnpm\s+(?:install|i|add|update|up)\b/);
});

// Every `node-version:` line in a workflow/action file, with its 1-based line number.
function nodeVersionPins(text) {
  const pins = [];
  String(text).split(/\r?\n/).forEach((line, index) => {
    const match = line.match(/^\s*node-version\s*:\s*(.*?)\s*(?:#.*)?$/);
    if (match) pins.push({ line: index + 1, value: match[1].replace(/^['"]|['"]$/g, '') });
  });
  return pins;
}

test('every node-version pin in .github selects Node 22, not just one per file', () => {
  const files = [];
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.ya?ml$/.test(entry.name)) files.push(full);
    }
  };
  walk(path.join(root, '.github'));
  let total = 0;
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    const rel = path.relative(root, file);
    for (const pin of nodeVersionPins(text)) {
      total += 1;
      assert.equal(pin.value, '22', `${rel}:${pin.line} pins node-version ${pin.value}`);
    }
    assert.doesNotMatch(text, /node-version-file\s*:/, `${rel} must pin node-version explicitly`);
  }
  assert.ok(total > 0, 'expected at least one node-version pin');
});

test('per-line pin check flags a second setup-node at another version', () => {
  const sample = ["      - uses: actions/setup-node@x", "        with:", "          node-version: '22'", "      - uses: actions/setup-node@x", "        with:", "          node-version: 24 # newer"].join('\n');
  assert.deepEqual(nodeVersionPins(sample).filter(pin => pin.value !== '22'), [{ line: 6, value: '24' }]);
});
