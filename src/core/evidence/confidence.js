'use strict';

function normalizeConfidence(value = {}) {
  const raw = value?.percentage;
  const numeric = typeof raw === 'number' || (typeof raw === 'string' && raw.trim() !== '');
  const percentage = numeric && Number.isFinite(Number(raw))
    ? Math.max(0, Math.min(100, Math.round(Number(raw)))) : null;
  const supplied = String(value?.rating ?? '').trim().toUpperCase();
  const rating = percentage === null ? 'UNKNOWN'
    : ['LOW', 'MODERATE', 'MEDIUM', 'HIGH'].includes(supplied)
      ? (supplied === 'MEDIUM' ? 'MODERATE' : supplied)
      : percentage >= 80 ? 'HIGH' : percentage >= 50 ? 'MODERATE' : 'LOW';
  return { percentage, rating };
}

module.exports = { normalizeConfidence };
