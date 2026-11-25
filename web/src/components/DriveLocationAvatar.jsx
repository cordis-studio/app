import React, { useEffect, useRef, useState } from 'react'
import { Avatar } from '../shared-ui.jsx'
import { requestPlugin } from '../platform-client.js'
import { useTranslation } from '../i18n.js'
import { GoogleDriveLocationIcon } from '../../../plugins/external-storage/location-icons.jsx'
import { onSourceChange } from '../../../plugins/external-storage/source-change.js'
import './drive-location-avatar.css'

const cache = new Map()
const ttl = 7 * 24 * 60 * 60 * 1000
const maxEntries = 64
const denialChannel = 'cordiss.external-storage.avatar-denied.v1'
let broadcaster
const pendingDecodes = []
let activeDecodes = 0
const subscriptions = new Map()

export function driveStatusLabel(t, status) {
  return t({ connected: 'location.connectionOnline', failed: 'location.connectionFailed',
    checking: 'location.connectionChecking', unknown: 'location.connectionUnknown' }[status] ?? 'location.connectionUnknown')
}

function pumpDecodes() {
  while (activeDecodes < 2 && pendingDecodes.length) {
    const item = pendingDecodes.shift()
    if (item.signal.aborted) { item.reject(item.signal.reason); continue }
    activeDecodes++
    Promise.resolve().then(item.run).then(item.resolve, item.reject).finally(() => { activeDecodes--; pumpDecodes() })
  }
}

function decodeBounded(image, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason)
    const item = { signal, run: () => accountAvatarPng(image, signal), resolve, reject }
    const abort = () => {
      const index = pendingDecodes.indexOf(item)
      if (index !== -1) { pendingDecodes.splice(index, 1); reject(signal.reason) }
    }
    item.resolve = value => { signal.removeEventListener('abort', abort); resolve(value) }
    item.reject = error => { signal.removeEventListener('abort', abort); reject(error) }
    signal.addEventListener('abort', abort, { once: true })
    pendingDecodes.push(item); pumpDecodes()
  })
}

function announceDenial(namespace) {
  if (!namespace) return
  window.dispatchEvent(new CustomEvent(denialChannel, { detail: { namespace } }))
  try {
    if (typeof window.BroadcastChannel === 'function') {
      broadcaster ??= new window.BroadcastChannel(denialChannel)
      broadcaster.postMessage({ namespace })
    } else window.localStorage.setItem(denialChannel, JSON.stringify({ namespace, nonce: Math.random() }))
  } catch { /* Focus/periodic revalidation is the fallback. */ }
}

export async function accountAvatarPng(image, signal) {
  if (!image || !['image/jpeg', 'image/png', 'image/webp'].includes(image.mime) || typeof image.data !== 'string' ||
      image.data.length > Math.ceil(128 * 1024 / 3) * 4) throw new Error('invalid_avatar')
  const decoded = atob(image.data)
  if (!decoded || btoa(decoded) !== image.data || decoded.length > 128 * 1024) throw new Error('invalid_avatar')
  const bytes = Uint8Array.from(decoded, value => value.charCodeAt(0))
  const blob = new Blob([bytes], { type: image.mime })
  signal.throwIfAborted()
  let bitmap, url
  try {
    if (typeof createImageBitmap === 'function') bitmap = await createImageBitmap(blob)
    else {
      url = URL.createObjectURL(blob)
      bitmap = await new Promise((resolve, reject) => {
        const element = new Image()
        const abort = () => { element.src = ''; reject(signal.reason) }
        signal.addEventListener('abort', abort, { once: true })
        element.onload = () => { signal.removeEventListener('abort', abort); resolve(element) }
        element.onerror = () => { signal.removeEventListener('abort', abort); reject(new Error('invalid_avatar')) }
        element.src = url
      })
    }
    signal.throwIfAborted()
    const width = bitmap.width ?? bitmap.naturalWidth, height = bitmap.height ?? bitmap.naturalHeight
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1 ||
        width > 2048 || height > 2048 || width * height > 4_194_304) throw new Error('invalid_avatar')
    const canvas = document.createElement('canvas'); canvas.width = 96; canvas.height = 96
    const context = canvas.getContext('2d', { alpha: true })
    if (!context) throw new Error('unavailable')
    const side = Math.min(width, height)
    context.drawImage(bitmap, (width - side) / 2, (height - side) / 2, side, side, 0, 0, 96, 96)
    const png = canvas.toDataURL('image/png')
    signal.throwIfAborted()
    if (!png.startsWith('data:image/png;base64,') || png.length > 22 + Math.ceil(256 * 1024 / 3) * 4) throw new Error('invalid_avatar')
    return png
  } finally { bitmap?.close?.(); if (url) URL.revokeObjectURL(url) }
}

// One request stream per local user and source. Multiple visible presentations of
// the same source must not compete with the server's per-connection rate limit.
function createAvatarSubscription(principalId, sourceId, key) {
    const clients = new Set()
    let view = { status: 'unknown', src: null }
    let controller, timer, statusTimer, imageTimer, sequence = 0, disposed = false, namespace
    const visible = () => [...clients].some(client => client.visible)
    function show(status, src = null) {
      if (disposed || view.status === status && view.src === src) return
      view = { status, src }
      for (const client of clients) client.notify(view)
    }
    function clear() { clearTimeout(timer); clearTimeout(statusTimer); clearTimeout(imageTimer); controller?.abort(); controller = undefined }
    function stop() { sequence++; clear(); namespace = undefined; show('unknown') }
    async function load() {
      if (!visible() || disposed || document.hidden) return
      clear(); const current = ++sequence; controller = new AbortController(); const request = controller
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(15_000)])
      let savedSrc = null, savedExpires = 0, key, retryDelay = 120_000
      show('checking')
      try {
        const context = await requestPlugin('external-storage', 'thumbnail-cache-context', { parameters: { source: sourceId }, signal })
        signal.throwIfAborted(); namespace = context?.thumbnailCache?.namespace
        if (!namespace) throw new Error('unavailable')
        key = JSON.stringify([principalId, sourceId, namespace])
        const saved = cache.get(key)
        if (saved && Date.now() < saved.expiresAt && saved.expiresAt <= Date.now() + ttl) {
          savedSrc = saved.src; savedExpires = saved.expiresAt; show('checking', savedSrc)
        }
        const startedWall = Date.now(), startedClock = performance.now()
        const result = await requestPlugin('external-storage', 'account-avatar', { parameters: { source: sourceId }, signal })
        signal.throwIfAborted()
        if (current !== sequence) return
        if (result?.status === 'unknown' && Number.isSafeInteger(result.retryAfterMs)) retryDelay = Math.max(2_000, Math.min(120_000, result.retryAfterMs))
        if (result?.status === 'failed') { cache.delete(key); show('failed'); announceDenial(namespace) }
        else {
          let src = result?.status === 'unknown' ? savedSrc : null
          let expiresAt = src ? savedExpires : 0
          if (result?.image) {
            const remaining = result.validForMs - Math.max(0, Date.now() - startedWall, performance.now() - startedClock)
            if (Number.isSafeInteger(result.validForMs) && result.validForMs > 0 && result.validForMs <= ttl && remaining > 0) {
              try {
                src = await decodeBounded(result.image, signal)
                const afterDecode = result.validForMs - Math.max(0, Date.now() - startedWall, performance.now() - startedClock)
                if (afterDecode <= 0) throw new Error('expired_avatar')
                expiresAt = Date.now() + afterDecode
              }
              catch { signal.throwIfAborted(); src = null; expiresAt = 0 }
            } else { src = null; expiresAt = 0 }
          }
          signal.throwIfAborted()
          if (current !== sequence) return
          if (src && (Date.now() >= expiresAt || expiresAt > Date.now() + ttl)) { src = null; expiresAt = 0 }
          if (src) {
            cache.delete(key); cache.set(key, { src, expiresAt })
            while (cache.size > maxEntries) cache.delete(cache.keys().next().value)
          } else cache.delete(key)
          const status = result?.status === 'connected' ? 'connected' : 'unknown'
          show(status, src)
          if (status === 'connected') statusTimer = setTimeout(() => {
            if (!disposed && current === sequence) {
              const valid = src && Date.now() < expiresAt && expiresAt <= Date.now() + ttl
              show('unknown', valid ? src : null)
            }
          }, 30_000)
          if (src) imageTimer = setTimeout(() => { cache.delete(key); if (!disposed && current === sequence) show('unknown') }, Math.max(0, expiresAt - Date.now()))
        }
      } catch {
        if (!request.signal.aborted && current === sequence) {
          let verified = false
          if (!signal.aborted && savedSrc && namespace) try {
            const currentContext = await requestPlugin('external-storage', 'thumbnail-cache-context', { parameters: { source: sourceId }, signal })
            verified = currentContext?.thumbnailCache?.namespace === namespace && Date.now() < savedExpires && savedExpires <= Date.now() + ttl
          } catch { /* Local authorization is required before showing the old image. */ }
          if (!request.signal.aborted && current === sequence) {
            show('unknown', verified ? savedSrc : null)
            if (verified) imageTimer = setTimeout(() => {
              cache.delete(key); if (!disposed && current === sequence) show('unknown')
            }, Math.max(0, savedExpires - Date.now()))
          }
        }
      } finally {
        if (!disposed && current === sequence && !request.signal.aborted) timer = setTimeout(load, retryDelay)
      }
    }
    function changed(event) {
      if (event?.type === 'cordiss:remote-cache-invalid' && namespace && event.detail?.namespace !== namespace) return
      sequence++; clear(); namespace = undefined; show('unknown')
      if (visible() && !document.hidden) void load()
    }
    const unsubscribe = onSourceChange(changed)
    const denied = value => {
      if (!namespace || value !== namespace) return
      sequence++; clear(); cache.delete(JSON.stringify([principalId, sourceId, namespace])); show('failed')
      if (visible() && !document.hidden) timer = setTimeout(load, 120_000)
    }
    const localDenial = event => denied(event.detail?.namespace)
    const storageDenial = event => {
      if (event.key !== denialChannel || !event.newValue) return
      try { denied(JSON.parse(event.newValue)?.namespace) } catch { /* Ignore malformed signals. */ }
    }
    let channel
    try { if (typeof window.BroadcastChannel === 'function') { channel = new window.BroadcastChannel(denialChannel); channel.onmessage = event => denied(event.data?.namespace) } }
    catch { /* Focus/periodic revalidation is the fallback. */ }
    window.addEventListener(denialChannel, localDenial); window.addEventListener('storage', storageDenial)
    const focus = () => { if (visible() && !document.hidden) void load() }
    const visibility = () => { if (document.hidden) { sequence++; clear(); show('unknown') } else focus() }
    window.addEventListener('focus', focus); window.addEventListener('online', focus); window.addEventListener('offline', changed)
    document.addEventListener('visibilitychange', visibility)
    function dispose() { disposed = true; sequence++; clear(); unsubscribe(); channel?.close(); window.removeEventListener(denialChannel, localDenial)
      window.removeEventListener('storage', storageDenial); window.removeEventListener('focus', focus)
      window.removeEventListener('online', focus); window.removeEventListener('offline', changed); document.removeEventListener('visibilitychange', visibility) }
    const subscription = {
      attach(client) { clients.add(client); client.notify(view) },
      setVisible(client, next) {
        if (!clients.has(client) || client.visible === next) return
        const before = visible(); client.visible = next
        const after = visible()
        if (before && !after) stop()
        else if (!before && after && !document.hidden) void load()
      },
      detach(client) {
        const before = visible(); clients.delete(client)
        if (before && !visible()) stop()
        if (!clients.size) { dispose(); if (subscriptions.get(key) === subscription) subscriptions.delete(key) }
      },
    }
    return subscription
}

export function DriveLocationAvatar({ sourceId, principalId, onStatus, statusText, className }) {
  const element = useRef(null)
  const key = JSON.stringify([principalId, sourceId])
  const [snapshot, setSnapshot] = useState({ key, status: 'unknown', src: null })
  const view = snapshot.key === key ? snapshot : { status: 'unknown', src: null }
  const { t } = useTranslation()
  useEffect(() => {
    const node = element.current
    if (!node) return
    let subscription = subscriptions.get(key)
    if (!subscription) { subscription = createAvatarSubscription(principalId, sourceId, key); subscriptions.set(key, subscription) }
    const client = { visible: false, notify(next) { setSnapshot({ key, ...next }); onStatus?.(next.status) } }
    subscription.attach(client)
    let observer
    if (typeof IntersectionObserver !== 'function') subscription.setVisible(client, true)
    else {
      observer = new IntersectionObserver(entries => {
        const current = entries.find(entry => entry.target === node)
        if (current) subscription.setVisible(client, current.isIntersecting)
      })
      observer.observe(node)
    }
    return () => { observer?.disconnect(); subscription.detach(client) }
  }, [sourceId, principalId, key, onStatus])
  statusText ??= driveStatusLabel(t, view.status)
  const tone = view.status === 'connected' ? 'success' : view.status === 'failed' ? 'error' : 'neutral'
  return <span ref={element} className={['drive-location-avatar', className].filter(Boolean).join(' ')} aria-hidden="true" data-avatar-status={view.status} title={statusText}>
    {view.src ? <><Avatar src={view.src} aria-hidden="true" status={{ label: statusText, tone }} />
      <span className="drive-location-avatar-brand"><GoogleDriveLocationIcon size={10} /></span></> :
      <><GoogleDriveLocationIcon size={20} /><span className="drive-location-avatar-status" data-tone={tone} /></>}
  </span>
}
