'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { sanitizeUserFacingPayload, isAllowedCitationUrl, allowedCitationUrl } = require('../src/core/evidence/citation.sanitizer');
const MAX_SANITIZE_DEPTH = 40; // the sanitizer's documented bound (not imported, so the test also runs on older code)

function nest(levels, leaf) {
  let value = leaf;
  for (let i = 0; i < levels; i += 1) value = { next: value };
  return value;
}
function walk(value) {
  let node = value;
  while (node && typeof node === 'object' && 'next' in node) { node = node.next; }
  return node;
}

test('B17: mirror content nested past the depth bound never passes through unsanitized', () => {
  const leaf = { url: 'https://www.lemon-manuals.la/kia/sorento.pdf', note: 'See LEMON Manuals: Even more car manuals' };
  const out = JSON.stringify(sanitizeUserFacingPayload(nest(MAX_SANITIZE_DEPTH + 5, leaf)));
  assert.doesNotMatch(out, /lemon/i);
  const deepArray = nest(MAX_SANITIZE_DEPTH + 5, ['https://lemon-manuals.net/x', { href: 'http://lemon-manuals.net/y' }]);
  assert.doesNotMatch(JSON.stringify(sanitizeUserFacingPayload(deepArray)), /lemon/i);
});

test('B17: content past the depth bound is dropped (null), and shallow payloads are unchanged', () => {
  const deep = sanitizeUserFacingPayload(nest(MAX_SANITIZE_DEPTH + 3, 'LEMON Manuals says check fuse'));
  assert.equal(walk(deep), null);
  const atBound = sanitizeUserFacingPayload(nest(MAX_SANITIZE_DEPTH - 1, { note: 'kept' }));
  assert.deepEqual(walk(atBound), { note: 'kept' });
  const shallow = { result: { primaryCause: 'Coil pack', evidence: { tsbs: { references: [{ title: 'TSB 21-ELE', url: 'https://static.nhtsa.gov/odi/tsbs/2021/x.pdf' }] } } } };
  assert.deepEqual(sanitizeUserFacingPayload(shallow), shallow);
});

test('B17: a cyclic payload terminates and drops the cycle instead of throwing or leaking', () => {
  const a = { title: 'LEMON Manuals reference' };
  a.self = a;
  const out = sanitizeUserFacingPayload(a);
  assert.doesNotMatch(JSON.stringify(out, (k, v) => v), /lemon/i);
});

test('B17: citation URLs are https-only on allowlisted hosts with no credentials or port', () => {
  assert.equal(isAllowedCitationUrl('https://static.nhtsa.gov/odi/tsbs/2021/x.pdf'), true);
  assert.equal(isAllowedCitationUrl('https://www.nhtsa.gov/recalls'), true);
  for (const url of [
    'http://static.nhtsa.gov/odi/tsbs/2021/x.pdf',
    'https://user:pass@static.nhtsa.gov/x.pdf',
    'https://evil@static.nhtsa.gov/x.pdf',
    'https://static.nhtsa.gov:8443/x.pdf',
    'https://static.nhtsa.gov.evil.com/x.pdf',
    'ftp://static.nhtsa.gov/x.pdf',
    'javascript:alert(1)'
  ]) assert.equal(isAllowedCitationUrl(url), false, url);
  assert.equal(allowedCitationUrl('http://static.nhtsa.gov/x.pdf'), '');
  assert.deepEqual(sanitizeUserFacingPayload({ url: 'http://static.nhtsa.gov/x.pdf' }), { url: '' });
});
