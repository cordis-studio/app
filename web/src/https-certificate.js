// Host-owned, unauthenticated metadata. It carries only the public CA location,
// its DER SHA-256 fingerprint and an optional HTTPS address.
export async function readHttpsCertificate(signal) {
  const response = await fetch('/v1/system/https-certificate/info', {
    method: 'GET', credentials: 'omit', cache: 'no-store', redirect: 'error', signal,
  })
  if (!response.ok) return null
  const payload = await response.json()
  return payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : null
}
