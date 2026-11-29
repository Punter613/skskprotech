'use strict';
const warning = 'Reported flashing check-engine light: stop driving as soon as safely possible, shut off the engine and arrange towing for professional inspection. Do not road-test until the cause is verified.';
const lamp = /\b(?:check[ -]engine(?: light)?|cel|mil|malfunction indicator(?: lamp| light)?)\b/i;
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
    diagnosticConfidence: {percentage: 30, rating: 'LOW'},
    dtcProvenance: result.dtcProvenance,
    evidence: {priorConfirmedCases: [], packetSchemaVersion: result.evidence?.packetSchemaVersion},
    injectedFieldProtocols: [], calculatedLaborBreakdown: [], partsRiskAnalysis: []
  };
}
const brakeWarning = 'Reported sinking brake pedal: DO NOT DRIVE. If moving, stop as safely as possible. Arrange towing and professional brake-system inspection; do not road-test.';
function reportedSinkingBrake(observations = []) {
  return observations.some(value => String(value).split(/[;.!?\n]|\bbut\b/i).some(clause => {
    if (!/\bbrake(?:s| pedal)?\b/i.test(clause) || !/\b(?:sink(?:s|ing)?|sank|go(?:es|ing)?|went|drop(?:s|ped|ping)?|slowly falls?)\b/i.test(clause)) return false;
    if (/\b(?:not|never|no|doesn.t|didn.t)\s+(?:\w+\s+){0,2}(?:sink|go|drop|fall)/i.test(clause)) return false;
    return /\bsink(?:s|ing)?\b|\bsank\b|\b(?:floor|bottom)\b|\bslowly falls?\b/i.test(clause);
  }));
}
function criticalSafetyResult({flashingMil, sinkingBrake}, dtcProvenance) {
  const warnings = [flashingMil && warning, sinkingBrake && brakeWarning].filter(Boolean);
  const result = applyReportedSafety({dtcProvenance}, true);
  return {...result, driveDisposition: 'DO_NOT_DRIVE', safetyWarning: warnings.join(' '), notes: warnings.join(' '),
    primaryCause: 'Critical reported symptom; underlying fault not confirmed',
    recommendedTests: [...warnings, 'Arrange stationary professional inspection before any road test.'],
    diagnosticStatus: 'SAFETY_TRIAGE_ONLY'};
}
module.exports = {reportedFlashingMil, applyReportedSafety, warning, reportedSinkingBrake, criticalSafetyResult};
