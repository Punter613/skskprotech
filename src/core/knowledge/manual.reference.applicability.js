// Ask Brain only: source URL identity is independent of the provider's echoed
// vehicle, derived score, cache key and alternate URLs. Unknown/ambiguous
// configurations are omitted rather than presented as an applicable reference.
const HOSTS = new Set(['lemon-manuals.la', 'lemon-manuals.org.ua', 'lemon-manuals.gy', 'charm.li']);
const DRIVE = /\b(?:4wd|4x4|awd|fwd|rwd|2wd|(?:four|4)[ -]wheel drive|all[ -]wheel drive|front[ -]wheel drive|rear[ -]wheel drive|(?:two|2)[ -]wheel drive)\b/gi;
const LAYOUT = /\b([vlihw])\s*(3|4|5|6|8|10|12)\b/gi;
const LITERS = /\b(\d{1,2}(?:\.\d+)?)\s*(?:l|liters?|litres?)\b/gi;
const CYLINDERS = /\b(3|4|5|6|8|10|12)\s*[- ]?cyl(?:inder)?s?\b/gi;
const canonical = value => String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
// NHTSA commonly supplies composite labels such as 4WD/4-Wheel Drive/4x4.
// The aliases may repeat but must not describe conflicting drive systems.
function driveCode(value) {
  const token = canonical(value);
  if (['4wd', '4x4', 'fourwheeldrive', '4wheeldrive'].includes(token)) return '4wd';
  if (['2wd', 'twowheeldrive', '2wheeldrive'].includes(token)) return '2wd';
  if (['awd', 'allwheeldrive'].includes(token)) return 'awd';
  if (['fwd', 'frontwheeldrive'].includes(token)) return 'fwd';
  if (['rwd', 'rearwheeldrive'].includes(token)) return 'rwd';
  return null;
}

function declaredLayout(vehicle) {
  const value = canonical(vehicle.engineConfiguration);
  if (!value) return '';
  const cylinder = Number(vehicle.engineCylinders);
  if (![3, 4, 5, 6, 8, 10, 12].includes(cylinder)) return null;
  const type = { v: 'v', vshaped: 'v', inline: 'i', straight: 'i', horizontallyopposed: 'h', flat: 'h', wshaped: 'w' }[value];
  return type ? type + cylinder : null;
}

function manualPageIdentity(value) {
  if (typeof value !== 'string' || value.length > 4096) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || !HOSTS.has(url.hostname) || url.username || url.password || url.port || url.search || url.hash) return null;
    const parts = url.pathname.split('/').filter(Boolean).map(part => decodeURIComponent(part));
    if (parts.some(part => /[\\/%\u0000-\u001f\u007f]/.test(part)) ||
      parts.length < 5 || !/^\d{4}$/.test(parts[1]) || !/^repair and diagnosis$/i.test(parts[3])) return null;
    return { url: url.href, source: url.hostname === 'charm.li' ? 'CHARM' : 'LEMON_MANUALS',
      make: parts[0], year: Number(parts[1]), variant: parts[2], section: parts.slice(4) };
  } catch (_) { return null; }
}

function configuration(value) {
  const text = String(value || '');
  const drives = [...new Set([...text.matchAll(DRIVE)].map(match => driveCode(match[0])))];
  const layouts = [...new Set([...text.matchAll(LAYOUT)].map(match => (match[1].toLowerCase() === 'l' ? 'i' : match[1].toLowerCase()) + match[2]))];
  const cylinders = [...new Set([...text.matchAll(CYLINDERS)].map(match => Number(match[1])).concat(layouts.map(layout => Number(layout.slice(1)))))];
  const liters = [...new Set([...text.matchAll(LITERS)].map(match => Number(match[1])))];
  const residual = text.replace(DRIVE, '').replace(LAYOUT, '').replace(CYLINDERS, '').replace(LITERS, '').replace(/[\s,;()/-]+/g, '').toLowerCase();
  if ([drives, layouts, cylinders, liters].some(values => values.length > 1) || residual) return null;
  return { drive: drives[0] || null, layout: layouts[0] || null, cylinders: cylinders[0] || null, liters: liters[0] || null };
}

function manualVehicleApplicability(page, vehicle = {}) {
  if (!page || !vehicle.make || !vehicle.model || page.year !== Number(vehicle.year) ||
      canonical(page.make) !== canonical(vehicle.make)) return null;
  // Split only at a recognizable variant boundary; never infer model identity
  // from a substring (F1500 is not F150, Sorento Sport is not Sorento).
  const variantStart = page.variant.search(/\s+(?=(?:4wd|4x4|awd|fwd|rwd|2wd|(?:four|4)[ -]wheel drive|all[ -]wheel drive|front[ -]wheel drive|rear[ -]wheel drive|(?:two|2)[ -]wheel drive|[vlihw]\s*(?:3|4|5|6|8|10|12)\b|\d{1,2}(?:\.\d+)?\s*l\b|(?:3|4|5|6|8|10|12)\s*[- ]?cyl\b))/i);
  const model = variantStart === -1 ? page.variant : page.variant.slice(0, variantStart);
  if (canonical(model) !== canonical(vehicle.model)) return null;
  const source = configuration(variantStart === -1 ? '' : page.variant.slice(variantStart));
  const layout = declaredLayout(vehicle);
  if (layout === null) return null;
  const requested = configuration([vehicle.engine, layout, vehicle.engineCylinders ? String(vehicle.engineCylinders) + ' cyl' : '', vehicle.drivetrain, vehicle.driveType, vehicle.drive].filter(Boolean).join(' '));
  if (!source || !requested) return null;
  // Do not assume an unknown source/request value or a broad 2WD label proves
  // a more specific configuration. Only the explicitly declared fields match.
  if (Object.keys(source).some(key => source[key] !== requested[key])) return null;
  const configured = Object.values(source).some(value => value !== null);
  return {
    scope: configured ? 'MATCHED_DECLARED_CONFIGURATION' : 'MODEL_YEAR_ONLY',
    explanation: configured
      ? 'Source path matches vehicle year, make, model and declared configuration. Unspecified options still require mechanic verification.'
      : 'Source path matches vehicle year, make and model only; engine and drivetrain applicability is not established.',
    requiresVerification: true
  };
}

module.exports = { manualPageIdentity, manualVehicleApplicability };
