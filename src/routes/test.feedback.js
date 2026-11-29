'use strict';
const express = require('express');
const { randomUUID } = require('node:crypto');
const fields = new Set(['vehicle','complaint','suggestedTest','usefulTest','wrongTest','excessiveCertainty','confirmedRepair','traceId']);
// Matches the id /api/diagnose emits: 'TR-' + Date.now() in uppercase hex (src/routes/diagnose.js).
const TRACE_ID = /^TR-[0-9A-F]{8,16}$/;
const TRACE_ID_MAX = 19;
const vehicleFields = new Set(['year','make','model','engine']);
const sensitive = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}|\b(?:\d[ .()-]?){10,}\b|\b[A-HJ-NPR-Z0-9]{17}\b/i;
function clean(value, max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || sensitive.test(value)) throw new Error('Invalid feedback text');
  return value.trim();
}
function validate(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(k => !fields.has(k))) throw new Error('Invalid feedback fields');
  const v = body.vehicle;
  if (!v || typeof v !== 'object' || Array.isArray(v) || Object.keys(v).some(k => !vehicleFields.has(k)) || !Number.isInteger(v.year) || v.year < 1886 || v.year > new Date().getUTCFullYear()+2) throw new Error('Invalid vehicle');
  const vehicle = {year:v.year,make:clean(v.make,60),model:clean(v.model,60)};
  if (v.engine !== undefined) vehicle.engine = clean(v.engine,60);
  const result = {vehicle,complaint:clean(body.complaint,500)};
  for (const k of ['suggestedTest','usefulTest','wrongTest','confirmedRepair']) if (body[k] !== undefined) result[k] = clean(body[k],500);
  if (typeof body.excessiveCertainty !== 'boolean') throw new Error('Invalid certainty flag');
  result.excessiveCertainty = body.excessiveCertainty;
  if (!result.excessiveCertainty && !['suggestedTest','usefulTest','wrongTest','confirmedRepair'].some(k => result[k])) throw new Error('Feedback required');
  return result;
}
// Optional link to the diagnosis being graded. Client-supplied and unverified:
// it only lets a reviewer find the matching trace; it proves nothing about content.
function validateTraceId(body) {
  if (body.traceId === undefined) return undefined;
  if (typeof body.traceId !== 'string' || body.traceId.length > TRACE_ID_MAX || !TRACE_ID.test(body.traceId)) throw new Error('Invalid trace id');
  return body.traceId;
}
async function persist(row) {
  const FeedbackSupabaseAdapter = require('../core/learning/feedback.supabase.adapter');
  await new FeedbackSupabaseAdapter().savePendingGuestFeedback(row);
}
function createFeedbackRouter(save = persist) {
  const router = express.Router();
  router.post('/', async (req,res) => {
    let feedback;
    let traceId;
    try { feedback = validate(req.body); traceId = validateTraceId(req.body); } catch { return res.status(400).json({success:false,error:'Invalid feedback; use vehicle and technical details only, without personal information'}); }
    const id = randomUUID();
    const row = {id,feedback,status:'pending_review'};
    if (traceId) row.traceId = traceId;
    try { await save(row); }
    catch { return res.status(503).json({success:false,error:'Feedback storage unavailable'}); }
    return res.status(201).json({success:true,id,status:'pending_review'});
  });
  return router;
}
module.exports = { createFeedbackRouter, validate, validateTraceId };
