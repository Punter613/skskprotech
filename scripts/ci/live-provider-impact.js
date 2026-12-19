#!/usr/bin/env node
'use strict';

// Live provider impact classifier (fail-closed).
//
// Decides whether a diff can affect the live AI-provider canaries that share
// one free Groq/Gemini key. The answer is LIVE_REQUIRED unless EVERY changed
// path is on a small ALLOWLIST of provably irrelevant paths (never a denylist),
// and any lockfile change is proven unreachable from the server's runtime
// require graph. Every internal error, unparseable input, or unknown case
// yields LIVE_REQUIRED with the reason. The script always exits 0 after it
// has produced a decision, so a classifier bug can only ever cost a quota call,
// never skip a live check.
//
// Usage:
//   node scripts/ci/live-provider-impact.js --base <sha> --head <sha> [--json out.json] [--repo <dir>]
//
// Output (stdout and --json): {decision, reasons, files, lockfile}
// GITHUB_OUTPUT (when set): live_required=true|false and decision=...
// Workflows must gate on `live_required != 'false'` so a missing output runs live.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { builtinModules } = require('node:module');

const LIVE = 'LIVE_REQUIRED';
const NA = 'NOT_APPLICABLE';
const SHA_RE = /^[0-9a-f]{7,64}$/i;
const MAX_BUFFER = 256 * 1024 * 1024;
const RUNTIME_ROOTS = ['src', 'api']; // runtime code: api/server.js and everything under src/
const RUNTIME_CODE_EXT = /\.(?:c|m)?js$/;
// Text a workflow, the runtime, or a workflow-invoked script could use to read a test file.
const TEST_REFERENCE_ROOTS = ['.github', 'src', 'api', 'scripts'];
// Keep this policy prefix out of the path-reference scanner's own literal corpus.
// The classifier stays in the scanned corpus; real references inside it still protect tests.
const TEST_TREE_PREFIX = 'tests' + path.posix.sep;
const REGULAR_MODES = new Set(['000000', '100644', '100755']);
const BUILTINS = new Set(builtinModules.flatMap(m => [m, m.replace(/^node:/, '')]));

// ---------------------------------------------------------------------------
// ALLOWLIST. Anything not matched here is LIVE. Each entry is justified.
// ---------------------------------------------------------------------------

// 1. Markdown documentation outside runtime and CI trees.
//    Nothing in src/, api/, scripts/ or .github/ reads *.md files (no fs reads of
//    .md in runtime code; workflows only echo the name of .github/*.md files).
//    Excluded on purpose:
//      src/**, api/**   runtime trees; api/*.md is also a runtime-hygiene workflow
//                       path filter (api/RUNTIME_HYGIENE_*.md), so it stays LIVE.
//      public/**        served verbatim by express.static, so it is runtime output.
//      .github/**       workflow lane; waiver docs there are policy, keep LIVE.
//      node_modules     never committed; if it ever is, it is not documentation.
function isDocsMarkdown(p) {
  if (!/\.md$/i.test(p)) return false;
  return !/^(?:src|api|public|\.github|node_modules)\//.test(p) && !p.includes('/node_modules/');
}

// 2. docs/** (any file type). The directory is reference material only: nothing
//    in src/, api/, scripts/, openapi.yaml, render-build.sh or .github reads docs/.
function isDocsTree(p) {
  return p.startsWith('docs/') && !p.includes('/node_modules/');
}

// 3. The test directory tree EXCEPT any file that a workflow, runtime code, or a script names
//    (full path, path without extension, basename, or an enclosing directory
//    glob). Deterministic test suites run on every PR regardless of this gate, so
//    a test-only change is exercised by deterministic CI; a test file a workflow
//    or runtime reads directly might be a canary fixture or a runtime-loaded
//    helper, so it stays LIVE. See protectedTestReason().
function isTestsTree(p) {
  return p.startsWith(TEST_TREE_PREFIX);
}

// 4. api/.render-preview-trigger. A timestamp/reason note written by
//    scripts/bump-render-preview-trigger.js only to make Render notice changes
//    outside its api/ root directory. No code reads it (only a filename check in
//    deterministic CI tests). Changing it redeploys the same code.
const RENDER_TRIGGER = 'api/.render-preview-trigger';

// 5. package-lock.json, ONLY after the reachability proof in analyzeLockfile().
const LOCKFILE = 'package-lock.json';

// ---------------------------------------------------------------------------

function makeGit(repo) {
  return function git(args, opts = {}) {
    const res = spawnSync('git', ['-c', 'core.quotepath=off', ...args], {
      cwd: repo,
      encoding: opts.encoding === 'buffer' ? null : (opts.encoding || 'utf8'),
      input: opts.input,
      maxBuffer: MAX_BUFFER,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' }
    });
    if (res.error) throw new Error('git ' + args[0] + ' failed: ' + res.error.message);
    if (res.status !== 0) {
      const err = Buffer.isBuffer(res.stderr) ? res.stderr.toString('utf8') : String(res.stderr || '');
      throw new Error('git ' + args.join(' ') + ' exited ' + res.status + ': ' + err.trim().split('\n')[0]);
    }
    return res.stdout;
  };
}

function resolveCommit(git, label, sha) {
  if (typeof sha !== 'string' || !sha) throw new Error('missing --' + label + ' sha');
  if (!SHA_RE.test(sha)) throw new Error('--' + label + ' is not a hex commit sha: ' + JSON.stringify(sha));
  return git(['rev-parse', '--verify', '--quiet', sha + '^{commit}']).trim();
}

// Parse `git diff --raw -z` (name-status plus file modes).
function parseRawDiff(buf) {
  const parts = buf.split('\0');
  if (parts[parts.length - 1] === '') parts.pop();
  const out = [];
  for (let i = 0; i < parts.length;) {
    const meta = parts[i++];
    const m = /^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ ([A-Z])(\d*)$/.exec(meta);
    if (!m) throw new Error('unparseable diff record: ' + JSON.stringify(meta));
    const [, oldMode, newMode, letter, score] = m;
    if (letter === 'R' || letter === 'C') {
      const from = parts[i++]; const to = parts[i++];
      if (from === undefined || to === undefined) throw new Error('truncated rename record');
      out.push({ status: letter + score, letter, oldMode, newMode, oldPath: from, path: to });
    } else {
      const p = parts[i++];
      if (p === undefined) throw new Error('truncated diff record');
      out.push({ status: letter, letter, oldMode, newMode, path: p });
    }
  }
  return out;
}

function listTree(git, commit, roots) {
  const out = git(['ls-tree', '-r', '-z', '--full-tree', commit, '--', ...roots]);
  return out.split('\0').filter(Boolean).map(line => {
    const tab = line.indexOf('\t');
    const [mode, type, oid] = line.slice(0, tab).split(' ');
    return { mode, type, oid, path: line.slice(tab + 1) };
  });
}

function readBlobs(git, oids) {
  if (!oids.length) return [];
  const buf = git(['cat-file', '--batch'], { input: oids.join('\n') + '\n', encoding: 'buffer' });
  const out = []; let pos = 0;
  for (const oid of oids) {
    const nl = buf.indexOf(10, pos);
    if (nl < 0) throw new Error('truncated cat-file output');
    const header = buf.slice(pos, nl).toString('utf8');
    const m = /^([0-9a-f]+) (\w+) (\d+)$/.exec(header);
    if (!m) throw new Error('cat-file could not read ' + oid + ': ' + header);
    const size = Number(m[3]);
    out.push(buf.slice(nl + 1, nl + 1 + size).toString('utf8'));
    pos = nl + 1 + size + 1;
  }
  return out;
}

function readTexts(git, commit, roots) {
  const entries = listTree(git, commit, roots).filter(e => e.type === 'blob');
  const texts = readBlobs(git, entries.map(e => e.oid));
  return entries.map((e, i) => ({ path: e.path, text: texts[i] }));
}

function showFile(git, commit, p) {
  return git(['show', commit + ':' + p]);
}

// ---------------------------------------------------------------------------
// Runtime require scan
// ---------------------------------------------------------------------------

// Static string literal: '...', "..." or a template literal without ${}.
const LIT = String.raw`(?:'([^'\\\n]+)'|"([^"\\\n]+)"|\x60([^\x60\\$]+)\x60)`;
const STATIC_REQUIRE = new RegExp(String.raw`^\s*\(\s*` + LIT + String.raw`\s*\)`);

function scanSource(file, text) {
  const specs = []; const dynamic = [];
  const lineOf = idx => text.slice(0, idx).split('\n').length;
  const pushSpec = (spec, idx) => specs.push({ spec, file, line: lineOf(idx) });
  // require(...) and require.resolve(...): only a lone string literal is static.
  const reqRe = /(?<![\w$])require\s*(?:\.\s*resolve\s*)?\(/g;
  let m;
  while ((m = reqRe.exec(text))) {
    const rest = text.slice(m.index + m[0].length - 1, m.index + m[0].length + 400);
    const lit = STATIC_REQUIRE.exec(rest);
    if (lit) pushSpec(lit[1] || lit[2] || lit[3], m.index);
    else dynamic.push({ file, line: lineOf(m.index), kind: 'non-literal require()' });
  }
  // Other ways to load code that a literal scan cannot follow.
  const unknownRe = /(?<![\w$])(?:createRequire|module\s*\.\s*require|require\s*\.\s*(?:call|apply|bind)|require\s*\[)|(?<![\w$.])require\s*[,;)\]}]|[=:]\s*require\s*$|\bnew\s+Function\s*\(|(?<![\w$.])eval\s*\(/gm;
  while ((m = unknownRe.exec(text))) dynamic.push({ file, line: lineOf(m.index), kind: 'unresolvable loader: ' + m[0].trim() });
  // ESM: import ... from 'x', import 'x', export ... from 'x', import('x').
  const fromRe = new RegExp(String.raw`(?<![\w$.])(?:import|export)\s+(?:[^;'"\x60]*?\s+from\s+)?` + LIT, 'g');
  while ((m = fromRe.exec(text))) pushSpec(m[1] || m[2] || m[3], m.index);
  const dynImportRe = /(?<![\w$.])import\s*\(/g;
  while ((m = dynImportRe.exec(text))) {
    const rest = text.slice(m.index + m[0].length - 1, m.index + m[0].length + 400);
    const lit = STATIC_REQUIRE.exec(rest);
    if (lit) pushSpec(lit[1] || lit[2] || lit[3], m.index);
    else dynamic.push({ file, line: lineOf(m.index), kind: 'non-literal import()' });
  }
  return { specs, dynamic };
}

function packageNameOf(spec) {
  if (spec.startsWith('node:')) return null;
  if (spec.startsWith('.') || spec.startsWith('/')) return null;
  const parts = spec.split('/');
  const name = spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
  if (BUILTINS.has(spec) || BUILTINS.has(name)) return null;
  return name;
}

function scanRuntime(git, commit) {
  const files = readTexts(git, commit, RUNTIME_ROOTS).filter(f => RUNTIME_CODE_EXT.test(f.path));
  const roots = new Map(); const dynamic = [];
  for (const f of files) {
    const r = scanSource(f.path, f.text);
    dynamic.push(...r.dynamic);
    for (const s of r.specs) {
      if (/^\.{1,2}\//.test(s.spec) && /\.(?:[cm]?ts|tsx)$/.test(s.spec)) {
        dynamic.push({ file: s.file, line: s.line, kind: 'require of TypeScript source ' + s.spec });
        continue;
      }
      const name = packageNameOf(s.spec);
      if (!name) continue;
      if (!roots.has(name)) roots.set(name, s);
    }
  }
  // api/server.js first, so example chains start at the entry point when possible.
  const sorted = [...roots.entries()].sort(([, a], [, b]) => (a.file === 'api/server.js' ? 0 : 1) - (b.file === 'api/server.js' ? 0 : 1));
  return { files: files.length, roots: new Map(sorted), dynamic };
}

// ---------------------------------------------------------------------------
// package-lock.json v2/v3 closure, resolving nested node_modules like npm/Node.
// ---------------------------------------------------------------------------

function parseLock(text, label) {
  let lock;
  try { lock = JSON.parse(text); } catch (e) { throw new Error(label + ' package-lock.json is not valid JSON: ' + e.message); }
  if (!lock || typeof lock !== 'object' || !lock.packages || typeof lock.packages !== 'object') {
    throw new Error(label + ' package-lock.json has no "packages" map (lockfileVersion ' + (lock && lock.lockfileVersion) + ')');
  }
  if (lock.lockfileVersion !== 2 && lock.lockfileVersion !== 3) {
    throw new Error(label + ' package-lock.json lockfileVersion ' + lock.lockfileVersion + ' is not supported');
  }
  return lock;
}

function nameFromKey(key) {
  const i = key.lastIndexOf('node_modules/');
  return i < 0 ? key : key.slice(i + 'node_modules/'.length);
}

function resolveFrom(packages, fromKey, dep) {
  let dir = fromKey;
  for (;;) {
    const candidate = (dir ? dir + '/' : '') + 'node_modules/' + dep;
    if (Object.hasOwn(packages, candidate)) return candidate;
    if (!dir) return null;
    const i = dir.lastIndexOf('/node_modules/');
    dir = i < 0 ? '' : dir.slice(0, i);
  }
}

function followLink(packages, key, seen = new Set()) {
  const entry = packages[key];
  if (!entry || !entry.link) return key;
  if (seen.has(key)) throw new Error('lockfile link cycle at ' + key);
  seen.add(key);
  const target = typeof entry.resolved === 'string' ? entry.resolved : null;
  if (!target || !Object.hasOwn(packages, target)) return null;
  return followLink(packages, target, seen);
}

function closure(lock, roots) {
  const packages = lock.packages;
  const via = new Map(); // key -> {parent, file}
  const unresolved = [];
  const queue = [];
  for (const [name, origin] of roots) {
    const key = followLink(packages, resolveFrom(packages, '', name) || '');
    if (!key) { unresolved.push(origin.file + ' requires ' + name + ' (not in lockfile)'); continue; }
    if (!via.has(key)) { via.set(key, { parent: null, file: origin.file }); queue.push(key); }
  }
  while (queue.length) {
    const key = queue.shift();
    const entry = packages[key] || {};
    const optionalPeers = new Set(Object.entries(entry.peerDependenciesMeta || {}).filter(([, v]) => v && v.optional).map(([k]) => k));
    const deps = [
      ...Object.keys(entry.dependencies || {}).map(d => [d, false]),
      ...Object.keys(entry.optionalDependencies || {}).map(d => [d, true]),
      ...Object.keys(entry.peerDependencies || {}).map(d => [d, optionalPeers.has(d)])
    ];
    for (const [dep, optional] of deps) {
      const found = resolveFrom(packages, key, dep);
      const target = found && followLink(packages, found);
      if (!target) {
        // An optional dependency npm did not install cannot be loaded; skip it.
        if (!optional) unresolved.push(key + ' depends on ' + dep + ' (not resolvable in lockfile)');
        continue;
      }
      if (!via.has(target)) { via.set(target, { parent: key }); queue.push(target); }
    }
  }
  function chain(key) {
    const names = []; let k = key; let file = null; let guard = 0;
    while (k && guard++ < 10000) { names.unshift(nameFromKey(k)); const v = via.get(k); file = v.file || file; k = v.parent; }
    return [file, ...names].join(' -> ');
  }
  return { has: k => via.has(k), chain, size: via.size, unresolved };
}

function analyzeLockfile(git, base, head, fileEntry) {
  const result = { changedPackages: [], reasons: [], live: false };
  const fail = reason => { result.live = true; result.reasons.push(reason); };
  if (fileEntry.letter !== 'M') { fail('package-lock.json was ' + fileEntry.status + ' (only an in-place modification can be proven)'); return result; }
  const baseLock = parseLock(showFile(git, base, LOCKFILE), 'base');
  const headLock = parseLock(showFile(git, head, LOCKFILE), 'head');
  for (const k of new Set([...Object.keys(baseLock), ...Object.keys(headLock)])) {
    if (k === 'packages') continue;
    if (JSON.stringify(baseLock[k]) !== JSON.stringify(headLock[k])) fail('package-lock.json top-level field "' + k + '" changed');
  }
  const bp = baseLock.packages; const hp = headLock.packages;
  const changed = [...new Set([...Object.keys(bp), ...Object.keys(hp)])]
    .filter(k => JSON.stringify(bp[k]) !== JSON.stringify(hp[k])).sort();
  if (!changed.length && !result.live) fail('package-lock.json changed bytes but no package entry differs; cannot prove irrelevance');

  const baseScan = scanRuntime(git, base); const headScan = scanRuntime(git, head);
  const dynamic = [...baseScan.dynamic, ...headScan.dynamic];
  const baseClosure = closure(baseLock, baseScan.roots);
  const headClosure = closure(headLock, headScan.roots);
  result.runtime = {
    scannedFiles: headScan.files,
    rootPackages: [...headScan.roots.keys()].sort(),
    closureSize: { base: baseClosure.size, head: headClosure.size }
  };
  const proofBroken = [];
  if (dynamic.length) {
    const d = dynamic[0];
    proofBroken.push('runtime code has ' + dynamic.length + ' unresolvable load(s), e.g. ' + d.file + ':' + d.line + ' ' + d.kind);
  }
  const unresolved = [...new Set([...baseClosure.unresolved, ...headClosure.unresolved])];
  if (unresolved.length) proofBroken.push('require graph incomplete: ' + unresolved.slice(0, 3).join('; ') + (unresolved.length > 3 ? ' (+' + (unresolved.length - 3) + ' more)' : ''));
  for (const r of proofBroken) fail(r);

  for (const key of changed) {
    const b = bp[key]; const h = hp[key];
    const rec = {
      name: key === '' ? '(root)' : nameFromKey(key),
      key,
      from: b ? (b.version || null) : null,
      to: h ? (h.version || null) : null,
      reachable: true,
      path: null
    };
    if (key === '') rec.path = 'root package entry mirrors package.json (always LIVE)';
    else if (!key.startsWith('node_modules/') && !key.includes('/node_modules/')) rec.path = 'not a node_modules entry; cannot resolve';
    else if ((b && b.link) || (h && h.link)) rec.path = 'linked/workspace package; cannot prove';
    else if ((b && b.hasInstallScript) || (h && h.hasInstallScript)) rec.path = 'has an install script that runs during npm ci on the runtime host';
    else if (proofBroken.length) rec.path = 'proof unavailable: ' + proofBroken[0];
    else if (headClosure.has(key)) rec.path = headClosure.chain(key);
    else if (baseClosure.has(key)) rec.path = baseClosure.chain(key) + ' (base side)';
    else {
      rec.reachable = false;
      rec.path = 'unreachable: not in the runtime closure of ' + headScan.roots.size + ' required package(s) [' +
        [...headScan.roots.keys()].sort().join(', ') + ']' + dependentsNote(hp, key);
    }
    if (rec.reachable) fail('lockfile package ' + rec.name + ' (' + rec.from + ' -> ' + rec.to + ') is runtime-reachable: ' + rec.path);
    result.changedPackages.push(rec);
  }
  return result;
}

// Evidence for an unreachable package: the lockfile chain that installs it
// (shortest reverse path to the root package.json), none of whose links is
// required by runtime code.
function dependentsNote(packages, key) {
  const parents = new Map([[key, null]]);
  const queue = [key];
  const dependsOn = (k, v, name) => v && ['dependencies', 'optionalDependencies', 'peerDependencies', 'devDependencies']
    .some(f => (f !== 'devDependencies' || k === '') && v[f] && Object.hasOwn(v[f], name));
  while (queue.length) {
    const cur = queue.shift();
    if (cur === '') break;
    const name = nameFromKey(cur);
    for (const [k, v] of Object.entries(packages)) {
      if (parents.has(k) || !dependsOn(k, v, name) || resolveFrom(packages, k, name) !== cur) continue;
      parents.set(k, cur); queue.push(k);
    }
  }
  if (!parents.has('')) return '; no install chain from package.json found (extraneous entry)';
  const names = []; let k = ''; let guard = 0;
  while (k !== null && guard++ < 10000) { names.push(k === '' ? 'package.json' : nameFromKey(k)); k = parents.get(k); }
  const declared = names[1];
  const devOnly = packages[''] && packages[''].devDependencies && Object.hasOwn(packages[''].devDependencies, declared);
  return '; installed only via ' + names.join(' -> ') + ' (' + declared + ' is a declared ' + (devOnly ? 'devDependency' : 'dependency') +
    ' that no src/ or api/ file requires)';
}

// ---------------------------------------------------------------------------
// Test-file protection
// ---------------------------------------------------------------------------

function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

function protectedTestReason(testPath, corpus) {
  const noExt = testPath.replace(/\.[^/.]+$/, '');
  const base = path.posix.basename(testPath);
  const baseNoExt = path.posix.basename(noExt);
  const needles = [...new Set([testPath, noExt, base, baseNoExt])].filter(n => n.length >= 3);
  const dirs = [];
  for (let d = path.posix.dirname(testPath); d && d !== '.'; d = path.posix.dirname(d)) dirs.push(d);
  const dirRes = dirs.map(d => [d, d.includes('/')
    ? new RegExp(String.raw`(?:^|[^\w.-])(?:\./)?` + escapeRe(d) + String.raw`(?:/(?:\*|[\s'"\x60;),\]]|$)|(?=[\s'"\x60;),\]]|$))`, 'm')
    // top-level "tests" is also an English word: only a path-like reference counts.
    : new RegExp(String.raw`(?:^|[^\w.-])(?:\./)?` + escapeRe(d) + String.raw`/(?:\*|[\s'"\x60;),\]]|$)|--test(?:\s+--\S+)*\s+(?:\./)?` + escapeRe(d) + String.raw`(?=[\s'"\x60;)]|$)`, 'm')]);
  const runAll = /node\s+--test(?:\s+--[\w-]+(?:=\S+)?)*\s*(?:$|[;&|)])/m;
  for (const f of corpus) {
    for (const n of needles) {
      const re = new RegExp(String.raw`(?:^|[^\w.-])` + escapeRe(n) + String.raw`(?![\w-])`);
      if (re.test(f.text)) return f.path + ' references "' + n + '"';
    }
    for (const [d, re] of dirRes) if (re.test(f.text)) return f.path + ' references directory ' + d + '/';
    if (f.path.startsWith('.github/') && runAll.test(f.text)) return f.path + ' runs `node --test` with default discovery';
    if (/^(?:src|api)\//.test(f.path) && /['"\x60]tests?\/?['"\x60]\s*[,)]/.test(f.text) && /path\.(?:join|resolve)/.test(f.text)) {
      return f.path + ' builds a path into ' + TEST_TREE_PREFIX + ' at runtime';
    }
  }
  return null;
}

// ---------------------------------------------------------------------------

function classify({ repo = process.cwd(), base, head } = {}) {
  const result = { decision: LIVE, reasons: [], base: base || null, head: head || null, files: [], lockfile: { changedPackages: [] } };
  const live = reason => result.reasons.push(reason);
  try {
    const git = makeGit(repo);
    const b = resolveCommit(git, 'base', base);
    const h = resolveCommit(git, 'head', head);
    result.base = b; result.head = h;
    const raw = git(['diff', '--raw', '-z', '--no-abbrev', '--find-renames', '--no-ext-diff', '--no-textconv', '--no-color', b + '...' + h]);
    const entries = parseRawDiff(raw);
    if (!entries.length) live('empty diff: refusing a vacuous exemption');
    let corpus = null;
    const getCorpus = () => corpus || (corpus = [...readTexts(git, b, TEST_REFERENCE_ROOTS), ...readTexts(git, h, TEST_REFERENCE_ROOTS)]);

    const classifyPath = (p) => {
      if (p === LOCKFILE) return { cls: 'lockfile' };
      if (p === RENDER_TRIGGER) return { cls: 'render-trigger' };
      if (isDocsTree(p) || isDocsMarkdown(p)) return { cls: 'docs' };
      if (isTestsTree(p)) {
        const why = protectedTestReason(p, getCorpus());
        return why ? { cls: 'live', why: 'protected test file (' + why + ')' } : { cls: 'tests' };
      }
      return { cls: 'live', why: 'not on the allowlist' };
    };

    let lockEntry = null;
    for (const e of entries) {
      const rec = { path: e.path, status: e.status, class: 'live' };
      if (e.oldPath) rec.oldPath = e.oldPath;
      result.files.push(rec);
      if (!['A', 'M', 'D', 'R', 'C'].includes(e.letter)) { live(e.path + ': unsupported change type ' + e.status); continue; }
      if (!REGULAR_MODES.has(e.oldMode) || !REGULAR_MODES.has(e.newMode)) {
        live(e.path + ': non-regular file mode ' + e.oldMode + ' -> ' + e.newMode + ' (symlink/submodule)'); continue;
      }
      const paths = e.oldPath ? [e.oldPath, e.path] : [e.path];
      const classes = paths.map(classifyPath);
      const liveOne = classes.find(c => c.cls === 'live');
      if (liveOne) { live(paths.join(' -> ') + ' (' + e.status + '): ' + liveOne.why); continue; }
      if (e.oldPath && classes[0].cls !== classes[1].cls) { live(paths.join(' -> ') + ': rename across classes'); continue; }
      if (classes[0].cls === 'lockfile') {
        if (e.oldPath) { live('package-lock.json renamed/copied: ' + paths.join(' -> ')); continue; }
        lockEntry = e;
      }
      rec.class = classes[0].cls;
    }
    if (lockEntry) {
      const lr = analyzeLockfile(git, b, h, lockEntry);
      result.lockfile = { changedPackages: lr.changedPackages };
      if (lr.runtime) result.lockfile.runtime = lr.runtime;
      if (lr.live) {
        lr.reasons.forEach(live);
        const rec = result.files.find(f => f.path === LOCKFILE);
        if (rec) rec.class = 'live';
      }
    }
    if (!result.reasons.length) {
      result.decision = NA;
      result.reasons.push('every changed path is allowlisted (' +
        [...new Set(result.files.map(f => f.class))].join(', ') + ')' +
        (lockEntry ? '; every changed lockfile package is unreachable from the runtime require graph' : ''));
    }
  } catch (err) {
    result.decision = LIVE;
    result.reasons.push('classifier error (fail-closed): ' + (err && err.message ? err.message : String(err)));
  }
  if (result.decision !== NA) result.decision = LIVE;
  return result;
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const m = /^--(base|head|json|repo)(?:=(.*))?$/.exec(a);
    if (!m) { out.error = 'unknown argument ' + JSON.stringify(a); continue; }
    const v = m[2] !== undefined ? m[2] : argv[++i];
    if (v === undefined || v === '') { out.error = '--' + m[1] + ' needs a value'; continue; }
    out[m[1]] = v;
  }
  return out;
}

function main(argv = process.argv.slice(2), env = process.env) {
  const args = parseArgs(argv);
  let result;
  if (args.error) {
    result = { decision: LIVE, reasons: ['classifier error (fail-closed): ' + args.error], base: args.base || null, head: args.head || null, files: [], lockfile: { changedPackages: [] } };
  } else {
    result = classify({ repo: args.repo ? path.resolve(args.repo) : process.cwd(), base: args.base, head: args.head });
  }
  const json = JSON.stringify(result, null, 2) + '\n';
  process.stdout.write(json);
  const liveRequired = result.decision !== NA;
  process.stderr.write('LIVE PROVIDER CHECK: ' + (liveRequired ? 'REQUIRED' : 'NOT APPLICABLE') + ' (' + result.reasons[0] + ')\n');
  let exitCode = 0;
  try {
    if (args.json) fs.writeFileSync(args.json, json);
    if (env.GITHUB_OUTPUT) {
      fs.appendFileSync(env.GITHUB_OUTPUT, 'live_required=' + liveRequired + '\ndecision=' + (liveRequired ? LIVE : NA) + '\n');
    }
  } catch (err) {
    // Could not publish the decision. Fail the step loudly; gates use != 'false'.
    process.stderr.write('::error::live-provider-impact could not write its outputs: ' + err.message + '\n');
    exitCode = 2;
  }
  return exitCode;
}

if (require.main === module) process.exitCode = main();

module.exports = { classify, main, scanSource, closure, resolveFrom, parseRawDiff, protectedTestReason, LIVE, NA };
