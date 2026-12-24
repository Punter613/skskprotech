'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { verifyIngestionAuth } =
  require('../scripts/ci/sec03-ingestion-auth');

const env = {
  SUPABASE_URL: 'https://irwhynrausoqjokyaxbf.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_SYNTHETIC_TEST_ONLY'
};

function forbidden() {
  assert.fail('Client must not load');
}

test('wrong project rejects before client initialization', async () => {
  for (const url of [undefined, '', 'https://example.com']) {
    assert.equal(await verifyIngestionAuth({
      ...env, SUPABASE_URL: url
    }, forbidden), 'PROJECT_REJECTED');
  }
});

test('missing and legacy credentials reject', async () => {
  for (const key of [undefined, '', 'legacy.jwt.value',
    'sb_publishable_fake', 'sb_secret_', ' sb_secret_fake']) {
    assert.equal(await verifyIngestionAuth({
      ...env, SUPABASE_SERVICE_ROLE_KEY: key
    }, forbidden), 'CREDENTIAL_REJECTED');
  }
});

test('credential aliases reject', async () => {
  for (const name of ['SUPABASE_KEY', 'SUPABASE_ANON_KEY']) {
    assert.equal(await verifyIngestionAuth({
      ...env, [name]: 'synthetic'
    }, forbidden), 'CONFIG_REJECTED');
  }
});

function mockClient(response, calls) {
  return () => ({
    supabase: {
      from(table) {
        calls.push(['from', table]);
        return {
          select(column, options) {
            calls.push(['select', column, options]);
            return {
              limit(count) {
                calls.push(['limit', count]);
                return {
                  async abortSignal(signal) {
                    assert.ok(signal instanceof AbortSignal);
                    calls.push(['abortSignal']);
                    return response;
                  }
                };
              }
            };
          }
        };
      }
    }
  });
}

test('success uses only a zero-row HEAD query', async () => {
  const calls = [];
  assert.equal(await verifyIngestionAuth(
    env, mockClient({ status: 200, error: null }, calls)
  ), 'PASS');

  assert.deepEqual(calls, [
    ['from', 'service_jobs'],
    ['select', 'job_id', { head: true }],
    ['limit', 0],
    ['abortSignal']
  ]);
});

test('authentication errors return sanitized failure', async () => {
  for (const response of [
    { status: 401, error: { message: 'sensitive detail' } },
    { status: 403, error: null },
    { status: 500, error: null },
    { status: 200, error: { message: 'sensitive detail' } }
  ]) {
    assert.equal(await verifyIngestionAuth(
      env, mockClient(response, [])
    ), 'AUTH_FAILED');
  }
});

test('missing client fails closed', async () => {
  assert.equal(await verifyIngestionAuth(
    env, () => ({ supabase: null })
  ), 'AUTH_FAILED');
});

test('initialization exceptions are sanitized', async () => {
  assert.equal(await verifyIngestionAuth(env, () => {
    throw new Error('sensitive detail');
  }), 'AUTH_FAILED');
});

const fs = require('node:fs');
const path = require('node:path');

const workflow = fs.readFileSync(
  path.resolve(__dirname,
    '../.github/workflows/sec03-ingestion-auth.yml'),
  'utf8'
);

test('authentication workflow is manual and main-only', () => {
  assert.match(workflow, /^on:\n  workflow_dispatch:\n\n/m);
  assert.match(workflow, /github\.ref == 'refs\/heads\/main'/);
  assert.match(workflow, /test "\$GITHUB_REF" = refs\/heads\/main/);
  assert.match(workflow, /test "\$GITHUB_EVENT_NAME" = workflow_dispatch/);
  assert.doesNotMatch(workflow,
    /^\s+(push|schedule|pull_request(?:_target)?):/m);
});

test('workflow permissions and checkout are constrained', () => {
  assert.match(workflow, /^permissions:\n  contents: read$/m);
  assert.match(workflow, /actions\/checkout@[a-f0-9]{40}/);
  assert.match(workflow, /actions\/setup-node@[a-f0-9]{40}/);
  assert.match(workflow, /ref: \$\{\{ github\.sha \}\}/);
  assert.match(workflow, /persist-credentials: false/);
});

test('secrets are scoped to the authentication step', () => {
  const boundary = workflow.indexOf(
    '      - name: Read-only ingestion authentication'
  );
  assert.ok(boundary > 0);

  const preparation = workflow.slice(0, boundary);
  const authentication = workflow.slice(boundary);

  assert.match(preparation, /npm ci --ignore-scripts/);
  assert.doesNotMatch(preparation, /secrets\./);

  const secrets = [...authentication.matchAll(
    /secrets\.([A-Z0-9_]+)/g
  )].map(match => match[1]);

  assert.deepEqual(secrets, [
    'SUPABASE_URL',
    'SUPABASE_SERVICE_ROLE_KEY'
  ]);
});

test('workflow uses shared client and bounded execution', () => {
  assert.match(workflow, /timeout-minutes: 5/);
  assert.match(workflow, /timeout --kill-after=5s 30s node/);
  assert.match(workflow, /require\('\.\/src\/db'\)/);
  assert.match(workflow, /verifyIngestionAuth\(/);
  assert.match(workflow,
    /process\.exit\(result === 'PASS' \? 0 : 1\)/);
});

test('workflow cannot invoke bulk ingestion or deployment', () => {
  assert.doesNotMatch(workflow,
    /ingest-nhtsa|render deploy|gh workflow run|curl|wget|set -x/i);
  assert.doesNotMatch(workflow,
    /console\.log\(process\.env|console\.error/);
});

test('aborted request fails without exposing error details', async () => {
  const loadClient = () => ({
    supabase: {
      from: () => ({
        select: () => ({
          limit: () => ({
            abortSignal: async () => {
              throw new DOMException(
                'synthetic sensitive detail', 'AbortError'
              );
            }
          })
        })
      })
    }
  });

  assert.equal(await verifyIngestionAuth(env, loadClient),
    'AUTH_FAILED');
});

test('checkout identity is verified before dependency installation', () => {
  const verification = workflow.indexOf(
    'test "$(git rev-parse HEAD)" = "$GITHUB_SHA"'
  );
  assert.ok(verification > 0);
  assert.ok(verification < workflow.indexOf('npm ci'));
});

test('raw authentication process output is suppressed', () => {
  assert.match(workflow,
    /timeout --kill-after=5s 30s node >\/dev\/null 2>&1/);
  assert.match(workflow, /echo "INGESTION_AUTH=PASS"/);
  assert.match(workflow, /echo "INGESTION_AUTH=FAIL"/);
});
