// The external-storage content endpoints accept downloads up to this size.
export const maxDownloadBytes = 2 * 1024 ** 3

// Providers normally return decimal strings. Compare as strings so even a
// length beyond Number.MAX_SAFE_INTEGER remains known without a BigInt parse.
export function exceedsMaxDownloadBytes(value) {
  if (typeof value === 'number') return Number.isInteger(value) && value > maxDownloadBytes
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return false
  const digits = value.replace(/^0+/, '')
  const limit = String(maxDownloadBytes)
  return digits.length > limit.length || digits.length === limit.length && digits > limit
}
