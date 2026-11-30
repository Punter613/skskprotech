'use strict';
const express = require('express');
const {reportedFlashingMil, reportedSinkingBrake, criticalSafetyResult} = require('../core/orchestrator/reported.safety');
const {resolveRequestDtcEvidence, trustedDtcCodes, summarizeDtcProvenance, publicDtcEvidence} = require('../core/evidence/dtc.provenance');
const router = express.Router();
router.post('/', (req, res) => {
  const body = req.body;
  const fields = ['symptoms','customerStates','mechanicNotices','notes'];
  if (!body || typeof body !== 'object' || Array.isArray(body) || fields.some(k => body[k] !== undefined && (!Array.isArray(body[k]) || body[k].length > 20 || body[k].some(v => typeof v !== 'string' || v.length > 2000)))) return res.status(400).json({success:false,error:'Invalid observations'});
  const vehicle = body.vehicle || {};
  if (typeof vehicle !== 'object' || Array.isArray(vehicle) || ['make','model','engine'].some(k => vehicle[k] !== undefined && (typeof vehicle[k] !== 'string' || vehicle[k].length > 60)) || (vehicle.year !== undefined && !Number.isInteger(Number(vehicle.year)))) return res.status(400).json({success:false,error:'Invalid vehicle'});
  const observations = fields.flatMap(k => body[k] || []);
  const allowed = [...fields, 'vehicle', 'codes', 'obdCodes', 'dtcEvidence'];
  if (Object.keys(body).some(k => !allowed.includes(k))) return res.status(400).json({success:false,error:'Unsupported offline field'});
  for (const k of ['codes','obdCodes','dtcEvidence']) {
    if (body[k] === undefined) continue;
    if (!Array.isArray(body[k]) || body[k].length > 20 || body[k].some(v => k === 'dtcEvidence' ? (!v || typeof v !== 'object' || Array.isArray(v) || Object.keys(v).some(key => !['code','source','verified'].includes(key)) || typeof v.code !== 'string' || typeof v.source !== 'string' || !['SCAN_TOOL','MANUAL','MANUAL_ENTRY','PLACEHOLDER','UNKNOWN'].includes(v.source) || typeof v.verified !== 'boolean' || v.code.length > 10) : typeof v !== 'string' || v.length > 10)) return res.status(400).json({success:false,error:'Invalid DTC evidence'});
  }
  if (req.auth?.type === 'guest_diagnose' && body.dtcEvidence !== undefined) return res.status(400).json({success:false,error:'Guest evidence must be manual'});
  const records = resolveRequestDtcEvidence(body);
  const codes = trustedDtcCodes(records);
  const provenance = {...summarizeDtcProvenance(records),records:publicDtcEvidence(records)};
  const flashingMil = reportedFlashingMil(observations), sinkingBrake = reportedSinkingBrake(observations);
  const safety = flashingMil || sinkingBrake;
  const tests = ['Record symptoms, operating conditions and verified scan-tool data; arrange professional inspection before repairs.'];
  if (provenance.excludedCount) tests.push('Verify entered codes with a scan tool before using them for diagnosis.');
  if (codes.includes('P0300')) tests.push('P0300 indicates random or multiple-cylinder misfire detected; review freeze-frame and misfire counters with a scan tool. It does not identify a failed part.');
  const hypotheses = []; // Offline intake cannot attest component fitment.
  const safetyResult = safety ? criticalSafetyResult({flashingMil,sinkingBrake},provenance) : null;
  res.setHeader('Cache-Control','no-store');
  return res.json({success:true,mode:'OFFLINE_LIMITED_ASSISTANCE',diagnosisGenerated:false,persisted:false,repairAuthorized:false,driveDisposition:safety?'DO_NOT_DRIVE':'NOT_ASSESSED',dtcProvenance:provenance,safety:safetyResult?{safetyWarning:safetyResult.safetyWarning,driveDisposition:'DO_NOT_DRIVE'}:null,hypotheses:hypotheses.map(h=>({status:'UNCONFIRMED',cause:h.cause,tests:h.tests})),recommendedTests:safety?[]:tests,notice:'Limited deterministic assistance; no confirmed diagnosis, fitment verification or authorization to drive or repair.'});
});
module.exports = router;
