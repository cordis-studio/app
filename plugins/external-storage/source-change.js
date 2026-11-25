const eventName = 'cordiss:webdav-changed'
const refreshEventName = 'cordiss:remote-location-refresh'
const channelName = 'cordiss.external-storage.changed.v1'
const sender = globalThis.crypto?.randomUUID?.() ?? String(Date.now()) + ':' + Math.random()
let broadcaster

// A manual refresh is local to the selected location and does not imply a credential change.
export function refreshSource(id) {
  window.dispatchEvent(new CustomEvent(refreshEventName, { detail: { id } }))
}

export function onSourceRefresh(id, handler) {
  const listener = event => { if (id && event.detail?.id === id) handler(event) }
  window.addEventListener(refreshEventName, listener)
  return () => window.removeEventListener(refreshEventName, listener)
}

// Carries only an invalidation signal, never a location name, credential, or account.
export function announceSourceChange() {
  window.dispatchEvent(new Event(eventName))
  try {
    if (typeof window.BroadcastChannel === 'function') {
      broadcaster ??= new window.BroadcastChannel(channelName)
      broadcaster.postMessage({ changed: true, sender })
    } else window.localStorage.setItem(channelName, String(Date.now()) + ':' + Math.random())
  } catch {
    try { window.localStorage.setItem(channelName, String(Date.now()) + ':' + Math.random()) } catch {}
  }
}

export function onSourceChange(handler) {
  window.addEventListener(eventName, handler)
  window.addEventListener('cordiss:remote-cache-invalid', handler)
  const storage = event => { if (event.key === channelName) handler() }
  window.addEventListener('storage', storage)
  let channel
  try {
    if (typeof window.BroadcastChannel === 'function') {
      channel = new window.BroadcastChannel(channelName)
      channel.onmessage = event => { if (event.data?.changed === true && event.data.sender !== sender) handler() }
    }
  } catch { /* Focus and local events still force revalidation. */ }
  return () => {
    window.removeEventListener(eventName, handler)
    window.removeEventListener('cordiss:remote-cache-invalid', handler)
    window.removeEventListener('storage', storage)
    channel?.close()
  }
}
