'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const { citationSanitizerMiddleware, sanitizeUserFacingPayload } = require('../src/core/evidence/citation.sanitizer');

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

test('B17: every evidence-carrying router runs the citation sanitizer before its routes', () => {
  const cases = [
    ['src/routes/diagnose.js', 'router.use(citationSanitizerMiddleware);'],
    ['src/routes/estimate.js', 'router.use(citationSanitizerMiddleware);'],
    ['src/routes/quick.ask.js', 'router.use(citationSanitizerMiddleware);'],
    ['src/routes/jobs.protected.js', 'router.use(citationSanitizerMiddleware);'],
    ['src/routes/intelligence.routes.js', 'router.use(citationSanitizerMiddleware);']
  ];
  for (const [file, line] of cases) {
    const source = read(file);
    const at = source.indexOf(line);
    assert.ok(at > 0, file);
    const firstRoute = source.search(/router\.(get|post|put|patch|delete)\(|router\.use\((?!citationSanitizerMiddleware)/);
    assert.ok(firstRoute === -1 || at < firstRoute, file + ': sanitizer must come before routes');
  }
});

test('B17: a legacy stored job or client packet with a mirror URL is scrubbed on the jobs read path', async () => {
  const legacy = {
    job: { jobId: 'job_1', diagnosis: { evidencePacket: {
      citations: [{ url: 'https://lemon-manuals.la/toyota/2012/camry/brakes', title: 'LEMON Manuals brake page' }],
      notes: 'See https://www.lemon-manuals.la/x for details'
    } } }
  };
  const app = express();
  app.use(citationSanitizerMiddleware);
  app.get('/job', (req, res) => res.json(legacy));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  try {
    const body = await (await fetch(`http://127.0.0.1:${server.address().port}/job`)).json();
    const text = JSON.stringify(body);
    assert.doesNotMatch(text, /lemon-manuals/i);
    assert.deepEqual(body, sanitizeUserFacingPayload(legacy));
  } finally { await new Promise(r => server.close(r)); }
});
