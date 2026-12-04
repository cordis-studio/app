// This module is bundled into the signed Mac app, in an isolated local WebKit
// world. The wire protocol and cryptography are the same ones used by the PWA.
import { createVaultClient } from '../../plugins/private-vault/client.js'

const grants = new Map()
const opening = new Map()
const bridge = message => globalThis.webkit.messageHandlers.cordissVault.postMessage(message)
const known = new Set(['credentials', 'duplicate', 'limit', 'conflict', 'locked', 'integrity',
  'forbidden', 'unavailable', 'folder_missing', 'source_changed', 'crypto_unavailable'])
function failure(error) {
  const code = error?.code ?? error?.message
  if (code === 'password_reused') return { ok: false, error: 'ambiguous_password' }
  return { ok: false, error: known.has(code) ? code : 'unavailable' }
}
globalThis.vaultDrop = Object.freeze({
  async unlock(key, password, folders) {
    const controller = new AbortController()
    opening.set(key, controller)
    let layer
    try {
      const client = createVaultClient({ receiveAgentUploads: false, request: async (input, { signal, readKind }) => {
        signal?.throwIfAborted()
        const result = await bridge({ op: 'object', key, input, ...(readKind && { readKind }) })
        signal?.throwIfAborted()
        return result
      } })
      layer = await client.unlockSpace(password, { signal: controller.signal })
      password = ''
      let parentId = null
      for (const name of folders) {
        const entry = (await layer.list(parentId)).find(e => e.kind === 'directory' && e.name.normalize('NFC') === name)
        if (!entry) throw Error('folder_missing')
        parentId = entry.id
      }
      controller.signal.throwIfAborted()
      grants.set(key, { layer, parentId, controller })
      return { ok: true }
    } catch (error) {
      controller.abort(); layer?.lock()
      return failure(error)
    } finally { opening.delete(key) }
  },
  async put(key, job, info) {
    const grant = grants.get(key)
    if (!grant) return { ok: false, error: 'locked' }
    try {
      const file = { ...info, slice(from, to) { return {
        async arrayBuffer() {
          const data = await bridge({ op: 'slice', key, job, from, to })
          return Uint8Array.from(atob(data), c => c.charCodeAt(0)).buffer
        },
      } } }
      const entry = await grant.layer.upload(file, { parentId: grant.parentId })
      return { ok: true, bytes: entry.size }
    } catch (error) { return failure(error) }
  },
  lock(key) {
    opening.get(key)?.abort()
    const grant = grants.get(key)
    if (grant) { grant.controller.abort(); grant.layer.lock(); grants.delete(key) }
    return true
  },
})
