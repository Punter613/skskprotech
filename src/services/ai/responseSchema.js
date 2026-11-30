'use strict';
// Fail closed outside the supported schema vocabulary.
const keywords = new Set(['type','enum','properties','required','additionalProperties','items','maxItems','minimum','maximum','description','title']);
function matchesSchema(value, schema) {
  if (!schema || typeof schema !== 'object' || Object.keys(schema).some(k => !keywords.has(k))) return false;
  if (schema.enum && !schema.enum.some(v => Object.is(v, value))) return false;
  switch (schema.type) {
    case 'object':
      if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
      if ((schema.required || []).some(k => !Object.hasOwn(value,k))) return false;
      return Object.keys(value).every(k => Object.hasOwn(schema.properties || {},k)
        ? matchesSchema(value[k],schema.properties[k]) : schema.additionalProperties === true);
    case 'array':
      return Array.isArray(value) && (schema.maxItems === undefined || value.length <= schema.maxItems) && value.every(v => matchesSchema(v,schema.items));
    case 'string': return typeof value === 'string';
    case 'boolean': return typeof value === 'boolean';
    case 'integer':
    case 'number':
      return typeof value === 'number' && Number.isFinite(value) && (schema.type !== 'integer' || Number.isInteger(value)) &&
        (schema.minimum === undefined || value >= schema.minimum) && (schema.maximum === undefined || value <= schema.maximum);
    case 'null': return value === null;
    default: return false;
  }
}
module.exports = { matchesSchema };
