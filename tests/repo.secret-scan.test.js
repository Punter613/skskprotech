'use strict';

// SEC-03 / Stride G1: commit-time guard. The original leak was a committed
// .env holding a production service-role JWT. Every tracked text file is
// scanned for credential-shaped literals. There are no path exclusions; the
// only exceptions are the exact synthetic literals named below, each with a
// reason. A match never prints the value, only file, line and pattern name.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');

const PATTERNS = Object.freeze([
  { name: 'jwt', re: /eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}/g },
  { name: 'supabase_secret_key', re: /sb_secret_[A-Za-z0-9_-]{8,}/g },
  { name: 'stripe_live_secret', re: /sk_live_[A-Za-z0-9]{8,}/g },
  { name: 'stripe_webhook_secret', re: /whsec_[A-Za-z0-9]{8,}/g }
]);

// Exact literals only. Each one is a synthetic test marker, never a credential.
const ALLOWLIST = Object.freeze({
  sb_secret_SYNTHETIC_TEST_ONLY: 'tests/ci.sec03-ingestion-auth.test.js: synthetic key shape for the SEC-03 auth diagnostic validator.',
  whsec_synthetic: 'tests/stripe.procurement.removed.test.js: synthetic webhook secret for signature tests.'
});

function trackedFiles() {
  return execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' })
    .split('\0').filter(Boolean);
}

function isText(buffer) {
  return !buffer.subarray(0, 8000).includes(0);
}

function scanText(text) {
  const hits = [];
  const lines = text.split('\n');
  lines.forEach((line, index) => {
    for (const { name, re } of PATTERNS) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(line)) !== null) {
        if (!Object.hasOwn(ALLOWLIST, m[0])) hits.push({ line: index + 1, pattern: name });
      }
    }
  });
  return hits;
}

test('secret scan detects synthetic credential shapes without allowlisting them', () => {
  const fakeJwt = ['eyJ' + 'a'.repeat(12), 'eyJ' + 'b'.repeat(12), 'c'.repeat(12)].join('.');
  const fakeSecret = 'sb_' + 'secret_' + 'Q'.repeat(20);
  const hits = scanText('SUPABASE_SERVICE_ROLE_KEY=' + fakeJwt + '\nkey=' + fakeSecret + '\n');
  assert.deepEqual(hits.map(h => h.pattern), ['jwt', 'supabase_secret_key']);
  assert.deepEqual(scanText('marker sb_secret_SYNTHETIC_TEST_ONLY'), []);
  assert.equal(scanText('sb_' + 'secret_SYNTHETIC_TEST_ONLY_X').length, 1, 'allowlist matches exact literals only');
});

test('allowlisted literals are still present where their reasons say', () => {
  for (const [literal, reason] of Object.entries(ALLOWLIST)) {
    const file = reason.split(':')[0];
    const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
    assert.ok(text.includes(literal), `stale allowlist entry for ${file}`);
  }
});

test('no tracked file contains a credential-shaped literal', () => {
  const findings = [];
  for (const file of trackedFiles()) {
    const full = path.join(ROOT, file);
    let buffer;
    try { buffer = fs.readFileSync(full); } catch (_) { continue; }
    if (!isText(buffer)) continue;
    for (const hit of scanText(buffer.toString('utf8'))) findings.push(`${file}:${hit.line} (${hit.pattern})`);
  }
  assert.deepEqual(findings, [], 'credential-shaped literal committed:\n' + findings.join('\n'));
});

test('no .env file is tracked', () => {
  const envFiles = trackedFiles().filter(f => /(^|\/)\.env(\.[^/]*)?$/.test(f) && !/\.env\.example$/.test(f));
  assert.deepEqual(envFiles, []);
});
