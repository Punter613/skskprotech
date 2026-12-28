'use strict';

(() => {
  const unverifiedButton = document.getElementById('unverifiedDiagnosis');
  const saveButton = document.getElementById('saveTests');
  if (!unverifiedButton || !saveButton) return;

  const stableId = element => {
    const context = captureJobContext();
    if (element.dataset.evidenceJobId && element.dataset.evidenceJobId !== context.jobId) {
      delete element.dataset.evidenceId;
    }
    element.dataset.evidenceJobId = context.jobId;
    if (element.dataset.evidenceId) return element.dataset.evidenceId;
    const id = globalThis.crypto?.randomUUID
      ? globalThis.crypto.randomUUID()
      : `ev-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    element.dataset.evidenceId = id;
    return id;
  };

  async function atomicPost(path, body) {
    const response = await SKSKAuth.request(API + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify(body)
    });
    const text = await response.text();
    let data;
    try { data = JSON.parse(text); }
    catch { data = { error: text }; }
    if (!response.ok) {
      const error = new Error(data.error || data.message || `HTTP ${response.status}`);
      error.status = response.status;
      error.data = data;
      throw error;
    }
    return data;
  }

  function collectPendingEvidence(requireAny = false) {
    const results = [...document.querySelectorAll('.testResult')];
    const passes = [...document.querySelectorAll('.testPass')];
    const roles = [...document.querySelectorAll('.testEvidenceRole')];
    const faults = [...document.querySelectorAll('.testConfirmedFault')];
    const evidence = [];

    for (let i = 0; i < results.length; i++) {
      const result = results[i].value.trim();
      if (!result) continue;
      if (!meaningfulResult(result)) {
        throw new Error(`Enter an actual observation or measurement for test ${i + 1}; placeholders do not count.`);
      }
      const evidenceRole = roles[i]?.value || 'NEUTRAL';
      const confirmedFault = faults[i]?.value.trim() || '';
      if (evidenceRole === 'CONFIRMS' && !confirmedFault) {
        throw new Error(`Test ${i + 1} is marked CONFIRMS. Name the exact fault this physical result confirms.`);
      }
      const passValue = passes[i]?.value || '';
      evidence.push({
        id: stableId(results[i]),
        name: results[i].dataset.name,
        result,
        passed: passValue === '' ? null : passValue === 'true',
        evidenceRole,
        confirmedFault
      });
    }

    const extra = document.getElementById('extra');
    const extraResult = extra.value.trim();
    if (extraResult) {
      if (!meaningfulResult(extraResult)) {
        throw new Error('Additional mechanic finding must be an actual observation or measurement.');
      }
      evidence.push({
        id: stableId(extra),
        name: 'Additional mechanic finding',
        result: extraResult,
        passed: null,
        evidenceRole: 'NEUTRAL',
        confirmedFault: ''
      });
    }

    if (requireAny && !evidence.length) throw new Error('Enter at least one actual test result');
    return evidence;
  }

  function mergeSavedEvidence(items = []) {
    const byId = new Map((savedTests || []).map(item => [String(item?.id || ''), item]));
    for (const item of items || []) {
      if (item?.id) byId.set(String(item.id), item);
    }
    savedTests = [...byId.values()];
    testCount = savedTests.length;
    renderVerifyEvidence();
  }

  function clearPersistedInputs(items = []) {
    const ids = new Set((items || []).map(item => String(item?.id || '')).filter(Boolean));
    if (!ids.size) return;
    const results = [...document.querySelectorAll('.testResult')];
    const passes = [...document.querySelectorAll('.testPass')];
    const roles = [...document.querySelectorAll('.testEvidenceRole')];
    const faults = [...document.querySelectorAll('.testConfirmedFault')];

    results.forEach((element, index) => {
      if (!ids.has(element.dataset.evidenceId || '')) return;
      element.value = '';
      delete element.dataset.evidenceId;
      if (passes[index]) passes[index].value = '';
      if (roles[index]) roles[index].value = 'NEUTRAL';
      if (faults[index]) faults[index].value = '';
    });

    const extra = document.getElementById('extra');
    if (ids.has(extra.dataset.evidenceId || '')) {
      extra.value = '';
      delete extra.dataset.evidenceId;
    }
  }

  function renderReassessmentSummary(summary) {
    if (!summary?.observations?.length) return '';
    const observations = summary.observations.map(item => {
      const fault = item.evidenceRole === 'CONFIRMS' && item.confirmedFault
        ? ` · ${esc(item.confirmedFault)}` : '';
      return `<li><strong>${esc(item.name)}</strong> · ${esc(item.evidenceRole)}${fault}<br>${esc(item.result)}</li>`;
    }).join('');
    let comparison = 'The current leading hypothesis is shown below.';
    if (summary.sameLead === true) comparison = 'The leading hypothesis is unchanged.';
    if (summary.sameLead === false) comparison = `Previous leading hypothesis: ${esc(summary.previousCause)}.`;
    return `<section><h4>What changed since revision ${esc(summary.fromRevision)}?</h4><ul>${observations}</ul><p>${comparison}</p></section>`;
  }

  function renderUnverified(data) {
    const out = document.getElementById('unverifiedOut');
    const u = data.unverifiedDiagnosis || {};
    currentDiagnosisRevision = Math.max(1, Number(data.diagnosisRevision) || currentDiagnosisRevision);
    document.getElementById('candidate').textContent = `Revision ${currentDiagnosisRevision} · ${u.mostLikelyCause || 'No bounded diagnostic candidate'}`;
    document.getElementById('candidate').dataset.stale = '0';

    // Ruling 8: an estimated percentage renders only through the shared
    // wording (public/js/sksk-likelihood.js). Without it, no percentage shows.
    const likelihoodText = u.confidence?.percentage != null && typeof SKSKLikelihood !== 'undefined'
      ? SKSKLikelihood.formatUnverifiedLikelihood(u.confidence.percentage)
      : '';
    const confidence = [u.confidence?.rating, likelihoodText || null].filter(Boolean).join(' · ');
    const why = (u.whySkskThinksThis || []).map(x => `<li>${esc(x)}</li>`).join('');
    const remaining = (u.whatRemainsUnverified || []).map(x => `<li>${esc(x)}</li>`).join('');
    const alternatives = (u.alternatives || []).length
      ? `<p class="muted"><b>Other candidates:</b> ${u.alternatives.map(esc).join(' · ')}</p>`
      : '';
    const chain = u.possibleCauseChain;
    const causeChainHtml = chain
      ? `<div class="quickEvidence"><b>Possible cause chain · UNVERIFIED</b>${(chain.pressureDrivers || []).length ? `<div class="muted"><strong>Pressure / upstream candidates:</strong> ${chain.pressureDrivers.map(esc).join(' · ')}</div>` : ''}${(chain.leakPoints || []).length ? `<div class="muted"><strong>Possible leak points:</strong> ${chain.leakPoints.map(esc).join(' · ')}</div>` : ''}${(chain.observedConsequences || []).length ? `<div class="muted"><strong>Observed consequences:</strong> ${chain.observedConsequences.map(esc).join(' · ')}</div>` : ''}<div class="muted">${esc(chain.warning || 'Possible relationships only; physical confirmation is still required.')}</div></div>`
      : '';
    const savedLine = Number(data.evidenceSavedCount || 0) > 0
      ? `<div class="status ok">Saved ${Number(data.evidenceSavedCount)} new evidence item${Number(data.evidenceSavedCount) === 1 ? '' : 's'} before reassessment.</div>`
      : '';

    out.innerHTML = `<div class="result"><h3>🧠 Unverified Diagnosis · Revision ${currentDiagnosisRevision}</h3>${savedLine}${renderReassessmentSummary(u.reassessmentSummary)}<p><b>Most likely cause:</b> ${esc(u.mostLikelyCause || 'No bounded diagnostic candidate')}</p><p class="muted"><b>Estimated likelihood:</b> ${esc(confidence || 'UNKNOWN')}</p>${alternatives}${causeChainHtml}<p class="muted"><b>Why SKSK thinks this:</b></p>${why ? `<ul class="muted">${why}</ul>` : '<p class="muted">Based on the persisted diagnostic case and available evidence.</p>'}<p class="muted"><b>Remaining verification steps (next test first):</b></p>${remaining ? `<ul class="muted">${remaining}</ul>` : '<p class="muted">Physical confirmation evidence is still required.</p>'}<div class="status warn">${esc(u.warning || 'This diagnosis has not been physically verified. It does not authorize a repair and does not unlock Estimate.')}</div></div>`;
  }

  const note = document.createElement('div');
  note.className = 'muted';
  note.style.marginTop = '8px';
  note.innerHTML = '<b>Atomic reassessment:</b> unsaved test findings are persisted first in the same action. If reassessment fails, the evidence stays saved and the prior diagnosis remains visibly stale.';
  unverifiedButton.closest('.actions')?.insertAdjacentElement('afterend', note);
  unverifiedButton.textContent = '🧠 Save Evidence + Get Unverified Diagnosis';

  saveButton.onclick = async () => {
    if (saveButton.disabled || unverifiedButton.disabled) return;
    const out = document.getElementById('testOut');
    const original = saveButton.textContent;
    const owner = saveButton._skskJobRequest = { label: original };
    const context = captureJobContext();
    try {
      if (!context.jobId) throw new Error('Run diagnosis first');
      const evidence = collectPendingEvidence(true);
      // Even a lost save response cannot leave a fresh-only TSB advisory visible.
      if (typeof clearTsbInvestigation === "function") clearTsbInvestigation();
      saveButton.disabled = true;
      saveButton.textContent = '⏳ Saving evidence...';
      const data = await atomicPost(`/api/jobs/${encodeURIComponent(context.jobId)}/tests/batch`, { evidence });
      if (!isCurrentJobContext(context)) return;
      const persisted = [...(data.tests || []), ...(data.reusedTests || [])];
      mergeSavedEvidence(persisted);
      clearPersistedInputs(persisted);
      if (applyReassessmentHold(data, context)) return;

      document.getElementById('candidate').textContent = 'New evidence recorded — diagnosis reassessment pending';
      document.getElementById('candidate').dataset.stale = '1';
      document.getElementById('unverifiedOut').innerHTML = '<div class="status warn">New evidence is persisted. The prior diagnosis is stale until reassessment succeeds.</div>';

      const eligible = verificationEligibleTests();
      out.innerHTML = `<div class="status ok">Saved ${Number(data.evidenceSavedCount || 0)} new test result${Number(data.evidenceSavedCount || 0) === 1 ? '' : 's'}${Number(data.evidenceReusedCount || 0) ? `; ${Number(data.evidenceReusedCount)} retry item${Number(data.evidenceReusedCount) === 1 ? '' : 's'} already existed and was not duplicated` : ''}. ${eligible.length ? `${eligible.length} confirmation-grade test${eligible.length === 1 ? ' is' : 's are'} eligible for explicit VERIFY.` : 'Reassess before relying on the previous AI candidate.'}</div>`;
      document.getElementById('verifyCard').hidden = !eligible.length;
      if (eligible.length) {
        setStatus('verifyStatus', 'Confirmation-grade evidence recorded. The AI candidate is stale until reassessment, but the physical CONFIRMS evidence remains available for explicit verification.', 'ok');
        stage('Verify');
      } else {
        stage('Test');
      }
    } catch (error) {
      if (!isCurrentJobContext(context)) return;
      if (applyReassessmentHold(error.data, context)) return;
      out.innerHTML = `<div class="status bad">${esc(error.message)}</div>`;
    } finally {
      if (saveButton._skskJobRequest === owner) {
        saveButton._skskJobRequest = null;
        saveButton.disabled = false;
        saveButton.textContent = original;
      }
    }
  };

  unverifiedButton.onclick = async () => {
    if (saveButton.disabled || unverifiedButton.disabled) return;
    const out = document.getElementById('unverifiedOut');
    const original = unverifiedButton.textContent;
    const owner = unverifiedButton._skskJobRequest = { label: original };
    const context = captureJobContext();
    let submitted = [];
    try {
      if (!context.jobId) throw new Error('Run diagnosis first');
      submitted = collectPendingEvidence(false);
      if (typeof clearTsbInvestigation === "function") clearTsbInvestigation();
      document.getElementById('estimateCard').hidden = true;
      document.getElementById('invoiceCard').hidden = true;
      unverifiedButton.disabled = true;
      unverifiedButton.textContent = '⏳ Saving + reassessing...';
      out.innerHTML = `<div class="status">${submitted.length ? 'Saving new mechanic evidence, invalidating the prior candidate, and reassessing from the persisted case...' : 'Reassessing from the persisted case evidence...'}</div>`;

      const data = await atomicPost(`/api/jobs/${encodeURIComponent(context.jobId)}/unverified-diagnosis`, { evidence: submitted });
      if (!isCurrentJobContext(context)) return;
      const persisted = [...(data.savedEvidence || []), ...(data.reusedEvidence || [])];
      if (data.diagnosisState !== 'UNVERIFIED_DIAGNOSIS' && data.safetyDisposition !== 'DO_NOT_DRIVE') {
        if (applyReassessmentHold(data, context)) return;
        throw new Error('Backend did not return an UNVERIFIED_DIAGNOSIS');
      }
      mergeSavedEvidence(persisted);
      clearPersistedInputs(persisted);
      if (applyReassessmentHold(data, context)) return;
      renderUnverified(data);
      document.getElementById('testOut').innerHTML = Number(data.evidenceSavedCount || 0)
        ? `<div class="status ok">Evidence save + diagnosis reassessment completed as one serialized action. Revision ${Number(data.diagnosisRevision || 1)} is current.</div>`
        : document.getElementById('testOut').innerHTML;
      const eligible = verificationEligibleTests();
      document.getElementById('verifyCard').hidden = !eligible.length;
      stage(eligible.length ? 'Verify' : 'Test');
    } catch (error) {
      if (!isCurrentJobContext(context)) return;
      const data = error.data || {};
      const persisted = [...(data.savedEvidence || []), ...(data.reusedEvidence || [])];
      if (persisted.length) {
        mergeSavedEvidence(persisted);
        clearPersistedInputs(persisted);
      }
      if (applyReassessmentHold(error.data, context)) return;
      if (data.diagnosisStale === true) {
        document.getElementById('candidate').textContent = 'Evidence saved — prior diagnosis STALE; reassessment failed';
        document.getElementById('candidate').dataset.stale = '1';
        out.innerHTML = `<div class="status bad"><b>Reassessment failed closed.</b><br>${esc(error.message)}<br><br>The mechanic evidence is preserved. Do not rely on the previous AI candidate as current. Retry this action to reassess the persisted evidence.</div>`;
        document.getElementById('testOut').innerHTML = `<div class="status ok">${Number(data.evidenceSavedCount || 0) ? `${Number(data.evidenceSavedCount)} new evidence item${Number(data.evidenceSavedCount) === 1 ? ' was' : 's were'} saved.` : 'Previously persisted evidence remains saved.'} No stale diagnosis was re-issued.</div>`;
      } else {
        out.innerHTML = `<div class="status bad">${esc(error.message)}</div>`;
      }
    } finally {
      if (unverifiedButton._skskJobRequest === owner) {
        unverifiedButton._skskJobRequest = null;
        unverifiedButton.disabled = false;
        unverifiedButton.textContent = original;
      }
    }
  };
})();
