// One GalleryExplorer instance owns one initial combined request. No result is
// cached across visits, accounts, sessions, directories, or completed consumers.
export function createGalleryInitialRequest(load) {
  if (typeof load !== 'function') throw new TypeError('Invalid initial gallery loader')
  const used = new Set()
  let flight = null, controller = null, subscribers = 0, settled = false
  return function take(kind, signal) {
    if (!['directories', 'photos'].includes(kind) || !(signal instanceof AbortSignal)) throw new TypeError('Invalid gallery consumer')
    if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    if (used.has(kind) || (!flight && used.size > 0)) return null
    used.add(kind)
    if (!flight) {
      controller = new AbortController(); settled = false
      const requestController = controller
      const current = Promise.resolve().then(() => { requestController.signal.throwIfAborted(); return load(requestController.signal) })
      flight = current
      current.then(() => { if (flight === current) settled = true }, () => { if (flight === current) settled = true })
    }
    const current = flight, requestController = controller
    subscribers++
    return new Promise((resolve, reject) => {
      let done = false
      const finish = (error, value) => {
        if (done) return
        done = true; signal.removeEventListener('abort', onAbort); subscribers--
        if (subscribers === 0 && flight === current) {
          if (!settled) requestController.abort()
          flight = null; controller = null
        }
        if (error) reject(error); else resolve(kind === 'photos' ? value?.photos ?? null : value)
      }
      const onAbort = () => finish(signal.reason ?? new DOMException('Aborted', 'AbortError'))
      signal.addEventListener('abort', onAbort, { once: true })
      if (signal.aborted) return onAbort()
      current.then(value => finish(null, value), error => finish(error))
    })
  }
}
