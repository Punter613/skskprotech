// Quick Ask retrieval layer.
// Reads previously collected evidence + trusted confirmed repair outcomes.
// It does not call an LLM and it does not create verified repair truth.

const { supabase: defaultSupabase } = require('../../db');
const { scrapeLEMONManuals } = require('../../services/lemon');
const { buildCanonicalSearchTerms, extractCanonicalProfile, extractDtcs, classifyManualSection } = require('../automotive.normalization');
const { manualPageIdentity, manualVehicleApplicability } = require('./manual.reference.applicability');
const { deidentifyKnowledgeExamples, deidentifyQuickAskResult } = require('./deidentify');

const STOP = new Set(['the','a','an','and','or','of','to','in','on','for','with','is','it','this','that','what','would','could','cause','causes','issue','issues','problem','problems','most','common']);
const SHORT_TOKENS = new Set(['ac','cv','tp','o2']);
const AC_DOMAIN_TOKENS = new Set(['ac','hvac','airconditioning']);
const LEMON_SHELL = /(?:\bservice manual\s*[~\-]?\s*lemon manuals\b|\blemon manuals\s*:\s*even more car manuals\b|\bhome\s*>>|\bjuly\s+1\s*:\s*so it begins\b)/i;

// Production retrieval contract: deterministic paging with hard candidate ceilings.
// TSBs are scoped by year/make/model before paging. Confirmed repair rows are
// scoped by trusted flag + labels.vehicle before paging, then correction-deduped
// locally because the newest correction determines whether an outcome is active.
const QUICK_ASK_SCAN_BOUNDS = Object.freeze({
  tsbs: Object.freeze({ pageSize: 250, maxScan: 5000 }),
  confirmedRepairs: Object.freeze({ pageSize: 500, maxScan: 5000 })
});

function clean(v) { return String(v ?? '').trim(); }
function norm(v) { return clean(v).toLowerCase().replace(/\s+/g, ' '); }
function normalizeSearchText(v) {
  return norm(v)
    .replace(/\bair[\s\-]+condition(?:ing)?\b/g, ' ac hvac airconditioning ')
    .replace(/\ba\s*[\/.\-]?\s*c\b/g, ' ac hvac airconditioning ')
    .replace(/\bhvac\b/g, ' ac hvac airconditioning ')
    .replace(/\s+/g, ' ')
    .trim();
}
function decodeHtmlEntities(v) {
  return clean(v)
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}
function cleanEvidenceText(v, max = 320) {
  let text = decodeHtmlEntities(v)
    .replace(/<[^>]*>/g, ' ')
    .replace(/[\t\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const shell = text.search(LEMON_SHELL);
  if (shell > 0) text = text.slice(0, shell).trim();
  text = text.replace(/\s+-\s+Description\s+/i, ' — ').replace(/^Description\s+/i, '');
  if (text.length > max) text = `${text.slice(0, max - 1).trimEnd()}…`;
  return text;
}
function cleanBulletinDate(v) {
  const text = cleanEvidenceText(v, 120);
  const iso = text.match(/\b\d{4}-\d{2}-\d{2}\b/);
  if (iso) return iso[0];
  const named = text.match(/\b(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},\s+\d{4}\b/i);
  return named ? named[0] : text;
}
function tokens(v) {
  return [...new Set(normalizeSearchText(v)
    .replace(/[^a-z0-9]+/g, ' ')
    .split(' ')
    .filter(t => (t.length > 2 || SHORT_TOKENS.has(t)) && !STOP.has(t)))];
}
function vehicleMatches(candidate = {}, requested = {}) {
  const sameMake = !requested.make || norm(candidate.make) === norm(requested.make);
  const sameModel = !requested.model || norm(candidate.model) === norm(requested.model);
  const sameYear = !requested.year || !candidate.year || Number(candidate.year) === Number(requested.year);
  return sameMake && sameModel && sameYear;
}
function tokenMatchCount(text, queryTokens) {
  if (!queryTokens.length) return 0;
  const hay = new Set(tokens(text));
  const acIntent = queryTokens.some(t => AC_DOMAIN_TOKENS.has(t));
  if (acIntent && ![...AC_DOMAIN_TOKENS].some(t => hay.has(t))) return 0;
  return queryTokens.reduce((n, t) => n + (hay.has(t) ? 1 : 0), 0);
}
function relevanceScore(text, queryTokens) {
  if (!queryTokens.length) return 0;
  return tokenMatchCount(text, queryTokens) / queryTokens.length;
}
function focusedRelevanceScore(text, queryTokens, queryDtcs = []) {
  const base = relevanceScore(text, queryTokens);
  if (base <= 0) return 0;
  const rowDtcs = new Set(extractDtcs(text));
  if (queryDtcs.some(code => rowDtcs.has(code))) return 1 + base;
  if (queryTokens.length >= 5 && tokenMatchCount(text, queryTokens) < 2) return 0;
  return base;
}
function causeFromExample(example = {}) {
  const raw = example.labels?.rawAiOutput;
  if (typeof raw === 'string') return clean(raw);
  if (raw && typeof raw === 'object') return clean(raw.primaryCause || raw.confirmedCause || raw.result || raw.cause);
  return '';
}
function vehicleFromExample(example = {}) {
  return example.labels?.vehicle || example.metadata?.vehicle || {};
}
function repairText(example = {}) {
  const actual = example.labels?.actualRepair;
  const cause = causeFromExample(example);
  return [cause, typeof actual === 'string' ? actual : JSON.stringify(actual || {})].join(' ');
}
const { validateActiveFeedback } = require('../learning/active.feedback.projection');

function activeTrustedExamples(rows = []) {
  const trusted = rows.filter(row => row.metadata?.trustedForTraining === true && row.labels?.confirmedRepairCase);
  const latestByJob = new Map();
  for (const row of trusted) {
    const jobId = row.request_id || row.requestId || row.id;
    const correctionCount = Number(row.labels?.confirmedRepairCase?.correctionCount || 0);
    const current = latestByJob.get(jobId);
    const currentCount = Number(current?.labels?.confirmedRepairCase?.correctionCount || 0);
    const rowDate = new Date(row.metadata?.createdAt || row.stored_at || 0).getTime();
    const currentDate = new Date(current?.metadata?.createdAt || current?.stored_at || 0).getTime();
    if (!current || correctionCount > currentCount || (correctionCount === currentCount && rowDate > currentDate)) {
      latestByJob.set(jobId, row);
    }
  }
  return [...latestByJob.values()];
}
function bulletinKey(row = {}) {
  const number = norm(row.bulletin_number);
  if (number) return `number:${number}`;
  return `fallback:${norm(row.subject || row.title)}|${cleanBulletinDate(row.bulletin_date)}`;
}
function normalizeTsbRow(row = {}) {
  const body = cleanEvidenceText(row.body_text, 320);
  return {
    ...row,
    title: cleanEvidenceText(row.title, 180),
    bulletin_number: cleanEvidenceText(row.bulletin_number, 80),
    bulletin_date: cleanBulletinDate(row.bulletin_date),
    group_name: cleanEvidenceText(row.group_name, 120),
    subject: cleanEvidenceText(row.subject, 220),
    body_text: body,
    source: cleanEvidenceText(row.source, 80),
    source_url: clean(row.source_url)
  };
}
function manualItemText(item = {}) {
  const meta = item.meta || {};
  return [item.title, item.url, meta.headings, meta.snippet, meta.matchedKeywords, meta.facts].filter(Boolean).join(' ');
}
function isTsbManualItem(item = {}) {
  return /\btsb\b|technical service bulletin|service bulletin/i.test(manualItemText(item));
}
function isManualContainerItem(item = {}) {
  const title = cleanEvidenceText(item.title, 220);
  let path = '';
  try { path = decodeURIComponent(new URL(clean(item.url)).pathname); } catch (_) {}
  return /^repair and diagnosis(?: \(single page\))?(?:\s+—.*)?$/i.test(title) ||
    /free car service manuals/i.test(title) ||
    /\/Repair and Diagnosis(?: \(Single Page\))?\/?$/i.test(path);
}
function scanTelemetry(source, bounds, rowsScanned, scanLimitReached, vehicleFilterStage) {
  return {
    source,
    pageSize: bounds.pageSize,
    maxScan: bounds.maxScan,
    rowsScanned,
    scanLimitReached: !!scanLimitReached,
    resultsMayBePartial: !!scanLimitReached,
    vehicleFilterStage
  };
}

// Only source text and independently matched anchors can admit a reference.
// Scraper scores, generated keywords and derived facts are navigation hints.
function manualFocusScore(item = {}, query = '') {
  const denied = { eligible: false, score: 0, matchedKeywords: [], matchedComponents: [] };
  const page = manualPageIdentity(item.url);
  if (!page || isManualContainerItem(item)) return denied;
  const title = cleanEvidenceText(item.title, 180).split(/\s+—\s+/)[0];
  const headings = cleanEvidenceText(item.meta?.headings, 220).replace(/\bRepair and Diagnosis\b/gi, '');
  const snippet = cleanEvidenceText(item.meta?.snippet, 420);
  if (!snippet || LEMON_SHELL.test(snippet) || /\b(?:table of contents|dtc index|dtc list|all dtcs|trouble code index|trouble code list)\b/i.test(title)) return denied;
  const { profile: wanted } = buildCanonicalSearchTerms({}, { query, symptoms: query });
  const identity = extractCanonicalProfile({ title, headings: [headings], url: page.section.join(' ') });
  const body = extractCanonicalProfile({ bodyText: snippet });
  const overlap = (key) => wanted[key].filter(value => identity[key].includes(value) && body[key].includes(value));
  const codes = overlap('dtcs');
  const components = overlap('components');
  const sounds = overlap('sounds');
  const conditions = overlap('conditions');
  const systems = overlap('systems');

  // A matching parent/category alone never proves that its child page answers
  // the question. Require matching anchors in the returned excerpt as well.
  if (wanted.dtcs.length && !codes.length) return denied;
  if (wanted.components.length && !components.length) return denied;
  if (wanted.systems.length && !systems.length) return denied;
  if (!codes.length && !components.length && !sounds.length && !conditions.length) return denied;
  // An operating condition without a component, code, symptom sound or system
  // is too broad (e.g. "hot") to establish question relevance.
  if (!codes.length && !components.length && !sounds.length && !systems.length) return denied;

  // Respect explicit mechanic intent using the focused section identity, not the
  // generic "Repair and Diagnosis" parent or a crawler's derived section label.
  const section = classifyManualSection({ title, headings: [headings, page.section.at(-1)], bodyText: snippet });
  const intent = /\b(?:torque|specifications?|specs?)\b/i.test(query) ? 'SPEC'
    : /\b(?:replace|replacement|remove|removal|install|installation|overhaul)\b/i.test(query) ? 'REPAIR'
    : /\b(?:test|testing|diagnose|diagnosis|troubleshoot|inspection|inspect|verify)\b/i.test(query) ? 'TEST_OR_DIAGNOSIS'
    : null;
  if (wanted.dtcs.length && !intent && !['TEST', 'DIAGNOSIS'].includes(section)) return denied;
  if (intent && (intent === 'TEST_OR_DIAGNOSIS' ? !['TEST', 'DIAGNOSIS'].includes(section) : section !== intent)) return denied;

  const matchedKeywords = [...new Set([...codes, ...components, ...sounds, ...conditions, ...systems])];
  return {
    eligible: true,
    score: codes.length * 120 + components.length * 100 + sounds.length * 25 + conditions.length * 20 + systems.length * 5,
    matchedComponents: components,
    matchedKeywords,
    relevanceExplanation: 'Source section and excerpt match: ' + matchedKeywords.join(', ') +
      (intent ? '; section matches requested ' + (intent === 'TEST_OR_DIAGNOSIS' ? 'test/diagnosis' : intent.toLowerCase()) : '') + '.'
  };
}

function normalizeManualItem(item, page, focus, applicability) {
  const meta = item.meta || {};
  return {
    title: cleanEvidenceText(item.title || 'Repair & Diagnosis reference', 180),
    url: page.url,
    source: page.source,
    headings: cleanEvidenceText(meta.headings, 220),
    snippet: cleanEvidenceText(meta.snippet, 420),
    matchedKeywords: cleanEvidenceText(focus.matchedKeywords.join(', '), 180),
    relevanceExplanation: cleanEvidenceText(focus.relevanceExplanation, 420),
    applicability,
    evidenceType: 'REPAIR_DIAGNOSIS',
    verifiesCurrentFault: false,
    authorizesRepair: false
  };
}

class QuickAskRetriever {
  constructor(client = defaultSupabase, manualProvider = scrapeLEMONManuals) {
    this.client = client;
    this.manualProvider = manualProvider;
  }

  async _tsbs(vehicle, query, limit) {
    const bounds = QUICK_ASK_SCAN_BOUNDS.tsbs;
    if (!this.client) return { ranked: [], telemetry: scanTelemetry('vehicle_tsb_corpus', bounds, 0, false, 'database') };
    const qt = tokens(query);
    const queryDtcs = extractDtcs(query);
    if (!qt.length) return { ranked: [], telemetry: scanTelemetry('vehicle_tsb_corpus', bounds, 0, false, 'database') };

    // Scope to the requested vehicle before any page is read, then score locally.
    const rows = [];
    let exhausted = false;
    for (let offset = 0; offset < bounds.maxScan; offset += bounds.pageSize) {
      const requestSize = Math.min(bounds.pageSize, bounds.maxScan - offset);
      let q = this.client.from('vehicle_tsb_corpus').select('year,make,model,title,bulletin_number,bulletin_date,group_name,subject,body_text,source,source_url');
      if (vehicle.year) q = q.eq('year', Number(vehicle.year));
      if (vehicle.make) q = q.ilike('make', clean(vehicle.make));
      if (vehicle.model) q = q.ilike('model', clean(vehicle.model));
      q = q.order('id', { ascending: true });
      const { data, error } = await q.range(offset, offset + requestSize - 1);
      if (error) throw new Error(`vehicle_tsb_corpus lookup failed: ${error.message}`);
      const page = data || [];
      rows.push(...page);
      if (page.length < requestSize) {
        exhausted = true;
        break;
      }
    }
    const scanLimitReached = !exhausted && rows.length >= bounds.maxScan;

    const scored = rows.map(raw => {
      const row = normalizeTsbRow(raw);
      const text = [row.title,row.group_name,row.subject,row.body_text].join(' ');
      const relevance = focusedRelevanceScore(text, qt, queryDtcs);
      return { row, relevance };
    }).filter(item => item.relevance > 0);

    const bestByBulletin = new Map();
    for (const item of scored) {
      const key = bulletinKey(item.row);
      const current = bestByBulletin.get(key);
      const itemDate = String(item.row.bulletin_date || '');
      const currentDate = String(current?.row?.bulletin_date || '');
      const better = !current ||
        item.relevance > current.relevance ||
        (item.relevance === current.relevance && itemDate > currentDate) ||
        (item.relevance === current.relevance && itemDate === currentDate && item.row.body_text.length > current.row.body_text.length);
      if (better) bestByBulletin.set(key, item);
    }

    return {
      ranked: [...bestByBulletin.values()]
        .sort((a,b) => b.relevance - a.relevance || String(b.row.bulletin_date || '').localeCompare(String(a.row.bulletin_date || '')))
        .slice(0, limit)
        .map(({ row }) => row),
      telemetry: scanTelemetry('vehicle_tsb_corpus', bounds, rows.length, scanLimitReached, 'database')
    };
  }

  async _manualEvidence(vehicle, query, limit, manualQuery = query) {
    const qt = tokens(query);
    if (!this.manualProvider || !qt.length) return { references: [], source: null, fromCache: false, error: null };
    try {
      const manual = await this.manualProvider(vehicle, { query, symptoms: query, keywords: qt });
      if (manual?.error) return { references: [], source: manual.source || null, fromCache: !!manual.fromCache, error: manual.error };
      const source = manual?.source || 'LEMON_MANUALS';
      const best = new Map();
      for (const item of manual?.items || []) {
        if (isTsbManualItem(item)) continue;
        const page = manualPageIdentity(item.url);
        const applicability = manualVehicleApplicability(page, vehicle);
        if (!applicability) continue;
        const focus = manualFocusScore(item, manualQuery);
        if (!focus.eligible) continue;
        const ref = normalizeManualItem(item, page, focus, applicability);
        // The same factory page is often reachable through both a direct component
        // path and a category/subtree path. Prefer the best-focused copy by title.
        const key = norm(ref.title) || norm(ref.url);
        const current = best.get(key);
        if (!current || focus.score > current.relevance) best.set(key, { ref, relevance: focus.score });
      }
      return {
        references: [...best.values()].sort((a,b) => b.relevance - a.relevance).slice(0, limit).map(x => x.ref),
        source,
        fromCache: !!manual?.fromCache,
        error: null
      };
    } catch (error) {
      return { references: [], source: null, fromCache: false, error: error.message };
    }
  }

  async _confirmedRepairs(vehicle, query, limit) {
    const bounds = QUICK_ASK_SCAN_BOUNDS.confirmedRepairs;
    if (!this.client) return { sampleSize: 0, ranked: [], telemetry: scanTelemetry('feedback_examples', bounds, 0, false, 'database-json') };

    // Trusted confirmed outcomes persist vehicle identity in labels.vehicle. Apply
    // those JSON filters before paging so high global feedback volume does not make
    // an unrelated vehicle consume this request's scan budget.
    const rows = [];
    let exhausted = false;
    for (let offset = 0; offset < bounds.maxScan; offset += bounds.pageSize) {
      const requestSize = Math.min(bounds.pageSize, bounds.maxScan - offset);
      let q = this.client
        .from('feedback_examples')
        .select('id,request_id,labels,metadata,stored_at')
        .eq('metadata->trustedForTraining', true);
      if (vehicle.year) q = q.eq('labels->vehicle->year', Number(vehicle.year));
      if (vehicle.make) q = q.ilike('labels->vehicle->>make', clean(vehicle.make));
      if (vehicle.model) q = q.ilike('labels->vehicle->>model', clean(vehicle.model));
      q = q
        .order('stored_at', { ascending: false })
        .order('id', { ascending: true });
      const { data, error } = await q.range(offset, offset + requestSize - 1);
      if (error) throw new Error(`feedback_examples lookup failed: ${error.message}`);
      const page = data || [];
      rows.push(...page);
      if (page.length < requestSize) {
        exhausted = true;
        break;
      }
    }
    const scanLimitReached = !exhausted && rows.length >= bounds.maxScan;

    const qt = tokens(query);
    const queryDtcs = extractDtcs(query);
    const authority = await validateActiveFeedback(this.client, rows);
    let matched = activeTrustedExamples(authority.rows)
      .filter(row => vehicleMatches(vehicleFromExample(row), vehicle))
      .filter(row => norm(row.labels?.mechanicAssessment?.diagnosisCorrect) === 'correct')
      .map(row => ({ row, cause: causeFromExample(row), relevance: focusedRelevanceScore(repairText(row), qt, queryDtcs) }))
      .filter(x => x.cause);

    if (qt.length) matched = matched.filter(x => x.relevance > 0);

    const priorConfirmedCases = qt.length ? matched
      .filter(({row}) => row.metadata?.source === 'confirmed_repair_case' &&
        row.labels?.confirmedRepairCase?.fingerprint &&
        row.labels?.confirmedRepairCase?.verifiedCaseFingerprint &&
        row.labels?.mechanicAssessment?.fixWorked === true)
      .filter(({row}) => {
        const v = vehicleFromExample(row);
        return vehicle.year && Number(v.year) === Number(vehicle.year) &&
          (!vehicle.engine || (v.engine && norm(v.engine) === norm(vehicle.engine)));
      })
      .sort((a,b) => b.relevance - a.relevance)
      .slice(0, Math.min(3, limit))
      .map(({cause}) => ({
        type: 'PRIOR_CONFIRMED_CASE',
        cause,
        historicalOnly: true,
        verifiesCurrentFault: false,
        authorizesRepair: false
      })) : [];

    const groups = new Map();
    for (const item of matched) {
      const key = norm(item.cause);
      const g = groups.get(key) || { cause: item.cause, count: 0, relevance: 0 };
      g.count += 1;
      g.relevance = Math.max(g.relevance, item.relevance);
      groups.set(key, g);
    }
    const total = matched.length;
    const ranked = [...groups.values()]
      .sort((a,b) => b.relevance - a.relevance || b.count - a.count)
      .slice(0, limit)
      .map(g => ({
        cause: g.cause,
        confirmedCases: g.count,
        sampleSize: total,
        observedRepairShare: total ? Number((g.count / total).toFixed(3)) : null,
        evidenceStrength: total >= 20 ? 'HIGH' : total >= 5 ? 'MEDIUM' : total > 0 ? 'LOW' : 'NONE'
      }));
    // Cross-shop knowledge leaves this method de-identified (allowlist). Matching
    // above used the full internal rows; nothing below carries VIN, shop, mechanic,
    // job or free-text note identity. See ./deidentify.js.
    return {
      sampleSize: total,
      priorConfirmedCases: deidentifyKnowledgeExamples(priorConfirmedCases),
      ranked: deidentifyKnowledgeExamples(ranked),
      telemetry: { ...scanTelemetry('feedback_examples', bounds, rows.length, scanLimitReached, 'database-json'), authorityValidationPartial: authority.partial, resultsMayBePartial: scanLimitReached || authority.partial }
    };
  }

  async ask({ vehicle = {}, query = '', limit = 5 } = {}) {
    const capped = Math.min(10, Math.max(1, Number(limit) || 5));
    if (!clean(vehicle.make) || !clean(vehicle.model)) {
      throw new Error('Quick Ask requires vehicle.make and vehicle.model');
    }
    const queryText = clean(query);
    const [repairs, manual, tsbs] = await Promise.all([
      this._confirmedRepairs(vehicle, queryText, capped),
      this._manualEvidence(vehicle, queryText, capped),
      this._tsbs(vehicle, queryText, capped)
    ]);
    const warnings = [
      'Repair & Diagnosis references are source material, not confirmation of a fault.',
      'Observed repair share is not diagnostic probability.',
      'Published TSB frequency is not repair probability.',
      'Quick Ask does not verify a fault or unlock repair authorization.'
    ];
    if (tsbs.telemetry.scanLimitReached) {
      warnings.unshift(`Published TSB retrieval reached its ${tsbs.telemetry.maxScan}-row vehicle-scoped scan bound; results may be partial.`);
    }
    if (repairs.telemetry.scanLimitReached) {
      warnings.unshift(`Confirmed-repair retrieval reached its ${repairs.telemetry.maxScan}-row vehicle-scoped scan bound; observed repair shares may be partial.`);
    }
    if (repairs.telemetry.authorityValidationPartial) warnings.unshift('Confirmed-repair authority validation reached its bounded history scan; unproven outcomes are omitted and shares may be partial.');
    if (manual.error) warnings.unshift(`Repair & Diagnosis lookup unavailable: ${manual.error}`);
    if (!tokens(queryText).length) {
      warnings.unshift('No question or symptom text was provided; published and manual evidence are not ranked without a query.');
    }
    return deidentifyQuickAskResult({
      status: 'SUCCESS',
      mode: 'RETRIEVAL_ONLY',
      queryMode: tokens(queryText).length ? 'QUERY' : 'VEHICLE_ONLY',
      vehicle: { year: vehicle.year || null, make: clean(vehicle.make), model: clean(vehicle.model), engine: clean(vehicle.engine) || null },
      query: queryText,
      repairDiagnosisEvidence: manual.references,
      repairDiagnosisSource: manual.source,
      repairDiagnosisFromCache: manual.fromCache,
      commonConfirmedRepairs: repairs.ranked,
      priorConfirmedCases: repairs.priorConfirmedCases || [],
      confirmedRepairSampleSize: repairs.sampleSize,
      publishedEvidence: tsbs.ranked,
      retrievalTelemetry: {
        tsbs: tsbs.telemetry,
        confirmedRepairs: repairs.telemetry
      },
      warnings
    });
  }
}

module.exports = {
  QuickAskRetriever,
  QUICK_ASK_SCAN_BOUNDS,
  tokens,
  activeTrustedExamples,
  vehicleMatches,
  causeFromExample,
  cleanEvidenceText,
  cleanBulletinDate,
  bulletinKey,
  normalizeTsbRow,
  normalizeSearchText,
  relevanceScore,
  focusedRelevanceScore,
  tokenMatchCount,
  manualItemText,
  manualFocusScore,
  normalizeManualItem,
  isTsbManualItem,
  isManualContainerItem,
  scanTelemetry
};
