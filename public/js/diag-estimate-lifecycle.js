'use strict';

(() => {
  // Shared output encoding (public/js/sksk-escape.js, loaded by index.html).
  const { escapeHtml } = window.SKSKEscape;
  const ACTIVE_JOB_KEY = 'sksk_active_diag_job';
  const VERIFIED_JOB_KEY = 'sksk_verified_diag_job';
  let safetyHeld = false;
  let diagnosisInFlight = false;

  function byId(id) {
    return document.getElementById(id);
  }

  function setSession(key, value) {
    try {
      if (value) sessionStorage.setItem(key, value);
      else sessionStorage.removeItem(key);
    } catch (_) {}
  }

  function getSession(key) {
    try { return sessionStorage.getItem(key) || ''; }
    catch (_) { return ''; }
  }

  function showCardError(cardId, message) {
    const card = byId(cardId);
    if (!card) return;
    card.className = 'result-card visible error';
    card.innerHTML = `<div class="result-header"><div class="result-header-left">❌ Action Required</div></div><div class="result-body"><div class="result-text">${escapeHtml(message)}</div></div>`;
  }

  async function postJson(url, payload, timeoutMs) {
    const res = await fetchWithTimeout(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify(payload)
    }, ...(timeoutMs ? [timeoutMs] : []));
    const data = await readBody(res);
    if (!res.ok) { const e = new Error(data.error || `Request failed (${res.status})`); e.status = res.status; e.code = data.code; e.data = data; throw e; }
    return data;
  }

  function activateTab(tabId) {
    document.querySelectorAll('.tab').forEach(tab => tab.classList.remove('active'));
    document.querySelectorAll('.panel').forEach(panel => panel.classList.remove('active'));
    const button = document.querySelector(`.tab[data-tab="${tabId}"]`);
    const panel = byId(tabId);
    if (button) button.classList.add('active');
    if (panel) panel.classList.add('active');
  }

  function syncEstimateFormFromDiagnosis(confirmedCause) {
    const diagVin = (byId('diagVin')?.value || '').trim();
    if (diagVin && byId('vin')) byId('vin').value = diagVin;
    if (byId('customerStates')) byId('customerStates').value = byId('diagSymptoms')?.value || '';

    const notes = (byId('diagNotes')?.value || '').trim();
    if (byId('mechanicNotices')) {
      byId('mechanicNotices').value = [notes, confirmedCause ? `Verified fault: ${confirmedCause}` : ''].filter(Boolean).join('\n');
    }
    if (byId('obdCodes')) byId('obdCodes').value = byId('diagCodes')?.value || '';

    try {
      const active = activeVehicleForVin(diagVin);
      if (active && Object.keys(active).length) {
        if (byId('vehicleYear')) byId('vehicleYear').value = active.year || byId('vehicleYear').value;
        if (byId('vehicleMake')) byId('vehicleMake').value = active.make || byId('vehicleMake').value;
        if (byId('vehicleModel')) byId('vehicleModel').value = active.model || byId('vehicleModel').value;
        if (byId('vehicleTrim')) byId('vehicleTrim').value = [active.trim, active.engine].filter(Boolean).join(' ') || byId('vehicleTrim').value;
      }
    } catch (_) {}

    if (typeof saveForm === 'function') saveForm();
  }

  function appendVerificationPanel(result, jobId) {
    const card = byId('diagnoseResult');
    const body = card?.querySelector('.result-body');
    if (!body) return;

    const old = byId('skskVerificationPanel');
    if (old) old.remove();

    const firstTest = Array.isArray(result?.recommendedTests) && result.recommendedTests.length
      ? result.recommendedTests[0]
      : '';
    const suggestedTest = typeof firstTest === 'string'
      ? firstTest
      : String(firstTest?.name || firstTest?.test || firstTest?.description || '');

    const panel = document.createElement('div');
    panel.id = 'skskVerificationPanel';
    panel.className = 'result-section';
    panel.innerHTML = `
      <div class="result-section-title"><span class="icon">🧪</span> Test → Verify Gate</div>
      <div class="result-muted">Job ${escapeHtml(jobId)}. Record what you actually tested. Estimate stays locked until you explicitly verify a bounded fault.</div>
      <div class="grid-1" style="margin-top:8px">
        <div class="field">
          <label>Test performed</label>
          <input id="skskTestName" type="text" value="${escapeHtml(suggestedTest)}" placeholder="Example: compare all four wheel-speed PIDs">
        </div>
        <div class="field">
          <label>Observed test result</label>
          <textarea id="skskTestResult" placeholder="What did the test physically/measurably show?"></textarea>
        </div>
        <button type="button" class="btn" id="skskRecordTest">Record Test Result</button>
        <div class="field">
          <label>Confirmed fault — mechanic enters this after the test</label>
          <input id="skskConfirmedCause" type="text" placeholder="Do not copy the AI guess unless your test actually confirmed it">
        </div>
        <button type="button" class="btn primary" id="skskVerifyFault" disabled>✅ Verify Fault & Unlock Estimate</button>
        <div class="status-simple" id="skskVerifyStatus">Waiting for a recorded test.</div>
      </div>`;
    body.appendChild(panel);

    const recordButton = byId('skskRecordTest');
    let pendingTest = null;
    let lastRecorded = null;
    recordButton?.addEventListener('click', async () => {
      if (recordButton.disabled || getSession(ACTIVE_JOB_KEY) !== jobId) return;
      const name = (byId('skskTestName')?.value || '').trim();
      const testResult = (byId('skskTestResult')?.value || '').trim();
      const status = byId('skskVerifyStatus');
      if (!name || !testResult) {
        if (status) {
          status.className = 'status-simple error';
          status.textContent = 'Enter both the test performed and the observed result.';
        }
        return;
      }

      const signature = JSON.stringify([name, testResult]);
      if (signature === lastRecorded && !pendingTest) return;
      if (pendingTest && pendingTest.signature !== signature) {
        if (status) {
          status.className = 'status-simple error';
          status.textContent = 'The prior save may have committed. Restore the original observation and retry before recording a different test.';
        }
        return;
      }
      if (!pendingTest) pendingTest = {
        signature,
        id: globalThis.crypto?.randomUUID?.() || `ev-${Date.now()}-${Math.random().toString(16).slice(2)}`
      };
      recordButton.disabled = true;
      try {
        const data = await postJson(`${API_BASE}/api/jobs/${encodeURIComponent(jobId)}/tests`, {
          id: pendingTest.id, name,
          result: testResult,
          notes: 'Recorded from ProTech diagnosis verification gate'
        });
        if (getSession(ACTIVE_JOB_KEY) !== jobId) return;
        if (data.safetyDisposition === 'DO_NOT_DRIVE') { showSafetyOnly(card); return; }
        lastRecorded = signature;
        pendingTest = null;
        if (status) {
          status.className = 'status-simple success';
          status.textContent = 'Test recorded. Enter the specific fault this evidence confirmed.';
        }
        if (byId('skskVerifyFault')) byId('skskVerifyFault').disabled = false;
      } catch (err) {
        if (getSession(ACTIVE_JOB_KEY) !== jobId) return;
        if (err.data?.safetyDisposition === 'DO_NOT_DRIVE') { showSafetyOnly(card); return; }
        if (status) {
          status.className = 'status-simple error';
          status.textContent = err.message;
        }
      } finally {
        recordButton.disabled = false;
      }
    });

    byId('skskVerifyFault')?.addEventListener('click', async () => {
      if (safetyHeld || getSession(ACTIVE_JOB_KEY) !== jobId || recordButton.disabled) return;
      const confirmedCause = (byId('skskConfirmedCause')?.value || '').trim();
      const conclusion = (byId('skskTestResult')?.value || '').trim();
      const status = byId('skskVerifyStatus');
      if (!confirmedCause) {
        if (status) {
          status.className = 'status-simple error';
          status.textContent = 'Name the fault your test confirmed before verifying.';
        }
        return;
      }

      try {
        const data = await postJson(`${API_BASE}/api/jobs/${encodeURIComponent(jobId)}/verify`, {
          confirmed: true,
          confirmedCause,
          conclusion,
          notes: 'Explicit mechanic verification from ProTech UI'
        });
        if (safetyHeld || getSession(ACTIVE_JOB_KEY) !== jobId) return;
        if (data.status !== 'VERIFIED') throw new Error('Job did not enter VERIFIED state.');

        setSession(VERIFIED_JOB_KEY, jobId);
        syncEstimateFormFromDiagnosis(confirmedCause);
        if (status) {
          status.className = 'status-simple success';
          status.textContent = '✅ Fault verified. Estimate is unlocked for this job.';
        }
        activateTab('estimateTab');
      } catch (err) {
        if (status) {
          status.className = 'status-simple error';
          status.textContent = err.message;
        }
      }
    });
  }

  // Mirrors the server's drive-required filter (src/core/orchestrator/reported.safety.js).
  // Defence in depth: under a DO NOT DRIVE lock no step that needs the vehicle moving is shown.
  const DRIVE_REQUIRED = /\b(?:road[- ]?test(?:s|ed|ing)?|test[- ]?driv(?:e|es|ing|en)|drive[- ]?cycles?|driv(?:e|ing|en)\s+(?:it|the (?:vehicle|car|truck|suv)|home|normally|gently|carefully|slowly|to)|(?:while|when|during)\s+driving|continue\s+(?:to\s+)?driv|keep\s+driving|(?:safe|ok|okay|fine)\s+to\s+drive|can\s+(?:still\s+)?be\s+driven|driv(?:e)?able|on the road|highway|at speed|\d+\s*mph|under load|brake[- ]torque|power[- ]brake|stall[- ]test)\b/i;
  const SAFETY_UNAVAILABLE = 'Diagnosis unavailable right now; safety guidance above stands.';
  const LOCKED_LISTS = ['recommendedTests', 'secondaryCauses', 'repairSteps', 'proTips', 'knownIssues', 'additionalChecks'];

  function withoutDriveSteps(result) {
    const out = { ...result };
    for (const key of LOCKED_LISTS) {
      out[key] = (Array.isArray(result[key]) ? result[key] : []).filter(item => typeof item === 'string' && !DRIVE_REQUIRED.test(item));
    }
    out.probability = (Array.isArray(result.probability) ? result.probability : []).filter(p => p && typeof p.cause === 'string' && !DRIVE_REQUIRED.test(p.cause));
    return out;
  }

  // Persistent, non-dismissable DO NOT DRIVE lock. It sits outside the result card so
  // re-rendering the diagnosis never removes it; textContent only.
  function showSafetyLock(card, warning, note) {
    safetyHeld = true;
    const button = byId('btnDiagnose');
    if (button) button.disabled = true;
    let lock = byId('skskSafetyLock');
    const host = byId('skskSafetyLockHost');
    // Mixed cached assets may lack the new host. Prefer the global shell;
    // the old result-card parent is the last-resort visible warning location.
    const fallback = document.querySelector('.shell') || card?.parentNode;
    if (!lock && (host || fallback)) {
      lock = document.createElement('div');
      lock.id = 'skskSafetyLock';
      lock.className = 'safety-banner';
      lock.setAttribute('role', 'alert');
      const title = document.createElement('div');
      title.textContent = '⛔ DO NOT DRIVE';
      const text = document.createElement('div');
      text.id = 'skskSafetyLockText';
      const sub = document.createElement('div');
      sub.id = 'skskSafetyLockNote';
      const scope = document.createElement('div');
      scope.textContent = 'This job remains held. Use Clear / New Job only for a separate job; it does not clear this vehicle for driving.';
      lock.append(title, text, sub, scope);
      if (host) host.append(lock);
      else fallback.insertBefore(lock, fallback.firstChild || null);
    }
    if (!lock) return;
    const text = byId('skskSafetyLockText');
    if (warning) text.textContent = warning;
    else if (!text.textContent) text.textContent = 'Critical safety symptom reported. Do not drive this vehicle; arrange towing or a stationary professional inspection.';
    byId('skskSafetyLockNote').textContent = note || 'The diagnosis below is a hypothesis for stationary inspection only. It does not make the vehicle safe to drive.';
  }

  function clearConfirmedJob() {
    if (diagnosisInFlight) return;
    // A confirmed Clear Job is the operator's explicit decision to abandon an
    // unresolved diagnosis request; index.html warns first when one exists.
    diagnosisIntent = null;
    safetyHeld = false;
    byId('skskSafetyLock')?.remove();
    const button = byId('btnDiagnose');
    if (button) button.disabled = false;
    setSession(ACTIVE_JOB_KEY, '');
    setSession(VERIFIED_JOB_KEY, '');
  }
  window.SKSKLegacyLifecycle = { clearConfirmedJob, hasPendingDiagnosis: () => !!diagnosisIntent };

  function showSafetyOnly(card, detail) {
    setSession(ACTIVE_JOB_KEY, '');
    setSession(VERIFIED_JOB_KEY, '');
    showSafetyLock(card, null, SAFETY_UNAVAILABLE);
    if (card) {
      card.className = 'result-card visible error';
      card.textContent = SAFETY_UNAVAILABLE + (detail ? ` (${detail})` : '') + ' No repair authorization. Estimate locked.';
    }
    card?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  // B1 Command Center diagnostic idempotency (#367), matching lifecycle.html
  // (#366). One diagnosis intention lives only in this page's memory (never
  // browser storage): the exact submitted intake plus a cryptographically
  // random requestId. An ambiguous outcome (no response, a timeout, 429, or a
  // 5xx without a lifecycle identity) may hide a committed insert, so pressing
  // Diagnose again resends the same key and intake, and the server returns the
  // existing lifecycle (HTTP 409) instead of running the provider again.
  const DIAGNOSE_TIMEOUT_MS = 12 * 60 * 1000;
  const DIAGNOSIS_REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const KEYED_DIAGNOSIS_JOB_ID = /^SKSK-D-[0-9A-F]{32}$/;
  const PENDING_RETRY_NOTE = ' Press Diagnose again with the same details to retry safely: the same request ID is resent, so the server returns any job it already created instead of running another diagnosis.';
  let diagnosisIntent = null;

  function diagnosisAttempt(payload) {
    const snapshot = JSON.stringify(payload);
    if (diagnosisIntent) {
      if (diagnosisIntent.snapshot === snapshot) return diagnosisIntent;
      const e = new Error('The previous diagnosis request may already have created a job. Restore the original details to retry it, or use Clear Job to discard it and start a separate job.');
      e.code = 'DIAGNOSIS_INTENT_PENDING';
      throw e;
    }
    let requestId;
    try { requestId = globalThis.crypto?.randomUUID?.(); } catch (_) { /* No insecure fallback. */ }
    if (typeof requestId !== 'string' || !DIAGNOSIS_REQUEST_ID.test(requestId)) {
      const e = new Error('Secure browser request IDs are unavailable. Use a supported secure (HTTPS) browser before running diagnosis.');
      e.code = 'DIAGNOSIS_KEY_UNAVAILABLE';
      throw e;
    }
    diagnosisIntent = { snapshot, body: { ...payload, requestId } };
    return diagnosisIntent;
  }

  // Only an answer that identifies the lifecycle, or a definite 4xx rejection,
  // ends the intention. Anything else keeps the same key for a safe retry.
  function settleDiagnosisIntent(intent, outcome = {}) {
    if (!intent || diagnosisIntent !== intent) return false;
    const status = Number(outcome.status) || 0;
    const data = outcome.data;
    const identified = !!data && typeof data.jobId === 'string' && !!data.jobId.trim();
    if (outcome.ok === true || identified || (status >= 400 && status < 500 && status !== 429)) {
      diagnosisIntent = null;
      return true;
    }
    return false;
  }

  // Existing keyed lifecycle: identity, status and safety only. Anything other
  // than an explicit NO_RECORDED_HOLD is treated as held (fail closed), and
  // NO_RECORDED_HOLD never means safe to drive.
  function diagnosisCreationRecovery(err) {
    if (err?.code === 'DIAGNOSIS_ATTEMPT_RECOVERED' && err.recovery) return err.recovery;
    const d = err?.data;
    if (err?.status !== 409 || !['DIAGNOSIS_CREATION_ALREADY_EXISTS', 'DIAGNOSIS_ATTEMPT_UNRESOLVED'].includes(d?.code) || typeof d.jobId !== 'string' || !KEYED_DIAGNOSIS_JOB_ID.test(d.jobId)) return null;
    const state = d.code === 'DIAGNOSIS_ATTEMPT_UNRESOLVED' ? ' · OUTCOME UNRESOLVED' : '';
    return { jobId: d.jobId, status: String(d.status || 'UNKNOWN').toUpperCase() + state, held: d.safetyDisposition !== 'NO_RECORDED_HOLD', safetyWarning: typeof d.safetyWarning === 'string' ? d.safetyWarning : '' };
  }

  // Stride R1 (#216), matching lifecycle.html: an ambiguous outcome (timeout,
  // network loss, or 202 DIAGNOSIS_PROCESSING) polls the shop-scoped attempt
  // status for the SAME requestId with bounded backoff. It never resubmits the
  // diagnosis and never mints a new key.
  const DIAGNOSIS_POLL_DELAYS_MS = [2000, 4000, 8000, 15000, 30000, 30000, 30000];
  function isDiagnosisProcessing(d) {
    return !!d && d.code === 'DIAGNOSIS_PROCESSING' && typeof d.jobId === 'string' && KEYED_DIAGNOSIS_JOB_ID.test(d.jobId);
  }
  function isAmbiguousDiagnosisOutcome(err) {
    if (isDiagnosisProcessing(err) || isDiagnosisProcessing(err?.data)) return true;
    return err?.code === 'DIAGNOSE_TIMEOUT' || (!err?.status && err?.name !== 'AbortError' && !!err && typeof err === 'object' && typeof err.message === 'string');
  }
  function diagnosisPollWait(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }
  async function getDiagnosisAttempt(requestId) {
    const res = await fetchWithTimeout(`${API_BASE}/api/jobs/diagnosis-attempts/${encodeURIComponent(requestId)}`, {
      method: 'GET',
      headers: { 'Accept': 'application/json' }
    }, 15000);
    const data = await readBody(res);
    if (!res.ok) { const e = new Error(data?.error || `Request failed (${res.status})`); e.status = res.status; e.data = data; throw e; }
    return data;
  }
  async function diagnosisAfterAmbiguity(intent, outcome, delays = DIAGNOSIS_POLL_DELAYS_MS) {
    if (!isAmbiguousDiagnosisOutcome(outcome)) throw outcome;
    const requestId = intent?.body?.requestId;
    let misses = 0;
    let lastState = '';
    for (const delay of delays) {
      await diagnosisPollWait(delay);
      let d;
      try {
        d = await getDiagnosisAttempt(requestId);
      } catch (err) {
        const status = Number(err?.status) || 0;
        if (status === 404) { if (++misses >= 2) break; continue; }
        if (status >= 400 && status < 500 && status !== 429) break;
        continue;
      }
      misses = 0;
      const state = String(d?.attempt?.state || '');
      lastState = state;
      if (state === 'PROCESSING') continue;
      if (typeof d?.jobId !== 'string' || !KEYED_DIAGNOSIS_JOB_ID.test(d.jobId)) break;
      const e = new Error('Diagnosis outcome recovered from the server.');
      e.code = 'DIAGNOSIS_ATTEMPT_RECOVERED';
      e.data = { jobId: d.jobId };
      e.recovery = { jobId: d.jobId, status: String(d.status || 'UNKNOWN').toUpperCase() + (state && state !== 'COMPLETED' ? ' · ' + state : ''), held: d.safetyDisposition !== 'NO_RECORDED_HOLD', safetyWarning: '' };
      throw e;
    }
    const e = new Error(lastState === 'PROCESSING'
      ? 'The original diagnosis is still running on the server. No new diagnosis was started. Press Diagnose again with the same details to check it again with the same request ID.'
      : misses >= 2
        ? 'No job was recorded for this diagnosis request. Press Diagnose again with the same details to resend the same request ID safely.'
        : 'The diagnosis outcome could not be confirmed yet. Press Diagnose again with the same details to check it again with the same request ID; a recorded job is never diagnosed twice.');
    e.code = 'DIAGNOSIS_OUTCOME_PENDING';
    throw e;
  }

  // Recovery never reruns the provider, never auto-loads a job into this page
  // and never releases a hold. The Lifecycle page's Resume Job reads it.
  function showDiagnosisRecovery(card, r, keepHold) {
    setSession(ACTIVE_JOB_KEY, '');
    setSession(VERIFIED_JOB_KEY, '');
    const message = `This request already created ${r.jobId} (${r.status}). No new diagnosis was run. Open the Lifecycle page and use Resume Job with ${r.jobId} to review it.`;
    if (r.held || keepHold) showSafetyLock(card, r.held ? (r.safetyWarning || null) : null, r.held ? message : SAFETY_UNAVAILABLE);
    if (card) {
      card.className = 'result-card visible error';
      card.textContent = (r.held || keepHold ? 'DO NOT DRIVE — ' : '') + message + (r.held || keepHold ? ' No repair authorization. Estimate locked.' : '');
    }
    card?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  async function postDiagnose(body) {
    try {
      return await postJson(`${API_BASE}/api/diagnose`, body, DIAGNOSE_TIMEOUT_MS);
    } catch (err) {
      if (err?.name === 'AbortError') {
        const e = new Error('Diagnosis timed out. The server may have created a job.');
        e.code = 'DIAGNOSE_TIMEOUT';
        throw e;
      }
      throw err;
    }
  }

  async function runProtectedDiagnosis(button) {
    // The legacy page cannot safely prove a different lifecycle during a retry.
    if (safetyHeld || diagnosisInFlight) return;
    diagnosisInFlight = true;
    setLoading(button, true);
    setSession(ACTIVE_JOB_KEY, '');
    setSession(VERIFIED_JOB_KEY, '');
    const card = byId('diagnoseResult');
    if (card) card.className = 'result-card';
    let locked = false;

    try {
      const dsField = byId('diagSymptoms');
      const observations = { symptoms: splitLines(dsField?.value || ''), notes: splitLines(byId('diagNotes')?.value || '') };
      if (observations.symptoms.length || observations.notes.length) {
        const triage = await postJson(`${API_BASE}/api/safety-triage`, observations);
        if (triage.success !== true || typeof triage.triggered !== 'boolean') throw new Error('Safety check unavailable');
        if (triage.triggered) {
          // Safety first: the deterministic warning shows now (no AI needed) and stays;
          // the diagnosis still runs and renders underneath it.
          locked = true;
          showSafetyLock(card, triage.result?.safetyWarning, 'Diagnosis is still running; it will appear below this warning.');
          byId('skskSafetyLock')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
      }
      if (dsField && dsField.value.trim() && dsField.dataset.aiTranslated !== '1') {
        try {
          await translateCustomerSpeak('diagSymptoms', byId('btnTranslateDiag'), { silent: true });
        } catch (err) {
          if (!locked) throw err;
        }
      }

      let keywords = [];
      try { keywords = JSON.parse(dsField?.dataset.aiKeywords || '[]'); }
      catch (_) { keywords = []; }

      const diagVin = (byId('diagVin')?.value || '').trim();
      const payload = {
        vin: diagVin,
        vehicle: activeVehicleForVin(diagVin),
        mileage: Number(byId('diagMileage')?.value || 0),
        symptoms: splitLines(byId('diagSymptoms')?.value || ''),
        codes: splitList(byId('diagCodes')?.value || ''),
        notes: splitLines(byId('diagNotes')?.value || ''),
        keywords
      };

      const intent = diagnosisAttempt(payload);
      let data;
      try {
        data = await postDiagnose(intent.body).catch(err => diagnosisAfterAmbiguity(intent, err));
        if (isDiagnosisProcessing(data)) data = await diagnosisAfterAmbiguity(intent, data);
        settleDiagnosisIntent(intent, { ok: true, data });
      } catch (err) {
        settleDiagnosisIntent(intent, { status: err.status, data: err.data });
        const recovered = diagnosisCreationRecovery(err);
        if (recovered) { showDiagnosisRecovery(card, recovered, locked); return; }
        if (diagnosisIntent === intent && !locked && err.code !== 'DIAGNOSIS_OUTCOME_PENDING') err.message = (err.message || 'Diagnosis failed') + PENDING_RETRY_NOTE;
        if (!locked) {
          if (err.status !== 503 || err.code !== 'PROVIDER_CAPACITY') throw err;
          const v = payload.vehicle || {};
          const offline = await postJson(`${API_BASE}/api/offline-assistance`, {vehicle:{...(v.year?{year:v.year}:{}),make:v.make||'',model:v.model||'',engine:v.engine||''},symptoms:payload.symptoms,notes:payload.notes,codes:payload.codes});
          if (offline.mode !== 'OFFLINE_LIMITED_ASSISTANCE' || offline.diagnosisGenerated !== false || offline.persisted !== false || offline.repairAuthorized !== false) throw new Error('Invalid offline response');
          if (offline.driveDisposition === 'DO_NOT_DRIVE') { showSafetyLock(card, offline.safety?.safetyWarning); showSafetyOnly(card); return; }
          if (card) { card.className = 'result-card visible'; card.textContent = ['OFFLINE — LIMITED DIAGNOSTIC ASSISTANCE',offline.notice,...(offline.recommendedTests||[])].filter(Boolean).join(' • '); }
          return;
        }
        showSafetyOnly(card, err.message);
        return;
      }
      const raw = data.result || {};
      if (raw.driveDisposition === 'DO_NOT_DRIVE' || raw.safetyTriage === 'DETERMINISTIC') {
        if (!locked) showSafetyLock(card, raw.safetyWarning);
        locked = true;
      }
      if (locked && raw.diagnosisGenerated === false) {
        showSafetyOnly(card);
        return;
      }
      if (!data.jobId) throw new Error('Diagnosis returned without a job ID; verification cannot continue safely.');

      const result = locked ? withoutDriveSteps(raw) : raw;
      if (locked) showSafetyLock(card, null);
      setSession(ACTIVE_JOB_KEY, data.jobId);
      setSession(VERIFIED_JOB_KEY, '');
      renderDiagnose(result);
      appendVerificationPanel(result, data.jobId);
      card?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    } catch (err) {
      showCardError('diagnoseResult', err.message || 'Diagnosis failed');
    } finally {
      diagnosisInFlight = false;
      setLoading(button, false);
      button.disabled = safetyHeld;
    }
  }

  async function runProtectedEstimate(button) {
    const jobId = getSession(VERIFIED_JOB_KEY);
    if (!jobId) {
      showCardError('estimateResult', 'Run Diagnose, record the confirmation test, and explicitly verify the fault before generating an estimate.');
      activateTab('diagnoseTab');
      return;
    }

    setLoading(button, true);
    const card = byId('estimateResult');
    if (card) card.className = 'result-card';

    try {
      const csField = byId('customerStates');
      if (csField && csField.value.trim() && csField.dataset.aiTranslated !== '1') {
        await translateCustomerSpeak('customerStates', byId('btnTranslate'), { silent: true });
      }

      let keywords = [];
      try { keywords = JSON.parse(csField?.dataset.aiKeywords || '[]'); }
      catch (_) { keywords = []; }

      const vin = (byId('vin')?.value || '').trim();
      const active = activeVehicleForVin(vin);
      const payload = {
        jobId,
        customer: {
          name: (byId('customerName')?.value || '').trim(),
          phone: (byId('customerPhone')?.value || '').trim(),
          email: (byId('customerEmail')?.value || '').trim()
        },
        vehicle: {
          ...active,
          year: parseInt((byId('vehicleYear')?.value || '').trim(), 10) || active.year || '',
          make: (byId('vehicleMake')?.value || '').trim() || active.make || '',
          model: (byId('vehicleModel')?.value || '').trim() || active.model || '',
          trim: (byId('vehicleTrim')?.value || '').trim() || active.trim || ''
        },
        obdCodes: splitList(byId('obdCodes')?.value || ''),
        customerStates: splitLines(byId('customerStates')?.value || ''),
        mechanicNotices: splitLines(byId('mechanicNotices')?.value || ''),
        keywords,
        laborRate: Number(byId('laborRate')?.value || 0),
        partsCost: Number(byId('partsCost')?.value || 0),
        vin
      };

      const data = await postJson(`${API_BASE}/api/estimateHeuristic`, payload);
      renderEstimate(data.estimate || {});
      card?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    } catch (err) {
      showCardError('estimateResult', err.message || 'Estimate failed');
    } finally {
      setLoading(button, false);
    }
  }

  // Capture phase prevents the legacy inline handlers from firing in parallel.
  document.addEventListener('click', event => {
    const diagnoseButton = event.target.closest?.('#btnDiagnose');
    if (diagnoseButton) {
      event.preventDefault();
      event.stopImmediatePropagation();
      runProtectedDiagnosis(diagnoseButton);
      return;
    }

    const estimateButton = event.target.closest?.('#btnEstimate');
    if (estimateButton) {
      event.preventDefault();
      event.stopImmediatePropagation();
      runProtectedEstimate(estimateButton);
      return;
    }

    const clearButton = event.target.closest?.('#btnClearJob');
    if (clearButton && diagnosisInFlight) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
    // Otherwise let index.html ask for confirmation; only its completed clear
    // calls clearConfirmedJob. A cancelled dialog must not mutate job state.
  }, true);
})();
