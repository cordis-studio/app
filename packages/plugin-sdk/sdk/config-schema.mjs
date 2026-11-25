const scalarTypes = ['string', 'number', 'integer', 'boolean']
const formKeys = ['type', 'title', 'description', 'properties', 'required', 'additionalProperties', '$schema']
const scalarKeys = ['type', 'title', 'description', 'default', 'enum']
const textLimits = ['minLength', 'maxLength']
const numberLimits = ['minimum', 'maximum']
const arrayKeys = ['type', 'title', 'description', 'default', 'items', 'uniqueItems', 'minItems', 'maxItems']
const draft = 'https://json-schema.org/draft/2020-12/schema'

function fail() {
  throw new TypeError('Unsupported plugin configuration schema')
}

function plain(value) {
  return value !== null && typeof value === 'object' && [null, Object.prototype].includes(Object.getPrototypeOf(value))
}

function onlyKeys(value, keys) {
  if (!plain(value) || Reflect.ownKeys(value).some(key => !keys.includes(key))) fail()
}

function annotations(field) {
  for (const key of ['title', 'description']) {
    if (Object.hasOwn(field, key) && (typeof field[key] !== 'string' || field[key].length > 1024)) fail()
  }
}

function scalar(value, type) {
  if (type === 'string') return typeof value === 'string' && value.length <= 4096
  if (type === 'integer') return Number.isSafeInteger(value)
  if (type === 'number') return Number.isFinite(value)
  return typeof value === 'boolean'
}

function enums(field) {
  if (!Array.isArray(field.enum) || field.enum.length < 1 || field.enum.length > 64 ||
      !field.enum.every(value => scalar(value, field.type))) fail()
}

function lengthLimits(field, keys) {
  for (const key of keys) {
    if (Object.hasOwn(field, key) && (!Number.isSafeInteger(field[key]) || field[key] < 0 || field[key] > 4096)) fail()
  }
}

function editableField(field) {
  if (field?.type === 'array') {
    onlyKeys(field, arrayKeys)
    annotations(field)
    onlyKeys(field.items, ['type', 'enum'])
    if (!scalarTypes.includes(field.items.type)) fail()
    enums(field.items)
    lengthLimits(field, ['minItems', 'maxItems'])
    if (Object.hasOwn(field, 'uniqueItems') && typeof field.uniqueItems !== 'boolean') fail()
    if (Object.hasOwn(field, 'default') && (!Array.isArray(field.default) || field.default.length > 64 ||
        !field.default.every(value => field.items.enum.includes(value)))) fail()
    return
  }

  if (!scalarTypes.includes(field?.type)) fail()
  const limits = field.type === 'string' ? textLimits : ['integer', 'number'].includes(field.type) ? numberLimits : []
  onlyKeys(field, [...scalarKeys, ...limits])
  annotations(field)
  if (Object.hasOwn(field, 'enum')) enums(field)
  if (Object.hasOwn(field, 'default') && !scalar(field.default, field.type)) fail()
  if (field.type === 'string') lengthLimits(field, textLimits)
  else if (limits.some(key => Object.hasOwn(field, key) && !Number.isFinite(field[key]))) fail()
}

function freeze(value) {
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) freeze(item)
    Object.freeze(value)
  }
  return value
}

// These are the JSON Schema controls that the shared form can render.
export function normalizeConfigSchema(input) {
  onlyKeys(input, formKeys)
  annotations(input)
  if (input.type !== 'object' || input.additionalProperties !== false || !plain(input.properties) ||
      (Object.hasOwn(input, '$schema') && input.$schema !== draft)) fail()
  const names = Reflect.ownKeys(input.properties)
  if (!names.length || names.length > 64 || names.some(name => typeof name !== 'string' ||
      !/^[A-Za-z][A-Za-z0-9_-]{0,79}$/.test(name) || Object.hasOwn(Object.prototype, name))) fail()
  if (Object.hasOwn(input, 'required') && (!Array.isArray(input.required) ||
      new Set(input.required).size !== input.required.length || !input.required.every(name => names.includes(name)))) fail()
  for (const name of names) editableField(input.properties[name])
  const json = JSON.stringify(input)
  if (json.length > 32_768) fail()
  return freeze(JSON.parse(json))
}
