'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { classifyProject } = require('../scripts/ci/sec03-project-classification');

const prod = 'https://irwhynrausoqjokyaxbf.supabase.co';
const sandbox = 'https://bzgdovasolhoslruyfev.supabase.co';

test('production project is recognized', () => {
  assert.equal(classifyProject(prod), 'production');
  assert.equal(classifyProject(prod + '/'), 'production');
});

test('test project is recognized', () => {
  assert.equal(classifyProject(sandbox), 'test');
  assert.equal(classifyProject(sandbox + '/'), 'test');
});

test('unknown and deceptive URLs fail closed', () => {
  for (const value of [
    undefined, null, '', 123, {},
    'https://unknown.supabase.co',
    'http://irwhynrausoqjokyaxbf.supabase.co',
    prod + '.example.com',
    prod + '@example.com',
    prod + '/rest/v1',
    prod + '?redirect=evil',
    prod + '#fragment',
    prod + ':443',
    ' ' + prod,
    prod + ' '
  ]) {
    assert.equal(classifyProject(value), 'other');
  }
});

const fs = require('node:fs');
const path = require('node:path');

const workflow = fs.readFileSync(
  path.resolve(__dirname, '../.github/workflows/sec03-ingestion-diagnostic.yml'),
  'utf8'
);

test('diagnostic is manual and restricted to trusted main', () => {
  assert.match(workflow, /^on:\n  workflow_dispatch:\n\n/m);
  assert.match(workflow, /github\.ref == 'refs\/heads\/main'/);
  assert.match(workflow, /test "\$GITHUB_REF" = refs\/heads\/main/);
  assert.match(workflow, /test "\$GITHUB_EVENT_NAME" = workflow_dispatch/);
  assert.doesNotMatch(workflow, /^\s+(push|schedule|pull_request(?:_target)?):/m);
});

test('diagnostic uses read-only permissions and exact checkout', () => {
  assert.match(workflow, /^permissions:\n  contents: read$/m);
  assert.match(workflow, /actions\/checkout@[a-f0-9]{40}/);
  assert.match(workflow, /ref: \$\{\{ github\.sha \}\}/);
  assert.match(workflow, /persist-credentials: false/);
});

test('diagnostic accesses only the configured URL secret', () => {
  const secrets = [...workflow.matchAll(/secrets\.([A-Z0-9_]+)/g)]
    .map(match => match[1]);
  assert.deepEqual(secrets, ['SUPABASE_URL']);
  assert.doesNotMatch(workflow, /SERVICE_ROLE|Authorization|apikey|curl|wget|fetch\(/i);
});

test('diagnostic emits classification only and rejects unknown projects', () => {
  assert.match(workflow, /classifyProject\(process\.env\.SUPABASE_URL\)/);
  assert.match(workflow, /console\.log\('INGESTION_PROJECT=' \+ result\)/);
  assert.match(workflow, /if \(result === 'other'\) process\.exitCode = 1/);
  assert.doesNotMatch(workflow, /console\.log\(process\.env/);
});
