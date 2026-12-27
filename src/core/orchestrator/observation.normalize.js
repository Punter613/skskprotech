'use strict';

// PR C (S-03 / S2-02 / R-04): one canonical text form for every reported-
// safety matcher. This only folds how a report is typed (Unicode, spacing,
// quotes, contractions, common hazard-noun typos). It never removes words,
// so it cannot turn a reported symptom into a denial.

// Zero-width, soft hyphen, word joiner, BOM and bidi controls.
const invisible = /[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\ufeff]/g;
const quotes = [[/[\u2018\u2019\u201a\u201b\u2032\u2035\u02bc\u02b9\u0060\u00b4\uff07]/g, "'"], [/[\u201c\u201d\u201e\u201f\u2033\u2036\u00ab\u00bb]/g, '"']];
// Lowercase Cyrillic and Greek letters that render like Latin letters.
const lookalikes = Object.freeze({
  '\u0430': 'a', '\u0435': 'e', '\u043e': 'o', '\u0440': 'p', '\u0441': 'c', '\u0445': 'x', '\u0443': 'y',
  '\u0456': 'i', '\u0458': 'j', '\u0455': 's', '\u043a': 'k', '\u043c': 'm', '\u043d': 'h', '\u0442': 't',
  '\u0432': 'b', '\u0501': 'd', '\u04bb': 'h', '\u04cf': 'l', '\u051b': 'q', '\u051d': 'w', '\u0451': 'e',
  '\u03b1': 'a', '\u03bf': 'o', '\u03c1': 'p', '\u03b5': 'e', '\u03b9': 'i', '\u03ba': 'k', '\u03bd': 'v',
  '\u03c4': 't', '\u03c5': 'u', '\u03c7': 'x', '\u03b2': 'b', '\u03b7': 'n', '\u03b3': 'y', '\u03c9': 'w',
  '\u03ac': 'a', '\u03ad': 'e', '\u03cc': 'o', '\u03af': 'i', '\u03cd': 'u'
});
const lookalikePattern = new RegExp('[' + Object.keys(lookalikes).join('') + ']', 'g');

const contractions = [
  [/\b(are|is|was|were|do|does|did|could|would|should|have|has|had|must|need)n'?t\b/g, '$1 not'],
  [/\bwon'?t\b/g, 'will not'],
  [/\bcan'?t\b/g, 'cannot'],
  [/\bain't\b/g, 'is not'],
  [/\bshan't\b/g, 'shall not'],
  // "engine's on fire", "it's smoking"; possessives read the same way.
  [/\b(engine|motor|car|truck|vehicle|suv|van|jeep|wheel|tire|tyre|steering|pedal|brake|battery|hood|transmission|fuel|gas|it|that|there|here|what|smoke|something)'s\b/g, '$1 is'],
  [/\b(they|we|you)'re\b/g, '$1 are'],
  [/\b(i|we|they|you)'ve\b/g, '$1 have'],
  [/\bi'm\b/g, 'i am']
];

// Hazard-noun typos only. Over-blocking beats under-blocking (owner ruling
// Dec 26 2026). "breaks" folds to "brakes" only next to brake context so
// "the car breaks down" keeps its meaning.
const brakeVerbs = '(?:fail(?:s|ed|ing)?|went|go(?:es)?|gave|quit|stop(?:s|ped)?|are|is|were|was|do|does|did|will|would|not|no|feel(?:s)?|felt|pedal|fluid|lines?|hoses?|pads?|rotors?|squeal\\w*|squeak\\w*|grind\\w*|work\\w*|died|locked|lock(?:s|ing)?|barely|hardly|completely|totally|just|have|had|seem\\w*|aren|isn|don|doesn|didn|won)';
const typos = [
  [/\b(?:brkaes?|brkes?|brakse|barkes?|braeks?|brakess|brakez|breakes|breaks?(?=\s+(?:pedal|fluid|line|hose|pad|rotor|caliper|failure|light|system)s?\b))\b/g, m => /s$/.test(m) || /^(?:brakse|breakes|brakess|brakez)$/.test(m) ? 'brakes' : 'brake'],
  [new RegExp('\\b(my|the|no|zero|lost|front|rear|your|our|his|her|their|all|of|emergency|parking|e|hand|new|bad|spongy|soft|mushy)\\s+breaks\\b', 'g'), '$1 brakes'],
  [new RegExp('\\bbreaks(?=\\s+' + brakeVerbs + '\\b)', 'g'), 'brakes'],
  [/\bbreaking\s+(power|distance|performance|ability)\b/g, 'braking $1'],
  [/\b(?:stearing|steeing|steerig|steerng|sterring|steering|steerin|stering|steeering)\b/g, 'steering'],
  [/\btyre(s?)\b/g, 'tire$1'],
  [/\blug ?nuts?\b/g, m => /s$/.test(m) ? 'lug nuts' : 'lug nut'],
  [/\bair[- ]bags?\b/g, m => /s$/.test(m) ? 'airbags' : 'airbag'],
  [/\b(?:trasmission|transmision|tranmission|transmisson)\b/g, 'transmission'],
  [/\bengin\b|\bengien\b|\benigne\b/g, 'engine'],
  [/\bsmokeing\b/g, 'smoking'],
  [/\bpedle\b/g, 'pedal']
];

function normalizeObservation(value) {
  let text = String(value ?? '').normalize('NFKC').replace(invisible, '');
  for (const [pattern, replacement] of quotes) text = text.replace(pattern, replacement);
  text = text.toLowerCase().replace(lookalikePattern, ch => lookalikes[ch]);
  // Every whitespace run becomes one space; a run holding a line break stays
  // one line break so the existing clause boundary survives.
  text = text.replace(/\s+/g, run => /[\n\r\u0085\u2028\u2029]/.test(run) ? '\n' : ' ').trim();
  for (const [pattern, replacement] of contractions) text = text.replace(pattern, replacement);
  for (const [pattern, replacement] of typos) text = text.replace(pattern, replacement);
  return text;
}

// Scoped denial (S-04): a negator counts only when it sits within three words
// before the matched hazard span, inside the same local phrase. A denial of a
// different hazard later in the clause can no longer cancel this one.
const localBreak = /\b(?:and|then|so|because|while|when|after|with|also|plus|until)\b/;
const negator = /^(?:no|not|never|without|nor|none|denies|denied|denying|neither)$/;
function negatedBefore(before) {
  const local = String(before).split(localBreak).pop();
  const words = local.split(/[^a-z0-9-]+/).filter(Boolean).slice(-3);
  return words.some(word => negator.test(word));
}
const postDenial = /^\s*(?:(?:was|is|were|are|has been|have been|had been|been)\s+)?(?:ruled out|not present|not observed|not reproduced|not confirmed|not found|not true|denied|never happened|did not happen)\b/;
function deniedAfter(after) {
  return postDenial.test(String(after));
}

// A zero-width space or word joiner can stand between two words
// ("brakes\u200bfailed") or inside one ("f\u200bailed"). Read it both ways:
// the observation is kept removed, and a spaced variant is added beside it.
const separatorLike = /[\u200b\u2060\ufeff\u180e]/;
function normalizeObservations(observations) {
  const out = [];
  for (const value of Array.isArray(observations) ? observations : observations == null ? [] : [observations]) {
    const raw = String(value ?? '');
    out.push(normalizeObservation(raw));
    if (separatorLike.test(raw)) out.push(normalizeObservation(raw.replace(new RegExp(separatorLike.source, 'g'), ' ')));
  }
  return out;
}

module.exports = { normalizeObservation, normalizeObservations, negatedBefore, deniedAfter };
