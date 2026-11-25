export const ACTION_ID = 'private-vault.objects'
export const ACTION_PERMISSION = 'private-vault:use'
export const ROOT_ID = 'root'
export const MAX_OBJECT_BYTES = 2 * 1024 * 1024
export const MAX_REMOVE_IDS = 4096

export function isObjectId(id) {
  return typeof id === 'string' && id.length === 64 && /^[0-9a-f]+$/.test(id)
}

export function encodeBytes(bytes) {
  const slices = []
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    slices.push(String.fromCharCode(...bytes.subarray(offset, offset + 8192)))
  }
  return btoa(slices.join('')).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

export function decodeBytes(value, maxBytes = MAX_OBJECT_BYTES) {
  if (typeof value !== 'string' || value.length > Math.ceil(maxBytes * 4 / 3) ||
      !/^[A-Za-z0-9_-]*$/.test(value)) {
    throw new TypeError('Invalid encoded object')
  }
  const bytes = Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), char => char.charCodeAt(0))
  if (bytes.length > maxBytes || encodeBytes(bytes) !== value) throw new TypeError('Invalid encoded object')
  return bytes
}
