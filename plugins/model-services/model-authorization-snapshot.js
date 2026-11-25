import { performance } from 'node:perf_hooks'

const fullValidationIntervalMs = 1000

// Cache is used solely inside synchronous authorization callbacks. The state
// owner must supply both methods; old hosts that supply neither remain valid.
export function createModelAuthorizationSnapshot({ pluginState, initialize, read, normalize, fail, onInvalidate = () => {},
  now = () => performance.now() }) {
  let cached
  let lastTime = -Infinity
  const invalidate = () => { cached = undefined; onInvalidate() }
  const unavailable = () => { invalidate(); fail(503, 'authorization_state_unavailable') }
  const validRevision = value => typeof value === 'string' && value.length > 0
  return function authorize(check) {
    initialize()
    const revision = pluginState?.revision, readWithRevision = pluginState?.readWithRevision
    if (revision === undefined && readWithRevision === undefined) {
      invalidate()
      check(read(), false)
      return
    }
    if (typeof revision !== 'function' || typeof readWithRevision !== 'function') unavailable()
    const currentRevision = () => {
      let value
      try { value = revision.call(pluginState) } catch { unavailable() }
      if (!validRevision(value)) unavailable()
      return value
    }
    const currentTime = () => {
      let value
      try { value = now() } catch { unavailable() }
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value < lastTime) unavailable()
      lastTime = value
      return value
    }
    // A concurrent update can happen in another process between any calls.
    // Retry only once; an unstable state is denied rather than returned stale.
    for (let attempt = 0; attempt < 2; attempt++) {
      const before = currentRevision()
      const checkedAt = currentTime()
      const sameRevision = cached?.revision === before
      let root, verifiedAt
      if (sameRevision && checkedAt - cached.verifiedAt < fullValidationIntervalMs) {
        root = cached.state
        verifiedAt = cached.verifiedAt
      } else {
        if (!sameRevision) invalidate()
        let snapshot
        try { snapshot = readWithRevision.call(pluginState) } catch { unavailable() }
        if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot) || !validRevision(snapshot.revision)) unavailable()
        if (snapshot.revision !== before) { invalidate(); continue }
        let fresh
        try { fresh = normalize(structuredClone(snapshot.state)) } catch { unavailable() }
        // The same revision represents the same ciphertext. Retain the
        // private snapshot and its compiled policies after validating the row.
        root = sameRevision ? cached.state : fresh
        verifiedAt = checkedAt
      }
      // This callback MUST only read model policy; it must never be passed to an
      // update transaction or allowed to return the cached object to callers.
      let decisionError
      try { check(root, true) } catch (error) { decisionError = error }
      if (currentRevision() !== before) {
        invalidate()
        // Infrastructure failures must fail closed even if the model state
        // also changed during this attempt.
        if (decisionError?.status >= 500 || decisionError && !decisionError.status) throw decisionError
        continue
      }
      if (decisionError) { invalidate(); throw decisionError }
      // A synchronous identity/ACL call can itself take longer than the
      // validation interval. Never return an already-expired decision.
      if (currentTime() - verifiedAt >= fullValidationIntervalMs) { invalidate(); continue }
      cached = { state: root, revision: before, verifiedAt }
      return
    }
    unavailable()
  }
}
