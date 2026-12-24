'use strict';

// WF-005 / ARCH-008: openapi.yaml must describe the API the server actually
// mounts. Hermetic: api/server.js is read as source (never executed, so it never
// binds a port or touches a database), and each route module it mounts is
// loaded and its Express router stack walked. No network, no DB, no new deps.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const SERVER_FILE = path.join(ROOT, 'api/server.js');
const SPEC_FILE = path.join(ROOT, 'openapi.yaml');
const METHODS = ['get', 'post', 'put', 'patch', 'delete'];

// Mounted routes intentionally left out of openapi.yaml. Every entry needs a
// reason. Anything mounted, not documented, and not listed here fails the test.
const EXCLUDED_ROUTES = Object.freeze({
  // Static HTML pages served to browsers; not JSON API operations.
  'GET /': 'Static lifecycle.html page',
  'GET /lifecycle': 'Static lifecycle.html page',
  'GET /fleet': 'Static fleet.html page',
  'GET /index.html': 'Legacy page redirect (301 to /lifecycle), PR-F',
  // Preview-only smoke lanes: registered only when IS_PULL_REQUEST === 'true'
  // (Render PR previews). Production never mounts them.
  'GET /health/preview-evidence': 'PR-preview-only runtime smoke route',
  'GET /health/preview-unverified-diagnosis': 'PR-preview-only runtime smoke route'
});
const PREVIEW_ONLY = ['GET /health/preview-evidence', 'GET /health/preview-unverified-diagnosis'];

// Security requirement sets the spec uses, keyed by the access class the
// server middleware enforces.
const SECURITY_CLASSES = Object.freeze({
  shop: ['ShopApiKey', 'ShopBearer'],
  guest: ['GuestApiKey', 'GuestBearer'],
  test: ['TestApiKey', 'TestBearer'],
  public: []
});

// ---------------------------------------------------------------------------
// Minimal YAML reader for the block-style subset openapi.yaml uses (mappings,
// "- " sequences, plain/quoted scalars, [] and {}). It throws on anything it
// does not understand, so an unsupported construct fails loudly rather than
// silently hiding an operation.
function parseScalar(raw, lineNo) {
  const value = raw.trim();
  if (value === '') return null;
  if (value === '[]') return [];
  if (value === '{}') return {};
  if (value.startsWith("'")) {
    if (!value.endsWith("'") || value.length < 2) throw new Error(`Unterminated quote at line ${lineNo}`);
    return value.slice(1, -1).replace(/''/g, "'");
  }
  if (value.startsWith('"')) return JSON.parse(value);
  if (/^[[{|>&*!]/.test(value)) throw new Error(`Unsupported YAML construct at line ${lineNo}: ${value.slice(0, 20)}`);
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (value === 'null' || value === '~') return null;
  if (/^-?\d+(\.\d+)?$/.test(value)) return Number(value);
  return value;
}

function splitKey(text, lineNo) {
  let key;
  let rest;
  if (text.startsWith("'")) {
    const end = text.indexOf("':");
    if (end < 0) throw new Error(`Bad quoted key at line ${lineNo}`);
    key = text.slice(1, end).replace(/''/g, "'");
    rest = text.slice(end + 2);
  } else {
    const idx = text.search(/:(\s|$)/);
    if (idx < 0) return null;
    key = text.slice(0, idx);
    rest = text.slice(idx + 1);
  }
  return { key, rest: rest.trim() };
}

function parseYaml(source) {
  const lines = source.split('\n')
    .map((text, i) => ({ text, no: i + 1 }))
    .filter(({ text }) => text.trim() && !text.trim().startsWith('#'))
    .map(({ text, no }) => ({ indent: text.length - text.trimStart().length, body: text.trim(), no }));
  let pos = 0;

  function parseBlock(indent) {
    const line = lines[pos];
    if (!line || line.indent < indent) return null;
    return line.body.startsWith('- ') || line.body === '-' ? parseSeq(line.indent) : parseMap(line.indent);
  }

  function valueAfterKey(rest, parentIndent, lineNo) {
    if (rest !== '') return parseScalar(rest, lineNo);
    const next = lines[pos];
    if (!next) return null;
    // Block sequences may sit at the same indent as their key.
    if (next.indent > parentIndent || (next.indent === parentIndent && next.body.startsWith('- '))) {
      return parseBlock(next.indent);
    }
    return null;
  }

  function parseMap(indent) {
    const out = {};
    while (pos < lines.length && lines[pos].indent === indent && !lines[pos].body.startsWith('- ')) {
      const line = lines[pos];
      const kv = splitKey(line.body, line.no);
      if (!kv) throw new Error(`Expected mapping key at line ${line.no}`);
      pos += 1;
      out[kv.key] = valueAfterKey(kv.rest, indent, line.no);
    }
    if (pos < lines.length && lines[pos].indent > indent) throw new Error(`Unexpected indentation at line ${lines[pos].no}`);
    return out;
  }

  function parseSeq(indent) {
    const out = [];
    while (pos < lines.length && lines[pos].indent === indent && lines[pos].body.startsWith('- ')) {
      const line = lines[pos];
      const inner = line.body.slice(2);
      const kv = /^'[^']*':(\s|$)|^[^'"\s][^:]*:(\s|$)/.test(inner) ? splitKey(inner, line.no) : null;
      if (!kv) {
        pos += 1;
        out.push(parseScalar(inner, line.no));
        continue;
      }
      // "- key: value" starts a mapping whose further keys sit at indent + 2.
      const itemIndent = indent + 2;
      lines[pos] = { indent: itemIndent, body: inner, no: line.no };
      out.push(parseMap(itemIndent));
    }
    return out;
  }

  const doc = parseBlock(0);
  if (pos !== lines.length) throw new Error(`Unparsed YAML from line ${lines[pos].no}`);
  return doc;
}

// ---------------------------------------------------------------------------
// Server source: find top-level app.<verb>(...) calls with balanced parens.
function splitTopLevelArgs(text) {
  const args = [];
  let depth = 0;
  let quote = null;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (quote) {
      if (c === '\\') { i += 1; continue; }
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') quote = c;
    else if ('([{'.includes(c)) depth += 1;
    else if (')]}'.includes(c)) depth -= 1;
    else if (c === ',' && depth === 0) { args.push(text.slice(start, i).trim()); start = i + 1; }
  }
  const last = text.slice(start).trim();
  if (last) args.push(last);
  return args;
}

function appCalls(source) {
  const calls = [];
  const re = /\bapp\.(use|get|post|put|patch|delete|all)\(/g;
  let match;
  while ((match = re.exec(source))) {
    let depth = 1;
    let quote = null;
    let i = re.lastIndex;
    for (; i < source.length && depth > 0; i += 1) {
      const c = source[i];
      if (quote) { if (c === '\\') i += 1; else if (c === quote) quote = null; continue; }
      if (c === "'" || c === '"' || c === '`') quote = c;
      else if (c === '(') depth += 1;
      else if (c === ')') depth -= 1;
    }
    calls.push({ verb: match[1], index: match.index, args: splitTopLevelArgs(source.slice(re.lastIndex, i - 1)) });
  }
  return calls;
}

function previewBlockRange(source) {
  const marker = "\nif (process.env.IS_PULL_REQUEST === 'true') {";
  const start = source.indexOf(marker);
  if (start < 0) return null;
  const end = source.indexOf('\n}\n', start);
  return [start, end];
}

function accessFromArgs(args) {
  const tokens = args.join(' ');
  if (/\brequireApiAccess\b|\.\.\.protectAi\b/.test(tokens)) return 'shop';
  // PR-B: requireMonitorAccess accepts a shop credential or the narrow
  // read-only monitor key (health detail only), so it documents as shop.
  if (/\brequireMonitorAccess\b/.test(tokens)) return 'shop';
  if (/\brequireGuestDiagnosisKey\b/.test(tokens)) return 'guest';
  if (/\brequireTestAccess\b/.test(tokens)) return 'test';
  return null;
}

function routeModuleFor(expr, requireMap) {
  const inline = /^require\('(\.\.\/src\/routes\/[^']+)'\)(\.createFeedbackRouter\(\))?$/.exec(expr);
  if (inline) {
    const mod = require(path.join(ROOT, 'api', inline[1]));
    return inline[2] ? mod.createFeedbackRouter(async () => {}) : mod;
  }
  if (Object.hasOwn(requireMap, expr)) return require(path.join(ROOT, 'api', requireMap[expr]));
  return null;
}

// Express 4 stores a mount path only as a compiled regexp; turn it back into
// an OpenAPI-style template.
function mountPathFromLayer(layer) {
  if (layer.regexp?.fast_slash) return '';
  let src = layer.regexp.source;
  src = src.replace(/^\^/, '').replace(/\\\/\?\(\?=\\\/\|\$\)$/, '');
  let keyIndex = 0;
  // path-to-regexp 0.1.x compiles "/:id" to "(?:\/([^/]+?))" (older: "\/(?:([^\/]+?))").
  src = src.replace(/\(\?:(\\\/)?\(\[\^\\?\/\]\+\?\)\)/g, (_, slash) => `${slash ? '/' : ''}{${layer.keys[keyIndex++].name}}`);
  src = src.replace(/\\\//g, '/').replace(/\\-/g, '-').replace(/\\\./g, '.');
  if (/[\\^$()[\]?*+|]/.test(src)) throw new Error(`Cannot decode mount regexp ${layer.regexp}`);
  return src;
}

function templatePath(routePath) {
  return routePath.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
}

function joinPath(...parts) {
  const joined = parts.join('').replace(/\/+/g, '/');
  return joined.length > 1 ? joined.replace(/\/$/, '') : joined || '/';
}

function walkRouter(router, prefix, access, out, origin) {
  let localAccess = access;
  for (const layer of router.stack) {
    if (layer.route) {
      for (const method of Object.keys(layer.route.methods)) {
        if (!METHODS.includes(method)) continue;
        out.push({ method: method.toUpperCase(), path: joinPath(prefix, templatePath(layer.route.path)), access: localAccess, origin });
      }
    } else if (layer.name === 'router') {
      walkRouter(layer.handle, joinPath(prefix, mountPathFromLayer(layer)), localAccess, out, origin);
    } else if (layer.name === 'requireApiAccess') {
      // e.g. oem.js: router.use('/api/knowledge-builder', requireApiAccess, sub)
      localAccess = 'shop';
    }
  }
}

function mountedRoutes() {
  const source = fs.readFileSync(SERVER_FILE, 'utf8');
  const requireMap = {};
  for (const m of source.matchAll(/(?:const|let)\s+(\w+)\s*=\s*require\('(\.\.\/src\/routes\/[^']+)'\)/g)) requireMap[m[1]] = m[2];
  const preview = previewBlockRange(source);
  const routes = [];
  for (const call of appCalls(source)) {
    const first = call.args[0] || '';
    const paths = /^'[^']*'$/.test(first)
      ? [first.slice(1, -1)]
      : /^\[('[^']*'(?:,\s*'[^']*')*)\]$/.test(first) ? first.slice(1, -1).split(',').map(s => s.trim().slice(1, -1)) : null;
    const isPreview = !!preview && call.index > preview[0] && call.index < preview[1];
    const access = accessFromArgs(call.args) || 'public';
    if (call.verb === 'use') {
      const router = routeModuleFor(call.args[call.args.length - 1], requireMap);
      if (!router) continue; // global middleware, static assets, 404/error handlers
      walkRouter(router, paths ? paths[0] : '', access, routes, isPreview ? 'preview' : 'server');
    } else if (paths) {
      for (const p of paths) routes.push({ method: call.verb.toUpperCase(), path: templatePath(p), access, origin: isPreview ? 'preview' : 'server' });
    }
  }
  return routes;
}

function uniqueRoutes(routes) {
  const map = new Map();
  for (const r of routes) {
    const key = `${r.method} ${r.path}`;
    const prior = map.get(key);
    if (prior) assert.equal(prior.access, r.access, `${key} is mounted twice with different access`);
    else map.set(key, r);
  }
  return map;
}

function loadSpec() {
  return parseYaml(fs.readFileSync(SPEC_FILE, 'utf8'));
}

function documentedOperations(spec) {
  const ops = new Map();
  for (const [p, item] of Object.entries(spec.paths || {})) {
    for (const method of Object.keys(item)) {
      if (!METHODS.includes(method)) continue;
      ops.set(`${method.toUpperCase()} ${p}`, item[method]);
    }
  }
  return ops;
}

function securityClass(spec, operation) {
  const requirements = operation.security !== undefined ? operation.security : spec.security || [];
  const names = requirements.flatMap(req => Object.keys(req || {})).sort();
  for (const [cls, schemes] of Object.entries(SECURITY_CLASSES)) {
    if (JSON.stringify([...schemes].sort()) === JSON.stringify(names)) return cls;
  }
  return `unknown(${names.join(',')})`;
}

// ---------------------------------------------------------------------------

test('YAML reader handles the spec and refuses unsupported constructs', () => {
  const spec = loadSpec();
  assert.equal(spec.openapi, '3.0.3');
  assert.ok(Object.keys(spec.paths).length > 0);
  assert.throws(() => parseYaml('a: |\n  text\n'), /Unsupported/);
  assert.deepEqual(parseYaml("a:\n- x: 1\n  y: 'it''s'\n- 2\nb: []\n"), { a: [{ x: 1, y: "it's" }, 2], b: [] });
});

test('router walk finds the known mounts (guards the walker itself)', () => {
  const routes = uniqueRoutes(mountedRoutes());
  for (const key of [
    'POST /api/diagnose', 'POST /api/test/diagnose', 'GET /api/jobs/{id}',
    'GET /api/jobs/{id}/final-invoice', 'POST /api/jobs/{id}/final-invoice',
    'POST /api/jobs/{id}/work-orders/{workOrderId}/items/{workItemId}/state',
    'POST /api/jobs/estimate-center/{id}/quick/{estimateId}/{revision}/decisions',
    'GET /api/knowledge-builder/coverage', 'GET /health', 'GET /health/details'
  ]) assert.ok(routes.has(key), `walker missed ${key}`);
  assert.ok(routes.size >= 45, `walker found only ${routes.size} routes`);
});

test('every documented operation is mounted by the server', () => {
  const routes = uniqueRoutes(mountedRoutes());
  const missing = [...documentedOperations(loadSpec()).keys()].filter(key => !routes.has(key));
  assert.deepEqual(missing, [], 'documented but not mounted');
});

test('every mounted route is documented or explicitly excluded', () => {
  const routes = uniqueRoutes(mountedRoutes());
  const documented = documentedOperations(loadSpec());
  const undocumented = [...routes.keys()].filter(key => !documented.has(key) && !Object.hasOwn(EXCLUDED_ROUTES, key));
  assert.deepEqual(undocumented, [], 'mounted but neither documented nor excluded');
  for (const key of Object.keys(EXCLUDED_ROUTES)) {
    assert.ok(routes.has(key), `stale exclusion: ${key} is no longer mounted`);
    assert.equal(documented.has(key), false, `excluded route ${key} must not also be documented`);
  }
  for (const key of PREVIEW_ONLY) {
    assert.equal(routes.get(key).origin, 'preview', `${key} must stay inside the IS_PULL_REQUEST block`);
  }
  for (const [key, route] of routes) {
    if (route.origin === 'preview') assert.ok(PREVIEW_ONLY.includes(key), `${key} is preview-only but not excluded as such`);
  }
});

test('retired POST /api/invoice is absent from both the spec and the server', () => {
  const routes = uniqueRoutes(mountedRoutes());
  const spec = loadSpec();
  assert.equal(Object.hasOwn(spec.paths, '/api/invoice'), false);
  assert.equal([...routes.keys()].some(key => / \/api\/invoice(\/|$)/.test(key)), false);
  assert.equal([...documentedOperations(spec).keys()].some(key => / \/api\/invoice(\/|$)/.test(key)), false);
  assert.equal(JSON.stringify(spec.paths).includes('application/pdf'), false, 'no PDF responses remain');
});

test('each documented operation declares the security its middleware enforces', () => {
  const routes = uniqueRoutes(mountedRoutes());
  const spec = loadSpec();
  for (const [key, operation] of documentedOperations(spec)) {
    assert.ok(Array.isArray(operation.security), `${key} must declare security explicitly`);
    assert.equal(securityClass(spec, operation), routes.get(key).access, `${key} security`);
  }
});

test('security schemes match the credential headers the middleware reads', () => {
  const spec = loadSpec();
  const schemes = spec.components.securitySchemes;
  const access = fs.readFileSync(path.join(ROOT, 'src/middleware/api.access.js'), 'utf8');
  assert.match(access, /req\.get\?\.\('x-sksk-api-key'\)/);
  assert.match(access, /\^Bearer\\s\+/);
  for (const name of ['ShopApiKey', 'GuestApiKey', 'TestApiKey']) {
    assert.equal(schemes[name].type, 'apiKey');
    assert.equal(schemes[name].in, 'header');
    assert.equal(schemes[name].name.toLowerCase(), 'x-sksk-api-key');
  }
  for (const name of ['ShopBearer', 'GuestBearer', 'TestBearer']) {
    assert.equal(schemes[name].type, 'http');
    assert.equal(schemes[name].scheme, 'bearer');
  }
  // B14: the CORS policy moved to src/middleware/cors.policy.js, mounted by api/server.js.
  const server = fs.readFileSync(SERVER_FILE, 'utf8');
  assert.match(server, /cors\.policy'\)\.createCorsMiddleware\(\)/);
  const corsPolicy = fs.readFileSync(path.join(ROOT, 'src/middleware/cors.policy.js'), 'utf8');
  assert.match(corsPolicy, /allowedHeaders: \[[^\]]*'X-SKSK-API-Key'/, 'CORS must allow the documented key header');
});

test('path templates declare every path parameter', () => {
  for (const [key, operation] of documentedOperations(loadSpec())) {
    const names = [...key.matchAll(/\{([^}]+)\}/g)].map(m => m[1]).sort();
    const declared = (operation.parameters || []).filter(p => p.in === 'path').map(p => p.name).sort();
    assert.deepEqual(declared, names, `${key} path parameters`);
  }
});
