const express = require('express');
const { requireApiAccess } = require('../middleware/api.access');
const router = express.Router();

// Durable-first knowledge coverage planner, mounted here so its existing
// /api/knowledge-builder paths stay unchanged.
//
// SEC-05: /coverage aggregates verified-repair counts across every shop, so the
// whole lane requires authenticated API access (shop key or Supabase user with
// a shop). Guest diagnosis keys are not shop keys and are rejected here. The
// guard lives on this router, not only in api/server.js, so any mount of this
// router is protected. There is no owner/admin role yet; narrowing this to an
// owner-only principal is a tracked follow-up.
//
// The legacy /api/oem-data/:vin/:procedure bridge was removed: it was mounted
// without authentication and built a shell command from request input for a
// ./lemon-core binary that is not part of this repository. Do not reintroduce
// shell execution on a request path.
router.use('/api/knowledge-builder', requireApiAccess, require('./knowledge.builder'));

module.exports = router;
