export function defaultSubscriptionMode(hostname) {
  return ['localhost', '127.0.0.1', '[::1]'].includes(hostname) ? 'automatic' : 'manual'
}

// Defer cancellation by one task so React Strict Mode's simulated effect
// cleanup/restart does not cancel the live flow. A real unmount is one-shot.
export function useSubscriptionCancellation(React, sourceId, session, status, request) {
  const { useEffect, useRef } = React
  const snapshots = useRef(new Map()), pending = useRef(new Map()), sent = useRef(new Set())
  snapshots.current.set(sourceId, { session, status })
  useEffect(() => {
    for (const [key, value] of pending.current) if (value.sourceId === sourceId) {
      clearTimeout(value.timer); pending.current.delete(key)
    }
    return () => {
      const snapshot = snapshots.current.get(sourceId), id = snapshot?.session?.id
      if (!id || snapshot.status === 'ok') return
      const key = `${sourceId}\0${id}`
      if (pending.current.has(key) || sent.current.has(key)) return
      const timer = setTimeout(() => {
        pending.current.delete(key)
        const current = snapshots.current.get(sourceId)
        if (current?.session?.id === id && current.status === 'ok' || sent.current.has(key)) return
        sent.current.add(key)
        Promise.resolve().then(() => request(`gateway/subscriptions/${sourceId}/session/${id}`, { method: 'DELETE' })).catch(() => {})
      }, 0)
      pending.current.set(key, { sourceId, timer })
    }
  }, [sourceId])
}
