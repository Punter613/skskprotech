'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const lifecycle = fs.readFileSync(path.join(__dirname, '../src/services/job.lifecycle.js'), 'utf8');
const middleware = fs.readFileSync(path.join(__dirname, '../src/middleware/job.lifecycle.middleware.js'), 'utf8');
const protectedJobs = fs.readFileSync(path.join(__dirname, '../src/routes/jobs.protected.js'), 'utf8');
const access = fs.readFileSync(path.join(__dirname, '../src/middleware/api.access.js'), 'utf8');
const authorizedEstimate = fs.readFileSync(path.join(__dirname, '../src/routes/estimate.authorized.js'), 'utf8');
const outcomes = fs.readFileSync(path.join(__dirname, '../src/services/job.outcome.events.js'), 'utf8');
const migration = fs.readFileSync(path.join(__dirname, '../supabase/migrations/20260930040500_tenant_scope_service_jobs.sql'), 'utf8');

test('service jobs persist authenticated shop ownership in migration-safe payload', () => {
  assert.ok(lifecycle.includes("shopId: ownerShopId || ''"));
  assert.ok(lifecycle.includes("shopId: ownerShopId || ''"));
  assert.equal(lifecycle.includes('shop_id: ownerShopId || null'), false);
  assert.ok(lifecycle.includes('jobBelongsToShop(job, ownerShopId)'));
  assert.ok(migration.includes('add column if not exists shop_id text'));
  assert.ok(migration.includes('(shop_id, job_id)'));
  assert.ok(migration.includes("payload->>'shopId'"));
});

test('job cache is partitioned by shop and job id', () => {
  assert.ok(lifecycle.includes('::'));
  assert.ok(lifecycle.includes('cacheKey(jobId, ownerShopId)'));
  assert.ok(lifecycle.includes('jobBelongsToShop(memory, ownerShopId)'));
});

test('authenticated HTTP lifecycle passes server shop context into storage', () => {
  assert.ok(middleware.includes('const { jobId: _untrustedJobId, shopId: _untrustedShopId, ...diagnosisInput } = req.body || {}'));
  assert.ok(middleware.includes('createJob(diagnosisInput, req.shopId)'));
  assert.ok(middleware.includes('createInitialDiagnosisJob(diagnosisInput, req.shopId)'));
  // S9: estimate reads are strict (storage outage -> 503) and still shop-scoped.
  assert.ok(middleware.includes('getJob(jobId, req.shopId, { strict: true })'));
  // B7: result, evidence packet and sanitized intake are one write, bound to
  // the guarded revision of the shop-scoped job instead of a later read.
  // Stride R1: keyed completion writes are also fenced to the attempt claim.
  assert.ok(middleware.includes('const options = { expectedRevision: job.revision, ...(keyed ? { requireDurable: true, expectedFence: fence } : {}) }'));
  assert.ok(middleware.includes('await recordDiagnosis(job.jobId, payload.result, payload.traceLog || null, req.shopId, {\n          ...options,\n          evidencePacket,'));
  assert.ok(middleware.includes('recordDiagnosisFailure(job.jobId, payload?.details || payload?.error || \'Diagnosis failed\', req.shopId, {\n        ...options,'));
  assert.equal(middleware.includes('Number(persisted?.revision)'), false, 'no second completion write');
  assert.ok(protectedJobs.includes('getJob(req.params.id, req.shopId, { fresh: true })'));
  assert.ok(authorizedEstimate.includes('getJob(jobId, req.shopId, { strict: true })'));
  assert.ok(access.includes("markPrincipal(req, 'shop_key', shopId, { shopId })"));
  assert.ok(access.includes('req.shopId = shopId'));
});

test('shop ownership is not read from request headers in lifecycle storage', () => {
  assert.equal(lifecycle.includes("headers['x-tenant-id']"), false);
  assert.equal(lifecycle.includes('user_metadata'), false);
});


test('outcome memory projection uses the same shop/job partition key', () => {
  assert.ok(outcomes.includes('memoryKey(event.jobId, shopId)'));
  assert.ok(outcomes.includes('memoryKey(jobId, shopId)'));
});
