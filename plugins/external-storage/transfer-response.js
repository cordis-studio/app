// Content-Length is optional for a streaming response. Preserve the exact
// decimal header for HTTP, but only expose a numeric size when it is safe.
export function transferLength(value) {
  if (value === null) return { length: undefined, size: undefined }
  if (typeof value !== 'string' || !/^\d+$/.test(value)) throw new Error('invalid_content_length')
  const size = Number(value)
  return { length: value, size: Number.isSafeInteger(size) ? size : undefined }
}
