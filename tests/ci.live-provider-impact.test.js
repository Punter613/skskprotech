'use strict';

// Hermetic tests for scripts/ci/live-provider-impact.js. Every case builds
// fixture commits in a throwaway git repository under the OS temp dir; no
// network, no access to this repository's history.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'ci', 'live-provider-impact.js');
const { classify, scanSource, LIVE, NA } = require(SCRIPT);

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
  GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  GIT_TERMINAL_PROMPT: '0'
};

function sh(repo, args) {
  const r = spawnSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: repo, encoding: 'utf8', env: GIT_ENV });
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + ': ' + r.stderr);
  return r.stdout.trim();
}

function lock(overrides = {}) {
  const packages = {
    '': { name: 'fixture', version: '1.0.0', dependencies: { 'groq-sdk': '^1.0.0', jsonwebtoken: '^9.0.0', esbuildish: '^1.0.0' } },
    'node_modules/groq-sdk': { version: '1.0.0', dependencies: { 'node-fetch': '^2.0.0' } },
    'node_modules/node-fetch': { version: '2.7.0', dependencies: { 'whatwg-url': '^5.0.0' }, peerDependencies: { encoding: '^0.1.0' }, peerDependenciesMeta: { encoding: { optional: true } } },
    // Nested copy wins for node-fetch (npm/Node resolution); the hoisted copy is shadowed and unused.
    'node_modules/node-fetch/node_modules/whatwg-url': { version: '5.0.0' },
    'node_modules/whatwg-url': { version: '14.0.0' },
    'node_modules/jsonwebtoken': { version: '9.0.3', dependencies: { semver: '^7.5.4' } },
    'node_modules/semver': { version: '7.8.5' },
    'node_modules/esbuildish': { version: '1.0.0', hasInstallScript: true }
  };
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete packages[k]; else packages[k] = v;
  }
  return JSON.stringify({ name: 'fixture', version: '1.0.0', lockfileVersion: 3, requires: true, packages }, null, 2) + '\n';
}

const BASE_FILES = {
  'package.json': JSON.stringify({ name: 'fixture', version: '1.0.0', dependencies: { 'groq-sdk': '^1.0.0', jsonwebtoken: '^9.0.0' } }, null, 2) + '\n',
  'package-lock.json': lock(),
  'api/server.js': "'use strict';\nconst Groq = require('groq-sdk');\nconst app = require('../src/app');\nmodule.exports = { Groq, app };\n",
  'api/.render-preview-trigger': 'Render preview trigger\nreason: base\n',
  'src/app.js': "'use strict';\nconst path = require('node:path');\nconst { Worker } = require('worker_threads');\n// these paths still require a valid candidate\nmodule.exports = { path, Worker };\n",
  'README.md': '# Fixture\n',
  'docs/guide.md': 'guide\n',
  'docs/diagram.svg': '<svg/>\n',
  'tests/unit.test.js': "require('node:test')('ok', () => {});\n",
  'tests/fixtures/canary.json': '{"prompt":"clunk"}\n',
  '.github/workflows/live.yml': 'on: pull_request\njobs:\n  live:\n    steps:\n      - run: curl --data @tests/fixtures/canary.json "$PREVIEW_URL/api/translate"\n',
  'render-build.sh': '#!/bin/sh\nnpm ci\n'
};

let repo; let base;

function commitFrom(from, changes, message = 'change') {
  sh(repo, ['checkout', '-q', '--detach', from]);
  for (const [p, content] of Object.entries(changes)) {
    const abs = path.join(repo, p);
    if (content === null) { sh(repo, ['rm', '-q', p]); continue; }
    if (content && content.renameTo) { fs.mkdirSync(path.dirname(path.join(repo, content.renameTo)), { recursive: true }); sh(repo, ['mv', p, content.renameTo]); continue; }
    if (content && content.symlinkTo) { fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.symlinkSync(content.symlinkTo, abs); continue; }
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  sh(repo, ['add', '-A']);
  sh(repo, ['commit', '-q', '--allow-empty', '-m', message]);
  return sh(repo, ['rev-parse', 'HEAD']);
}

test.before(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'live-impact-'));
  sh(repo, ['init', '-q', '-b', 'main']);
  for (const [p, c] of Object.entries(BASE_FILES)) {
    fs.mkdirSync(path.dirname(path.join(repo, p)), { recursive: true });
    fs.writeFileSync(path.join(repo, p), c);
  }
  sh(repo, ['add', '-A']);
  sh(repo, ['commit', '-q', '-m', 'base']);
  base = sh(repo, ['rev-parse', 'HEAD']);
});

test.after(() => { if (repo) fs.rmSync(repo, { recursive: true, force: true }); });

function run(head, b = base) { return classify({ repo, base: b, head }); }
function expectLive(r, re) {
  assert.equal(r.decision, LIVE, JSON.stringify(r, null, 2));
  if (re) assert.ok(r.reasons.some(x => re.test(x)), 'reasons ' + JSON.stringify(r.reasons) + ' should match ' + re);
}

test('docs-only change is NOT_APPLICABLE', () => {
  const r = run(commitFrom(base, { 'README.md': '# Fixture v2\n', 'docs/guide.md': 'guide v2\n', 'docs/diagram.svg': '<svg id="2"/>\n', 'notes/ADR-1.md': 'adr\n' }));
  assert.equal(r.decision, NA, JSON.stringify(r));
  assert.deepEqual([...new Set(r.files.map(f => f.class))], ['docs']);
});

test('tests-only change is NOT_APPLICABLE', () => {
  const r = run(commitFrom(base, { 'tests/unit.test.js': "require('node:test')('ok2', () => {});\n", 'tests/new.test.js': '// new\n' }));
  assert.equal(r.decision, NA, JSON.stringify(r));
});

test('classifier source is not itself a consumer of the whole test directory', () => {
  const classifierPath = 'scripts/ci/live-provider-impact.js';
  const source = fs.readFileSync(SCRIPT, 'utf8');
  const actual = commitFrom(base, { [classifierPath]: source });
  const unitChange = commitFrom(actual, { 'tests/unit.test.js': '// updated deterministic unit\n' });
  const r = run(unitChange, actual);
  assert.equal(r.decision, NA, JSON.stringify(r, null, 2));
  // The classifier change itself is still runtime-impacting, not allowlisted.
  expectLive(run(actual), /scripts\/ci\/live-provider-impact\.js/);
  // Genuine consumers remain protected even with the entire classifier in the corpus.
  expectLive(run(commitFrom(actual, { 'tests/fixtures/canary.json': '{"prompt":"other"}\n' }), actual), /protected test file .*live\.yml/);
  const actualConsumer = commitFrom(actual, { [classifierPath]: source + '\nrequire("../../tests/unit.test.js");\n' });
  expectLive(run(commitFrom(actualConsumer, { 'tests/unit.test.js': '// real consumer\n' }), actualConsumer), /protected test file .*live-provider-impact\.js/);
});

test('other test-directory references remain conservatively protected', () => {
  for (const [consumer, content] of Object.entries({
    '.github/workflows/directory.yml': 'steps:\n  - run: node --test tests/\n',
    'scripts/fixture-loader.js': 'const glob = "tests/**";\n',
    'src/test-loader.js': 'const file = path.join(root, "tests", dynamicName);\n'
  })) {
    const consumerBase = commitFrom(base, { [consumer]: content });
    const changed = commitFrom(consumerBase, { 'tests/unit.test.js': '// unit changed\n' });
    expectLive(run(changed, consumerBase), /protected test file/);
  }
});

test('render preview trigger only is NOT_APPLICABLE', () => {
  const r = run(commitFrom(base, { 'api/.render-preview-trigger': 'Render preview trigger\nreason: bump\n' }));
  assert.equal(r.decision, NA, JSON.stringify(r));
  assert.equal(r.files[0].class, 'render-trigger');
});

test('src change is LIVE', () => {
  expectLive(run(commitFrom(base, { 'src/app.js': BASE_FILES['src/app.js'] + '// edit\n' })), /src\/app\.js .*not on the allowlist/);
});

test('package.json change is LIVE', () => {
  expectLive(run(commitFrom(base, { 'package.json': BASE_FILES['package.json'].replace('1.0.0', '1.0.1') })), /package\.json/);
});

test('.github change is LIVE, including markdown under .github', () => {
  expectLive(run(commitFrom(base, { '.github/workflows/live.yml': BASE_FILES['.github/workflows/live.yml'] + '# x\n' })), /\.github/);
  expectLive(run(commitFrom(base, { '.github/WAIVER.md': 'policy\n' })), /\.github\/WAIVER\.md/);
});

test('unknown and runtime-adjacent paths are LIVE', () => {
  expectLive(run(commitFrom(base, { 'render-build.sh': '#!/bin/sh\nnpm ci --omit=dev\n' })), /render-build\.sh/);
  expectLive(run(commitFrom(base, { 'brand-new/thing.txt': 'x\n' })), /brand-new/);
  expectLive(run(commitFrom(base, { 'api/NOTES.md': 'api docs are runtime-tree\n' })), /api\/NOTES\.md/);
  expectLive(run(commitFrom(base, { 'public/help.md': 'served statically\n' })), /public\/help\.md/);
  expectLive(run(commitFrom(base, { 'openapi.yaml': 'openapi: 3.0.0\n' })), /openapi\.yaml/);
});

test('mixed docs + src is LIVE', () => {
  const r = run(commitFrom(base, { 'README.md': '# v3\n', 'src/app.js': BASE_FILES['src/app.js'] + '// edit\n' }));
  expectLive(r, /src\/app\.js/);
  assert.equal(r.files.find(f => f.path === 'README.md').class, 'docs');
});

test('test fixture read by a workflow is LIVE (protected)', () => {
  expectLive(run(commitFrom(base, { 'tests/fixtures/canary.json': '{"prompt":"other"}\n' })), /protected test file .*live\.yml/);
});

test('lock bump reachable only through an unused declared dep is NOT_APPLICABLE with evidence (#333 shape)', () => {
  const r = run(commitFrom(base, { 'package-lock.json': lock({ 'node_modules/semver': { version: '7.8.6' } }), 'api/.render-preview-trigger': 'bump\n' }));
  assert.equal(r.decision, NA, JSON.stringify(r, null, 2));
  const [pkg] = r.lockfile.changedPackages;
  assert.equal(pkg.name, 'semver');
  assert.equal(pkg.from, '7.8.5');
  assert.equal(pkg.to, '7.8.6');
  assert.equal(pkg.reachable, false);
  assert.match(pkg.path, /package\.json -> jsonwebtoken -> semver/);
  assert.match(pkg.path, /jsonwebtoken is a declared dependency that no src\/ or api\/ file requires/);
});

test('lock bump of a transitive of a required dep is LIVE with the require chain', () => {
  const r = run(commitFrom(base, { 'package-lock.json': lock({ 'node_modules/node-fetch/node_modules/whatwg-url': { version: '5.0.1' } }) }));
  expectLive(r, /whatwg-url/);
  const [pkg] = r.lockfile.changedPackages;
  assert.equal(pkg.reachable, true);
  assert.equal(pkg.path, 'api/server.js -> groq-sdk -> node-fetch -> whatwg-url');
});

test('nested node_modules resolution: shadowed hoisted copy is unreachable', () => {
  const r = run(commitFrom(base, { 'package-lock.json': lock({ 'node_modules/whatwg-url': { version: '14.0.1' } }) }));
  assert.equal(r.decision, NA, JSON.stringify(r, null, 2));
  assert.match(r.lockfile.changedPackages[0].path, /no install chain from package\.json|unreachable/);
});

test('lock changes that cannot be proven are LIVE', () => {
  // Package with an install script runs during npm ci on the runtime host.
  expectLive(run(commitFrom(base, { 'package-lock.json': lock({ 'node_modules/esbuildish': { version: '1.0.1', hasInstallScript: true } }) })), /install script/);
  // Root entry mirrors package.json.
  expectLive(run(commitFrom(base, { 'package-lock.json': lock({ '': { name: 'fixture', version: '1.0.0', dependencies: { 'groq-sdk': '^1.0.1', jsonwebtoken: '^9.0.0', esbuildish: '^1.0.0' } } }) })), /root package entry/);
  // A required package missing from the lockfile breaks the proof.
  expectLive(run(commitFrom(base, { 'package-lock.json': lock({ 'node_modules/groq-sdk': undefined, 'node_modules/semver': { version: '7.8.6' } }) })), /require graph incomplete|groq-sdk/);
  // Invalid JSON.
  expectLive(run(commitFrom(base, { 'package-lock.json': '{ not json' })), /not valid JSON/);
  // Unsupported lockfile version.
  expectLive(run(commitFrom(base, { 'package-lock.json': JSON.stringify({ lockfileVersion: 1, dependencies: {} }) })), /lockfile|packages/);
  // Deleting the lockfile.
  expectLive(run(commitFrom(base, { 'package-lock.json': null })), /package-lock\.json was D/);
});

test('dynamic require anywhere in runtime code makes a lock bump LIVE', () => {
  const dyn = commitFrom(base, { 'src/loader.js': "'use strict';\nmodule.exports = name => require(name);\n" });
  const head = commitFrom(dyn, { 'package-lock.json': lock({ 'node_modules/semver': { version: '7.8.6' } }) });
  const r = run(head, dyn);
  expectLive(r, /unresolvable load.*src\/loader\.js:2 non-literal require/);
  assert.equal(r.lockfile.changedPackages[0].reachable, true);
});

test('git errors and bad shas are LIVE, never NOT_APPLICABLE', () => {
  expectLive(classify({ repo, base, head: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef' }), /classifier error/);
  expectLive(classify({ repo, base, head: 'main' }), /not a hex commit sha/);
  expectLive(classify({ repo, base, head: '' }), /missing --head/);
  expectLive(classify({ repo, base: undefined, head: base }), /missing --base/);
  expectLive(classify({ repo: os.tmpdir(), base, head: base }), /classifier error/);
  // No merge base (unrelated root commit).
  sh(repo, ['checkout', '-q', '--orphan', 'unrelated']);
  sh(repo, ['rm', '-rq', '--cached', '.']);
  fs.writeFileSync(path.join(repo, 'README.md'), '# orphan\n');
  sh(repo, ['add', 'README.md']);
  sh(repo, ['commit', '-q', '-m', 'orphan']);
  const orphan = sh(repo, ['rev-parse', 'HEAD']);
  sh(repo, ['checkout', '-q', '-f', '--detach', base]);
  sh(repo, ['clean', '-fdq']);
  expectLive(classify({ repo, base, head: orphan }), /classifier error/);
});

test('empty diff is LIVE (no vacuous exemption)', () => {
  expectLive(run(commitFrom(base, {})), /empty diff/);
});

test('deleted src file and rename into src are LIVE', () => {
  expectLive(run(commitFrom(base, { 'src/app.js': null })), /src\/app\.js \(D\)/);
  const r = run(commitFrom(base, { 'docs/guide.md': { renameTo: 'src/guide.md' } }));
  expectLive(r, /docs\/guide\.md -> src\/guide\.md \(R\d+\)/);
  expectLive(run(commitFrom(base, { 'tests/unit.test.js': { renameTo: 'api/unit.test.js' } })), /api\/unit\.test\.js/);
});

test('rename within the allowlist stays NOT_APPLICABLE; symlinks are LIVE', () => {
  const r = run(commitFrom(base, { 'docs/guide.md': { renameTo: 'docs/old/guide.md' } }));
  assert.equal(r.decision, NA, JSON.stringify(r));
  expectLive(run(commitFrom(base, { 'docs/link.md': { symlinkTo: '../src/app.js' } })), /non-regular file mode/);
});

test('require scanner: literals, ESM, and unresolvable loaders', () => {
  const r = scanSource('x.js', [
    "const a = require('a');",
    'const b = require("@s/b/sub");',
    'const c = require(`c`);',
    "import d from 'd';",
    "import 'e';",
    "export { f } from 'f';",
    "const g = await import('g');",
    '// these paths still require a valid candidate',
    'const h = require(name);',
    'const i = import(spec);',
    "const r = require; r('j');",
    "const m = module.require('k');",
    "const cr = createRequire(__filename);"
  ].join('\n'));
  assert.deepEqual(r.specs.map(s => s.spec).sort(), ['@s/b/sub', 'a', 'c', 'd', 'e', 'f', 'g', 'k']); // module.require('k') is also flagged as a loader
  const kinds = r.dynamic.map(d => d.line + ':' + d.kind);
  assert.ok(kinds.some(k => k.startsWith('9:non-literal require')), kinds.join(' | '));
  assert.ok(kinds.some(k => k.startsWith('10:non-literal import')), kinds.join(' | '));
  assert.ok(kinds.some(k => k.startsWith('11:unresolvable loader')), kinds.join(' | '));
  assert.ok(kinds.some(k => k.startsWith('12:unresolvable loader')), kinds.join(' | '));
  assert.ok(kinds.some(k => k.startsWith('13:unresolvable loader')), kinds.join(' | '));
  assert.ok(!kinds.some(k => k.startsWith('8:')), 'English "require" in a comment is not a loader');
});

test('CLI writes JSON and GITHUB_OUTPUT, exits 0 for both decisions and for bad input', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'live-impact-out-'));
  try {
    const docsHead = commitFrom(base, { 'docs/guide.md': 'cli\n' });
    const out = path.join(tmp, 'gh_output'); const json = path.join(tmp, 'out.json');
    let r = spawnSync(process.execPath, [SCRIPT, '--base', base, '--head', docsHead, '--json', json, '--repo', repo], { encoding: 'utf8', env: { ...process.env, GITHUB_OUTPUT: out } });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(fs.readFileSync(json, 'utf8')).decision, NA);
    assert.equal(JSON.parse(r.stdout).decision, NA);
    assert.match(r.stderr, /LIVE PROVIDER CHECK: NOT APPLICABLE \(/);
    assert.equal(fs.readFileSync(out, 'utf8'), 'live_required=false\ndecision=NOT_APPLICABLE\n');

    fs.writeFileSync(out, '');
    r = spawnSync(process.execPath, [SCRIPT, '--base', base, '--head', 'nope', '--repo', repo], { encoding: 'utf8', env: { ...process.env, GITHUB_OUTPUT: out } });
    assert.equal(r.status, 0);
    assert.equal(JSON.parse(r.stdout).decision, LIVE);
    assert.equal(fs.readFileSync(out, 'utf8'), 'live_required=true\ndecision=LIVE_REQUIRED\n');

    fs.writeFileSync(out, '');
    r = spawnSync(process.execPath, [SCRIPT, '--bogus'], { encoding: 'utf8', env: { ...process.env, GITHUB_OUTPUT: out } });
    assert.equal(r.status, 0);
    assert.equal(JSON.parse(r.stdout).decision, LIVE);
    assert.match(fs.readFileSync(out, 'utf8'), /^live_required=true\n/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('workflow wiring preserves startup and only exempts explicit unaffected live canaries', () => {
  const fs = require('node:fs');
  const lanes = {
    'provider-runtime.yml': 'Exercise real Translate provider path',
    'source-resilience-runtime.yaml': 'Prove Diagnose survives optional manual provider outage',
    'component-applicability-runtime.yaml': 'Prove manual configuration cannot become unqualified component diagnosis',
    'dtc-provenance-runtime.yaml': 'Prove mixed DTC provenance on real Diagnose route',
    'atomic-evidence-reassessment-runtime.yaml': 'Prove save-fail-closed-retry idempotency on live preview'
  };
  for (const [file, name] of Object.entries(lanes)) {
    const yaml = fs.readFileSync('.github/workflows/' + file, 'utf8');
    const step = label => yaml.split('      - name: ' + label + '\n')[1]?.split('\n      - name: ')[0];
    const classifier = step('Classify live provider impact');
    assert.ok(classifier, file);
    assert.ok(classifier.includes('git show "$BASE_SHA:scripts/ci/live-provider-impact.js"'), file);
    assert.ok(classifier.includes("echo 'live_required=true'"), file);
    assert.ok(step(name).includes("steps.live_impact.outputs.live_required != 'false'"), file);
    assert.ok(step('Report unaffected live provider canary').includes('NOT_APPLICABLE'), file);
    assert.ok(step('Checkout exact candidate for CI runtime').includes('fetch-depth: 0'), file);
    assert.ok(!classifier.includes('--depth=1'), file);
    assert.ok(!step('Start exact-head CI backend').includes('live_impact'), file);
    assert.ok(!step('Wait for exact Render preview head').includes('live_impact'), file);
    for (const flag of yaml.matchAll(/^      (ISOLATED_RUNTIME_\d+):/gm)) {
      assert.ok(classifier.includes("env." + flag[1] + " != 'true'"), file);
    }
  }
});
