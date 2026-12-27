'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'lifecycle.html'), 'utf8');
const redirects = fs.readFileSync(path.join(__dirname, '..', 'public', '_redirects'), 'utf8');
const serverSource = fs.readFileSync(path.join(__dirname, '..', 'api', 'server.js'), 'utf8');

test('public root enters the verified lifecycle UI', () => {
  assert.match(redirects, /^\/ \/lifecycle\.html 200/m);
  const rootRoute = serverSource.indexOf("app.get(['/', '/lifecycle'], (req, res) => res.sendFile(path.join(__dirname, '../public/lifecycle.html')))");
  assert.ok(rootRoute >= 0 && rootRoute < serverSource.indexOf('app.use(express.static('), 'Express root must serve lifecycle before static index fallback');
  assert.match(html, /1 INTAKE/);
  assert.match(html, /Run Diagnosis/);
  assert.match(html, /TEST/);
  assert.match(html, /VERIFY/);
  assert.match(html, /ESTIMATE/);
  assert.match(html, /6 AUTHORIZE\+/);
});

test('Cloudflare lifecycle resolves the canonical production backend while same-origin deployments stay local', () => {
  assert.ok(html.includes("location.hostname==='skskprotech.pages.dev'"));
  assert.ok(html.includes("location.hostname.endsWith('.skskprotech.pages.dev')"));
  assert.ok(html.includes('https://p613-backend.onrender.com'));
  assert.ok(html.includes('meta[name="sksk-api-base"]'));
  assert.ok(html.includes("return '';"));
});
test('frontend captures engine trim and sends only verified DTC context through automatic retrieval', () => {
  assert.match(html, /<label>Engine \/ Trim<\/label><input id="engine"/);
  const enginePayloadUses = html.match(/engine:\$\('engine'\)\.value\.trim\(\)/g) || [];
  assert.equal(enginePayloadUses.length, 2);
  assert.match(html, /function verifiedDtcContext\(\)/);
  assert.match(html, /filter\(item=>item\.verified===true&&item\.source==='SCAN_TOOL'\)/);
  assert.match(html, /const codeContext=verifiedDtcContext\(\)/);
  assert.match(html, /query:retrievalQuery/);
});

test('frontend requires explicit DTC provenance and sends provenance objects to Diagnose', () => {
  assert.match(html, /id="dtcSource"/);
  assert.match(html, /value="MANUAL_ENTRY" selected>Typed \/ not verified/);
  assert.match(html, /value="SCAN_TOOL">Read from scan tool — verified/);
  assert.match(html, /value="CUSTOMER_REPORTED">Customer reported/);
  assert.match(html, /value="PLACEHOLDER">Placeholder \/ test data/);
  assert.match(html, /Only codes explicitly marked <b>Read from scan tool — verified<\/b> enter diagnostic ranking/);
  assert.match(html, /function dtcEvidenceFromForm\(\)/);
  assert.match(html, /const verified=source==='SCAN_TOOL'/);
  assert.match(html, /dtcEvidence:dtcEvidenceFromForm\(\)/);
  assert.doesNotMatch(html, /codes:list\(\$\('codes'\)\.value\)/);
  assert.match(html, /kept in the job audit trail but excluded from diagnostic ranking/);
});

test('lifecycle restores explicit VIN decode autofill and shared customer-language normalization', () => {
  assert.match(html, /id="decodeVin"[^>]*>🔍 Decode/);
  assert.match(html, /post\('\/api\/vehicle\/decode',\{vin\}\)/);
  assert.match(html, /\$\('year'\)\.value=v\.year\|\|''/);
  assert.match(html, /\$\('make'\)\.value=v\.make\|\|''/);
  assert.match(html, /\$\('model'\)\.value=v\.model\|\|''/);
  assert.match(html, /\$\('engine'\)\.value=engineLabel/);
  assert.match(html, /id="translateSymptoms"[^>]*>🔄 Translate to Tech/);
  assert.match(html, /post\('\/api\/translate',\{text:raw\}\)/);
  assert.match(html, /el\.dataset\.aiTranslation=d\.translated\|\|''/);
  assert.match(html, /el\.dataset\.aiKeywords=JSON\.stringify/);
  assert.doesNotMatch(html, /\$\('symptoms'\)\.value=d\.translated/);
  assert.match(serverSource, /app\.use\('\/api\/translate'/);
  assert.match(serverSource, /app\.use\('\/api\/vehicle'/);
});

test('normalizer keywords narrow both diagnosis evidence and Customer States fallback Quick Ask', () => {
  assert.match(html, /function translatedSymptomContext\(\)/);
  assert.match(html, /keywords:translated\.keywords/);
  assert.match(html, /const retrievalQuery=\[query,customerQuery,mechanicContext,translatedContext,keywordContext,codeContext,diagnosticContext\]/);
  assert.match(html, /symptoms:lines\(\$\('symptoms'\)\.value\)/);
});

test('lifecycle markup does not render a literal newline between Intake and Brain workspaces', () => {
  assert.doesNotMatch(html, /<\/section>\\\\n<section class="card workspaceCard" id="brainCard"/);
});

test('lifecycle inline script is valid JavaScript so action handlers can initialize', () => {
  const start = html.indexOf('<script>');
  const end = html.indexOf('</script>', start);
  const match = start >= 0 && end > start ? [null, html.slice(start + '<script>'.length, end)] : null;
  assert.ok(match, 'expected lifecycle inline script');
  assert.doesNotThrow(() => new Function(match[1]));
  assert.ok(match[1].includes("$('quickAsk').onclick=async"), 'expected Ask Brain click handler');
  assert.ok(match[1].includes("$('diag').onclick=async"), 'expected Run Diagnosis click handler');
});

test('Run Diagnosis stays primary while read-only Brain assistance is secondary', () => {
  assert.match(html, /id="diag" class="btn primary major"/);
  assert.doesNotMatch(html, /id="quickAsk" class="btn knowledge major"/);
  assert.match(html, /id="quickAsk" class="btn knowledge compact"[^>]*>🧠 Ask Brain/);
});

test('unverified diagnosis fallback is downstream of saved mechanic evidence and remains explicitly locked', () => {
  const testCardIndex = html.indexOf('id="testCard"');
  const saveIndex = html.indexOf('id="saveTests"');
  const fallbackIndex = html.indexOf('id="unverifiedDiagnosis"');
  const verifyCardIndex = html.indexOf('id="verifyCard"');
  assert.ok(testCardIndex >= 0 && saveIndex > testCardIndex, 'test save must live in Confirmation Tests');
  assert.ok(fallbackIndex > saveIndex, 'unverified reassessment must come after evidence-save controls');
  assert.ok(verifyCardIndex > fallbackIndex, 'fallback must appear before explicit VERIFY card');
  assert.match(html, /⚠️ Unable to Complete Verification Testing\?/);
  assert.match(html, /Get an Unverified Diagnosis/);
  assert.match(html, /hasUnsavedEvidence\(\)/);
  assert.match(html, /Save the new mechanic evidence before requesting reassessment/);
  assert.match(html, /This diagnosis has not been physically verified\. It does not authorize a repair and does not unlock Estimate\./);
  assert.match(html, /\/api\/jobs\/\$\{encodeURIComponent\(jobId\)\}\/unverified-diagnosis/);
  assert.match(html, /d\.diagnosisState!==['"]UNVERIFIED_DIAGNOSIS['"]/);
  assert.match(html, /\$\('estimateCard'\)\.hidden=true/);
});

test('frontend exposes evidence meaning separately from measurement status', () => {
  assert.match(html, /class="testEvidenceRole"/);
  assert.match(html, /value="NEUTRAL">Observed \/ neutral — rerank only/);
  assert.match(html, /value="SUPPORTS">Supports hypothesis — not verification/);
  assert.match(html, /value="REFUTES">Refutes hypothesis/);
  assert.match(html, /value="CONFIRMS">CONFIRMS a specific fault — VERIFY eligible/);
  assert.match(html, /class="testConfirmedFault"/);
  assert.match(html, /Required only when Evidence meaning = CONFIRMS/);
});

test('additional mechanic finding is persisted as neutral reranking evidence', () => {
  assert.match(html, /Additional findings are stored as NEUTRAL evidence by default/);
  assert.match(html, /name:'Additional mechanic finding',result:extra,passed:null,evidenceRole:'NEUTRAL',confirmedFault:''/);
});

test('frontend exposes explicit verify action before estimate unlock', () => {
  assert.match(html, /id="verify"[^>]*disabled>✅ VERIFY FAULT — Unlock Estimate/);
  assert.match(html, /\/api\/jobs\/\$\{encodeURIComponent\(jobId\)\}\/tests/);
  assert.match(html, /\/api\/jobs\/\$\{encodeURIComponent\(jobId\)\}\/verify/);
  assert.match(html, /d\.status!==['"]VERIFIED['"]\|\|!d\.verifiedCase/);
});

test('frontend does not prefill the diagnostic hypothesis as the confirmed fault', () => {
  assert.match(html, /\$\('candidate'\)\.textContent=`Revision 1 · \$\{cause\}`/);
  assert.match(html, /\$\('cause'\)\.value=''/);
  assert.doesNotMatch(html, /\$\('cause'\)\.value=cause/);
  assert.match(html, /Current diagnostic candidate — hypothesis only/);
});

test('new evidence invalidates stale candidate UI and reassessment refreshes diagnosis revision', () => {
  assert.match(html, /New evidence recorded — diagnosis reassessment pending/);
  assert.match(html, /New evidence was saved after the last diagnostic revision/);
  assert.match(html, /currentDiagnosisRevision=Math\.max\(1,Number\(d\.diagnosisRevision\)/);
  assert.match(html, /\$\('candidate'\)\.textContent=`Revision \$\{currentDiagnosisRevision\} · \$\{u\.mostLikelyCause/);
});

test('frontend only offers CONFIRMS evidence for positive VERIFY', () => {
  assert.match(html, /function verificationEligibleTests\(\)/);
  assert.match(html, /toUpperCase\(\)===['"]CONFIRMS['"]/);
  assert.match(html, /String\(t\?\.confirmedFault\|\|''\)\.trim\(\)/);
  assert.match(html, /No confirmation-grade evidence yet/);
  assert.match(html, /\$\('verify'\)\.disabled=!eligible\.length/);
  assert.match(html, /\$\('verifyCard'\)\.hidden=!eligible\.length/);
  assert.match(html, /Select at least one CONFIRMS test tied to this exact fault/);
  assert.match(html, /Neutral\/supporting\/refuting observations never unlock Estimate/);
});

test('Quick Ask presents focused service-manual pointers rather than scraped text dumps', () => {
  assert.match(html, /Service Manual Reference/);
  assert.match(html, /Matched keywords:/);
  assert.match(html, /Open service-manual reference/);
  assert.match(html, /External service-manual reference/);
  assert.match(html, /No focused service-manual reference found for these keywords/);
  assert.doesNotMatch(html, /\$\{m\.snippet\?/);
  assert.doesNotMatch(html, /\$\{esc\(m\.source\|\|d\.repairDiagnosisSource/);
});

test('Quick Ask visibly warns when a bounded retrieval source may be partial', () => {
  assert.match(html, /scanWarnings=.*scan bound/);
  assert.match(html, /Retrieval bound reached\./);
  assert.match(html, /status warn/);
});

test('Render PR preview can call its own API without opening CORS to arbitrary Render apps', () => {
  // B14 moved the origin policy out of api/server.js; check both files.
  const corsSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'middleware', 'cors.policy.js'), 'utf8');
  assert.match(serverSource, /cors\.policy'\)\.createCorsMiddleware\(\)/);
  assert.match(corsSource, /\^p613-backend-pr-\\d\+\\\.onrender\\\.com\$/);
  for (const source of [serverSource, corsSource]) {
    assert.doesNotMatch(source, /hostname\.endsWith\(['"]\.onrender\.com['"]\)/);
  }
});

test('verified estimate follows the same persisted job into customer authorization, not direct billing', () => {
  assert.match(html, /post\(['"]\/api\/estimateHeuristic['"],\{jobId/);
  assert.match(html, /estimate-center\/\$\{encodeURIComponent\(jobId\)\}\/from-verified-estimate/);
  assert.doesNotMatch(html, /\/api\/invoice\/build/);
  assert.match(html, /A verified estimate is not permission to perform or bill work/);
});

test('not verified keeps estimate locked', () => {
  assert.match(html, /Not verified\. Continue testing; estimate remains locked\./);
  assert.match(html, /\$\('estimateCard'\)\.hidden=true/);
});

test('technician workspace shows one focused stage and keeps Brain outside diagnostic authority progression', () => {
  assert.match(html, /data-workspace-card="Diag"/);
  assert.match(html, /data-workspace-card="Brain"/);
  assert.match(html, /data-workspace-card="Test"/);
  assert.match(html, /data-workspace-card="Verify"/);
  assert.match(html, /data-workspace-card="Estimate"/);
  assert.match(html, /data-workspace-card="Invoice"/);
  assert.match(html, /function showWorkspace\(name\)/);
  assert.match(html, /workspaceCard\.workspaceActive/);
  assert.match(html, /Authority: <strong>READ-ONLY KNOWLEDGE<\/strong>/);
  assert.match(html, /Brain is a read-only mechanic aid\. It never advances diagnostic authority\./);
  assert.match(html, /if\(name==='Brain'\)return showWorkspace\('Brain'\)/);
  assert.match(html, /const authorityOrder=\['Diag','Test','Verify','Estimate','Invoice'\]/);
});

test('workspace transitions follow technician actions instead of accumulating cards', () => {
  assert.match(html, /showWorkspace\('Brain'\);out\.innerHTML='<div class="status">Searching SKSK knowledge/);
  assert.match(html, /stage\('Test'\)/);
  assert.match(html, /stage\('Verify'\)/);
  assert.match(html, /stage\('Estimate'\)/);
  assert.match(html, /stage\('Invoice'\)/);
  assert.doesNotMatch(html, /testCard'\)\.scrollIntoView/);
  assert.doesNotMatch(html, /verifyCard'\)\.scrollIntoView/);
  assert.doesNotMatch(html, /estimateCard'\)\.scrollIntoView/);
  assert.doesNotMatch(html, /invoiceCard'\)\.scrollIntoView/);
});


test('optional mechanic measurements preserve TAG trust and blank-value boundaries', () => {
  assert.match(html, /Optional mechanic measurements/);
  assert.match(html, /Brake pad thickness \(mm\)/);
  assert.match(html, /Tire tread depth \(32nds\)/);
  assert.match(html, /function mechanicComponentData\(\)/);
  assert.ok(html.includes("if(raw==='')continue"));
  assert.match(html, /Object\.keys\(data\)\.length\?data:null/);
  assert.match(html, /\.\.\.\(componentData\?\{componentData\}:\{\}\)/);
  assert.match(html, /TAG: not checked, no measurements entered/);
  assert.match(html, /TagStatus\.render\(lastDiagnosis/);
  assert.match(html, /treadDepth32nds/);
});


test('canonical job workspace keeps vehicle lifecycle truth and next action visible', () => {
  assert.match(html, /id="contextVehicle"/);
  assert.match(html, /id="contextLifecycle"/);
  assert.match(html, /id="contextTruth"/);
  assert.match(html, /id="contextNext"/);
  assert.match(html, /function updateJobContext\(stageName='Diag',truth='UNVERIFIED',next='Run Diagnosis'\)/);
  assert.match(html, /READ-ONLY BRAIN/);
  assert.match(html, /VERIFIED \/ ESTIMATE/);
  assert.match(html, /ESTIMATED \/ AUTHORIZE\+/);
});

test('workspace visually distinguishes diagnostic authority from commercial handoff', () => {
  assert.match(html, /Authority checkpoint/);
  assert.match(html, /Commercial workspace/);
  assert.match(html, /Commercial handoff/);
  assert.match(html, /class="stageAction">READ ONLY/);
  assert.match(html, /class="stageAction">VERIFY/);
  assert.match(html, /class="stageAction">AUTHORIZE \+/);
});


test('shop-floor workspace makes evidence meaning and authority visually explicit', () => {
  assert.match(html, /Evidence meanings/);
  assert.match(html, /NEUTRAL<br>rerank/);
  assert.match(html, /SUPPORTS<br>not proof/);
  assert.match(html, /REFUTES<br>push away/);
  assert.match(html, /CONFIRMS<br>verify eligible/);
  assert.match(html, /Verification is a human authority step/);
  assert.match(html, /Diagnostic truth is locked\. Pricing may change; the verified fault does not\./);
  assert.match(html, /Authorization permits scope; it never creates diagnostic proof\./);
});

test('shop-floor primary evidence and authorization actions remain reachable', () => {
  assert.match(html, /class="actionDock"><button class="btn primary" id="saveTests">🧪 Save Evidence & Continue<\/button>/);
  assert.match(html, /class="actionDock"><button class="btn primary" id="invoice">➡️ Continue to Customer Authorization<\/button>/);
  assert.match(html, /class="testHead"><span class="testNumber">\$\{i\+1\}<\/span><span class="testName">\$\{esc\(name\)\}<\/span>/);
});


test('install invitation waits until diagnosis delivers value and never blocks the workflow', () => {
  const inviteIndex = html.indexOf('id="installInvite"');
  const diagnosisHandler = html.indexOf("$('diag').onclick=async");
  const showAfterSuccess = html.indexOf('showInstallInviteAfterDiagnosis();stage(\'Test\')');
  assert.ok(inviteIndex >= 0, 'expected install invitation markup');
  assert.ok(diagnosisHandler >= 0 && showAfterSuccess > diagnosisHandler, 'install invitation must be triggered only after diagnosis succeeds');
  assert.match(html, /class="installInvite" id="installInvite"/);
  assert.match(html, /If SKSK ProTech helped on this job, keep it handy for the next one\./);
  assert.match(html, /Add SKSK to your phone/);
  assert.match(html, /beforeinstallprompt/);
  assert.match(html, /event\.preventDefault\(\)/);
  assert.match(html, /deferredInstallPrompt\.prompt\(\)/);
  assert.match(html, /Add to Home Screen or Install app/);
  assert.match(html, /installDismissKey='sksk-install-invite-dismissed'/);
  assert.match(html, /localStorage\.setItem\(installDismissKey,'1'\)/);
  assert.match(html, /isStandalone\(\)\|\|installInviteDismissed\(\)/);
  assert.doesNotMatch(html, /window\.addEventListener\(['"]load['"][^;]*showInstallInviteAfterDiagnosis/);
});


test('canonical lifecycle owns the installable PWA surface', () => {
  assert.match(html, /<link rel="manifest" href="\/manifest\.json">/);
  assert.match(html, /navigator\.serviceWorker\.register\('\/sw\.js', \{ scope: '\/' \}\)/);
  assert.match(html, /beforeinstallprompt/);
});

test('lifecycle safety triage shows a persistent DO NOT DRIVE lock and still runs the diagnosis', () => {
  // The old flow returned early on triage.triggered, so the safety-first diagnosis never showed.
  assert.doesNotMatch(html, /if\(triage\.triggered\)\{[^}]*return\}/);
  assert.match(html, /if\(triage\.triggered\)\{[^}]*locked=true;showSafetyLock\(/);
  const triageLock = html.indexOf('showSafetyLock(triage.result?.safetyWarning');
  const diagnose = html.indexOf('d=await runDiagnoseRequest(intent.body,DIAGNOSE_TIMEOUT_MS,run.signal)');
  assert.ok(triageLock >= 0 && diagnose > triageLock);
  // Banner lives outside the workspace cards and has no dismiss control.
  const lock = html.match(/<section class="card" id="safetyLock" role="alert" hidden>[\s\S]*?<\/section>/);
  assert.ok(lock, 'safety lock section present');
  assert.doesNotMatch(lock[0], /<button|Dismiss|✕/);
  assert.ok(html.indexOf('id="safetyLock"') < html.indexOf('class="flowbar"'));
  // Safety lock text is set with textContent only.
  const fn = html.match(/function showSafetyLock\([^)]*\)\{[^\n]+/)[0];
  assert.doesNotMatch(fn, /innerHTML/);
  // Provider failure or diagnosisGenerated:false keeps the banner and says so; no job state remains.
  assert.match(html, /Diagnosis unavailable right now; safety guidance above stands\./);
  assert.match(html, /if\(locked&&rawResult\.diagnosisGenerated===false\)\{safetyOnlyState\(\);showSafetyLock\(null,SAFETY_UNAVAILABLE\)/);
  assert.match(html, /catch\(e\)\{settleDiagnosisIntent\(intent,\{status:e\.status,data:e\.data\}\);if\(requestEpoch!==vehicleEpoch\|\|requestVehicleKey!==vehicleIdentityKey\(\)\)return;const recovered=diagnosisCreationRecovery\(e\);if\(recovered\)\{applyDiagnosisRecovery\(recovered,locked\|\|priorHold\);return\}if\(!locked\)\{if\(priorHold\)\{showSafetyLock\(null,SAFETY_UNAVAILABLE\);[^}]*\}/);
  assert.match(html, /if\(e.status!==503\|\|e.code!=='PROVIDER_CAPACITY'\)throw e;/);
  assert.match(html, /return\}safetyOnlyState\(\);showSafetyLock\(null,SAFETY_UNAVAILABLE\)/);
  // Drive-required steps are filtered client-side under the lock.
  assert.match(html, /lastDiagnosis=locked\?\{\.\.\.rawResult,recommendedTests:noDriveItems\(/);
});

test('shop diagnose script (diag-estimate-lifecycle.js) no longer stops at safety triage', () => {
  const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'diag-estimate-lifecycle.js'), 'utf8');
  const triageBlock = js.match(/if \(triage\.triggered\) \{[\s\S]*?\n        \}/)[0];
  assert.doesNotMatch(triageBlock, /return;/);
  assert.match(triageBlock, /locked = true;/);
  assert.match(js, /if \(locked && raw\.diagnosisGenerated === false\) \{\s*showSafetyOnly\(card\);/);
  assert.match(js, /Diagnosis unavailable right now; safety guidance above stands\./);
  const lockFn = js.match(/function showSafetyLock[\s\S]*?\n  \}\n/)[0];
  assert.doesNotMatch(lockFn, /innerHTML/);
  const onlyFn = js.match(/function showSafetyOnly[\s\S]*?\n  \}\n/)[0];
  assert.doesNotMatch(onlyFn, /innerHTML/);

  // Run the drive filter against representative steps.
  const filterSrc = js.match(/const DRIVE_REQUIRED = [^\n]+\n[\s\S]*?function withoutDriveSteps[\s\S]*?\n  \}\n/)[0];
  const vm = require('node:vm');
  const ctx = {};
  vm.runInNewContext(filterSrc.replace(/^  const DRIVE_REQUIRED/m, 'var DRIVE_REQUIRED') + ';globalThis.f=withoutDriveSteps;', ctx);
  const out = ctx.f({ recommendedTests: ['Road test at 45 mph', 'Inspect brake fluid level with engine off'], probability: [{ cause: 'Drive it home and recheck', likelihood: 10 }] });
  assert.deepEqual([...out.recommendedTests], ['Inspect brake fluid level with engine off']);
  assert.equal(out.probability.length, 0);
});
