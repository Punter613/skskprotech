'use strict';
const express = require('express');
const { detectCriticalSafety, criticalSafetyResult, detectSafetyAdvisories } = require('../core/orchestrator/reported.safety');
const router = express.Router();
const fields = ['symptoms', 'customerStates', 'mechanicNotices', 'notes'];
router.post('/', (req, res) => {
  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).some(key => !fields.includes(key)) ||
      fields.some(key => body[key] !== undefined && (!Array.isArray(body[key]) ||
        body[key].length > 20 || body[key].some(value => typeof value !== 'string' || value.length > 2000)))) {
    return res.status(400).json({ success: false, error: 'Invalid safety observations' });
  }
  const observations = fields.flatMap(key => body[key] || []);
  if (!observations.some(value => value.trim())) {
    return res.status(400).json({ success: false, error: 'Safety observations required' });
  }
  const detected = detectCriticalSafety(observations);
  const {triggered} = detected;
  res.setHeader('Cache-Control', 'no-store');
  return res.json({ success: true, triggered, persisted: false, repairAuthorized: false,
    result: triggered ? criticalSafetyResult(detected) : null,
    // #373: non-hold advisories; empty does not mean the vehicle is safe.
    advisories: triggered ? [] : detectSafetyAdvisories(observations) });
});
module.exports = router;
