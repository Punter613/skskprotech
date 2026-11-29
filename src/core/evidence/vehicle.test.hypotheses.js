'use strict';
// Narrow intake-based test suggestions, never confirmed faults or fitment proof.
function vehicleTestHypotheses(vehicle = {}, observations = []) {
  const make = String(vehicle.make || '').trim().toLowerCase();
  const model = String(vehicle.model || '').trim().toLowerCase();
  const engine = String(vehicle.engine || '').trim().toLowerCase();
  const year = Number(vehicle.year);
  const symptoms = observations.join(' ').toLowerCase();
  if (make === 'toyota' && model === 'camry' && year === 2008 && /\b2\.4\s*l?\b|\b2az-fe\b/.test(engine) && /oil consumption|burn(?:s|ing)? oil|oil loss|quart.*(?:mile|mi\b)|uses? oil/.test(symptoms)) return [{
    cause: 'Possible piston oil-control ring sticking or wear; confirm engine identity and distinguish from external leakage, PCV and valve-seal oil loss.',
    tests: ['Check oil level and external leaks; document measured oil consumption over a controlled mileage interval using the manufacturer procedure.', 'Verify PCV operation and inspect spark plugs for oil deposits; evaluate cylinder condition and oil-control rings if other causes are excluded. Normal compression alone does not exclude oil-control ring problems.']
  }];
  if (make === 'kia' && model === 'sorento' && year === 2017 && /\b3\.3\s*l?\b/.test(engine) && /extended crank|long crank|hard start|cranks? (?:for|long)|takes.*start/.test(symptoms) && /overnight|cold|hours|sitting|first start/.test(symptoms)) return [{
    cause: 'Possible loss of residual fuel pressure during soak; distinguish from injector leakage, supply pressure and electrical or sensor faults.',
    tests: ['Compare cold-soak fuel pressure retention and commanded versus actual pressure during cranking using manufacturer specifications and approved scan-tool procedures; do not open pressurized fuel lines.', 'If pressure decays excessively, follow manufacturer isolation tests for supply check valve, regulator and injector leakage as applicable; compare cranking voltage, speed and temperature sensor plausibility.']
  }];
  return [];
}
module.exports = {vehicleTestHypotheses};
