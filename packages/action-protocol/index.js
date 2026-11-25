export const actionsPath = '/v1/actions'
export const discoverPermission = 'actions:discover'
export const maxActionRequestBytes = 64 * 1024
export const maxActionResponseBytes = 1024 * 1024

const actionSegment = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const draft = 'https://json-schema.org/draft/2020-12/schema'

export function isJsonObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function isActionSegment(value) {
  return typeof value === 'string' && value.length <= 31 && actionSegment.test(value)
}

export function isActionId(value) {
  if (typeof value !== 'string') return false
  const segments = value.split('.')
  return segments.length === 2 && segments.every(isActionSegment)
}

const schemaReferences = ['$ref', '$dynamicRef']
const schemaMaps = ['$defs', 'definitions', 'properties', 'patternProperties', 'dependentSchemas']
const schemaLists = ['allOf', 'anyOf', 'oneOf', 'prefixItems']
const schemaKeywords = [
  'additionalProperties', 'unevaluatedProperties', 'propertyNames',
  'items', 'unevaluatedItems', 'contains', 'not', 'if', 'then', 'else',
]

export function isActionSchema(value) {
  if (!isJsonObject(value) || value.type !== 'object') return false
  const pending = [value]
  const visited = new Set()
  while (pending.length) {
    const schema = pending.pop()
    if (typeof schema === 'boolean' || visited.has(schema)) continue
    if (!isJsonObject(schema)) return false
    visited.add(schema)
    if (Object.hasOwn(schema, '$schema') && schema.$schema !== draft) return false

    for (const key of schemaReferences) {
      if (Object.hasOwn(schema, key) &&
          (typeof schema[key] !== 'string' || !schema[key].startsWith('#'))) return false
    }
    for (const key of schemaMaps) {
      if (!Object.hasOwn(schema, key)) continue
      if (!isJsonObject(schema[key])) return false
      for (const child of Object.values(schema[key])) pending.push(child)
    }
    for (const key of schemaLists) {
      if (!Object.hasOwn(schema, key)) continue
      if (!Array.isArray(schema[key])) return false
      for (const child of schema[key]) pending.push(child)
    }
    for (const key of schemaKeywords) {
      if (Object.hasOwn(schema, key)) pending.push(schema[key])
    }
  }
  return true
}

function hasBoundedText(value, maxLength) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLength
}

export function isActionMetadata(value) {
  return isJsonObject(value) && isActionId(value.id) &&
    hasBoundedText(value.title, 120) && hasBoundedText(value.description, 1000) &&
    typeof value.readOnly === 'boolean' &&
    isActionSchema(value.inputSchema) && isActionSchema(value.outputSchema)
}

export function isBearerToken(value) {
  return typeof value === 'string' && value.length <= 4096 && /^[A-Za-z0-9._~+/-]+=*$/.test(value)
}

export { actionFailure, actionFailureMessage } from './errors.js'
