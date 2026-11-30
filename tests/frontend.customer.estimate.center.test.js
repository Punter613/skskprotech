'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'estimate-center.html'), 'utf8');

test('estimate center supports lifecycle lookup and estimate-only lifecycle creation', () => {
  assert.match(html, /SKSK Lifecycle Number/);
  assert.match(html, /\/api\/jobs\/estimate-center\/job/);
  assert.match(html, /\/api\/jobs\/estimate-center\/\$\{encodeURIComponent\(id\)\}/);
  assert.match(html, /New Estimate-Only Lifecycle/);
});

test('estimate center makes preliminary quote boundary explicit', () => {
  assert.match(html, /Quoting a repair is not the same as proving it is needed/);
  assert.match(html, /Preliminary estimates never become diagnostic truth/);
  assert.match(html, /does not convert a preliminary estimate into a verified diagnosis/);
  assert.match(html, /PRELIMINARY \/ CUSTOMER ESTIMATE/);
});

test('estimate center supports per-line authorization, deferral, revision and print', () => {
  assert.match(html, /AUTHORIZED/);
  assert.match(html, /DEFERRED/);
  assert.match(html, /DECLINED/);
  assert.match(html, /Save Decisions/);
  assert.match(html, /Create Revision/);
  assert.match(html, /window\.print\(\)/);
  assert.match(html, /Total authorized today/);
  assert.match(html, /Customer signature \/ authorization/);
});

test('estimate center uses the shared auth bridge before any commercial request', () => {
  const bridge = html.indexOf('<script src="/js/sksk-auth.js"></script>');
  assert.ok(bridge >= 0 && bridge < html.indexOf('async function request('));
  assert.doesNotMatch(html, /\bfetch\s*\(/);
});

test('estimate center request sends stored shop key and preserves POST body on bounded recovery', async () => {
  const vm = require('node:vm');
  const stored = new Map([['skskApiKey', 'synthetic-old']]);
  const calls = [];
  let prompts = 0;
  const statuses = [200, 401, 200, 403];
  const window = {
    sessionStorage: {
      getItem: key => stored.get(key),
      setItem: (key, value) => stored.set(key, value),
      removeItem: key => stored.delete(key)
    },
    prompt: () => { prompts++; return 'synthetic-new'; },
    fetch: async (url, options) => {
      calls.push({ url, method: options.method, body: options.body, key: options.headers.get('X-SKSK-API-Key') });
      const status = statuses.shift();
      assert.ok(status, 'unexpected retry');
      return new Response(JSON.stringify(status === 403 ? { error: 'Tenant override is not authorized.' } : { success: status === 200 }), { status });
    }
  };
  const context = vm.createContext({ window, Headers });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/js/sksk-auth.js'), 'utf8'), context);
  context.SKSKAuth = window.SKSKAuth;
  const wrapper = html.slice(html.indexOf('async function request('), html.indexOf('function setStatus('));
  vm.runInContext(wrapper, context);
  const url = '/api/jobs/estimate-center/SKSK-TEST';
  assert.equal((await context.request(url)).success, true);
  const body = JSON.stringify({ workItems: [{ description: 'Synthetic test' }] });
  assert.equal((await context.request(url + '/quick', { method: 'POST', body })).success, true);
  await assert.rejects(context.request(url), /Tenant override is not authorized/);
  assert.equal(prompts, 1);
  assert.deepEqual(calls.map(call => call.key), ['synthetic-old', 'synthetic-old', 'synthetic-new', 'synthetic-new']);
  assert.equal(calls[1].body, body);
  assert.equal(calls[2].body, body);
  assert.equal(calls[2].method, 'POST');
  assert.equal(calls[2].url, url + '/quick');
});
