import { useCallback, useEffect, useRef, useState } from 'react'
import { requestSystem } from './platform-client.js'
import { defaultAppearance, normalizeAppearance } from './theme-preference.js'

function validPreferences(result, subjectId) {
  return result?.subjectId === subjectId && result.preferences && typeof result.preferences === 'object' && !Array.isArray(result.preferences)
}

export function useAccountAppearance(subjectId) {
  const [appearance, setAppearance] = useState(defaultAppearance)
  const [ready, setReady] = useState(false)
  const [failed, setFailed] = useState(null)
  const [attempt, setAttempt] = useState(0)
  const committed = useRef(defaultAppearance())
  const queue = useRef(Promise.resolve())
  const version = useRef(0)
  const active = useRef(false)
  const requests = useRef(null)

  useEffect(() => {
    const controller = new AbortController()
    requests.current = controller
    active.current = true
    setReady(false)
    setFailed(null)
    requestSystem('preferences', { signal: controller.signal }).then(result => {
      if (!active.current) return
      if (!validPreferences(result, subjectId)) { setFailed('load'); return }
      const next = normalizeAppearance(result.preferences)
      committed.current = next
      setAppearance(next)
      setReady(true)
      setFailed(null)
    }).catch(() => {
      if (active.current && !controller.signal.aborted) setFailed('load')
    })
    return () => { active.current = false; controller.abort() }
  }, [subjectId, attempt])

  const recover = useCallback(async (controller, revision, failure) => {
    if (!active.current || !controller || controller.signal.aborted) return
    setFailed(failure)
    let restored = committed.current
    try {
      const result = await requestSystem('preferences', { signal: controller.signal })
      if (!active.current || controller.signal.aborted) return
      if (validPreferences(result, subjectId)) {
        restored = normalizeAppearance(result.preferences)
        committed.current = restored
      }
    } catch { /* Keep the last confirmed state if revalidation also fails. */ }
    if (active.current && !controller.signal.aborted && revision === version.current) setAppearance(restored)
  }, [subjectId])

  const update = useCallback(patch => {
    if (!active.current) return
    if (!ready) { setFailed('load'); return }
    const revision = ++version.current, controller = requests.current
    setFailed(null)
    setAppearance(previous => ({ ...previous, ...patch }))
    queue.current = queue.current.catch(() => {}).then(async () => {
      if (!active.current || !controller || controller.signal.aborted) return
      const result = await requestSystem('preferences', {
        method: 'POST', input: { subjectId, patch }, signal: controller.signal,
      })
      if (!active.current || controller.signal.aborted) return
      if (!validPreferences(result, subjectId)) throw new Error('unavailable')
      committed.current = normalizeAppearance(result.preferences)
      if (revision === version.current) setAppearance(committed.current)
    }).catch(() => recover(controller, revision,
      Object.hasOwn(patch, 'fileQuickOrder') || Object.hasOwn(patch, 'fileLocationOrder') ? 'file-order-save' : 'save'))
  }, [ready, subjectId, recover])

  const movePinned = useCallback(({ next, ids, source, target, after }) => {
    if (!active.current) return
    if (!ready) { setFailed('load'); return }
    const revision = ++version.current, controller = requests.current
    setFailed(null)
    setAppearance(previous => ({ ...previous, filePinnedOrder: next }))
    queue.current = queue.current.catch(() => {}).then(async () => {
      if (!active.current || controller?.signal.aborted) return
      // Register membership in bounded batches. Registering is append-only, so
      // interruption before the move preserves the visible ordering.
      const registered = new Set(committed.current.filePinnedOrder)
      const missing = ids.filter(id => !registered.has(id))
      for (let start = 0; start < missing.length; start += 200) {
        const result = await requestSystem('preferences', { method: 'POST', signal: controller.signal,
          input: { subjectId, patch: { filePinnedRegister: missing.slice(start, start + 200) } } })
        if (!active.current || controller.signal.aborted || !validPreferences(result, subjectId)) throw new Error('unavailable')
      }
      const result = await requestSystem('preferences', { method: 'POST', signal: controller.signal,
        input: { subjectId, patch: { filePinnedMove: { source, target, after } } } })
      if (!active.current || controller.signal.aborted || !validPreferences(result, subjectId)) throw new Error('unavailable')
      committed.current = normalizeAppearance(result.preferences)
      if (revision === version.current) setAppearance(committed.current)
    }).catch(() => recover(controller, revision, 'file-order-save'))
  }, [ready, subjectId, recover])

  const retry = useCallback(() => setAttempt(value => value + 1), [])
  return { appearance, ready, failed, update, movePinned, retry }
}
