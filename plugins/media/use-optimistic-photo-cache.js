import { createOptimisticPhotoCache } from './photo-optimistic-store.js'

function decodeKey(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value)) return null
  try {
    const bytes = Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/') + '='), char => char.charCodeAt(0))
    const canonical = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    if (bytes.length === 32 && canonical === value) return bytes
    bytes.fill(0)
  } catch {}
  return null
}

function sessionIdentity(principal) {
  return JSON.stringify([principal?.id, principal?.credential?.kind, principal?.permissions, principal?.groupIds])
}

// All source and key decisions are made by the locally authenticated Host.
// Absent action/session support simply leaves the current gallery unchanged.
export function createPhotoCacheActionBridge(invokeAction, session) {
  if (typeof invokeAction !== 'function' || typeof session?.subscribe !== 'function' || typeof session?.getSnapshot !== 'function') return null
  return {
    version: 1,
    subscribe({ principalId, identity }, onChange) {
      function check() {
        const value = session.getSnapshot(), principal = value?.principal
        if (!value?.checked || principal?.id !== principalId || principal?.credential?.kind !== 'session' ||
            sessionIdentity(principal) !== identity) onChange({ code: 'session_invalid', principalId })
      }
      const unsubscribe = session.subscribe(check)
      check()
      return unsubscribe
    },
    async open({ principalId, sourceId, signal }) {
      const result = await invokeAction('media.photo-cache-context', sourceId ? { source: sourceId } : {}, { signal })
      if (!result?.thumbnailCache || typeof result.sourceId !== 'string' || typeof result.label !== 'string' ||
          !Array.isArray(result.invalidated) || result.invalidated.length > 256 || result.invalidated.some(item =>
            !item || typeof item.cacheId !== 'string' || !item.cacheId || item.cacheId.length > 256 ||
            typeof item.cacheVersion !== 'string' || !item.cacheVersion || item.cacheVersion.length > 256)) return null
      const hostSecret = decodeKey(result.thumbnailCache.key)
      result.thumbnailCache.key = undefined
      return { principalId, sourceId: result.sourceId, sourceLabel: result.label,
        namespace: result.thumbnailCache.namespace, invalidated: result.invalidated, hostSecret }
    },
    async check({ sourceId, entry, signal }) {
      if (typeof entry.cacheRef !== 'string' || !entry.cacheRef) return { code: 'cache_ref_invalid' }
      let value
      try { value = await invokeAction('media.photo-cache-check', { source: sourceId, cacheRef: entry.cacheRef }, { signal }) }
      catch (error) {
        if (error?.status === 401) return { code: 'session_invalid' }
        if (['source_access_revoked', 'source_removed', 'source_changed'].includes(error?.code)) return { code: error.code }
        if (error?.status === 404 || error?.code === 'external_source_not_found') return { code: 'source_removed' }
        if (error?.status === 403) return { code: 'source_access_revoked' }
        return { code: 'upstream_unavailable' }
      }
      if (value?.state !== 'available') return { code: value?.state ?? 'upstream_unavailable' }
      return { code: 'valid', entry: { ...entry, id: value.id, kind: 'file', mediaType: 'image',
        previewUrl: value.previewUrl, thumbnailUrl: value.thumbnailUrl ?? null, cacheId: value.cacheId, cacheVersion: value.cacheVersion,
        ...(typeof value.cacheRef === 'string' && { cacheRef: value.cacheRef }) } }
    },
  }
}

// Default-disabled until the Host supplies both an authenticated local
// bootstrap and a synchronous session/source invalidation subscription.
export function createUseOptimisticPhotoCache(React, bridge) {
  const { useEffect, useRef, useState } = React
  return function useOptimisticPhotoCache(principal, identity, enabled, sourceHint) {
    const [value, setValue] = useState(null)
    const [blockedSession, setBlockedSession] = useState(false)
    const [blockedSource, setBlockedSource] = useState(null)
    const [recoveryGeneration, setRecoveryGeneration] = useState(0)
    const current = useRef(null)
    const sessionBlock = useRef(false)
    const previousIdentity = useRef(identity)
    const pendingInvalidation = useRef(Promise.resolve())
    const latest = useRef(null); latest.current = { identity, sourceHint, blockedSource }
    function clearStore(store, code) {
      if (!store) return
      // Invalidation must begin before React can dispose the old store; queue
      // only the completion, not the security-sensitive invalidation itself.
      let clearing
      try { clearing = code === 'session_invalid' ? store.invalidate() : store.invalidateSource() }
      catch { clearing = Promise.resolve() }
      pendingInvalidation.current = Promise.allSettled([pendingInvalidation.current, clearing])
    }
    useEffect(() => {
      const controller = new AbortController()
      let store, sourceId, unsubscribe
      const active = () => !controller.signal.aborted
      if (previousIdentity.current !== identity) { previousIdentity.current = identity; sessionBlock.current = false }
      setValue(null); setBlockedSession(sessionBlock.current); setBlockedSource(null)
      let secure = false
      try { secure = globalThis.isSecureContext === true && Boolean(globalThis.crypto?.subtle) } catch {}
      if (sessionBlock.current || !enabled || !secure ||
          bridge?.version !== 1 || typeof bridge.open !== 'function' || typeof bridge.subscribe !== 'function' ||
          typeof bridge.check !== 'function') {
        return () => controller.abort()
      }
      function invalidated(code) {
        if (!active()) return
        setValue(null)
        if (code === 'session_invalid') { sessionBlock.current = true; setBlockedSession(true) }
        else setBlockedSource(sourceId)
      }
      function onChange(event) {
        if (!event || typeof event.code !== 'string' || event.principalId && event.principalId !== principal.id) return
        const session = ['logout_start', 'account_switch', 'session_invalid'].includes(event.code)
        const source = ['source_access_revoked', 'source_removed', 'source_changed'].includes(event.code) &&
          (!event.sourceId || !sourceId || event.sourceId === sourceId)
        if (session || source) {
          if (session) { sessionBlock.current = true; setBlockedSession(true) }
          else setBlockedSource(sourceId ?? event.sourceId ?? sourceHint)
          setValue(null); controller.abort()
          clearStore(store, session ? 'session_invalid' : 'source_access_revoked')
          return
        }
        if (['photo_unavailable', 'photo_changed'].includes(event.code) && store && event.sourceId === sourceId &&
            typeof event.cacheId === 'string' && typeof event.cacheVersion === 'string') {
          setValue(previous => previous?.page ? { ...previous, page: { ...previous.page,
            entries: previous.page.entries.filter(entry => entry.cacheId !== event.cacheId || entry.cacheVersion !== event.cacheVersion) } } : previous)
          void store.applyRefreshOutcome(event.code, { sourceId, cacheId: event.cacheId, cacheVersion: event.cacheVersion })
            .catch(() => { setValue(null); void store.invalidateSource().catch(() => {}) })
        }
      }
      try { unsubscribe = bridge.subscribe({ principalId: principal.id, identity }, onChange) } catch { controller.abort(); return }
      if (typeof unsubscribe !== 'function') { controller.abort(); return }
      if (!active()) { unsubscribe(); return }
      void (async () => {
        let context
        try {
          context = await bridge.open({ principalId: principal.id, sourceId: sourceHint, signal: controller.signal })
          if (!active()) { if (context?.hostSecret instanceof Uint8Array) context.hostSecret.fill(0); return }
          if (!context || context.principalId !== principal.id || typeof context.sourceId !== 'string' || !context.sourceId ||
              sourceHint && context.sourceId !== sourceHint || typeof context.sourceLabel !== 'string' || !context.sourceLabel ||
              typeof context.namespace !== 'string' || !Array.isArray(context.invalidated) || !(context.hostSecret instanceof Uint8Array)) {
            if (context?.hostSecret instanceof Uint8Array) context.hostSecret.fill(0); return
          }
          sourceId = context.sourceId
          store = await createOptimisticPhotoCache({ principalId: principal.id, sourceId, sourceLabel: context.sourceLabel,
            namespace: context.namespace, hostSecret: context.hostSecret, onInvalidated: invalidated })
          if (!store) return
          if (!active()) { store.close(); return }
          const page = await store.readFirstPage()
          if (!active()) { store.close(); return }
          if (page && page.sourceId !== sourceId) { await store.invalidateSource(); return }
          if (page && context.invalidated.length) {
            const denied = new Set(context.invalidated.map(item => JSON.stringify([item.cacheId, item.cacheVersion])))
            const removed = page.entries.filter(entry => denied.has(JSON.stringify([entry.cacheId, entry.cacheVersion])))
            page.entries = page.entries.filter(entry => !denied.has(JSON.stringify([entry.cacheId, entry.cacheVersion])))
            void (async () => {
              for (const entry of removed) {
                if (!active()) return
                await store.applyRefreshOutcome('photo_unavailable', { sourceId, cacheId: entry.cacheId, cacheVersion: entry.cacheVersion })
              }
            })().catch(() => { if (active()) { setValue(null); void store.invalidateSource().catch(() => {}) } })
          }
          const source = { id: sourceId, label: page?.sourceLabel ?? context.sourceLabel, cacheNamespace: context.namespace }
          current.current = store
          setValue({ source, page, store, invalidated: context.invalidated,
            check: (entry, signal) => bridge.check({ principalId: principal.id, sourceId, entry, signal }) })
        } catch {
          if (context?.hostSecret instanceof Uint8Array) context.hostSecret.fill(0)
          if (store) store.close()
        }
      })()
      return () => { controller.abort(); try { unsubscribe() } catch {}; if (current.current === store) current.current = null; store?.close() }
    }, [identity, enabled, sourceHint, recoveryGeneration])
    function invalidate(code) {
      const session = code === 'session_invalid'
      if (session) { sessionBlock.current = true; setBlockedSession(true) }
      else setBlockedSource(value?.source?.id ?? sourceHint)
      setValue(null)
      const store = current.current
      clearStore(store, session ? 'session_invalid' : 'source_access_revoked')
    }
    async function restoreSource(id, checkedIdentity, signal) {
      await pendingInvalidation.current
      if (signal?.aborted || sessionBlock.current || latest.current?.identity !== checkedIdentity ||
          latest.current?.sourceHint !== id || latest.current?.blockedSource !== id) return false
      setBlockedSource(null)
      setRecoveryGeneration(value => value + 1)
      return true
    }
    return { value, blockedSession, blockedSource, invalidate, restoreSource }
  }
}
