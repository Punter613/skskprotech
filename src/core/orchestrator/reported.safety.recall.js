'use strict';
const { normalizeObservation, negatedBefore, deniedAfter } = require('./observation.normalize');

// HK-02: explicit reported severe symptoms only. This is not an NLP
// classifier, a diagnosis, or evidence that a vehicle is safe if unmatched.
// "will not stop beeping", "could not stop by the shop", "cannot stop the
// car from pulling": the verb is not about braking.
const notBraking = String.raw`\s+(?:\w+ing\b|it\s+from\b|(?:the|my|our)\s+\w+\s+from\b|the\s+(?:noise|sound|squeal|squeak|leak|drip|rattle|vibration|grinding|beep\w*|alarm|light|smell)\b|by\b|in\b|over\b|for\b|until\b|till\b|to\s+(?:get|pick|see|grab|eat)\b|at\s+(?:the\s+|a\s+)?(?:shop|store|parts|dealer\w*|gas\s+station|bank|house|office|garage)\b)`;
const rules = [
  ['fire', /\b(?:engine|vehicle|car|truck)\s+(?:(?:has|had|just)\s+)?caught fire\b/gi],
  ['sinkingBrake', /\bbrakes?\s+(?:stopped working|(?:are|were) gone|don.t work at all|do not work at all|no longer work)\b/gi],
  ['fuelLeak', /\bgas\s+(?:(?:is|was)\s+)?(?:leaking|dripping|pouring|gushing|spraying)\s+(?:from\s+)?(?:under(?:neath)?\s+(?:the |my )?(?:car|truck|vehicle)|beneath\s+(?:the |my )?(?:car|truck|vehicle))\b/gi],
  ['overheat', /\b(?:temp(?:erature)? gauge)\s+(?:(?:is|was|has)\s+)?(?:maxed out|at maximum|all the way (?:up|to hot))\b/gi],
  ['oilPressure', /\b(?:engine )?oil(?: pressure| can)? (?:warning )?light\s+(?:(?:is|was|keeps?)\s+)?(?:flicker(?:s|ing|ed)?|flash(?:es|ing|ed)?|blink(?:s|ing|ed)?)\b/gi],
  ['throttleLoss', /\bengine\s+(?:(?:keeps?|continues?)\s+)?(?:races|racing|revs|revving)\s+and\s+(?:won't|wouldn't|will not|would not|doesn't|does not|did not|cannot|can't)\s+(?:slow down|return to idle)\b|\b(?:car|truck|vehicle|suv)\s+(?:(?:keeps?|is|was)\s+)?surg(?:es|ing|ed)\s+forward\s+(?:on its own|by itself|without (?:pressing|touching) (?:the )?(?:gas|accelerator)(?: pedal)?)\b|\bsurges forward on its own\b/gi],
  ['wheelLoss', /\b(?:lug nuts|wheel nuts|wheel bolts)\s+(?:are|were|have come|came)\s+loose\b|\bloose (?:lug nuts|wheel nuts|wheel bolts)\b/gi],
  ['transmissionLoss', /\b(?:transmission|gearbox|car|truck|vehicle)\s+(?:(?:has|had|just|keeps?)\s+)?(?:dropped|drops|dropping|popped|pops|popping|slipped|slips|slipping)\s+out of gear\b|\bdropped out of gear\b/gi],
  ['exhaustCabin', /\b(?:exhaust (?:fumes|gas(?:es)?|smell)|carbon monoxide|CO(?: fumes)?)\s+(?:(?:are|is|was|were|detected)\s+)?(?:(?:coming|getting|leaking|entering)\s+(?:in(?:to)?\s+)?|(?:in|inside|into)\s+)(?:the |my )?(?:cabin|passenger compartment|interior|car|vehicle|truck)\b|\b(?:smell|smelling)\s+exhaust\s+(?:in|inside)\s+(?:the |my )?(?:cabin|passenger compartment|interior|car|vehicle|truck)\b/gi],
  ['tireStructure', /\b(?:tire|tyre|sidewall)\s+(?:(?:has|had|is|was)\s+)?(?:a\s+)?(?:bulge|bubble|blowout|blew out|burst|blown out|tread separation|tread separating|tread coming off|bulging)\b|\b(?:bulge|bubble)\s+(?:in|on)\s+(?:the |my )?(?:tire|tyre|sidewall)\b|\b(?:tire |tyre )?tread\s+(?:(?:is|has|was)\s+)?(?:separating|separated|peeling off|coming off|came off)\b|\b(?:tire|tyre) blowout\b/gi],
  ['suspensionSeparation', /\b(?:tie[ -]rod(?: end)?|ball joint|control arm)\s+(?:(?:has|had|is|was)\s+)?(?:snapped|broke|broken|separated|came apart|came off|pulled out|popped out|disconnected)\b/gi],
  ['rollaway', /\b(?:car|truck|vehicle|suv)\s+(?:(?:is|was|keeps?)\s+)?(?:roll(?:s|ed|ing)?|mov(?:es|ed|ing))\s+(?:(?:away|forward|backward|backwards)\s+)?(?:while|when|even(?: though)?|in)\s+(?:(?:it is|it's|shifter is|shifted|put|the shifter is)\s+)?(?:in\s+)?park\b|\b(?:car|truck|vehicle|suv|transmission|parking pawl)\s+(?:won't|will not|would not|doesn't|does not|did not|cannot|can't)\s+hold\s+(?:in\s+)?park\b|\b(?:won't hold park|will not hold park|rolls? (?:away )?in park|rolling away in park)\b/gi],
  ['hoodObstruction', /\bhood\s+(?:(?:has|had|just)\s+)?(?:flew|flies|flipped|popped|flips)\s+(?:up|open)\b|\bhood\s+(?:opened|came open)\s+(?:while driving|on the road|at speed)\b/gi],
  // #372 (front-door recall, Dec 22 2026): plain-spoken loss of braking,
  // stopping, steering, fuel odor, flames and under-vehicle sparks that the
  // earlier vocabulary missed. A brake failure WARNING LIGHT/message is a
  // separate dashboard report and is deliberately not matched here.
  ['sinkingBrake', /\b(?:total\s+|complete\s+|sudden\s+)?brake\s+failure\b(?!\s+(?:warning\s+)?(?:light|lamp|indicator|message|warning)\b)|\bbrakes?\s+(?:(?:just|have|had|completely|totally)\s+)?gave\s+out\b|\blost\s+(?:(?:my|the|all|all\s+of\s+(?:my|the))\s+)?brakes\b|\bbrakes?\s+(?:do\s*n.?t|do\s+not|doesn.?t|does\s+not|won.?t|will\s+not)\s+work\b|\bno\s+brake\s+pressure\b|\bbrake\s+(?:fluid|line|hose)s?\s+(?:(?:is|are|was|were)\s+)?(?:leak(?:s|ing)?|leaked|pouring|gushing|spraying)\b|\b(?:leaking|leaked)\s+brake\s+fluid\b|\bbrakes?\s+(?:(?:is|are|was|were)\s+)?leak(?:s|ing|ed)\s+(?:brake\s+)?fluid\b|\bbrake\s+fluid\s+leak\b|\b(?:can.?t|cannot|can\s+not|unable\s+to|could\s*n.?t|could\s+not)\s+stop(?:\s+(?:the|my)\s+(?:car|truck|vehicle|suv|van))?\s*$|\b(?:car|truck|vehicle|suv|van)\s+(?:won.?t|will\s+not|would\s*n.?t|does\s*n.?t|does\s+not|did\s*n.?t|did\s+not)\s+stop\s*$/gi],
  ['fuelOdor', /(?:\b(?:strong\s+|raw\s+)?(?:gas(?:oline)?|fuel|petrol|diesel)\s+(?:smell|odou?r|fumes)\b|\b(?:smell|smells|smelling|smelled)\s+(?:of\s+|like\s+)?(?:raw\s+)?(?:gas(?:oline)?|fuel|petrol|diesel)\b)(?!.*\b(?:after|while|when)\s+(?:(?:i|we)\s+)?(?:fill(?:ing|ed)?(?:\s+up)?|fuel(?:ing|ed)|refuel(?:ing|ed)|fill-?up|pumping\s+gas)\b)/gi],
  ['fire', /(?<!\b(?:no|not|never|without|nor)\s+(?:(?:any|signs?\s+of)\s+)?(?:(?:smoke|fire|sparks?)\s+(?:or|nor|and)\s+)?)\b(?:smoke\s+and\s+)?flames?\b(?!\s+(?:arrestor|decal|graphics?|paint|job))/gi],
  ['steeringLoss', /\bsteering\s+(?:system\s+)?(?:failure|failed|gave\s+out|stopped\s+working)\b|\bsteering\s+(?:do\s*n.?t|does\s*n.?t|does\s+not|did\s+not|won.?t|will\s+not|would\s+not)\s+work\b/gi],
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
  ['parkingBrakeHold', /\b(?:parking|emergency|hand|e-?)\s*brake\s+(?:(?:does\s*n.?t|does\s+not|won.?t|will\s+not|would\s+not|wo\s*n.?t|did\s*n.?t|did\s+not|is\s*n.?t|is\s+not|was\s+not|no\s+longer|fails?\s+to|failed\s+to|can.?t|cannot)\s+(?:hold(?:ing)?)|not\s+holding)\b/gi],
  ['hoodObstruction', /\bhood\s+latch\s+(?:(?:is|was|has)\s+)?(?:broken|broke|busted|failed|bad|gone|(?:won.?t|will\s+not|does\s*n.?t|does\s+not)\s+(?:latch|catch|hold|lock)|not\s+(?:latching|catching|holding|locking))\b|\bbroken\s+hood\s+latch\b|\bhood\s+(?:(?:keeps?|is|was)\s+)?(?:pops?|popping|popped|comes?|coming|came|flies|flying|lifts?|lifting)\s+(?:up|open)\b/gi],
  ['electricalArcing', /\bbattery\s+(?:cables?|terminals?|posts?|clamps?|leads?)\s+(?:(?:is|are|was|were|keeps?|keep)\s+)?(?:sparking|arcing|spark(?:s|ed)?|arc(?:s|ed)?)\b|\b(?:sparking|arcing)\s+(?:at\s+|from\s+)?(?:the\s+)?battery\s+(?:cables?|terminals?|posts?)\b/gi],
  ['fire', /\bwires?\s+(?:(?:is|are|was|were)\s+)?(?:melting|melted|smoking|burning)\b|\b(?:melting|melted|burning|smoking)\s+(?:wires?|wiring)\b/gi],
  // PR C (S-03 / S2-02, Dec 27 2026): plain-spoken forms of the covered
  // classes, written as patterns over normalized text (contractions are
  // expanded, so "aren't" arrives as "are not"). The per-match denial scope
  // below applies to every one.
  ['sinkingBrake', new RegExp([
    // brakes are not working / were not stopping / have not been working
    String.raw`\bbrakes?\s+(?:(?:is|are|was|were|have|has|had)\s+)?(?:(?:been|just|suddenly|completely|totally)\s+)*(?:not|no\s+longer|never)\s+(?:(?:been|really|even)\s+)?(?:work(?:ing|s)?|stop(?:ping)?|respond(?:ing)?|engag(?:e|ing)|grab(?:bing)?|catch(?:ing)?|slow(?:ing)?\s+(?:it|me|the\s+\w+)?\s*down|do(?:ing)?\s+anything)\b`,
    // brakes did not work / would not stop the truck / could not slow it down
    String.raw`\bbrakes?\s+(?:do|does|did|will|would|could|can)\s+not\s+(?:(?:really|even|always)\s+)?(?:work|stop|respond|engage|grab|catch|slow|hold|do\s+anything)\b`,
    // brakes quit / gave out / died / are gone / went away / failed on me
    String.raw`\bbrakes?\s+(?:(?:just|suddenly|completely|totally|have|has|had|then)\s+)*(?:quit|died|gave\s+way|went\s+away|went\s+to\s+nothing|disappeared|stopped\s+working|fail(?:ed|s|ing)?|went\s+out|gave\s+out|cut\s+out)\b`,
    String.raw`\bbrakes?\s+(?:is|are|were|was)\s+(?:completely\s+|totally\s+)?(?:gone|dead|out|useless|nonexistent|non-existent)\b`,
    // no / zero / lost stopping power; zero brakes
    String.raw`\b(?:zero|lost|lost\s+all|lose|losing|little\s+to\s+no|no|barely\s+any|hardly\s+any|almost\s+no)\s+(?:brakes|braking(?:\s+power)?|stopping\s+power|brake\s+power)\b`,
    // the car will not stop / was not stopping / would not slow down
    String.raw`\b(?:car|truck|vehicle|suv|van|jeep|it)\s+(?:(?:is|was|were)\s+not\s+(?:stopping|slowing\s+down)|(?:will|would|does|did|could)\s+not\s+(?:stop|slow\s+down))\b(?!${notBraking})`,
    // i could not stop the car / cannot stop at the light
    String.raw`\b(?:cannot|could\s+not|can\s+not|unable\s+to|was\s+not\s+able\s+to|could\s+barely|can\s+barely|could\s+hardly)\s+(?:get\s+(?:it|the\s+\w+)\s+to\s+)?stop\b(?!${notBraking})`,
    // brake line or hose burst / ruptured / snapped
    String.raw`\bbrake\s+(?:lines?|hoses?)\s+(?:(?:is|are|was|were|has|have|had|just)\s+)*(?:burst|ruptured|broke|broken|snapped|split|severed|blew|blown|rusted\s+through)\b|\b(?:burst|ruptured|broken|snapped|split|severed|blown)\s+brake\s+(?:lines?|hoses?)\b`,
    // pedal is mush / brakes feel like nothing
    String.raw`\b(?:brakes?|brake\s+pedal|pedal)\s+(?:(?:is|was|feels?|felt|went|goes)\s+)(?:like\s+)?(?:mush|jelly|nothing|a\s+sponge)\b`
  ].join('|'), 'gi')],
  ['steeringLoss', new RegExp([
    String.raw`\bsteering(?:\s+wheel)?\s+(?:(?:is|was|has|had|just)\s+)?(?:(?:suddenly|completely|totally)\s+)*(?:not|no\s+longer)\s+(?:work(?:ing)?|respond(?:ing)?|turn(?:ing)?)\b`,
    String.raw`\bsteering(?:\s+wheel)?\s+(?:do|does|did|will|would)\s+not\s+(?:work|respond|turn)\b`,
    String.raw`\bsteering(?:\s+wheel)?\s+(?:(?:just|suddenly|completely|has|had)\s+)*(?:quit|died|went\s+out|gave\s+out|cut\s+out|locked|seized(?:\s+up)?|froze(?:\s+up)?|jammed)\b`,
    String.raw`\bsteering(?:\s+wheel)?\s+(?:is|was)\s+(?:locked|seized|frozen|jammed|stuck)\s+(?:up\s+)?(?:while|when)\s+(?:i\s+was\s+|we\s+were\s+)?(?:driving|moving|turning)\b`,
    // suddenly hard / heavy / stiff to turn, in either order
    String.raw`\b(?:suddenly|all\s+of\s+a\s+sudden|out\s+of\s+nowhere)\s+(?:the\s+)?steering(?:\s+wheel)?\s+(?:(?:is|was|got|went|became|feels?|felt)\s+)?(?:(?:very|really|extremely|super)\s+)?(?:hard|heavy|stiff|tight)\b`,
    String.raw`\bsteering(?:\s+wheel)?\s+(?:(?:is|was|got|went|became|feels?|felt|has\s+become)\s+)?(?:(?:very|really|extremely|super)\s+)?(?:hard|heavy|stiff|tight)\s+(?:to\s+turn\s+)?(?:all\s+of\s+a\s+sudden|out\s+of\s+nowhere)\b`,
    String.raw`\bsteering(?:\s+wheel)?\s+(?:(?:is|was|got|went|became|feels?|felt)\s+)?(?:suddenly|all\s+of\s+a\s+sudden)\s+(?:(?:became|got|went|is|was|feels?|felt)\s+)?(?:(?:very|really|extremely|super)\s+)?(?:hard|heavy|stiff|tight)\b`,
    String.raw`\b(?:can|could)\s+(?:barely|hardly|not)\s+turn\s+(?:the\s+)?(?:steering\s+)?wheel\b`,
    String.raw`\b(?:lost|lose|losing|no)\s+(?:all\s+|the\s+|my\s+)?steering(?:\s+control)?\b(?!\s+(?:wheel\s+)?(?:shake|shaking|shimmy|vibration|noise|play|issues?|problems?|concerns?|complaints?|fluid|pump|rack|column|cover)\b)`
  ].join('|'), 'gi')],
  ['fire', new RegExp([
    String.raw`\bon\s+fire\b`,
    String.raw`\bburst(?:s|ing)?\s+into\s+flames?\b`,
    String.raw`\b(?:fire|flames?)\s+(?:(?:is|are|was|were|coming|shooting|pouring)\s+)*(?:from|out\s+of|under|underneath|behind|in)\s+(?:the\s+|my\s+)?(?:engine|hood|motor|engine\s+bay|dash(?:board)?|wheel\s+well|car|truck|vehicle|battery)\b`,
    String.raw`\bsmoke\s+(?:(?:is|was|keeps?|started|starting|coming|pouring|billowing|rolling|rising|pouring|blowing)\s+)*(?:out\s+)?(?:of|from|under|underneath|out\s+of)\s+(?:under(?:neath)?\s+)?(?:the\s+|my\s+)?(?:engine(?:\s+bay|\s+compartment)?|motor|hood|bonnet|car|truck|vehicle|suv|van|vents?)\b`,
    String.raw`\b(?:engine|motor|hood|engine\s+bay|engine\s+compartment)\s+(?:(?:is|was|keeps?|started)\s+)?smok(?:ing|es|ed)\b`,
    String.raw`\bsmoke\s+(?:(?:is|was|started|starting|keeps?|began)\s+)?(?:filling|fills|filled|to\s+fill)\s+(?:the\s+|my\s+)?(?:cabin|car|interior|truck)\b`
  ].join('|'), 'gi')],
  ['tireStructure', new RegExp([
    String.raw`\b(?:tires?|tread|sidewall)\s+(?:(?:is|are|was|were|has|have)\s+)?(?:worn|wore|bald)\s+(?:all\s+the\s+way\s+)?through\s+(?:to\s+)?(?:the\s+)?(?:(?:steel\s+)?(?:cords?|belts?)|steel|wires?)\b`,
    String.raw`\b(?:tires?|tread|sidewall)\s+(?:(?:is|are|was|were)\s+)?down\s+to\s+(?:the\s+)?(?:(?:steel\s+)?(?:cords?|belts?)|steel|wires?)\b`,
    String.raw`\b(?:tires?|tread|sidewall)\s+(?:(?:is|are|was|were|has|have|had)\s+)?(?:got\s+)?(?:exposed|visible|showing)\s+(?:(?:steel\s+)?(?:cords?|belts?)|steel|wires?)\b`,
    String.raw`\b(?:exposed|visible)\s+(?:steel\s+|tire\s+)?(?:cords?|belts?|wires?)\s+(?:on|in)\s+(?:the\s+|my\s+|a\s+|one\s+)?(?:(?:front|rear|left|right|driver|passenger)\s+(?:side\s+)?)*(?:tires?|tread|sidewall)\b`,
    String.raw`\b(?:cords?|steel\s+belts?|wires?)\s+(?:(?:is|are|was|were)\s+)?(?:sticking|poking|coming)\s+out\s+of\s+(?:the\s+|my\s+|a\s+)?(?:(?:front|rear|left|right)\s+)*(?:tires?|tread|sidewall)\b`,
    String.raw`\b(?:tires?|tread)\b[a-z ]{0,30}?\b(?:cords?|steel\s+belts?|wires?)\s+(?:(?:is|are)\s+)?(?:showing|exposed|visible|sticking\s+out|poking\s+out|poking\s+through|coming\s+through)\b`
  ].join('|'), 'gi')],
  ['airbagDeployed', new RegExp([
    String.raw`\bairbags?\s+(?:(?:have|has|had|just|all)\s+)*(?:deployed|went\s+off|blew|blown|popped(?:\s+out)?|exploded|came\s+out|fired|inflated)\b`,
    String.raw`\b(?:deployed|blown|popped)\s+airbags?\b`,
    String.raw`\bairbags?\s+deployment\b|\bairbag\s+(?:is|was)\s+(?:out|deployed|hanging\s+out)\b`
  ].join('|'), 'gi')],
  ['batteryHazard', new RegExp([
    String.raw`\bbattery(?:\s+(?:case|casing|terminals?|posts?|cover|box))?\s+(?:(?:is|are|was|were|keeps?|started|has|had)\s+)*(?:smok(?:ing|es|ed)|swell(?:ing|ed|s)?|swollen|bulg(?:ing|ed|es)|puff(?:ed|ing)\s+up|melt(?:ing|ed|s)?|hiss(?:ing|es)|boil(?:ing|s|ed)(?:\s+over)?|cracked\s+and\s+leaking|leaking\s+acid|on\s+fire|burning|very\s+hot\s+to\s+the\s+touch)\b`,
    String.raw`\b(?:smoking|swollen|swelling|bulging|melting|melted|burning|puffed\s+up)\s+(?:car\s+|12v\s+|hybrid\s+)?battery\b`,
    String.raw`\bsmoke\s+(?:(?:is|was|coming|pouring)\s+)*(?:from|out\s+of)\s+(?:the\s+)?battery\b`
  ].join('|'), 'gi')],
  ['rollaway', new RegExp([
    String.raw`\b(?:transmission|car|truck|vehicle|suv|van|jeep|it|shifter|gear)\s+(?:(?:is|was)\s+not|(?:will|would|does|did)\s+not|no\s+longer)\s+(?:hold(?:ing|s)?|stay(?:ing)?|stay\s+in)\s+(?:in\s+)?park\b`,
    String.raw`\b(?:slips?|slipped|slipping|pops?|popped|popping|jumps?|jumped|jumping|falls?|fell|comes?|came)\s+out\s+of\s+park\b`,
    String.raw`\b(?:in|while\s+in|even\s+in)\s+park\s+(?:and|but)\s+(?:it\s+|the\s+\w+\s+)?(?:still\s+)?(?:rolls?|rolled|rolling|moves?|moved|moving|creeps?|creeping|crept)\b`,
    String.raw`\bpark\s+(?:(?:is|was)\s+not|(?:will|does|did)\s+not)\s+(?:hold(?:ing)?|engag(?:e|ing))\b`,
    String.raw`\b(?:rolls?|rolled|rolling|creeps?|creeping|crept|moves?|moved|moving)\s+(?:(?:away|forward|backwards?|down\s+the\s+\w+)\s+)?(?:even\s+)?(?:while|when|though|if)\s+(?:(?:it|the\s+\w+|the\s+shifter)\s+(?:is|was)\s+)?(?:in|shifted\s+(?:in)?to|put\s+in)\s+park\b`
  ].join('|'), 'gi')],
  ['fuelLeak', new RegExp([
    String.raw`\b(?:fuel|gas|gasoline|diesel|petrol)\s+(?:(?:is|was|keeps?|started|starting)\s+)*(?:spray(?:ing|s|ed)?|gush(?:ing|es|ed)?|pour(?:ing|s|ed)?|squirt(?:ing|s|ed)?|spew(?:ing|s|ed)?|stream(?:ing|s|ed)?|spurt(?:ing|s|ed)?|running\s+out|dumping|flowing\s+out)\b(?!\s+(?:in(?:to)?|down\s+in(?:to)?)\s+(?:the\s+)?(?:tank|filler|can|jerry))`,
    String.raw`\b(?:spraying|gushing|spewing|squirting|spurting|pouring|dumping)\s+(?:out\s+)?(?:fuel|gas|gasoline|diesel|petrol)\b(?!\s+(?:in(?:to)?)\s+(?:the\s+)?(?:tank|filler|can))`
  ].join('|'), 'gi')],
  ['wheelLoss', /\b(?:wheel|tire)s?\s+(?:(?:is|are|was|were|feels?|felt|seems?|looks?)\s+)?(?:like\s+(?:it\s+is|they\s+are)\s+)?(?:about\s+to|going\s+to|gonna|ready\s+to)\s+(?:come|fall|fly)\s+off\b/gi]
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
  airbagDeployed: 'Reported airbag deployment: DO NOT DRIVE. A deployed airbag means a crash-level event and the restraint system will not protect occupants again until it is replaced. Check everyone for injuries and call emergency services if anyone is hurt. Arrange towing and professional collision and restraint-system inspection; do not road-test.',
  batteryHazard: 'Reported smoking, swelling or melting battery: DO NOT DRIVE. Stop safely, switch off the engine and move everyone away from the vehicle. Do not touch the battery. Call emergency services if there is smoke, fire or a strong smell. Arrange towing and professional inspection when safe; do not restart.',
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
    // PR C: same canonical form as detectCriticalSafety (idempotent).
    const clauses = normalizeObservation(value)
      .split(/[,;.!?\n]|\b(?:but|however|yet)\b/i);
    for (const clause of clauses) for (const [key, pattern] of ruleSet) {
      if (!/[a-z]/.test(clause)) break;
      for (const match of clause.matchAll(pattern)) {
        // The conjunction boundary is for local context, not the match:
        // "engine races and won't slow down" must remain intact.
        const before = clause.slice(0, match.index).split(/\band\b/i).pop();
        const after = clause.slice(match.index + match[0].length);
        const localAfter = after.split(/\band\b(?!\s+(?:(?:was|were|is|has been)\s+)?(?:fixed|repaired|resolved)\b)/i)[0];
        if (/\b(?:no|not|never|without|denies|denied|denying|ruled out|check(?:ed|ing)? for|test(?:ed|ing)? for|inspect(?:ed|ing)? for|what if|if|possible|suspected)\s+(?:(?:had|have|having|experienced|experience|a|an|the|any|evidence of|signs? of|reports? of|issues? with|problems? with|symptoms? of|my|front|rear|left|right)\s+)*$/i.test(before)) continue;
        // S-04: a negator counts only within three words before this span.
        if (negatedBefore(before) || deniedAfter(after)) continue;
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
