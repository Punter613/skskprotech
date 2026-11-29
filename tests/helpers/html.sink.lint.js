'use strict';
// Static lint for HTML sinks in the shop UI.
//
// For every innerHTML / outerHTML assignment, insertAdjacentHTML call and
// document.write call, the right-hand side must be built only from:
//   - string literals / template text,
//   - values passed through the shared escape helper (escapeHtml, or its
//     lifecycle alias esc),
//   - numbers (Number(...), Math.*, .length, numeric loop indexes),
//   - ternaries / && / || / + whose rendered branches obey these rules,
//   - list.map(esc) / list.map(x => <safe>).join(<literal>),
//   - local variables or functions whose own definitions obey these rules
//     (resolved and checked recursively),
//   - a short, reasoned per-file allowlist.
// It is deliberately conservative: anything it cannot prove safe is reported.

const SAFE_CALLS = new Set(['escapeHtml', 'esc']);

function isIdentStart(ch) { return /[A-Za-z_$]/.test(ch); }

function prevSignificant(src, i) {
  for (let j = i - 1; j >= 0; j--) if (!/\s/.test(src[j])) return src[j];
  return '';
}

function skipString(src, i) {
  const q = src[i];
  for (let j = i + 1; j < src.length; j++) {
    if (src[j] === '\\') { j++; continue; }
    if (src[j] === q) return j + 1;
  }
  throw new Error('unterminated string at ' + i);
}

function skipRegex(src, i) {
  let inClass = false;
  for (let j = i + 1; j < src.length; j++) {
    const ch = src[j];
    if (ch === '\\') { j++; continue; }
    if (inClass) { if (ch === ']') inClass = false; continue; }
    if (ch === '[') { inClass = true; continue; }
    if (ch === '/') { let k = j + 1; while (/[a-z]/i.test(src[k] || '')) k++; return k; }
    if (ch === '\n') break;
  }
  throw new Error('unterminated regex at ' + i);
}

// Returns { end, parts: [{start,end}] } for interpolations of the template at i.
function skipTemplate(src, i) {
  const parts = [];
  for (let j = i + 1; j < src.length; j++) {
    const ch = src[j];
    if (ch === '\\') { j++; continue; }
    if (ch === '`') return { end: j + 1, parts };
    if (ch === '$' && src[j + 1] === '{') {
      const start = j + 2;
      const end = scanTo(src, start, '}');
      parts.push({ start, end });
      j = end;
    }
  }
  throw new Error('unterminated template at ' + i);
}

const REGEX_PREV = new Set(['', '(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '<', '>', '~', '^']);

// Scan from i to the index of the closing char `close` at depth 0 (exclusive).
function scanTo(src, i, close) {
  let depth = 0;
  for (let j = i; j < src.length; j++) {
    const ch = src[j];
    if (ch === '"' || ch === "'") { j = skipString(src, j) - 1; continue; }
    if (ch === '`') { j = skipTemplate(src, j).end - 1; continue; }
    if (ch === '/' && src[j + 1] === '/') { j = src.indexOf('\n', j); if (j < 0) j = src.length; continue; }
    if (ch === '/' && src[j + 1] === '*') { j = src.indexOf('*/', j) + 1; continue; }
    if (ch === '/' && REGEX_PREV.has(prevSignificant(src, j))) { j = skipRegex(src, j) - 1; continue; }
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') {
      if (depth === 0) { if (ch === close) return j; throw new Error(`unbalanced ${ch} at ${j}`); }
      depth--;
    }
  }
  throw new Error('no closing ' + close);
}

// Read one expression starting at i; stops at ; , ) ] } at depth 0.
function readExpr(src, i) {
  let depth = 0;
  for (let j = i; j < src.length; j++) {
    const ch = src[j];
    if (ch === '"' || ch === "'") { j = skipString(src, j) - 1; continue; }
    if (ch === '`') { j = skipTemplate(src, j).end - 1; continue; }
    if (ch === '/' && src[j + 1] === '/') { j = src.indexOf('\n', j); if (j < 0) j = src.length; continue; }
    if (ch === '/' && src[j + 1] === '*') { j = src.indexOf('*/', j) + 1; continue; }
    if (ch === '/' && REGEX_PREV.has(prevSignificant(src, j))) { j = skipRegex(src, j) - 1; continue; }
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') { if (depth === 0) return src.slice(i, j); depth--; }
    else if ((ch === ';' || ch === ',') && depth === 0) return src.slice(i, j);
  }
  return src.slice(i);
}

// Top-level token positions of operators in expression e.
function topLevel(e, test) {
  const hits = [];
  let depth = 0;
  for (let j = 0; j < e.length; j++) {
    const ch = e[j];
    if (ch === '"' || ch === "'") { j = skipString(e, j) - 1; continue; }
    if (ch === '`') { j = skipTemplate(e, j).end - 1; continue; }
    if (ch === '/' && REGEX_PREV.has(prevSignificant(e, j)) && e[j + 1] !== '/' ) { j = skipRegex(e, j) - 1; continue; }
    if (ch === '(' || ch === '[' || ch === '{') { depth++; continue; }
    if (ch === ')' || ch === ']' || ch === '}') { depth--; continue; }
    if (depth === 0) { const n = test(e, j); if (n) { hits.push([j, n]); j += n - 1; } }
  }
  return hits;
}

function stripParens(e) {
  e = e.trim();
  while (e.startsWith('(')) {
    try { if (scanTo(e, 1, ')') === e.length - 1) { e = e.slice(1, -1).trim(); continue; } } catch (_) {}
    break;
  }
  return e;
}

function isWholeString(e) {
  if (e[0] !== '"' && e[0] !== "'") return false;
  try { return skipString(e, 0) === e.length; } catch (_) { return false; }
}

function wholeCall(e, names) {
  const m = e.match(/^([A-Za-z_$][\w$.]*)\s*\(/);
  if (!m || !names(m[1])) return null;
  const close = scanTo(e, m[0].length, ')');
  return { name: m[1], rest: e.slice(close + 1).trim(), args: e.slice(m[0].length, close) };
}

function makeChecker(src, opts = {}) {
  const numeric = new Set(opts.numeric || []);
  const allow = new Map(Object.entries(opts.allow || {}));
  const failures = [];

  function definitions(name) {
    const out = [];
    const re = new RegExp(`(?:\\b(?:const|let|var)\\s+|,\\s*)${name.replace(/\$/g, '\\$')}\\s*=(?![=>])`, 'g');
    let m;
    while ((m = re.exec(src))) out.push(readExpr(src, m.index + m[0].length));
    return out;
  }

  function functionReturns(name) {
    const re = new RegExp(`function\\s+${name.replace(/\$/g, '\\$')}\\s*\\(`);
    const m = re.exec(src);
    if (!m) return null;
    const paramsEnd = scanTo(src, m.index + m[0].length, ')');
    const open = src.indexOf('{', paramsEnd);
    const close = scanTo(src, open + 1, '}');
    const body = src.slice(open + 1, close);
    const out = [];
    const rr = /\breturn\b/g;
    let r;
    while ((r = rr.exec(body))) out.push(readExpr(body, r.index + 6));
    return out;
  }

  function arrowBodyExprs(arg) {
    const m = arg.match(/^\s*(?:\(([^)]*)\)|([A-Za-z_$][\w$]*))\s*=>\s*/);
    if (!m) return null;
    const body = arg.slice(m[0].length).trim();
    if (!body.startsWith('{')) return [body];
    const inner = body.slice(1, scanTo(body, 1, '}'));
    const out = [];
    const rr = /\breturn\b/g;
    let r;
    while ((r = rr.exec(inner))) out.push(readExpr(inner, r.index + 6));
    return out;
  }

  function safe(expr, seen = new Set(), depth = 0) {
    if (depth > 40) return false;
    const e = stripParens(expr);
    if (!e) return false;
    if (allow.has(e)) return true;
    if (isWholeString(e)) return true;
    if (/^-?\d+(\.\d+)?$/.test(e)) return true;
    if (/^(true|false|null|undefined)$/.test(e)) return true;

    // Whole template literal: every interpolation must be safe.
    if (e[0] === '`') {
      const t = skipTemplate(e, 0);
      if (t.end === e.length) return t.parts.every(p => safe(e.slice(p.start, p.end), seen, depth + 1));
    }

    // Ternary: cond ? a : b — cond is not rendered.
    const q = topLevel(e, (s, j) => (s[j] === '?' && s[j + 1] !== '.' && s[j + 1] !== '?' && s[j - 1] !== '?') ? 1 : 0);
    if (q.length) {
      const qi = q[0][0];
      const rest = e.slice(qi + 1);
      let nest = 0, colon = -1;
      topLevel(rest, (s, j) => {
        if (colon >= 0) return 0;
        if (s[j] === '?' && s[j + 1] !== '.' && s[j + 1] !== '?' && s[j - 1] !== '?') { nest++; return 1; }
        if (s[j] === ':') { if (nest === 0) { colon = j; return 1; } nest--; return 1; }
        return 0;
      });
      if (colon < 0) return false;
      return safe(rest.slice(0, colon), seen, depth + 1) && safe(rest.slice(colon + 1), seen, depth + 1);
    }

    // || and ?? : every operand may be rendered.
    const ors = topLevel(e, (s, j) => (s.startsWith('||', j) || s.startsWith('??', j)) ? 2 : 0);
    if (ors.length) {
      const parts = []; let last = 0;
      for (const [j] of ors) { parts.push(e.slice(last, j)); last = j + 2; }
      parts.push(e.slice(last));
      return parts.every(p => safe(p, seen, depth + 1));
    }
    // && : a falsy left side renders as false/0/''/null/undefined text only.
    const ands = topLevel(e, (s, j) => s.startsWith('&&', j) ? 2 : 0);
    if (ands.length) return safe(e.slice(ands[ands.length - 1][0] + 2), seen, depth + 1);

    // Binary + concatenation.
    const plus = topLevel(e, (s, j) => (s[j] === '+' && s[j + 1] !== '+' && s[j - 1] !== '+' && s[j + 1] !== '=' && j > 0) ? 1 : 0);
    if (plus.length) {
      const parts = []; let last = 0;
      for (const [j] of plus) { parts.push(e.slice(last, j)); last = j + 1; }
      parts.push(e.slice(last));
      return parts.every(p => safe(p, seen, depth + 1));
    }

    // Comparisons render as true/false.
    if (topLevel(e, (s, j) => /^(===|!==|==|!=|<=|>=)/.test(s.slice(j)) ? 3 : 0).length) return true;

    // escapeHtml(...) / esc(...), whole expression.
    const esc = wholeCall(e, n => SAFE_CALLS.has(n));
    if (esc && esc.rest === '') return true;

    // Numbers.
    const num = wholeCall(e, n => n === 'Number' || /^Math\.\w+$/.test(n));
    if (num && (num.rest === '' || /^\.toFixed\(\d*\)$/.test(num.rest))) return true;
    if (/^[A-Za-z_$][\w$.?]*\.length$/.test(e)) return true;
    if (numeric.has(e)) return true;

    // list.map(esc).join(lit)  /  list.map(arrow).join(lit)
    const join = e.match(/\.join\((\s*(['"])(?:\\.|(?!\2).)*\2\s*)\)$/);
    if (join) {
      const before = e.slice(0, join.index);
      const mapIdx = before.lastIndexOf('.map(');
      if (mapIdx >= 0) {
        try {
          const close = scanTo(before, mapIdx + 5, ')');
          if (close === before.length - 1) {
            const arg = before.slice(mapIdx + 5, close).trim();
            if (SAFE_CALLS.has(arg)) return true;
            const bodies = arrowBodyExprs(arg);
            if (bodies && bodies.length) return bodies.every(b => safe(b, seen, depth + 1));
          }
        } catch (_) {}
      }
      return false;
    }

    // Local function returning HTML: every return must be safe.
    const call = wholeCall(e, n => /^[A-Za-z_$][\w$]*$/.test(n) && !SAFE_CALLS.has(n));
    if (call && call.rest === '') {
      const key = 'fn:' + call.name;
      if (seen.has(key)) return true;
      const rets = functionReturns(call.name);
      if (rets && rets.length) { seen.add(key); return rets.every(r => safe(r, seen, depth + 1)); }
      return false;
    }

    // Local variable: every definition must be safe.
    if (/^[A-Za-z_$][\w$]*$/.test(e)) {
      if (seen.has(e)) return true;
      const defs = definitions(e);
      if (!defs.length) return false;
      seen.add(e);
      return defs.every(d => safe(d, seen, depth + 1));
    }
    return false;
  }

  return { safe, failures };
}

function findSinks(src) {
  const sinks = [];
  const assign = /\.(innerHTML|outerHTML)\s*\+?=(?!=)/g;
  let m;
  while ((m = assign.exec(src))) sinks.push({ kind: m[1], index: m.index, rhs: readExpr(src, m.index + m[0].length) });
  const calls = /(insertAdjacentHTML|document\.write(?:ln)?)\s*\(/g;
  while ((m = calls.exec(src))) {
    const start = m.index + m[0].length;
    let arg = start;
    if (m[1] === 'insertAdjacentHTML') { readExpr(src, start); arg = start + readExpr(src, start).length + 1; }
    sinks.push({ kind: m[1], index: m.index, rhs: readExpr(src, arg) });
  }
  return sinks;
}

function lineOf(src, index) { return src.slice(0, index).split('\n').length; }

function lintSource(src, opts) {
  const checker = makeChecker(src, opts);
  const problems = [];
  const sinks = findSinks(src);
  for (const s of sinks) {
    if (!checker.safe(s.rhs)) problems.push(`line ${lineOf(src, s.index)} ${s.kind}: ${s.rhs.trim().slice(0, 160)}`);
  }
  return { sinks, problems };
}

module.exports = { lintSource, findSinks, makeChecker, readExpr };
