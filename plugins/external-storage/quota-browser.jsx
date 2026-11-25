import { CircleAlert, Clock3, LoaderCircle } from 'lucide-react'
import { onSourceChange, onSourceRefresh } from './source-change.js'

// Preserve provider integers through formatting, including values beyond 2^53.
export function quotaByteText(value, formatNumber, locale) {
  if (typeof value !== 'string' || !/^\d{1,128}$/.test(value)) return '—'
  const bytes = BigInt(value), units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB', 'EiB', 'ZiB', 'YiB']
  let divisor = 1n, unit = 0
  while (bytes >= divisor * 1024n && unit < units.length - 1) { divisor *= 1024n; unit++ }
  const tenths = (bytes * 10n + divisor / 2n) / divisor
  const whole = formatNumber(tenths / 10n), fraction = tenths % 10n
  const separator = new Intl.NumberFormat(locale).formatToParts(1.1).find(part => part.type === 'decimal')?.value ?? '.'
  return `${whole}${fraction ? separator + formatNumber(fraction) : ''} ${units[unit]}`
}

export function createRemoteCapacity({ React, ui, useSession, requestPlugin, useTranslation }) {
  const { useEffect, useId, useState } = React
  const { FieldHelp } = ui
  function CapacityView({ source, principalId }) {
    const { t, formatNumber, locale } = useTranslation()
    const valueId = useId()
    const [snapshot, setSnapshot] = useState({ phase: 'loading' })

    useEffect(() => {
      let closed = false, controller, timer, expiry, refresh = true
      const clear = () => { clearTimeout(timer); clearTimeout(expiry); controller?.abort(); controller = null }
      function schedule(delay) { clearTimeout(timer); timer = setTimeout(load, delay) }
      async function load() {
        if (closed || controller) return
        controller = new AbortController()
        const request = controller
        const startedWall = Date.now(), startedClock = performance.now()
        const force = refresh; refresh = false
        try {
          const value = await requestPlugin('external-storage', 'quota', { parameters: { source: source.id, ...(force && { refresh: '1' }) },
            signal: AbortSignal.any([request.signal, AbortSignal.timeout(5_000)]) })
          if (closed || request.signal.aborted) return
          if ((value.quota || value.account) && (!Number.isSafeInteger(value.validForMs) || value.validForMs <= 0 || value.validForMs > 604_800_000)) {
            setSnapshot({ phase: 'unavailable' }); schedule(30_000); return
          }
          const remaining = value.validForMs - Math.max(0, Date.now() - startedWall, performance.now() - startedClock)
          if ((value.quota || value.account) && remaining <= 0) {
            setSnapshot({ phase: 'unavailable' }); schedule(1_000); return
          }
          setSnapshot({ phase: 'ready', ...value })
          clearTimeout(expiry)
          if ((value.quota || value.account) && Number.isFinite(value.validForMs)) {
            expiry = setTimeout(() => { clear(); refresh = true; setSnapshot({ phase: 'unavailable' }); void load() }, remaining)
          }
          schedule(value.refreshing ? 1_000 : 30_000)
        } catch {
          if (closed || request.signal.aborted) return
          // No client-side fallback: a failed request cannot establish the current local session.
          refresh = true
          setSnapshot({ phase: 'unavailable' })
          schedule(30_000)
        } finally { if (controller === request) controller = null }
      }
      const recheck = () => { clear(); refresh = true; setSnapshot({ phase: 'loading' }); void load() }
      const offline = () => { clear(); setSnapshot({ phase: 'unavailable' }); schedule(1_000) }
      const visible = () => { if (!document.hidden) recheck() }
      const unsubscribe = onSourceChange(recheck)
      const unsubscribeRefresh = onSourceRefresh(source.id, recheck)
      window.addEventListener('online', recheck); window.addEventListener('offline', offline); window.addEventListener('focus', recheck)
      document.addEventListener('visibilitychange', visible)
      void load()
      return () => { closed = true; clear(); unsubscribe(); unsubscribeRefresh(); window.removeEventListener('online', recheck); window.removeEventListener('offline', offline); window.removeEventListener('focus', recheck); document.removeEventListener('visibilitychange', visible) }
    }, [principalId, source.id])

    const quota = snapshot.phase === 'ready' ? snapshot.quota : null
    const used = quota?.used && quotaByteText(quota.used, formatNumber, locale)
    const available = quota?.available && quotaByteText(quota.available, formatNumber, locale)
    const limit = quota?.limit && quotaByteText(quota.limit, formatNumber, locale)
    const value = quota?.kind === 'limited' ? t('spaceUsedTotal', { used, total: limit }) :
      quota?.kind === 'unlimited' ? t('spaceUsedTotal', { used, total: t('spaceUnlimited') }) :
        quota?.kind === 'reported' ? t('spaceUsedAvailable', { used: used ?? t('spaceValueUnknown'), available: available ?? t('spaceValueUnknown') }) : null
    let progress = null
    if (quota?.kind === 'limited') {
      const total = BigInt(quota.limit), usedBytes = BigInt(quota.used)
      if (total > 0n) progress = Number((usedBytes > total ? total : usedBytes) * 1_000_000_000n / total)
    }
    const failed = snapshot.phase === 'unavailable' || snapshot.phase === 'ready' && snapshot.stale
    const loading = !value && !quota && !failed
    const unknown = quota?.kind === 'unknown'
    const scope = source.type === 'google-drive' ? t('spaceGoogleScope') : source.type === 'webdav' ? t('spaceWebDavScope') : ''
    const status = [snapshot.cached && t('spaceCached'), failed && t('spaceUnavailable'), unknown && t('spaceUnknown')].filter(Boolean).join(' ')
    const description = [status, scope].filter(Boolean).join(' ')
    const StatusIcon = failed ? CircleAlert : snapshot.cached ? Clock3 : undefined
    return <section className="storage-capacity external-storage-capacity" aria-label={t('storageSpace')}>
      <div className="external-storage-capacity-meter" style={progress !== null ? { '--capacity-fill': `${progress / 10_000_000}%` } : undefined}>
        {progress !== null && <progress className="cordiss-ui-progress" aria-label={t('storageSpace')} aria-describedby={valueId} aria-valuetext={value} max="1000000000" value={progress} />}
        {value && <small id={valueId} aria-hidden={progress !== null || undefined}><span>{value}</span></small>}
        {loading && <LoaderCircle className="external-storage-capacity-loading" size={16} aria-hidden="true" />}
        {!value && !loading && <small aria-hidden="true">—</small>}
      </div>
      {description && <FieldHelp description={description} side="top" {...(StatusIcon && { icon: StatusIcon })} />}
      <span className="sr-only" role="status" aria-live="polite">{loading ? t('loading') : status}</span>
    </section>
  }
  return function RemoteCapacity({ source, principalId }) {
    const { principal, checked, unavailable } = useSession()
    const allowed = checked && !unavailable && principal?.kind === 'user' && principal.id === principalId &&
      ['storage:access', 'storage:read'].every(permission => Array.isArray(principal.permissions) &&
        (principal.permissions.includes(permission) || principal.permissions.includes(`${permission}:user:${principal.id}`)))
    if (!allowed) return null
    return <CapacityView key={JSON.stringify([principalId, source.id, principal.permissions])} source={source} principalId={principalId} />
  }
}
