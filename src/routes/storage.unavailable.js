'use strict';

// S9: a job-store failure is a 503 (try again), never a 404 "not found" or a
// 409 conflict verdict. Codes come from services/job.lifecycle.js.
const STORAGE_FAILURE_CODES = new Set(['PERSISTENCE_READ_FAILED', 'PERSISTENCE_WRITE_FAILED', 'PERSISTENCE_UNAVAILABLE']);

// Only errors without their own status: a server-authored storage error that
// already carries statusCode (and a safe message) keeps its existing response.
function isStorageUnavailable(err) {
  return STORAGE_FAILURE_CODES.has(err?.code) && !Number.isInteger(err?.statusCode);
}

function sendStorageUnavailable(res, err, extra = {}) {
  if (res.headersSent) return res.end();
  return res.status(503).json({
    success: false,
    error: 'Job storage is temporarily unavailable. Try again shortly.',
    code: err.code,
    ...extra
  });
}

module.exports = { isStorageUnavailable, sendStorageUnavailable };
