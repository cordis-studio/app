import { Readable } from 'node:stream'

const methods = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'])
const segment = /^(?:[a-zA-Z0-9][a-zA-Z0-9._~-]*|:[a-zA-Z][a-zA-Z0-9_]*)$/

// Only registered route templates may be recorded, never a concrete URL,
// query string, caller-supplied parameter, credential or request payload.
export function modelAuditOperation(method, template) {
  if (!methods.has(method) || typeof template !== 'string' || template.length > 192 ||
      !template.split('/').every(part => segment.test(part))) return null
  return 'model.serve'
}

// When the host supplies auditCredential, it owns the real response finish/close
// events. Older hosts get a best-effort fallback, which cannot observe the final
// socket flush and intentionally does not change authentication or accounting.
export function createAuditedModelRoute({ register, identify, getCredentials, responseDetails }) {
  return (path, options, handler) => {
    const operation = options?.public && options?.bearer ? modelAuditOperation(options.method ?? 'GET', path) : null
    if (!operation) return register(path, options, handler)
    return register(path, options, (request, context = {}) => {
      let credentialId
      try { credentialId = identify(request.bearerToken) } catch { /* Audit recognition is best effort. */ }
      let finish
      if (credentialId) {
        if (typeof context.auditCredential === 'function') {
          try { context.auditCredential('model-api', credentialId, operation) } catch { /* Host audit is best effort. */ }
        } else finish = beginModelCredentialAudit({ getCredentials, credentialId, operation })
      }
      function observe(result) {
        if (!finish) return result
        const details = result && typeof result === 'object' ? responseDetails.get(result) : undefined
        const status = details?.status ?? 200, stream = details?.body
        if (!(stream instanceof Readable)) { finish(context.signal?.aborted ? null : status); return result }
        let ended = false
        const done = value => { context.signal?.removeEventListener('abort', aborted); finish(value) }
        const aborted = () => done(null)
        stream.once('end', () => { ended = true; done(context.signal?.aborted ? null : status) })
        stream.once('error', () => done(null))
        stream.once('close', () => { if (!ended) done(null) })
        context.signal?.addEventListener('abort', aborted, { once: true })
        if (context.signal?.aborted) done(null)
        return result
      }
      try {
        const result = handler(request, context)
        return result && typeof result.then === 'function' ? result.then(observe, error => { finish?.(500); throw error }) : observe(result)
      } catch (error) { finish?.(500); throw error }
    })
  }
}

// The caller must invoke the returned callback from the host's actual HTTP
// response finish(status) or close(null), not from the upstream stream's end.
// Audit is best effort and cannot change model execution or the quota ledger.
export function beginModelCredentialAudit({ getCredentials, credentialId, operation, clock = () => performance.now() }) {
  if (typeof credentialId !== 'string' || !credentialId || credentialId.length > 256 ||
      typeof operation !== 'string' || !operation || operation.length > 256) return null
  let started
  try { started = clock() } catch { return null }
  if (!Number.isFinite(started)) return null
  let finished = false
  return status => {
    if (finished) return
    finished = true
    let elapsed
    try { elapsed = clock() - started } catch { return }
    if (!Number.isFinite(elapsed)) return
    const durationMs = Math.min(2_147_483_647, Math.max(0, Math.round(elapsed)))
    const finalStatus = Number.isInteger(status) && status >= 100 && status <= 599 ? status : null
    try {
      const result = getCredentials()?.recordUsage?.('model-api', credentialId, { operation, status: finalStatus, durationMs })
      if (result && typeof result.then === 'function') result.catch(() => {})
    } catch { /* Auditing must never affect the request. */ }
  }
}
