'use strict';
const warning = 'Reported flashing check-engine light: stop driving as soon as safely possible, shut off the engine and arrange towing for professional inspection. Do not road-test until the cause is verified.';
const lamp = /\b(?:check[ -]engine(?: light)?|engine light|service engine soon|ses|cel|mil|malfunction indicator(?: lamp| light)?)\b/i;
const flash = /\b(?:flash(?:es|ing|ed)?|blink(?:s|ing|ed)?)\b/i;
function reportedFlashingMil(observations = []) {
  return observations.some(value => String(value).split(/[;.!?\n]|\bbut\b/i).some(clause => {
    if (!lamp.test(clause) || !flash.test(clause)) return false;
    if (/\b(?:never|not|no|without)\s+(?:(?:been|currently|actively|a|any)\s+)*(?:flash|blink)/i.test(clause)) return false;
    if (/\b(?:no|never had)\s+(?:flashing|blinking)\b/i.test(clause)) return false;
    if (/\b(?:years ago|last year|previous vehicle)\b/i.test(clause) && /\b(?:fixed|repaired|resolved)\b/i.test(clause) && !/\b(?:again|now|today)\b/i.test(clause)) return false;
    return true;
  }));
}
function applyReportedSafety(result, triggered) {
  if (!triggered) return result;
  // Deliberately allowlist output: arbitrary provider prose cannot authorize driving.
  return {
    urgency: 'immediate', safetyRisk: true, safetyWarning: warning,
    primaryCause: 'Possible active engine misfire; cause requires stationary verification',
    secondaryCauses: [], probability: [], codeExplanations: {}, knownIssues: [],
    repairSteps: [], proTips: [], additionalChecks: [], estimatedRepairTime: 'N/A',
    recommendedTests: [warning, 'With the vehicle stationary and engine off, verify stored and pending misfire codes and freeze-frame data using a scan tool. Arrange professional diagnosis before running the engine.'],
    notes: warning,
    diagnosticConfidence: {percentage: null, rating: 'UNKNOWN'},
    dtcProvenance: result.dtcProvenance,
    evidence: {priorConfirmedCases: [], packetSchemaVersion: result.evidence?.packetSchemaVersion},
    injectedFieldProtocols: [], calculatedLaborBreakdown: [], partsRiskAnalysis: []
  };
}
const brakeWarning = 'Reported sinking brake pedal: DO NOT DRIVE. If moving, stop as safely as possible. Arrange towing and professional brake-system inspection; do not road-test.';
function reportedSinkingBrake(observations = []) {
  return observations.some(value => String(value).split(/[;.!?\n]|\bbut\b/i).some(clause => {
    if (/\b(?:last year|years ago|previous vehicle)\b/i.test(clause) && /\b(?:fixed|repaired|resolved)\b/i.test(clause) && !/\b(?:again|now|today)\b/i.test(clause)) return false;
    if (/\b(?:no brakes|brakes? (?:went out|failed|not working)|pedal (?:goes|went|drops|sinks) (?:straight )?to (?:the )?floor)\b/i.test(clause) && !/\b(?:not|never)\s+(?:true|happened|failed|going|went)\b/i.test(clause)) return true;
    if (!/\bbrake(?:s| pedal)?\b/i.test(clause) || !/\b(?:sink(?:s|ing)?|sank|go(?:es|ing)?|went|drop(?:s|ped|ping)?|slowly falls?)\b/i.test(clause)) return false;
    if (/\b(?:not|never|no|doesn.t|didn.t)\s+(?:\w+\s+){0,2}(?:sink|go|drop|fall)/i.test(clause)) return false;
    return /\bsink(?:s|ing)?\b|\bsank\b|\b(?:floor|bottom)\b|\bslowly falls?\b/i.test(clause);
  }));
}
const additionalHazards = [
  ['fire', /\b(?:vehicle|car|truck|engine|underhood|under hood)\s+(?:is\s+)?(?:on fire|burning)|\b(?:flames|fire)\s+(?:under|from)\s+(?:the\s+)?hood\b/i, 'Reported vehicle fire: stop safely, switch off if safe, evacuate everyone, move away and call emergency services. Do not open the hood or restart. Arrange towing only after emergency responders declare the scene safe.'],
  ['fuelLeak', /\b(?:fuel|gasoline|diesel|petrol)\s+(?:is\s+)?(?:leak(?:s|ing)?|dripping|pouring)|\b(?:leaking|dripping)\s+(?:fuel|gasoline|diesel|petrol)\b/i, 'Reported fuel leak: stop safely, shut off the engine, avoid ignition sources and arrange towing. If fire or immediate danger, evacuate and call emergency services.'],
  ['overheat', /\b(?:steam\s+(?:coming\s+)?from\s+(?:the\s+)?(?:hood|engine|radiator)|overheat(?:ing|ed)?\s+(?:with\s+)?steam|temperature gauge\s+(?:is\s+)?(?:in the red|pegged))\b/i, 'Reported severe overheating: stop safely, shut off the engine and arrange towing. Do not open a hot cooling system.'],
  ['oilPressure', /\b(?:no|zero|lost|loss of|low)\s+(?:engine\s+)?oil pressure\b|\boil pressure\s+(?:warning|light|is zero|dropped to zero)\b/i, 'Reported oil-pressure warning or loss: stop safely, shut off the engine and arrange towing. Do not restart to test.'],
  ['steeringLoss', /\b(?:lost steering|loss of steering|no steering|steering\s+(?:failed|went out|locked up)|(?:cannot|can.t|unable to)\s+steer)\b/i, 'Reported steering loss: stop as safely as possible and arrange towing. Do not road-test.']
];
function detectCriticalSafety(observations = []) {
  const clauses = observations.flatMap(v => String(v).split(/[,;.!?\n]|\bbut\b/i));
  const hazards = additionalHazards.filter(([key, pattern]) => clauses.some(clause => {
    if (!pattern.test(clause)) return false;
    if (/\b(?:never|not|didn.t|doesn.t)\s+(?:\w+\s+){0,2}(?:lost steering|lose steering|on fire|failed|went out|locked up|leaking|dropped to zero)\b/i.test(clause)) return false;
    // Scope noun denials to the matching hazard, not unrelated hazards in the same report.
    const deniedNouns = {
      fire: /\b(?:not|never|without|no)\s+(?:(?:had|have|having|a|any|signs? of)\s+)*(?:fire|flames)\b/i,
      fuelLeak: /\b(?:not|never|without|no)\s+(?:(?:had|have|having|a|any|signs? of)\s+)*(?:fuel|gasoline|diesel|petrol)\s+leak(?:s|ing)?\b/i,
      overheat: /\b(?:not|never|without|no)\s+(?:(?:had|have|having|a|any|signs? of)\s+)*steam\b/i,
      oilPressure: /\b(?:not|never|without|no)\s+(?:(?:had|have|having|a|any|signs? of)\s+)*(?:(?:no|zero|lost|loss of|low)\s+(?:engine\s+)?oil pressure|oil pressure (?:warning|light))\b/i,
      steeringLoss: /\b(?:not|never|without|no)\s+(?:(?:had|have|having|a|any|signs? of)\s+)*(?:steering loss|loss of steering|lost steering|no steering)\b/i
    };
    if (deniedNouns[key].test(clause)) return false;
    if (/\b(?:is|was|are|were)\s+not\s+(?:leaking|burning|overheating)\b/i.test(clause)) return false;
    if (/\b(?:last year|years ago|previous vehicle)\b/i.test(clause) && /\b(?:fixed|repaired|resolved)\b/i.test(clause) && !/\b(?:again|now|today)\b/i.test(clause)) return false;
    return true;
  })).map(([key]) => key);
  const flashingMil = reportedFlashingMil(observations), sinkingBrake = reportedSinkingBrake(observations);
  return {flashingMil, sinkingBrake, hazards, triggered: flashingMil || sinkingBrake || hazards.length > 0};
}
function criticalSafetyResult({flashingMil, sinkingBrake, hazards = []}, dtcProvenance) {
  const warnings = [flashingMil && warning, sinkingBrake && brakeWarning, ...additionalHazards.filter(([key]) => hazards.includes(key)).map(([, , message]) => message)].filter(Boolean);
  const result = applyReportedSafety({dtcProvenance}, true);
  return {...result, repairAuthorized:false, diagnosisGenerated:false, safetyTriage:'DETERMINISTIC', driveDisposition: 'DO_NOT_DRIVE', safetyWarning: warnings.join(' '), notes: warnings.join(' '),
    primaryCause: 'Critical reported symptom; underlying fault not confirmed',
    recommendedTests: [...warnings, 'Arrange stationary professional inspection before any road test.'],
    diagnosticStatus: 'SAFETY_TRIAGE_ONLY'};
}
// Steps that need the vehicle moving (or loaded against the brakes) are unsafe once a
// critical symptom is reported; stationary inspection and measurement steps remain.
const driveRequired = /\b(?:road[- ]?test(?:s|ed|ing)?|test[- ]?driv(?:e|es|ing|en)|drive[- ]?cycles?|driv(?:e|ing|en)\s+(?:it|the (?:vehicle|car|truck|suv)|home|normally|gently|carefully|slowly|to)|(?:while|when|during)\s+driving|continue\s+(?:to\s+)?driv|keep\s+driving|(?:safe|ok|okay|fine)\s+to\s+drive|can\s+(?:still\s+)?be\s+driven|driv(?:e)?able|on the road|highway|at speed|\d+\s*mph|under load|brake[- ]torque|power[- ]brake|stall[- ]test)\b/i;
function withoutDriveRequired(value) {
  if (Array.isArray(value)) return value.filter(item => typeof item === 'string' && item.trim() && !driveRequired.test(item));
  if (typeof value !== 'string') return '';
  return value.split(/(?<=[.!?;])\s+/).filter(sentence => !driveRequired.test(sentence)).join(' ').trim();
}
// Safety first, diagnosis second: AI diagnosis content sits UNDER the deterministic
// critical safety result. Locked fields always come from `critical`; the provider can
// never downgrade urgency/safetyRisk, remove the warning, or authorize driving or repair.
function mergeCriticalSafetyDiagnosis(diagnosis = {}, critical) {
  const ai = {};
  for (const [key, value] of Object.entries(diagnosis && typeof diagnosis === 'object' ? diagnosis : {})) {
    // Unknown provider keys about driving, safety or authorization never pass through.
    if (/driv|safe|authori[sz]/i.test(key)) continue;
    ai[key] = typeof value === 'string' ? withoutDriveRequired(value) : value;
  }
  const list = key => withoutDriveRequired(Array.isArray(ai[key]) ? ai[key] : []);
  const aiNotes = ai.notes || '';
  const probability = (Array.isArray(ai.probability) ? ai.probability : [])
    .filter(item => item && typeof item.cause === 'string' && !driveRequired.test(item.cause));
  const primaryCause = ai.primaryCause || critical.primaryCause;
  return {
    ...ai,
    primaryCause,
    secondaryCauses: list('secondaryCauses'),
    probability,
    knownIssues: list('knownIssues'),
    repairSteps: list('repairSteps'),
    proTips: list('proTips'),
    additionalChecks: list('additionalChecks'),
    recommendedTests: [...critical.recommendedTests.slice(0, -1), ...list('recommendedTests'), critical.recommendedTests.at(-1)],
    notes: [critical.safetyWarning, aiNotes].filter(Boolean).join(' '),
    urgency: 'immediate',
    safetyRisk: true,
    safetyWarning: critical.safetyWarning,
    driveDisposition: 'DO_NOT_DRIVE',
    repairAuthorized: false,
    dtcProvenance: critical.dtcProvenance,
    diagnosticStatus: 'SAFETY_FIRST_DIAGNOSIS',
    safetyTriage: 'DETERMINISTIC',
    diagnosisGenerated: true
  };
}
module.exports = {detectCriticalSafety, reportedFlashingMil, applyReportedSafety, warning, reportedSinkingBrake, criticalSafetyResult, mergeCriticalSafetyDiagnosis, withoutDriveRequired};
