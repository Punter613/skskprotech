/* Shared output-encoding helpers for the shop UI.
 *
 * Every server- or AI-derived string that is interpolated into an HTML string
 * (innerHTML / insertAdjacentHTML / outerHTML / document.write) must pass
 * through escapeHtml. Every URL placed in an href/src must pass through
 * safeHttpUrl first (absolute http/https only; anything else is dropped) and
 * then through escapeHtml for the attribute context.
 *
 * Pure (no DOM) so Node tests can exercise it directly.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SKSKEscape = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

  function escapeHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, ch => HTML_ESCAPES[ch]);
  }

  // Returns a normalized absolute http(s) URL, or '' when the value is not one.
  // Relative URLs, javascript:, data:, vbscript:, file:, etc. are all rejected.
  function safeHttpUrl(value) {
    const raw = String(value == null ? '' : value).trim();
    if (!raw) return '';
    let parsed;
    try {
      parsed = new URL(raw);
    } catch (_) {
      return '';
    }
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : '';
  }

  return { escapeHtml, safeHttpUrl };
});
