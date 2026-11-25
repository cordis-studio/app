const userIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const pngPrefix = 'data:image/png;base64,'
const maxAvatarLength = pngPrefix.length + Math.ceil((256 * 1024) / 3) * 4

export function isValidAccountAvatar(value) {
  if (typeof value !== 'string' || value.length > maxAvatarLength || !value.startsWith(pngPrefix)) return false
  const content = value.slice(pngPrefix.length)
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(content)) return false
  try {
    const bytes = atob(content)
    if (bytes.length < 45 || bytes.length > 256 * 1024 || btoa(bytes) !== content) return false
    const signature = [137, 80, 78, 71, 13, 10, 26, 10]
    const end = [0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130]
    if (!signature.every((byte, index) => bytes.charCodeAt(index) === byte) ||
        bytes.charCodeAt(8) !== 0 || bytes.charCodeAt(9) !== 0 || bytes.charCodeAt(10) !== 0 || bytes.charCodeAt(11) !== 13 ||
        bytes.slice(12, 16) !== 'IHDR' ||
        !end.every((byte, index) => bytes.charCodeAt(bytes.length - end.length + index) === byte)) return false
    const integer = offset => bytes.charCodeAt(offset) * 0x1000000 + bytes.charCodeAt(offset + 1) * 0x10000 +
      bytes.charCodeAt(offset + 2) * 0x100 + bytes.charCodeAt(offset + 3)
    const width = integer(16), height = integer(20)
    return width >= 1 && width <= 256 && height >= 1 && height <= 256
  } catch { return false }
}

// The queue holds only visible-card requests, never avatar data. Callers own
// the returned value and abort queued/in-flight requests when a card closes.
export function createAccountAvatarLoader({ fetcher = fetch, concurrency = 4 } = {}) {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new TypeError('Invalid avatar concurrency')
  let active = 0
  const waiting = []
  function drain() {
    while (active < concurrency && waiting.length) {
      const job = waiting.shift()
      job.signal.removeEventListener('abort', job.abort)
      if (job.signal.aborted) { job.resolve(null); continue }
      active++
      Promise.resolve().then(async () => {
        if (job.signal.aborted) return null
        const response = await fetcher('/v1/plugins/identity/profiles/' + encodeURIComponent(job.id), {
          credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal: job.signal,
        })
        if (job.signal.aborted || !response.ok) return null
        const payload = await response.json()
        return !job.signal.aborted && isValidAccountAvatar(payload?.avatar) ? payload.avatar : null
      }).catch(() => null).then(job.resolve).finally(() => { active--; drain() })
    }
  }
  return (id, signal) => {
    if (typeof id !== 'string' || !userIdPattern.test(id) || !signal || signal.aborted) return Promise.resolve(null)
    return new Promise(resolve => {
      const job = { id, signal, resolve }
      job.abort = () => {
        const index = waiting.indexOf(job)
        if (index >= 0) { waiting.splice(index, 1); signal.removeEventListener('abort', job.abort); resolve(null) }
      }
      signal.addEventListener('abort', job.abort, { once: true })
      waiting.push(job)
      if (signal.aborted) job.abort()
      drain()
    })
  }
}
