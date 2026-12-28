'use strict';

// Ruling 8 (Brian, Dec 26 2026): one wording for every estimated likelihood.
// The backend uses the exact file the browser loads, so API text and page text
// cannot drift apart. See public/js/sksk-likelihood.js.
module.exports = require('../../public/js/sksk-likelihood.js');
