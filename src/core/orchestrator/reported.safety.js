'use strict';
const {detectedRecallClasses, detectedAdvisoryClasses, advisoryMessages, newWarnings} = require('./reported.safety.recall');
const warning = 'Reported flashing check-engine light: stop driving as soon as safely possible, shut off the engine and arrange towing for professional inspection. Do not road-test until the cause is verified.';
const lamp = /\b(?:check[ -]engine(?: light)?|engine light|service engine soon|ses|cel|mil|malfunction indicator(?: lamp| light)?)\b/i;
const flash = /\b(?:flash(?:es|ing|ed)?|blink(?:s|ing|ed)?)\b/i;
const flicker = /\b(?:flicker(?:s|ing|ed)?|strob(?:e|es|ing|ed))\b/i;
const adjacentFlicker = new RegExp('(?:' + lamp.source + '\\s+(?:(?:is|was|keeps?|started)\\s+)?' + flicker.source + '|' + flicker.source + '\\s+(?:of\\s+)?(?:the\\s+)?' + lamp.source + ')', 'i');
function reportedFlashingMil(observations = []) {
  return observations.some(value => String(value).split(/[;.!?\n]|\bbut\b/i).some(clause => {
    const legacyMatch = lamp.test(clause) && flash.test(clause) &&
      !/\b(?:never|not|no|without)\s+(?:(?:been|currently|actively|a|any)\s+)*(?:flash|blink)/i.test(clause) &&
      !/\b(?:no|never had)\s+(?:flashing|blinking)\b/i.test(clause);
    const flickerMatch = adjacentFlicker.test(clause) &&
      !/\b(?:never|not|no|without)\s+(?:(?:been|currently|actively|a|any)\s+)*(?:flicker|strob)/i.test(clause);
    if (!legacyMatch && !flickerMatch) return false;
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
const brakeWarning = 'Reported loss of braking effectiveness or sinking brake pedal: DO NOT DRIVE. If moving, stop as safely as possible. Arrange towing and professional brake-system inspection; do not road-test.';
function reportedSinkingBrake(observations = []) {
  return observations.some(value => String(value).split(/[;.!?\n]|\bbut\b/i).some(clause => {
    if (/\b(?:last year|years ago|previous vehicle)\b/i.test(clause) && /\b(?:fixed|repaired|resolved)\b/i.test(clause) && !/\b(?:again|now|today)\b/i.test(clause)) return false;
    // Explicit loss of braking effectiveness, not routine fluid-level changes.
    if (/\b(?:brakes? (?:barely|hardly) (?:work|stop)|(?:have|need) to pump (?:the )?brakes? to stop)\b/i.test(clause) &&
        !/\b(?:not|never|no|don.t|didn.t|doesn.t)\s+(?:\w+\s+){0,2}(?:barely|hardly|have|need|pump)\b/i.test(clause)) return true;
    if (/\bbrake pedal\s+(?:(?:slowly|gradually)\s+)?(?:drop(?:s|ped|ping)?|fall(?:s|ing)?|fell|go(?:es|ing)?|went|travel(?:s|ing|ed)?)\s+(?:straight\s+)?(?:down\s+)?to\s+(?:the\s+)?(?:floor|bottom)\b/i.test(clause) ||
        /\bbrake pedal\s+(?:slowly|gradually)\s+(?:drops?|dropping|falls?|falling)\b/i.test(clause)) {
      if (!/\b(?:not|never|no|doesn.t|didn.t)\s+(?:\w+\s+){0,2}(?:sink|go|drop|fall|travel)/i.test(clause)) return true;
    }
    if (/\b(?:no brakes|brakes? (?:went out|failed|not working)|pedal (?:goes|went|drops|sinks) (?:straight )?to (?:the )?floor)\b/i.test(clause) && !/\b(?:not|never)\s+(?:true|happened|failed|going|went)\b/i.test(clause)) return true;
    if (!/\bbrake(?:s| pedal)?\b/i.test(clause) || !/\b(?:sink(?:s|ing)?|sank|go(?:es|ing)?|went|drop(?:s|ped|ping)?|slowly falls?)\b/i.test(clause)) return false;
    if (/\b(?:not|never|no|doesn.t|didn.t)\s+(?:\w+\s+){0,2}(?:sink|go|drop|fall)/i.test(clause)) return false;
    return /\bsink(?:s|ing)?\b|\bsank\b|\b(?:floor|bottom)\b|\bslowly falls?\b/i.test(clause);
  }));
}
// Additional covered-class vocabulary only. Keep it independent from the
// established matcher so a new denial cannot suppress a previously detected
// hazard. Historical/compound-observation semantics remain SAF-002.4.
const coveredClassExpansion = Object.freeze({
  fire: [
    /\b(?:smoke\s+(?:(?:pouring|coming|billowing)\s+)?from\s+(?:under\s+)?(?:the\s+)?hood|smok(?:e|ing)\s+under\s+(?:the\s+)?hood)\b/i,
    /\b(?:not|never|without|no)\s+(?:(?:had|have|having|a|any|signs? of)\s+)*(?:smoke|smoking)\b/i
  ],
  fuelLeak: [
    /\b(?:fuel|gasoline|diesel|petrol)\s+(?:is\s+)?(?:spraying|gushing)|\b(?:spraying|gushing)\s+(?:fuel|gasoline|diesel|petrol)\b|\bgas\s+(?:is\s+)?(?:pouring|spraying|gushing|leaking|dripping)\s+from\s+(?:the\s+)?(?:tank|fuel (?:tank|line|rail))\b/i,
    /\b(?:not|never|without|no)\s+(?:(?:had|have|having|a|any|signs? of)\s+)*(?:(?:fuel|gasoline|diesel|petrol|gas)\s+(?:spraying|gushing|pouring|leaking|dripping)|(?:spraying|gushing)\s+(?:fuel|gasoline|diesel|petrol))\b/i
  ],
  overheat: [
    /\b(?:steam\s+(?:coming\s+)?from\s+under\s+(?:the\s+)?(?:hood|engine|radiator)|temp gauge\s+(?:is\s+)?(?:in the red|pegged)|(?:engine|car|truck|vehicle)\s+(?:is\s+|was\s+|keeps?\s+)?overheat(?:s|ing|ed)?|overheating\s+(?:engine|car|truck|vehicle))\b/i,
    /\b(?:not|never|without|no|isn.t|wasn.t)\s+(?:(?:had|have|having|a|any|signs? of)\s+)*(?:steam|overheat(?:s|ing|ed)?|temp gauge)\b/i
  ],
  oilPressure: [
    /\b(?:oil pressure\s+dropped|(?:engine )?oil(?: can)? light\s+(?:is\s+|came\s+)?on)\b/i,
    /\b(?:not|never|without|no)\s+(?:(?:had|have|having|a|any|signs? of)\s+)*(?:(?:engine )?oil(?: can)? light|oil pressure\s+dropped)\b/i
  ],
  steeringLoss: [
    /\b(?:steering(?: wheel)?\s+(?:(?:is\s+)?locked(?: up)?|suddenly\s+(?:became\s+|got\s+|went\s+)?(?:very\s+)?(?:hard|heavy))|(?:cannot|can.t|unable to)\s+turn (?:the )?steering wheel)\b/i,
    /\b(?:not|never|without|no)\s+(?:(?:had|have|having|a|any|signs? of)\s+)*(?:locked steering|steering(?: wheel)?\s+(?:is\s+)?locked)\b/i
  ]
});
function matchesCoveredClassExpansion(key, clause) {
  const rule = coveredClassExpansion[key];
  if (!rule || !rule[0].test(clause) || rule[1].test(clause)) return false;
  if (/\b(?:last year|years ago|previous vehicle)\b/i.test(clause) && /\b(?:fixed|repaired|resolved)\b/i.test(clause) && !/\b(?:again|now|today)\b/i.test(clause)) return false;
  return true;
}

// Distinct reported loss-of-throttle-control class. Match affirmative
// symptoms, not a generic throttle code, poor acceleration or high idle.
// Scope exclusions to the matched phrase; a separate affirmative report
// must not disappear because another observation is denied or repaired.
const throttleSubject = '(?:throttle(?: valve| plate)?|accelerator(?: pedal)?|gas pedal)';
const throttlePatterns = [
  new RegExp('\\b(?:stuck|sticking|jammed)\\s+' + throttleSubject + '\\b(?!\\s+(?:position sensor|sensor|code|closed)\\b)', 'gi'),
  new RegExp('\\b' + throttleSubject + '\\s+(?:(?:is|was|keeps?|gets?|got|remains?)\\s+)?(?:stuck|stick(?:s|ing)?|jammed|trapped)(?!\\s+(?:out|closed)\\b)\\b', 'gi'),
  new RegExp('\\b' + throttleSubject + '\\s+(?:(?:will|would|does|did|can)\\s+not|won\\x27t|wouldn\\x27t|doesn\\x27t|didn\\x27t|can\\x27t|cannot)\\s+(?:return|close|release)\\b(?!\\s+(?:a\\s+)?(?:signal|voltage|reading|code)\\b)', 'gi'),
  /\bthrottle(?: valve| plate)?\s+(?:stays?|remains?|held)\s+open\b/gi,
  /\b(?:unintended|uncommanded|uncontrolled|unexpected)\s+acceleration\b/gi,
  /\b(?:car|truck|vehicle|suv)\s+(?:(?:is|was|keeps?)\s+)?accelerat(?:es|ed|ing)\s+(?:on (?:its|her|his) own|by itself|without (?:pressing|touching) (?:the )?(?:gas|accelerator)(?: pedal)?)\b/gi,
  /\b(?:car|truck|vehicle|suv)\s+(?:keeps?|continues?)\s+accelerat(?:ing|e)\s+after\s+(?:(?:i|we|driver|the driver)\s+)?(?:let(?:ting)? off|releas(?:e|ed|ing)|lift(?:ed|ing)? off)\s+(?:the )?(?:gas|accelerator)(?: pedal)?\b/gi,
  /\bengine\s+(?:keeps?|continues?)\s+revving\s+after\s+(?:(?:i|we|driver|the driver)\s+)?(?:let(?:ting)? off|releas(?:e|ed|ing)|lift(?:ed|ing)? off)\s+(?:the )?(?:gas|accelerator)(?: pedal)?\b/gi
];
function reportedThrottleLoss(observations = []) {
  return observations.some(value => {
    const text = String(value).replace(/[\u2018\u2019]/g, "'");
    const clauses = text.split(/[,;.!?\n]|\b(?:but|however|yet)\b|\band\s+(?=(?:(?:the |my )?(?:car|truck|vehicle|suv|engine|throttle|accelerator|gas pedal)\b|(?:unintended|uncommanded|uncontrolled|unexpected) acceleration\b))/i);
    return clauses.some(clause => {
      // Resolved historical cases only; recent/intermittent symptoms
      // or explicitly recurring symptoms still require assessment.
      if (/\b(?:last year|years ago|previous vehicle|prior vehicle)\b/i.test(clause) &&
          /\b(?:fixed|repaired|resolved)\b/i.test(clause) &&
          !/\b(?:again|now|today|recurr(?:ed|ing|s))\b/i.test(clause)) return false;
      for (const pattern of throttlePatterns) {
        // matchAll clones the global regex; no shared lastIndex state.
        for (const match of clause.matchAll(pattern)) {
          const before = clause.slice(0, match.index);
          const after = clause.slice(match.index + match[0].length);
          // Deliberately bounded lexical exclusions, not a general NLP
          // historical/negation resolver (SAF-002.3/.4 remain open).
          if (/\b(?:no|not|never|without|denies|denied|denying|ruled out|check(?:ed|ing)? for|test(?:ed|ing)? for|what if|if)\s+(?:(?:had|have|having|experienced|experience|a|an|the|any|evidence of|signs? of|reports? of|issues? with|problems? with|symptoms? of|my)\s+)*$/i.test(before)) continue;
          if (/^\s+(?:(?:was|is|has been)\s+)?(?:ruled out|not present|not observed|not reproduced)\b/i.test(after)) continue;
          return true;
        }
      }
      return false;
    });
  });
}
const throttleWarning = 'Reported stuck throttle or unintended acceleration: DO NOT DRIVE. If the vehicle is moving with uncontrolled acceleration, apply firm, steady brake pressure, shift to neutral if possible and steer to a safe stop. Do not pump the brakes. Once stopped, switch off the engine. If you cannot stop safely, contact emergency services hands-free if possible. Do not restart or road-test; arrange towing and professional inspection.';

// Explicit severe mechanical symptoms, not routine shift quality or vibration.
const mechanicalHazards = [
  ['transmissionLoss', /\b(?:transmission|gearbox)\s+(?:(?:has|is|was)\s+)?(?:locked up|seized|lost all drive)|\b(?:lost all drive|lost propulsion)\s+(?:while driving|in traffic)|\btransmission\s+(?:slips|slipping)\s+(?:so badly|severely)\s+(?:that\s+)?(?:the car|vehicle|truck)\s+(?:cannot|can't|won't)\s+move\b/gi,
    'Reported severe transmission failure: DO NOT DRIVE. If moving, steer to a safe stop, activate hazard lights when safe and arrange towing. Do not attempt to reproduce the fault on the road.'],
  ['wheelLoss', /\b(?:wheel|tire|tyre)\s+(?:(?:is|has|was)\s+)?(?:coming off|falling off|nearly came off|came off|fell off|about to fall off|locked up)|\b(?:wheel|tire|tyre)\s+(?:wobbles|wobbling)\s+(?:violently|severely|badly)|\b(?:loose|missing)\s+(?:all|multiple|several)\s+lug nuts\b/gi,
    'Reported severe wheel or tire hazard: DO NOT DRIVE. If moving, avoid abrupt steering or braking and stop safely. Arrange towing and professional inspection; do not road-test.']
];
function reportedMechanicalHazard(observations, pattern) {
  if (pattern === mechanicalHazards[0][1] && observations.some(value => {
    const report = String(value).replace(/[\u2018\u2019]/g, "'");
    return report.split(/[;.!?\n]/).some(sentence => {
      const compound = /\btransmission\s+(?:is\s+)?slipping,?\s+engine revs\s+but\s+(?:the\s+)?(?:car|vehicle|truck) barely moves\b|\b(?:car|vehicle|truck) won't move in drive,?\s+just revs\b|\bgrinding and clunking,?\s+won't shift\b/gi;
      return [...sentence.matchAll(compound)].some(match => {
        const before = sentence.slice(0, match.index).split(/[,]|\b(?:but|however|yet)\b/i).pop();
        const after = sentence.slice(match.index + match[0].length).split(/[,]|\b(?:but|however|yet)\b/i)[0];
        if (/\b(?:no|not|never|without|denies|denied|checked for|checking for|what if|if)\s+(?:(?:had|have|having|a|an|the|any|my)\s+)*$/i.test(before)) return false;
        if (/^\s+(?:(?:was|is|has been)\s+)?(?:ruled out|not present|not observed|not reproduced)\b/i.test(after)) return false;
        return !(/\b(?:last year|years ago|previous vehicle|prior vehicle)\b/i.test(before + after) && /\b(?:fixed|repaired|resolved)\b/i.test(before + after) && !/\b(?:again|now|today|recurring)\b/i.test(before + after));
      });
    });
  })) return true;

  return observations.some(value => String(value).replace(/[\u2018\u2019]/g, "'").split(/[,;.!?\n]|\b(?:but|however|yet)\b/i).some(clause => {
    if (/\b(?:last year|years ago|previous vehicle|prior vehicle)\b/i.test(clause) &&
        /\b(?:fixed|repaired|resolved)\b/i.test(clause) &&
        !/\b(?:again|now|today|recurring)\b/i.test(clause)) return false;
    return [...clause.matchAll(pattern)].some(match => {
      const before = clause.slice(0, match.index);
      const after = clause.slice(match.index + match[0].length);
      return !/\b(?:no|not|never|without|denies|denied|checked for|checking for|what if|if)\s+(?:(?:had|have|having|a|an|the|any|evidence of|signs? of|my|front|rear|left|right)\s+)*$/i.test(before) &&
        !/^\s+(?:(?:was|is|has been)\s+)?(?:ruled out|not present|not observed|not reproduced)\b/i.test(after);
    });
  }));
}

const additionalHazards = [
  ['fire', /\b(?:vehicle|car|truck|engine|underhood|under hood)\s+(?:is\s+)?(?:on fire|burning)|\b(?:flames|fire)\s+(?:under|from)\s+(?:the\s+)?hood\b/i, 'Reported vehicle fire or under-hood smoke: stop safely, switch off if safe, evacuate everyone, move away and call emergency services. Do not open the hood or restart. Arrange towing only after emergency responders declare the scene safe.'],
  ['fuelLeak', /\b(?:fuel|gasoline|diesel|petrol)\s+(?:is\s+)?(?:leak(?:s|ing)?|dripping|pouring)|\b(?:leaking|dripping)\s+(?:fuel|gasoline|diesel|petrol)\b/i, 'Reported fuel leak: stop safely, shut off the engine, avoid ignition sources and arrange towing. If fire or immediate danger, evacuate and call emergency services.'],
  ['overheat', /\b(?:steam\s+(?:coming\s+)?from\s+(?:the\s+)?(?:hood|engine|radiator)|overheat(?:ing|ed)?\s+(?:with\s+)?steam|temperature gauge\s+(?:is\s+)?(?:in the red|pegged))\b/i, 'Reported severe overheating: stop safely, shut off the engine and arrange towing. Do not open a hot cooling system.'],
  ['oilPressure', /\b(?:no|zero|lost|loss of|low)\s+(?:engine\s+)?oil pressure\b|\boil pressure\s+(?:warning|light|is zero|dropped to zero)\b/i, 'Reported oil-pressure warning or loss: stop safely, shut off the engine and arrange towing. Do not restart to test.'],
  ['steeringLoss', /\b(?:lost steering|loss of steering|no steering(?!\s+(?:wheel\s+)?(?:shake|shaking|shimmy|vibration|noise|play|issues?|problems?|concerns?|complaints?)\b)|steering\s+(?:failed|went out|locked up)|(?:cannot|can.t|unable to)\s+steer)\b/i, 'Reported steering loss: stop as safely as possible and arrange towing. Do not road-test.']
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
  }) || clauses.some(clause => matchesCoveredClassExpansion(key, clause))).map(([key]) => key);
  if (reportedThrottleLoss(observations)) hazards.push('throttleLoss');
  for (const [key, pattern] of mechanicalHazards) if (reportedMechanicalHazard(observations, pattern)) hazards.push(key);
  const recalled = detectedRecallClasses(observations);
  for (const key of recalled) if (key !== 'sinkingBrake' && !hazards.includes(key)) hazards.push(key);
  const flashingMil = reportedFlashingMil(observations), sinkingBrake = reportedSinkingBrake(observations) || recalled.has('sinkingBrake');
  return {flashingMil, sinkingBrake, hazards, triggered: flashingMil || sinkingBrake || hazards.length > 0};
}
function criticalSafetyResult({flashingMil, sinkingBrake, hazards = []}, dtcProvenance) {
  const warnings = [flashingMil && warning, sinkingBrake && brakeWarning, ...additionalHazards.filter(([key]) => hazards.includes(key)).map(([, , message]) => message), hazards.includes('throttleLoss') && throttleWarning, ...mechanicalHazards.filter(([key]) => hazards.includes(key)).map(([, , message]) => message), ...Object.entries(newWarnings).filter(([key]) => hazards.includes(key)).map(([, message]) => message)].filter(Boolean);
  const result = applyReportedSafety({dtcProvenance}, true);
  return {...result, repairAuthorized:false, diagnosisGenerated:false, safetyTriage:'DETERMINISTIC', driveDisposition: 'DO_NOT_DRIVE', safetyWarning: warnings.join(' '), notes: warnings.join(' '),
    primaryCause: 'Critical reported symptom; underlying fault not confirmed',
    recommendedTests: [...warnings, 'Arrange stationary professional inspection before any road test.'],
    diagnosticStatus: 'SAFETY_TRIAGE_ONLY'};
}
// The critical packet is server-authored. Never merge provider prose or
// unknown/nested fields under an established lock. Reassessment still uses
// this compatibility function with its own deterministic critical packet.
function mergeCriticalSafetyDiagnosis(_diagnosis = {}, critical) {
  return { ...critical };
}
// #373: non-hold advisories, returned only for reports with no DO NOT DRIVE
// hold; a hold already carries the stronger instruction.
function detectSafetyAdvisories(observations = []) {
  if (detectCriticalSafety(observations).triggered) return [];
  return [...detectedAdvisoryClasses(observations)].map(key => ({ class: key, message: advisoryMessages[key] }));
}
module.exports = {detectSafetyAdvisories, detectCriticalSafety, reportedFlashingMil, applyReportedSafety, warning, reportedSinkingBrake, criticalSafetyResult, mergeCriticalSafetyDiagnosis};
