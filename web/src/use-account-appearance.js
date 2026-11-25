import { useCallback, useEffect, useRef, useState } from 'react'
import { requestSystem } from './platform-client.js'
import { defaultAppearance, normalizeAppearance } from './theme-preference.js'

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
      if (result?.subjectId !== subjectId) { setFailed('load'); return }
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

  const update = useCallback(patch => {
    if (!active.current) return
    if (!ready) { setFailed('load'); return }
    const revision = ++version.current
    setFailed(null)
    setAppearance(previous => ({ ...previous, ...patch }))
    queue.current = queue.current.catch(() => {}).then(async () => {
      if (!active.current) return
      const result = await requestSystem('preferences', {
        method: 'POST', input: { subjectId, patch }, signal: requests.current?.signal,
      })
      if (!active.current || result?.subjectId !== subjectId) return
      committed.current = normalizeAppearance(result.preferences)
      if (revision === version.current) setAppearance(committed.current)
    }).catch(() => {
      if (!active.current || requests.current?.signal.aborted) return
      if (revision === version.current) setAppearance(committed.current)
      setFailed('save')
    })
  }, [ready, subjectId])

  const retry = useCallback(() => setAttempt(value => value + 1), [])
  return { appearance, ready, failed, update, retry }
}
