import { MAX_OBJECT_BYTES, MAX_REMOVE_IDS, ROOT_ID, decodeBytes, encodeBytes } from './protocol.js'
import {
  VaultError, createEnvelope, decodeJson, derivedChunkId, encodeJson, fileKey, indexKey, nextHead, openEnvelope,
  matchingEnvelope, randomId, recoverEnvelope, requireDifferentPassword, requireVaultCrypto, seal, unseal,
} from './crypto.js'
import { createSpaceRoutes } from './space-routes.js'
import { fileMaterial, folderParts, isUploadFile, prepareUpload, receiveUploads, uploadFilePrefix } from './agent-inbox.js'
import { moveSourceDescriptors, moveSourceTree } from './agent-move-plan.js'
import {
  CHUNK_BYTES, DERIVED_CHUNKS, createDirectory, createFile, directoryEntries, indexValue, moveEntries, planImport,
  publicMetadata, readTree, requireEntryName, requireUniqueName, subtree,
} from './index-tree.js'

export { VaultError }
export { CHUNK_BYTES, MAX_FILE_BYTES } from './index-tree.js'
const MAX_INDEX_BYTES = 1.5 * 1024 ** 2
const transportErrors = {
  invalid_request: 'unavailable',
  body_too_large: 'limit',
  forbidden: 'forbidden',
  conflict: 'conflict',
  capacity: 'limit',
  unavailable: 'unavailable',
}

function chunkLength(size, ordinal) {
  return Math.min(CHUNK_BYTES, size - ordinal * CHUNK_BYTES)
}

function assertActive(signal) {
  if (signal?.aborted) throw new VaultError('locked')
}

async function stageFile(file, item, master, stage, signal) {
  const key = await fileKey(master, item.id)
  for (let offset = 0, ordinal = 0; offset < item.size; offset += CHUNK_BYTES, ordinal++) {
    assertActive(signal)
    const length = chunkLength(item.size, ordinal)
    const id = await derivedChunkId(master, item.id, ordinal)
    assertActive(signal)
    const bytes = new Uint8Array(await file.slice(offset, offset + length).arrayBuffer())
    try {
      assertActive(signal)
      if (bytes.byteLength !== length) throw new VaultError('integrity')
      const encrypted = await seal(key, bytes, 'chunk', item.id, id, ordinal, length, item.size)
      await stage(id, encrypted)
    } finally {
      bytes.fill(0)
    }
  }
}

function opaqueVersion(value) {
  if (typeof value !== 'string' || !/^[!-~]{1,256}$/.test(value)) throw new VaultError('unavailable')
  return value
}

export function createVaultClient({ request, receiveAgentUploads = true }) {
  if (typeof request !== 'function') throw new TypeError('A vault request function is required')

  async function call(input, signal, readKind) {
    // A previously opened transaction must still be abortable if crypto disappears.
    if (input.op !== 'abort') requireVaultCrypto()
    assertActive(signal)
    let result
    try {
      result = await request(input, { signal, readKind })
    } catch (error) {
      assertActive(signal)
      if (error instanceof VaultError) throw error
      throw new VaultError(error?.status === 401 || error?.status === 403 ? 'forbidden' : 'unavailable')
    }
    // Keep a received begin token so transact can abort it even if locking raced with the response.
    if (input.op !== 'begin' || !result?.transaction) assertActive(signal)
    if (!result || typeof result !== 'object' || Array.isArray(result)) throw new VaultError('unavailable')
    if (result.error !== undefined) {
      const code = result.error
      throw new VaultError(typeof code === 'string' && Object.hasOwn(transportErrors, code) ? transportErrors[code] : 'unavailable')
    }
    return result
  }

  async function get(id, signal, readKind) {
    const result = await call({ op: 'get', id }, signal, readKind)
    requireVaultCrypto()
    if (result.object === null) return null
    let bytes
    try {
      bytes = decodeBytes(result.data, MAX_OBJECT_BYTES)
    } catch {
      throw new VaultError('integrity')
    }
    return { bytes, version: opaqueVersion(result.version) }
  }

  async function existing(id, signal, readKind) {
    const object = await get(id, signal, readKind)
    if (!object) throw new VaultError('integrity')
    return object
  }

  const routes = createSpaceRoutes(get)

  async function transact(signal, write) {
    const { transaction } = await call({ op: 'begin' }, signal)
    if (typeof transaction !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(transaction)) {
      throw new VaultError('unavailable')
    }
    let published = false
    const operations = {
      stage(id, bytes) {
        return call({ op: 'stage', transaction, id, data: encodeBytes(bytes) }, signal)
      },
      stageRemove(remove) {
        return call({ op: 'stage-remove', transaction, remove }, signal)
      },
      async commit(id, expected, bytes, remove = []) {
        const { version } = await call({
          op: 'commit', transaction, id, expected, data: encodeBytes(bytes), remove,
        }, signal)
        opaqueVersion(version)
        published = true
      },
    }
    try {
      assertActive(signal)
      const result = await write(operations)
      assertActive(signal)
      return result
    } catch (error) {
      assertActive(signal)
      throw error
    } finally {
      if (!published) {
        // Cleanup is safe if the request was lost after a successful commit. The host expires abandoned transactions.
        await call({ op: 'abort', transaction }, AbortSignal.timeout(2_000)).catch(() => {})
      }
    }
  }

  async function commitAndConfirm(commit, id, expected, bytes, signal, remove) {
    try {
      await commit(id, expected, bytes, remove)
    } catch (error) {
      if (error.code !== 'unavailable') throw error
      // A response can be lost after a successful commit. Match the exact encrypted revision.
      const head = await get(id, signal).catch(() => null)
      if (head?.bytes.length !== bytes.length || !head.bytes.every((byte, index) => byte === bytes[index])) {
        throw error
      }
    }
  }

  async function readIndex(id, key, signal) {
    const { bytes, version } = await existing(id, signal, 'index')
    if (bytes.byteLength > MAX_INDEX_BYTES + 28) throw new VaultError('integrity')
    const plaintext = await unseal(key, bytes, 'index', id)
    try {
      assertActive(signal)
      return { ...readTree(decodeJson(plaintext)), version }
    } finally {
      plaintext.fill(0)
    }
  }

  async function writeIndex(id, key, entries) {
    const bytes = encodeJson(indexValue(entries))
    try {
      if (bytes.byteLength > MAX_INDEX_BYTES) throw new VaultError('limit')
      return await seal(key, bytes, 'index', id)
    } finally {
      bytes.fill(0)
    }
  }

  async function layerSession(headId, material, isOuter, parentSignal, verifyIndex = true) {
    const { indexId } = material
    const key = await indexKey(material.master, indexId)
    if (verifyIndex) await readIndex(indexId, key, parentSignal)
    assertActive(parentSignal)
    const lifetime = new AbortController()
    const { signal } = lifetime
    let keys = { key, master: material.master }

    function activeKeys() {
      assertActive(signal)
      return keys
    }

    function lock() {
      if (signal.aborted) return
      keys = undefined
      lifetime.abort()
      parentSignal?.removeEventListener('abort', lock)
    }

    parentSignal?.addEventListener('abort', lock, { once: true })

    async function publishIndex(key, version, entries, remove = []) {
      const encrypted = await writeIndex(indexId, key, entries)
      await transact(signal, ({ commit }) => commitAndConfirm(commit, indexId, version, encrypted, signal, remove))
    }

    async function syncIncoming(viewOnlyFallback = false, initialTree) {
      if (!receiveAgentUploads) return
      const { master, key } = activeKeys()
      return receiveUploads({ master, signal, get, viewOnlyFallback,
        readIndex: () => {
          const current = initialTree
          initialTree = undefined
          return current ?? readIndex(indexId, key, signal)
        },
        publish: (version, entries) => publishIndex(key, version, entries),
        compact: (id, version, data) => transact(signal, ({ commit }) => commitAndConfirm(commit, id, version, data, signal)),
      })
    }

    async function moveMany(ids, parentId = null) {
      const { key } = activeKeys()
      const tree = await readIndex(indexId, key, signal)
      assertActive(signal)
      const entries = moveEntries(tree, ids, parentId)
      if (entries !== tree.entries) await publishIndex(key, tree.version, entries)
    }

    const layer = {
      lock,
      async prepareAgentUpload(grant, folder = '/') {
        const { master, key } = activeKeys()
        const tree = await readIndex(indexId, key, signal)
        const binding = await prepareUpload(master, grant, folder, tree)
        assertActive(signal)
        return binding
      },
      async prepareAgentMove(grant, folder, sourceEntries) {
        const { master, key } = activeKeys()
        const root = moveSourceTree(sourceEntries)
        const tree = await readIndex(indexId, key, signal)
        let parentId = null
        for (const name of folderParts(folder)) {
          const item = tree.byParent.get(parentId)?.find(entry =>
            entry.kind === 'directory' && entry.name.normalize('NFC') === name)
          if (!item) throw new VaultError('folder_missing')
          parentId = item.id
        }
        const plan = planImport(tree, parentId, moveSourceDescriptors(root))
        const created = [], files = []
        for (const entry of plan) {
          assertActive(signal)
          if (entry.kind === 'directory') {
            created.push(entry)
            continue
          }
          const source = await entry.openFile({ signal })
          assertActive(signal)
          const modifiedAt = Date.parse(source.updatedAt)
          const file = createFile({ name: source.name, size: source.size, type: 'application/octet-stream',
            lastModified: modifiedAt, slice() {} }, entry.parentId)
          file.id = uploadFilePrefix + randomId().slice(uploadFilePrefix.length)
          created.push(file)
          files.push({ sourceId: source.id, id: file.id, name: file.name, size: file.size, modifiedAt })
        }
        const binding = await prepareUpload(master, grant, folder, tree)
        const encrypted = await writeIndex(indexId, key, [...tree.entries, ...created])
        assertActive(signal)
        return { ...binding, indexId, expected: tree.version, index: encodeBytes(encrypted), files }
      },
      async list(parentId = null) {
        const original = readIndex(indexId, activeKeys().key, signal)
        const [tree, incoming] = await Promise.all([original, syncIncoming(true, original)])
        assertActive(signal)
        return directoryEntries(incoming ?? tree, parentId).map(publicMetadata)
      },
      async mkdir(name, parentId = null) {
        const { key } = activeKeys()
        requireEntryName(name)
        const tree = await readIndex(indexId, key, signal)
        requireUniqueName(directoryEntries(tree, parentId), name)
        const entry = createDirectory(name, parentId)
        await publishIndex(key, tree.version, [...tree.entries, entry])
        return publicMetadata(entry)
      },
      move: (id, parentId) => moveMany([id], parentId),
      moveMany,
      async upload(file, options) {
        const { key, master } = activeKeys()
        const operation = options?.signal ? AbortSignal.any([signal, options.signal]) : signal
        const { parentId = null } = options ?? {}
        const legacy = options?.parentId === undefined
        const item = createFile(file, parentId, legacy)
        const tree = await readIndex(indexId, key, operation)
        requireUniqueName(directoryEntries(tree, parentId), item.name, legacy)
        return transact(operation, async ({ stage, commit }) => {
          await stageFile(file, item, master, stage, operation)
          const encrypted = await writeIndex(indexId, key, [...tree.entries, item])
          await commitAndConfirm(commit, indexId, tree.version, encrypted, operation)
          return publicMetadata(item)
        })
      },
      async uploadTree(sources, { parentId = null, signal: callerSignal } = {}) {
        const { key, master } = activeKeys()
        const operation = callerSignal ? AbortSignal.any([signal, callerSignal]) : signal
        const tree = await readIndex(indexId, key, operation)
        assertActive(operation)
        const planned = planImport(tree, parentId, sources)
        if (!planned.length) return []
        return transact(operation, async ({ stage, commit }) => {
          const created = []
          for (const entry of planned) {
            assertActive(operation)
            if (entry.kind === 'directory') {
              created.push(entry)
              continue
            }
            const file = await entry.openFile({ signal: operation })
            assertActive(operation)
            const item = createFile(file, entry.parentId)
            if (item.name !== entry.name) throw new VaultError('invalid_name')
            await stageFile(file, item, master, stage, operation)
            created.push(item)
          }
          const encrypted = await writeIndex(indexId, key, [...tree.entries, ...created])
          await commitAndConfirm(commit, indexId, tree.version, encrypted, operation)
          return created.filter(entry => entry.parentId === parentId).map(publicMetadata)
        })
      },
      async download(id) {
        const { key, master } = activeKeys()
        let tree = await readIndex(indexId, key, signal)
        if (!tree.byId.has(id) && isUploadFile(id)) tree = await syncIncoming(true) ?? tree
        const file = tree.byId.get(id)
        if (file?.kind !== 'file') throw new VaultError('missing')
        const content = await fileMaterial(master, file, get, signal)
        let chunkKey = await fileKey(content.master, file.id)
        let chunkAddressMaster = file.chunkScheme === DERIVED_CHUNKS ? content.master : undefined
        assertActive(signal)

        let ordinal = 0
        const chunkCount = Math.ceil(file.size / CHUNK_BYTES)
        const reader = new AbortController()
        const downloadSignal = AbortSignal.any([signal, reader.signal])
        let output
        function release() {
          chunkKey = undefined
          chunkAddressMaster = undefined
          output = undefined
          signal.removeEventListener('abort', revoke)
          reader.abort()
        }
        function revoke() {
          output.error(new VaultError('locked'))
          release()
        }
        return new ReadableStream({
          start(controller) {
            output = controller
            signal.addEventListener('abort', revoke, { once: true })
          },
          async pull(controller) {
            try {
              if (ordinal === chunkCount) {
                controller.close()
                release()
                return
              }
              const chunkId = chunkAddressMaster
                ? await derivedChunkId(chunkAddressMaster, file.id, ordinal)
                : file.chunks[ordinal]
              const length = chunkLength(file.size, ordinal)
              const { bytes } = await existing(chunkId, downloadSignal)
              if (bytes.byteLength !== length + 28) throw new VaultError('integrity')
              const plaintext = await unseal(chunkKey, bytes, 'chunk', file.id, chunkId, ordinal, length, file.size)
              if (downloadSignal.aborted || plaintext.byteLength !== length) {
                plaintext.fill(0)
                assertActive(downloadSignal)
                throw new VaultError('integrity')
              }
              controller.enqueue(plaintext)
              ordinal++
            } catch (error) {
              release()
              throw error
            }
          },
          cancel: release,
        }, { highWaterMark: 0 })
      },
      async remove(id) {
        await syncIncoming()
        const { key, master } = activeKeys()
        const tree = await readIndex(indexId, key, signal)
        const { entries, files } = subtree(tree, id)
        const encrypted = await writeIndex(indexId, key, entries)
        await transact(signal, async ({ stageRemove, commit }) => {
          let remove = []
          for (const file of files) {
            const content = await fileMaterial(master, file, get, signal)
            if (content.sidecar) {
              if (remove.length === MAX_REMOVE_IDS) { await stageRemove(remove); remove = [] }
              remove.push(content.sidecar)
            }
            const count = Math.ceil(file.size / CHUNK_BYTES)
            for (let ordinal = 0; ordinal < count; ordinal++) {
              assertActive(signal)
              if (remove.length === MAX_REMOVE_IDS) {
                await stageRemove(remove)
                remove = []
              }
              const chunkId = file.chunkScheme === DERIVED_CHUNKS
                ? await derivedChunkId(content.master, file.id, ordinal)
                : file.chunks[ordinal]
              remove.push(chunkId)
            }
          }
          await commitAndConfirm(commit, indexId, tree.version, encrypted, signal, remove)
        })
      },
    }

    if (!isOuter) return Object.freeze(layer)

    async function withPeer(operation) {
      const legacyHead = await nextHead(activeKeys().master)
      assertActive(signal)
      const result = await operation(legacyHead)
      const opened = result.layer ?? result
      if (signal.aborted) {
        opened.lock()
        throw new VaultError('locked')
      }
      return result
    }

    return Object.freeze({
      ...layer,
      async inspectNext() {
        const id = await nextHead(activeKeys().master)
        return Boolean(await get(id, signal))
      },
      createNext: password => withPeer(async legacyHead => {
        const root = await existing(ROOT_ID, signal)
        const firstPeer = await get(legacyHead, signal)
        if (firstPeer) await requireDifferentPassword(legacyHead, firstPeer.bytes, password)
        const head = firstPeer ? randomId() : legacyHead
        return create(head, password, false, signal, root.bytes)
      }),
      unlockNext: password => withPeer(async legacyHead => {
        const root = await existing(ROOT_ID, signal)
        const selected = await routes.resolve(root.bytes, password, 'password', signal)
        if (selected === ROOT_ID) throw new VaultError('credentials')
        if (selected) return unlock(selected, password, false, signal)

        // Only the original UI path can discover an unregistered legacy peer.
        // Register after its own password and encrypted index both authenticate.
        const object = await get(legacyHead, signal)
        if (!object) throw new VaultError('credentials')
        const material = await openEnvelope(legacyHead, object.bytes, password)
        const opened = await layerSession(legacyHead, material, false, signal)
        try {
          const plan = await routes.prepare({ head: legacyHead, root: root.bytes, material, password,
            previous: object.bytes, envelope: object.bytes, signal })
          if (plan.additions.length) {
            try {
              await transact(signal, async ({ stage, commit }) => {
                for (const addition of plan.additions) await stage(addition.id, addition.data)
                await commit(legacyHead, object.version, object.bytes)
              })
            } catch (error) {
              if (!['unavailable', 'conflict'].includes(error.code)) throw error
              // The existing envelope bytes are unchanged by registration, so
              // compare the new pointer, not the old head, after a lost response.
              if (await routes.resolve(root.bytes, password, 'password', signal) !== legacyHead) throw error
              const current = await existing(legacyHead, signal)
              if (current.bytes.length !== object.bytes.length || !current.bytes.every((v, i) => v === object.bytes[i])) throw error
            }
          }
          return opened
        } catch (error) {
          opened.lock()
          throw error
        }
      }),
      recoverNext: (code, password) => withPeer(async legacyHead => {
        const root = await existing(ROOT_ID, signal)
        const selected = await routes.resolve(root.bytes, code, 'recovery', signal)
        if (selected === ROOT_ID) throw new VaultError('credentials')
        return recover(selected ?? legacyHead, code, password, false, signal, root.bytes, legacyHead)
      }),
    })
  }

  async function create(id, password, outer, signal, namespace) {
    requireVaultCrypto()
    const { envelope, recoveryCode, ...material } = await createEnvelope(id, password)
    const index = await writeIndex(material.indexId, await indexKey(material.master, material.indexId), [])
    const plan = await routes.prepare({ head: id, root: namespace ?? envelope, material, password,
      recovery: recoveryCode, envelope, signal })
    await transact(signal, async ({ stage, commit }) => {
      await stage(material.indexId, index)
      for (const addition of plan.additions) await stage(addition.id, addition.data)
      await commitAndConfirm(commit, id, null, envelope, signal)
    })
    return { layer: await layerSession(id, material, outer, signal, false), recoveryCode }
  }

  async function unlock(id, password, outer, signal, object) {
    const stored = object ?? await get(id, signal, 'head')
    if (!stored) throw new VaultError('credentials')
    const material = await openEnvelope(id, stored.bytes, password)
    return layerSession(id, material, outer, signal)
  }

  async function unlockSpace(password, { signal } = {}) {
    const root = await get(ROOT_ID, signal, 'root')
    if (!root) throw new VaultError('credentials')
    const head = await routes.resolve(root.bytes, password, 'password', signal)
    if (head && head !== ROOT_ID) {
      // Older clients could reset the first space to a peer's password.
      // Never choose a destination silently when the password is ambiguous.
      const candidate = await existing(head, signal, 'head')
      const [peer, first] = await Promise.all([
        matchingEnvelope(head, candidate.bytes, password),
        matchingEnvelope(ROOT_ID, root.bytes, password),
      ])
      if (peer && first) throw new VaultError('password_reused')
      if (peer) return layerSession(head, peer, false, signal)
      if (first) return layerSession(ROOT_ID, first, false, signal)
      throw new VaultError('credentials')
    }
    return unlock(ROOT_ID, password, false, signal, root)
  }

  async function recover(id, recoveryCode, password, outer, signal, namespace, legacyHead) {
    const object = await get(id, signal)
    if (!object) throw new VaultError('credentials')
    const { envelope, ...material } = await recoverEnvelope(id, object.bytes, recoveryCode, password)
    const firstPeer = outer ? await nextHead(material.master) : legacyHead
    if (firstPeer && firstPeer !== id) {
      const peer = await get(firstPeer, signal)
      if (peer) await requireDifferentPassword(firstPeer, peer.bytes, password)
    }
    const layer = await layerSession(id, material, outer, signal)
    try {
      const plan = await routes.prepare({ head: id, root: namespace ?? object.bytes, material, password,
        recovery: recoveryCode, previous: object.bytes, envelope, signal })
      await transact(signal, async ({ stage, commit }) => {
        for (const addition of plan.additions) await stage(addition.id, addition.data)
        await commitAndConfirm(commit, id, object.version, envelope, signal, plan.remove)
      })
      return layer
    } catch (error) {
      layer.lock()
      throw error
    }
  }

  return Object.freeze({
    async inspect() { return Boolean(await get(ROOT_ID)) },
    createOuter: password => create(ROOT_ID, password, true),
    unlockOuter: (password, { signal } = {}) => unlock(ROOT_ID, password, true, signal),
    recoverOuter: (code, password) => recover(ROOT_ID, code, password, true),
    unlockSpace,
  })
}
