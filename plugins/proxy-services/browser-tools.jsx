export async function invoke(name, input, signal, namespace = 'proxy-services') {
  const response = await fetch('/v1/actions/' + namespace + '.' + name, {
    method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ input }), signal,
  })
  const payload = await response.json().catch(() => null)
  if (!response.ok || !payload?.result) throw Object.assign(new Error(), { status: response.status, code: payload?.error })
  return payload.result
}

export function useProxyResource(React, name, { service, seconds = 30, enabled = true, namespace = 'proxy-services' } = {}) {
  const { useEffect, useRef, useState } = React
  const key = namespace + ':' + name + ':' + (service ?? '')
  const [snapshot, report] = useState()
  const refreshRef = useRef()
  useEffect(() => {
    if (!enabled) { report(undefined); return }
    const lifetime = new AbortController()
    let request
    let timer
    let queued
    let cached
    let signature
    function publish(value, problem) {
      const nextSignature = JSON.stringify([value, problem])
      if (nextSignature !== signature) {
        signature = nextSignature
        report({ key, value, problem })
      }
    }
    async function refresh() {
      if (lifetime.signal.aborted || document.hidden || navigator.onLine === false) return
      if (request) { queued = true; return }
      clearTimeout(timer)
      const current = new AbortController()
      request = current
      const signal = AbortSignal.any([lifetime.signal, current.signal])
      try {
        const result = await invoke(name, service ? { service } : {}, AbortSignal.any([signal, AbortSignal.timeout(7_000)]), namespace)
        if (signal.aborted) return
        if (result.state && result.state !== 'ready') {
          const problem = result.state === 'unreachable' ? 'unavailable' : result.state
          if (problem === 'unauthorized' || problem === 'secret_missing') cached = undefined
          publish(cached, problem)
        } else {
          cached = result
          publish(cached)
        }
      } catch (error) {
        if (signal.aborted) return
        const denied = [401, 403, 404].includes(error.status)
        if (denied) cached = undefined
        publish(cached, denied ? 'noAccess' : 'unavailable')
      } finally {
        if (request === current) {
          request = undefined
          if (seconds && !document.hidden && !lifetime.signal.aborted) timer = setTimeout(refresh, queued ? 0 : seconds * 1000)
          queued = false
        }
      }
    }
    function onVisibilityChange() {
      if (document.hidden || navigator.onLine === false) {
        clearTimeout(timer)
        request?.abort()
        request = undefined
        queued = false
        if (!document.hidden) publish(cached, 'unavailable')
      } else void refresh()
    }
    refreshRef.current = refresh
    document.addEventListener('visibilitychange', onVisibilityChange)
    window.addEventListener('focus', onVisibilityChange)
    window.addEventListener('online', onVisibilityChange)
    window.addEventListener('offline', onVisibilityChange)
    window.addEventListener('cordiss:proxy-services-refresh', onVisibilityChange)
    onVisibilityChange()
    return () => {
      lifetime.abort()
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.removeEventListener('focus', onVisibilityChange)
      window.removeEventListener('online', onVisibilityChange)
      window.removeEventListener('offline', onVisibilityChange)
      window.removeEventListener('cordiss:proxy-services-refresh', onVisibilityChange)
      if (refreshRef.current === refresh) refreshRef.current = undefined
    }
  }, [enabled, key, name, namespace, seconds, service])
  return { ...(enabled && snapshot?.key === key ? snapshot : { pending: enabled }), refresh: () => refreshRef.current?.() }
}

export function useProxyMutation(React, errorFor) {
  const { useEffect, useRef, useState } = React
  const request = useRef()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState()
  useEffect(() => () => request.current?.abort(), [])
  async function run(name, input, onDone) {
    if (request.current) return false
    const controller = new AbortController()
    request.current = controller
    setPending(true)
    setError(undefined)
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)])
      const result = typeof name === 'function' ? await name(signal) : await invoke(name, input, signal)
      if (controller.signal.aborted) return false
      onDone?.(result)
      return true
    } catch (error) {
      if (!controller.signal.aborted) setError(errorFor(error))
      return false
    } finally {
      if (request.current === controller) request.current = undefined
      if (!controller.signal.aborted) setPending(false)
    }
  }
  return { run, pending, error, clearError: () => setError(undefined) }
}

export function useFeedback(React) {
  const { useEffect, useState } = React
  const [notice, notify] = useState()
  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => notify(undefined), 4500)
    return () => clearTimeout(timer)
  }, [notice])
  return [notice, (text, kind = 'info') => notify({ text, kind })]
}

export function formatDate(value, locale, timeOnly = false) {
  const date = value == null ? null : new Date(value)
  if (!date || Number.isNaN(date.getTime())) return '—'
  return date.toLocaleString(locale, timeOnly ? { timeStyle: 'medium' } : { dateStyle: 'short', timeStyle: 'short' })
}

export function matches(query, ...fields) {
  const needle = query.trim().normalize('NFKC').toLocaleLowerCase()
  return !needle || fields.some(field => typeof field === 'string' && field.normalize('NFKC').toLocaleLowerCase().includes(needle))
}
