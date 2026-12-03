import { ROOT_ID, isObjectId } from './protocol.js'
import { VaultError, decodeJson, encodeJson, requireDifferentPassword, seal, spaceRoute, spaceRouteRevision, unseal } from './crypto.js'

// Each credential has its own opaque address. A pointer contains only the
// canonical envelope address. Unlock always verifies that envelope as well.
export function createSpaceRoutes(get) {
  async function read(route, signal, kind = 'route') {
    const stored = await get(route.id, signal, kind)
    if (!stored) return null
    const plain = await unseal(route.key, stored.bytes, 'space-pointer', route.id)
    try {
      const value = decodeJson(plain)
      if (value !== ROOT_ID && !isObjectId(value)) throw new VaultError('integrity')
      return value
    } finally {
      plain.fill(0)
    }
  }

  async function resolve(root, credential, purpose, signal) {
    const route = await spaceRoute(root, credential, purpose)
    return read(route, signal)
  }

  async function prepare({ head, root, material, password, recovery, previous, envelope, signal }) {
    const additions = []
    const remove = []
    async function addPointer(route, value) {
      const data = await seal(route.key, encodeJson(value), 'space-pointer', route.id)
      additions.push({ id: route.id, data })
    }
    // The first root establishes a fresh random namespace. All its staging
    // writes are create-only and the root's expected revision is null.
    const initializing = head === ROOT_ID && !previous
    const pass = await spaceRoute(root, password, 'password')
    const reserved = initializing ? null : await read(pass, signal)
    if (reserved !== null && reserved !== head) throw new VaultError('password_reused')
    if (reserved === null) {
      // An old root may still lack a password route. Its password is reserved too.
      if (head !== ROOT_ID) await requireDifferentPassword(ROOT_ID, root, password)
      await addPointer(pass, head)
    }
    if (recovery) {
      const route = await spaceRoute(root, recovery, 'recovery')
      const owner = initializing ? null : await read(route, signal)
      if (owner !== null && owner !== head) throw new VaultError('integrity')
      if (owner === null) await addPointer(route, head)
    }

    const revision = await spaceRouteRevision(material.master, head, envelope)
    let makeRevision = true
    if (previous) {
      const old = previous === envelope ? revision : await spaceRouteRevision(material.master, head, previous)
      const oldPass = await read(old, signal, 'revision')
      if (oldPass !== null) {
        if (!isObjectId(oldPass)) throw new VaultError('integrity')
        if (old.id === revision.id) {
          if (oldPass !== pass.id) throw new VaultError('integrity')
          makeRevision = false
        } else {
          remove.push(old.id)
          if (oldPass !== pass.id) remove.push(oldPass)
        }
      }
    }
    if (makeRevision) await addPointer(revision, pass.id)
    return { additions, remove }
  }
  return { resolve, prepare }
}
