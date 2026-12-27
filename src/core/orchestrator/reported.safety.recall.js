'use strict';

// HK-02: explicit reported severe symptoms only. This is not an NLP
// classifier, a diagnosis, or evidence that a vehicle is safe if unmatched.
const rules = [
  ['fire', /\b(?:engine|vehicle|car|truck)\s+(?:(?:has|had|just)\s+)?caught fire\b/gi],
  ['sinkingBrake', /\bbrakes?\s+(?:stopped working|(?:are|were) gone|don.t work at all|no longer work)\b/gi],
  ['fuelLeak', /\bgas\s+(?:(?:is|was)\s+)?(?:leaking|dripping|pouring|gushing|spraying)\s+(?:from\s+)?(?:under(?:neath)?\s+(?:the |my )?(?:car|truck|vehicle)|beneath\s+(?:the |my )?(?:car|truck|vehicle))\b/gi],
  ['overheat', /\b(?:temp(?:erature)? gauge)\s+(?:(?:is|was|has)\s+)?(?:maxed out|at maximum|all the way (?:up|to hot))\b/gi],
  ['oilPressure', /\b(?:engine )?oil(?: pressure| can)? (?:warning )?light\s+(?:(?:is|was|keeps?)\s+)?(?:flicker(?:s|ing|ed)?|flash(?:es|ing|ed)?|blink(?:s|ing|ed)?)\b/gi],
  ['throttleLoss', /\bengine\s+(?:(?:keeps?|continues?)\s+)?(?:races|racing|revs|revving)\s+and\s+(?:won't|wouldn't|will not|doesn't|cannot|can't)\s+(?:slow down|return to idle)\b|\b(?:car|truck|vehicle|suv)\s+(?:(?:keeps?|is|was)\s+)?surg(?:es|ing|ed)\s+forward\s+(?:on its own|by itself|without (?:pressing|touching) (?:the )?(?:gas|accelerator)(?: pedal)?)\b|\bsurges forward on its own\b/gi],
  ['wheelLoss', /\b(?:lug nuts|wheel nuts|wheel bolts)\s+(?:are|were|have come|came)\s+loose\b|\bloose (?:lug nuts|wheel nuts|wheel bolts)\b/gi],
  ['transmissionLoss', /\b(?:transmission|gearbox|car|truck|vehicle)\s+(?:(?:has|had|just|keeps?)\s+)?(?:dropped|drops|dropping|popped|pops|popping|slipped|slips|slipping)\s+out of gear\b|\bdropped out of gear\b/gi],
  ['exhaustCabin', /\b(?:exhaust (?:fumes|gas(?:es)?|smell)|carbon monoxide|CO(?: fumes)?)\s+(?:(?:are|is|was|were|detected)\s+)?(?:(?:coming|getting|leaking|entering)\s+(?:in(?:to)?\s+)?|(?:in|inside|into)\s+)(?:the |my )?(?:cabin|passenger compartment|interior|car|vehicle|truck)\b|\b(?:smell|smelling)\s+exhaust\s+(?:in|inside)\s+(?:the |my )?(?:cabin|passenger compartment|interior|car|vehicle|truck)\b/gi],
  ['tireStructure', /\b(?:tire|tyre|sidewall)\s+(?:(?:has|had|is|was)\s+)?(?:a\s+)?(?:bulge|bubble|blowout|blew out|burst|blown out|tread separation|tread separating|tread coming off|bulging)\b|\b(?:bulge|bubble)\s+(?:in|on)\s+(?:the |my )?(?:tire|tyre|sidewall)\b|\b(?:tire |tyre )?tread\s+(?:(?:is|has|was)\s+)?(?:separating|separated|peeling off|coming off|came off)\b|\b(?:tire|tyre) blowout\b/gi],
  ['suspensionSeparation', /\b(?:tie[ -]rod(?: end)?|ball joint|control arm)\s+(?:(?:has|had|is|was)\s+)?(?:snapped|broke|broken|separated|came apart|came off|pulled out|popped out|disconnected)\b/gi],
  ['rollaway', /\b(?:car|truck|vehicle|suv)\s+(?:(?:is|was|keeps?)\s+)?(?:roll(?:s|ed|ing)?|mov(?:es|ed|ing))\s+(?:(?:away|forward|backward|backwards)\s+)?(?:while|when|even(?: though)?|in)\s+(?:(?:it is|it's|shifter is|shifted|put|the shifter is)\s+)?(?:in\s+)?park\b|\b(?:car|truck|vehicle|suv|transmission|parking pawl)\s+(?:won't|will not|doesn't|does not|cannot|can't)\s+hold\s+(?:in\s+)?park\b|\b(?:won't hold park|rolls? (?:away )?in park|rolling away in park)\b/gi],
  ['hoodObstruction', /\bhood\s+(?:(?:has|had|just)\s+)?(?:flew|flies|flipped|popped|flips)\s+(?:up|open)\b|\bhood\s+(?:opened|came open)\s+(?:while driving|on the road|at speed)\b/gi],
  // #372 (front-door recall, Dec 22 2026): plain-spoken loss of braking,
  // stopping, steering, fuel odor, flames and under-vehicle sparks that the
  // earlier vocabulary missed. A brake failure WARNING LIGHT/message is a
  // separate dashboard report and is deliberately not matched here.
  ['sinkingBrake', /\b(?:total\s+|complete\s+|sudden\s+)?brake\s+failure\b(?!\s+(?:warning\s+)?(?:light|lamp|indicator|message|warning)\b)|\bbrakes?\s+(?:(?:just|have|had|completely|totally)\s+)?gave\s+out\b|\blost\s+(?:(?:my|the|all|all\s+of\s+(?:my|the))\s+)?brakes\b|\bbrakes?\s+(?:do\s*n.?t|do\s+not|doesn.?t|does\s+not|won.?t|will\s+not)\s+work\b|\bno\s+brake\s+pressure\b|\bbrake\s+(?:fluid|line|hose)s?\s+(?:(?:is|are|was|were)\s+)?(?:leak(?:s|ing)?|leaked|pouring|gushing|spraying)\b|\b(?:leaking|leaked)\s+brake\s+fluid\b|\bbrakes?\s+(?:(?:is|are|was|were)\s+)?leak(?:s|ing|ed)\s+(?:brake\s+)?fluid\b|\bbrake\s+fluid\s+leak\b|\b(?:can.?t|cannot|can\s+not|unable\s+to|could\s*n.?t|could\s+not)\s+stop(?:\s+(?:the|my)\s+(?:car|truck|vehicle|suv|van))?\s*$|\b(?:car|truck|vehicle|suv|van)\s+(?:won.?t|will\s+not|would\s*n.?t|does\s*n.?t|does\s+not|did\s*n.?t|did\s+not)\s+stop\s*$/gi],
  ['fuelOdor', /(?:\b(?:strong\s+|raw\s+)?(?:gas(?:oline)?|fuel|petrol|diesel)\s+(?:smell|odou?r|fumes)\b|\b(?:smell|smells|smelling|smelled)\s+(?:of\s+|like\s+)?(?:raw\s+)?(?:gas(?:oline)?|fuel|petrol|diesel)\b)(?!.*\b(?:after|while|when)\s+(?:(?:i|we)\s+)?(?:fill(?:ing|ed)?(?:\s+up)?|fuel(?:ing|ed)|refuel(?:ing|ed)|fill-?up|pumping\s+gas)\b)/gi],
  ['fire', /(?<!\b(?:no|not|never|without|nor)\s+(?:(?:any|signs?\s+of)\s+)?(?:(?:smoke|fire|sparks?)\s+(?:or|nor|and)\s+)?)\b(?:smoke\s+and\s+)?flames?\b(?!\s+(?:arrestor|decal|graphics?|paint|job))/gi],
  ['steeringLoss', /\bsteering\s+(?:system\s+)?(?:failure|failed|gave\s+out|stopped\s+working)\b|\bsteering\s+(?:do\s*n.?t|does\s*n.?t|does\s+not|won.?t)\s+work\b/gi],
  ['electricalArcing', /\bsparks?\s+(?:(?:is|are|was|were|coming|shooting)\s+)*(?:from\s+)?(?:under(?:neath)?|beneath|below)\s+(?:the |my )?(?:car|truck|vehicle|suv|van)\b/gi],
  // #373 (owner ruling Brian, Dec 22 2026): a spongy/soft/mushy brake pedal
  // and a single loose or missing lug nut are DO NOT DRIVE.
  ['sinkingBrake', /\b(?:spongy|soft|mushy)\s+brakes?(?:\s+pedal)?\b|\bbrakes?(?:\s+pedal)?\s+(?:(?:is|are|was|were|feels?|felt|went|goes|has\s+gone|got|gets|getting)\s+)?(?:very\s+|really\s+|a\s+(?:little|bit)\s+)?(?:spongy|soft|mushy)\b|\bpedal\s+(?:(?:is|was|feels?|felt)\s+)?(?:very\s+|really\s+)?(?:spongy|mushy)\b/gi],
  ['wheelLoss', /\b(?:a|one|single|the)\s+(?:lug|wheel)\s+(?:nut|bolt)\s+(?:(?:is|was|came|has\s+come|has\s+worked)\s+)?(?:loose|missing|off)\b|\bloose\s+(?:lug|wheel)\s+(?:nut|bolt)\b|\b(?:lug|wheel)\s+(?:nut|bolt)\s+(?:(?:is|was)\s+)?(?:loose|missing)\b|\bmissing\s+(?:a\s+|one\s+)?(?:lug|wheel)\s+(?:nut|bolt)s?\b/gi],
  // #374 variant matrix (Dec 22 2026): plurals, counts, studs, word order and
  // colloquial forms of existing classes. Same exclusion framework.
  ['wheelLoss', /\b(?:broken|snapped|sheared|missing)\s+(?:(?:\d+|two|three|four|five|several|some|a\s+few|multiple)\s+)?(?:wheel|lug)\s+(?:studs?|nuts?|bolts?)\b|\bloose\s+(?:(?:\d+|two|three|four|five|several|some|a\s+few|multiple)\s+)?(?:wheel|lug)\s+(?:studs?|nuts?|bolts?)\b|\b(?:wheel|lug)\s+(?:studs?|nuts?|bolts?)\s+(?:(?:is|are|was|were|has|have|had)\s+)?(?:(?:been|come|came|worked)\s+)?(?:broken|broke|snapped|sheared|missing|loose|gone|off)\b|\b(?<!steering\s)wheel\s+(?:is|was|feels|felt|seems|came)\s+(?:very\s+|really\s+)?loose\b/gi],
  ['sinkingBrake', /\bbrakes?\s+(?:(?:is|are|were|was|keep|keeps)\s+)?(?:failing|not\s+working|stopped\s+working)\b|\b(?<!(?:gas|accelerator|throttle|clutch)\s)pedal\s+(?:is|feels|felt)\s+(?:very\s+|really\s+)?soft\b|\b(?<!(?:gas|accelerator|throttle|clutch)\s)pedal\s+(?:(?:hits|hit)\s+the\s+floor(?!\s+mat)|bottoms\s+out|goes\s+all\s+the\s+way\s+down|went\s+all\s+the\s+way\s+down)\b|\bleaking\s+brake\s+(?:lines?|hoses?)\b/gi],
  ['fuelLeak', /(?:\bgas\s+(?:tank\s+|line\s+)?(?:(?:is|was)\s+)?leak(?:s|ing)?\b|\bleaking\s+(?:gas|fuel)\b|\bdripping\s+(?:gas|fuel)\b|\b(?:fuel|gas)\s+(?:line|tank|rail|filter)\s+(?:(?:is|was)\s+)?leak(?:s|ing|ed)?\b|\bpuddle\s+of\s+(?:gas|gasoline|fuel|diesel)\b)(?!.*\b(?:gas\s+cap|after\s+(?:fill|filling|fueling|refueling)))/gi],
  ['fire', /\b(?:caught|catching)\s+on\s+fire\b|\bfire\s+in\s+(?:the\s+)?(?:engine(?:\s+bay)?|cabin|car|truck|dash(?:board)?|wiring)\b|\bsmoke\s+(?:(?:is|was|coming|pouring)\s+)?(?:from|under|behind|out\s+of)\s+(?:the\s+)?dash(?:board)?\b|\bwiring\s+(?:(?:is|was)\s+)?(?:smoking|melting|burning)\b/gi],
  ['steeringLoss', /\bsteering(?:\s+wheel)?\s+(?:won.?t|wont|will\s+not|doesn.?t|does\s+not)\s+turn\b|\bsteering(?:\s+wheel)?\s+lock(?:s|ing)?\s+up\b|\bcant\s+steer\b/gi],
  ['overheat', /\b(?:engine|car|truck|vehicle|it)\s+(?:has\s+|just\s+)?overheated\b|^\s*overheated\b|\bradiator\s+(?:(?:is|was)\s+)?boil(?:s|ing|ed)(?:\s+over)?\b|\bcoolant\s+(?:(?:is|was)\s+)?boil(?:s|ing|ed)\b|\b(?:temp(?:erature)?\s+)?gauge\s+(?:(?:is|was)\s+)?(?:on|at|reads|reading|pegged|pinned)\s+(?:on\s+|at\s+)?hot\b/gi],
  ['throttleLoss', /\b(?:car|truck|vehicle|suv)\s+(?:(?:keeps?|just)\s+)?takes?\s+off\s+(?:by\s+itself|on\s+its\s+own)\b/gi],
  ['tireStructure', /\bbulging\s+(?:tire|tyre|sidewall)\b|\bblown\s+(?:out\s+)?(?:tire|tyre)\b|\b(?:tire|tyre)\s+(?:just\s+)?blew(?:\s+out)?\b|\btread\s+(?:(?:is|was)\s+)?coming\s+apart\b|\b(?:(?:tire|tyre)\s+)belts?\s+(?:(?:has|is|was)\s+)?separat(?:ed|ing)\b|\bbelts?\s+(?:(?:has|is|was)\s+)?separat(?:ed|ing)\s+(?:in|inside)\s+(?:the\s+|my\s+|a\s+)?(?:tire|tyre)\b/gi],
  ['exhaustCabin', /\bexhaust\s+(?:smell|fumes|odou?r)\s+(?:inside|in\s+(?:the\s+)?(?:car|cabin|truck|vehicle))\b|\b(?:co|carbon\s+monoxide)\s+(?:detector|alarm)\s+(?:is\s+)?(?:going\s+off|went\s+off|beeping|alarming)\s+in\s+(?:the\s+|my\s+)?(?:car|truck|vehicle|cabin)\b/gi],
  ['suspensionSeparation', /\bbroken\s+(?:tie[ -]rod(?:\s+end)?|ball\s+joint|control\s+arm)\b/gi],
  // #376 (Muse probe, Dec 22 2026): a severity word before the noun, and a
  // severe wheel shake, hold like "wobbling badly" already does.
  ['wheelLoss', /\b(?:severe|severely|bad|badly|violent|violently|heavy|serious|extreme|major)\s+(?:(?:front|rear|left|right)\s+)?(?<!steering\s)(?:wheel|tire|tyre)\s+(?:wobble|wobbling|shake|shaking|shimmy)\b|\b(?<!steering\s)(?:wheel|tire|tyre)s?\s+(?:(?:is|are|was|were|keeps?|started)\s+)?(?:shak(?:e|es|ing)|shook)\s+(?:(?:so|really|very)\s+)?(?:badly|severely|violently|hard)\b/gi],
  // #375 (owner ruling Brian, Dec 22 2026): brake fade and a burning smell
  // with smoke are DO NOT DRIVE.
  ['sinkingBrake', /\bbrakes?\s+(?:(?:is|are|keep|keeps|started|start)\s+)?(?:to\s+)?(?:fade|fades|fading|faded)\b|\bbrake\s+fade\b|\bbrake\s+pedal\s+(?:is\s+|was\s+)?to\s+the\s+floor\b/gi],
  ['fire', /\bburning\s+smell\b.*\bsmoke\b|\bsmoke\b.*\bburning\s+smell\b|\bsmells?\s+(?:like\s+)?(?:something\s+)?burning\b.*\bsmoke\b|\bsmoke\b.*\bsmells?\s+(?:like\s+)?(?:something\s+)?burning\b/gi],
  ['electricalArcing', /\b(?:sparks?|arcing)\s+(?:(?:is|are|was|were|coming|shooting)\s+)*(?:from(?:\s+under)?|under)\s+(?:the |my )?(?:hood|dash(?:board)?|wiring|wiring harness|battery|fuse box)\b|\b(?:wiring(?: harness)?|battery cable|fuse box)\s+(?:(?:is|was|keeps?)\s+)?(?:sparking|arcing)\b/gi]
  ,
  // PR-A (owner ruling Brian, Dec 23 2026): six SAF-002 residuals are all
  // DO NOT DRIVE: a CO alarm in the vehicle, tire cords or steel belts
  // showing, a parking brake that does not hold, a broken hood latch or a
  // hood that pops up, sparking battery cables and melting wires.
  ['exhaustCabin', /\b(?:co|carbon\s+monoxide)\s+(?:detector|alarm|monitor)s?\s+(?:(?:is|was|keeps?)\s+)?(?:(?:going|goes|went)\s+off|beep(?:s|ing|ed)?|alarm(?:s|ing|ed)?|sound(?:s|ing|ed)?)\b|\b(?:co|carbon\s+monoxide)\s+(?:detector|alarm|monitor)s?\s+(?:(?:is|was)\s+)?(?:(?:going|goes|went)\s+off\s+)?(?:in|inside)\s+(?:the\s+|my\s+)?(?:car|truck|vehicle|cabin|suv|van)\b/gi],
  ['tireStructure', /\b(?:(?:tire|tyre|steel)\s+)(?:cords?|belts?)\s+(?:(?:is|are|was|were)\s+)?(?:showing|exposed|visible|sticking\s+out|coming\s+through|poking\s+(?:out|through))\b|\b(?:cords?|(?:steel\s+)?belts?)\s+(?:(?:is|are|was|were)\s+)?(?:showing|exposed|visible|sticking\s+out|coming\s+through|poking\s+(?:out|through))\s+(?:on|in|through)\s+(?:the\s+|my\s+|a\s+|one\s+)?(?:(?:front|rear|left|right)\s+)*(?:tire|tyre|tread|sidewall)\b|\b(?:exposed|showing)\s+(?:steel\s+|tire\s+|tyre\s+)?(?:cords?|belts?)\s+(?:on|in)\s+(?:the\s+|my\s+|a\s+)?(?:(?:front|rear|left|right)\s+)*(?:tire|tyre|tread|sidewall)\b/gi],
  // Stride J1 (owner ruling Brian, Dec 26 2026): every common way of saying
  // a tire shows cords, steel belts, steel or wires holds under the Dec 23
  // tireStructure ruling. Each form names a tire context so drive, timing,
  // seat and accessory belts and power cords never match. Negation and
  // repair-history exclusions apply as for every rule.
  ['tireStructure', /\b(?:tires?|tyres?|tread|sidewall)\s+(?:(?:is|are|was|were|has|have|now|already)\s+)*(?:shows?|showing|exposing)\s+(?:the\s+|some\s+|its\s+|visible\s+|exposed\s+)*(?:(?:steel\s+)?(?:cords?|belts?)|steel|wires?)\b|\b(?:shows?|showing|see|seeing|exposing)\s+(?:the\s+|some\s+)?(?:cords?|steel\s+belts?|steel|wires?)\s+(?:on|in|through|at)\s+(?:the\s+|my\s+|a\s+|one\s+|its\s+)?(?:(?:left|right|front|rear|driver(?:'s)?|passenger(?:'s)?)(?:\s+side)?\s+)*(?:tires?|tyres?|tread|sidewall|front|rear|shoulders?|(?:inner|inside|outer|outside)\s+edge)\b|\b(?:tires?|tyres?|tread)\s+(?:(?:is|are|was|were|has|have|been|got|gotten)\s+)*(?:worn|wore|down|bald|gone)\s+(?:all\s+the\s+way\s+)?(?:down\s+)?(?:to|into)\s+(?:the\s+)?(?:(?:steel\s+)?(?:cords?|belts?)|steel|wires?)\b|\b(?:shows?|showing|exposing|see|seeing)\s+(?:the\s+|some\s+)?steel\s+belts?\b|\b(?:tires?|tyres?|tread|sidewall)\s+(?:has|have|had|got)\s+(?:the\s+|some\s+)?(?:(?:steel\s+)?(?:cords?|belts?)|steel|wires?)\s+(?:showing|exposed|visible|sticking\s+out|coming\s+through|poking\s+(?:out|through))\b|\b(?:steel|wires?)\s+(?:(?:is|are|was|were)\s+)?(?:showing|exposed|visible|sticking\s+out|coming\s+through|poking\s+(?:out|through))\s+(?:on|in|through)\s+(?:the\s+|my\s+|a\s+|one\s+|its\s+)?(?:(?:left|right|front|rear|driver(?:'s)?|passenger(?:'s)?)(?:\s+side)?\s+)*(?:tires?|tyres?|tread|sidewall)\b/gi],
  ['parkingBrakeHold', /\b(?:parking|emergency|hand|e-?)\s*brake\s+(?:(?:does\s*n.?t|does\s+not|won.?t|will\s+not|wo\s*n.?t|did\s*n.?t|did\s+not|is\s*n.?t|is\s+not|no\s+longer|fails?\s+to|failed\s+to|can.?t|cannot)\s+(?:hold(?:ing)?)|not\s+holding)\b/gi],
  ['hoodObstruction', /\bhood\s+latch\s+(?:(?:is|was|has)\s+)?(?:broken|broke|busted|failed|bad|gone|(?:won.?t|will\s+not|does\s*n.?t|does\s+not)\s+(?:latch|catch|hold|lock)|not\s+(?:latching|catching|holding|locking))\b|\bbroken\s+hood\s+latch\b|\bhood\s+(?:(?:keeps?|is|was)\s+)?(?:pops?|popping|popped|comes?|coming|came|flies|flying|lifts?|lifting)\s+(?:up|open)\b/gi],
  ['electricalArcing', /\bbattery\s+(?:cables?|terminals?|posts?|clamps?|leads?)\s+(?:(?:is|are|was|were|keeps?|keep)\s+)?(?:sparking|arcing|spark(?:s|ed)?|arc(?:s|ed)?)\b|\b(?:sparking|arcing)\s+(?:at\s+|from\s+)?(?:the\s+)?battery\s+(?:cables?|terminals?|posts?)\b/gi],
  ['fire', /\bwires?\s+(?:(?:is|are|was|were)\s+)?(?:melting|melted|smoking|burning)\b|\b(?:melting|melted|burning|smoking)\s+(?:wires?|wiring)\b/gi]
];

// Warnings for genuinely new classes. Existing classes retain their
// previously reviewed messages and authority. No roadside repair procedure.
const newWarnings = Object.freeze({
  exhaustCabin: 'Reported exhaust fumes or possible carbon monoxide in the passenger compartment: DO NOT DRIVE. Stop safely, switch off the engine and move all occupants to fresh air. Call emergency services if anyone feels unwell or exposure is suspected. Arrange towing and professional inspection; do not restart or road-test.',
  tireStructure: 'Reported possible structural tire failure: DO NOT DRIVE. If moving, stop as safely as possible without abrupt steering or braking. Arrange towing and professional tire inspection; do not road-test.',
  suspensionSeparation: 'Reported possible steering or suspension component separation: DO NOT DRIVE. If moving, stop as safely as possible. Arrange towing and professional inspection; do not road-test.',
  rollaway: 'Reported vehicle movement in Park or failure to hold Park: DO NOT DRIVE. Do not rely on Park alone to secure the vehicle. Keep people clear of its path and arrange professional towing and inspection; do not reproduce the fault.',
  parkingBrakeHold: 'Reported parking brake that does not hold: DO NOT DRIVE. Do not rely on the parking brake to secure the vehicle. Park on level ground, keep people clear of its path and arrange professional towing and brake inspection; do not road-test.',
  hoodObstruction: 'Reported hood opening unexpectedly: DO NOT DRIVE. If moving, stop as safely as possible. Arrange towing and professional hood-latch inspection; do not road-test.',
  fuelOdor: 'Reported fuel odor: DO NOT DRIVE. Stop safely, switch off the engine, avoid ignition sources and get everyone out and away from the vehicle. If you see fuel, smoke or fire, or anyone feels unwell, call emergency services. Arrange towing and professional fuel-system inspection; do not restart to test.',
  electricalArcing: 'Reported electrical sparking or arcing: DO NOT DRIVE. Stop safely, switch off if safe, move occupants away and call emergency services if there is smoke, fire or immediate danger. Arrange towing and professional inspection when safe; do not restart.'
});

// #373 (owner ruling Brian, Dec 22 2026): non-hold safety ADVISORIES. These
// never create DO NOT DRIVE, and their absence never means the vehicle is safe.
const advisoryRules = [
  ['brakeGrinding', /\bgrind(?:s|ing)?\s+(?:noise\s+)?(?:brakes?|when\s+(?:i\s+)?(?:brake|braking|stopping|stop)|while\s+(?:braking|stopping))\b|\bbrakes?\s+(?:(?:is|are|keep|keeps?|started)\s+)?grind(?:s|ing)?\b|\bmetal[\s-]+on[\s-]+metal\b|\bbrake\s+pads?\s+(?:(?:is|are)\s+)?(?:gone|down\s+to\s+(?:the\s+)?(?:metal|backing\s+plate|rotor))\b/gi],
  // #375 (owner ruling Brian, Dec 22 2026): a wobbling wheel without a
  // severity word is an advisory, while a severe wobble already holds. Bare
  // ambiguous reports ask for clarification and never hold.
  ['wheelWobble', /\b(?<!steering\s)(?:wheel|tire|tyre)s?\s+(?:(?:is|are|was|were|keeps?|started)\s+)?(?:wobbl(?:e|es|ing|ed)|wobbly|shak(?:e|es|ing)|shook)\b|\bwobbl(?:y|ing)\s+(?:wheel|tire|tyre)s?\b/gi],
  // #376 (owner ruling Brian, Dec 22 2026): a shaking steering wheel warns.
  ['steeringShake', /\bsteering\s+wheel\s+(?:(?:is|was|keeps?|started)\s+)?(?:shak(?:e|es|ing)|shook|wobbl(?:e|es|ing|ed)|vibrat(?:e|es|ing|ed)|shimm(?:y|ies|ying))\b|\b(?:shaking|shaky|wobbly|vibrating)\s+steering\s+wheel\b|\bsteering\s+wheel\s+(?:shake|shimmy|vibration)\b|\bdeath\s+wobble\b/gi],
  ['clarifyFire', /^\s*(?:(?:there\s+(?:is|was)\s+(?:a\s+)?)|(?:it\s+)?)?fire\s*$/gi],
  ['clarifyBrakesStopped', /\bbrakes?\s+(?:just\s+)?stopped\b(?!\s+(?:working|squeal|squeak|squeaking|squealing|making|grinding|the\s+noise|noise))/gi],
  ['clarifyPedalFloor', /\b(?<!(?:gas|accelerator|throttle|clutch|brake)\s)pedal\s+(?:is\s+|was\s+)?to\s+the\s+floor\b/gi],
  ['restraintWarning', /\b(?:air\s*bag|srs|supplemental\s+restraint)\s+(?:warning\s+)?(?:light|lamp|indicator|warning|fault|message)\b/gi]
];
const advisoryMessages = Object.freeze({
  brakeGrinding: 'Reported grinding brakes: safety assessment required. Grinding can mean pads are worn to metal and braking is reduced. Have the brakes inspected before relying on them. If braking feels weaker, the pedal sinks or feels soft, or the vehicle pulls when braking, stop driving and arrange towing.',
  wheelWobble: 'Reported wheel or tire wobble: safety assessment required. A wobble can mean loose lug nuts, a damaged tire or a failing wheel bearing. Have it inspected before driving further. If the wobble is severe, worsening or the steering shakes hard, stop driving and arrange towing.',
  steeringShake: 'Reported shaking steering wheel: safety assessment required. Shaking can come from tire, wheel, brake or steering and suspension faults. Have it inspected before relying on the vehicle. If the shaking is violent, gets worse, or steering control feels loose, stop driving and arrange towing.',
  clarifyFire: 'Reported "fire" without detail: tell us more. If there is any smoke, flame or burning smell from the vehicle, stop safely, switch off, get everyone out and call emergency services. This is not a driving hold, and it does not mean the vehicle is safe.',
  clarifyBrakesStopped: 'Reported "brakes stopped" without detail: tell us more. If the brakes stopped working or braking is weak, do not drive the vehicle; arrange towing. This is not a driving hold, and it does not mean the vehicle is safe.',
  clarifyPedalFloor: 'Reported "pedal to the floor" without detail: tell us which pedal. A brake pedal that goes to the floor means do not drive the vehicle; arrange towing. This is not a driving hold, and it does not mean the vehicle is safe.',
  restraintWarning: 'Reported airbag (SRS) warning: the restraint system may not deploy in a crash. This is not a driving hold, and it does not mean the vehicle is safe. Have the restraint system inspected promptly.'
});

function detectedRecallClasses(observations) {
  return matchRuleClasses(observations, rules);
}

function detectedAdvisoryClasses(observations) {
  return matchRuleClasses(observations, advisoryRules);
}

function matchRuleClasses(observations, ruleSet) {
  const found = new Set();
  for (const value of observations) {
    const clauses = String(value).replace(/[\u2018\u2019]/g, "'")
      .split(/[,;.!?\n]|\b(?:but|however|yet)\b/i);
    for (const clause of clauses) for (const [key, pattern] of ruleSet) {
      for (const match of clause.matchAll(pattern)) {
        // The conjunction boundary is for local context, not the match:
        // "engine races and won't slow down" must remain intact.
        const before = clause.slice(0, match.index).split(/\band\b/i).pop();
        const after = clause.slice(match.index + match[0].length);
        const localAfter = after.split(/\band\b(?!\s+(?:(?:was|were|is|has been)\s+)?(?:fixed|repaired|resolved)\b)/i)[0];
        if (/\b(?:no|not|never|without|denies|denied|denying|ruled out|check(?:ed|ing)? for|test(?:ed|ing)? for|inspect(?:ed|ing)? for|what if|if|possible|suspected)\s+(?:(?:had|have|having|experienced|experience|a|an|the|any|evidence of|signs? of|reports? of|issues? with|problems? with|symptoms? of|my|front|rear|left|right)\s+)*$/i.test(before)) continue;
        if (key === 'sinkingBrake' && /\b(?:parking|park|hand|emergency)\s+$/i.test(before)) continue;
        if (/^\s+(?:(?:was|is|were|are|has been)\s+)?(?:ruled out|not present|not observed|not reproduced|not confirmed)\b/i.test(after)) continue;
        const local = before + match[0] + localAfter;
        if (/\b(?:last year|years ago|previous vehicle|prior vehicle)\b/i.test(local) &&
            /\b(?:fixed|repaired|resolved)\b/i.test(local) &&
            !/\b(?:again|now|today|recurr(?:ed|ing|s))\b/i.test(local)) continue;
        found.add(key);
      }
    }
  }
  return found;
}

module.exports = {detectedRecallClasses, detectedAdvisoryClasses, advisoryMessages, newWarnings};
