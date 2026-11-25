const key = 'cordiss.downloads.enclosure.v1'
const lifetimeMs = 60_000

export function sendDownloadDraft(url) {
  sessionStorage.setItem(key, JSON.stringify({ url, expires: Date.now() + lifetimeMs }))
}

export function takeDownloadDraft() {
  try {
    const serialized = sessionStorage.getItem(key)
    sessionStorage.removeItem(key)
    if (serialized == null) return null
    const { url, expires } = JSON.parse(serialized)
    if (typeof url !== 'string' || url.length > 4096 || !Number.isFinite(expires) || expires < Date.now()) return null
    const address = new URL(url)
    if (!['http:', 'https:'].includes(address.protocol) || address.username || address.password) return null
    address.hash = ''
    return address.href
  } catch {
    return null
  }
}
