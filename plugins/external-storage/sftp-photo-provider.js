import { Readable } from 'node:stream'
import { createHash, createHmac, randomUUID } from 'node:crypto'
import { listSftpDirectory, openSftpFile, openSftpRangeFile, resolveSftpPhotoRoot, sftpSegments, SftpReadError } from './sftp-readonly.js'
import { authorizeSftpSource } from './sftp-sources.js'
import { photoCacheMaterial } from './cache-context.js'

const photoId = /^photo-[0-9a-f]{32}$/
const groupId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const validPart = value => typeof value === 'string' && value !== '' && value !== '.' && value !== '..' &&
  !/[\/\\\p{Cc}\p{Cs}]/u.test(value) && Buffer.byteLength(value) <= 255
const validParts = parts => Array.isArray(parts) && parts.length > 0 && parts.length <= 32 && parts.every(validPart)
const fail = (code, status) => { throw new SftpReadError(code, status) }
const object = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false })
const output = object({ id: { type: 'string', pattern: photoId.source }, label: { type: 'string' } })
const hasOwn = (principal, permission) => Array.isArray(principal?.permissions) &&
  (principal.permissions.includes(permission) || principal.permissions.includes(`${permission}:user:${principal.id}`))
export function canManageVirtualPhotos(principal) {
  return principal?.kind === 'user' && principal.credential?.kind === 'session' &&
    hasOwn(principal, 'storage:access') && hasOwn(principal, 'storage:read') &&
    principal.permissions.includes('identity:subjects:manage') && principal.permissions.includes('identity:groups:manage')
}
const validGroups = ids => Array.isArray(ids) && ids.length <= 128 && ids.every(id => typeof id === 'string' && groupId.test(id)) &&
  new Set(ids).size === ids.length
const isVirtualRoot = row => row?.kind === undefined || row?.kind === 'virtual'
const connectionBinding = source => createHash('sha256').update(JSON.stringify(['sftp', source.id, source.revision,
  source.host, source.port, source.username, source.fingerprint, source.publicKey, source.privateKey,
  source.enabled, source.policyStamp, [...(source.subjects ?? [])].sort()])).digest('hex')

// Paths never leave the backend as cursor/item plaintext. A photo root is only
// registered by a manager already entitled to its exact SFTP source.
export function createSftpPhotoProvider({ store, settings, locations, visible, verifyPolicy, ensureDependencies, leaseSource,
  photoSafety, localPhoto }) {
  function localRoot(source) {
    const row = localPhoto?.roots.find(root => root.photoId === source.id)
    if (row && row.canonicalRoot !== source.root.canonicalRoot) fail('conflict', 409)
    return row ?? null
  }
  function localFailure(error) {
    if (error?.name === 'AbortError') throw error
    if (error instanceof SftpReadError) throw error
    const status = { invalid_input: 400, not_found: 404, forbidden: 403, conflict: 409 }[error?.code]
    throw new SftpReadError(status ? error.code : 'external_source_unavailable', status ?? 503)
  }
  function roots(state) {
    const value = settings(state).photoSources ?? []
    if (!Array.isArray(value) || value.length > 128 || value.some(row => !row || !photoId.test(row.id) ||
      typeof row.owner !== 'string' || !row.owner || typeof row.sourceId !== 'string' || !row.sourceId ||
      typeof row.label !== 'string' || !row.label.trim() || row.label.length > 100 || !validParts(row.parts) ||
      typeof row.canonicalRoot !== 'string' || !row.canonicalRoot.startsWith('/') || row.canonicalRoot === '/' || row.canonicalRoot.length > 8192 ||
      typeof row.connectionBinding !== 'string' || !/^[a-f0-9]{64}$/.test(row.connectionBinding) ||
      (row.kind !== undefined && row.kind !== 'ordinary' && row.kind !== 'virtual') ||
      (isVirtualRoot(row) && row.groupIds !== undefined && !validGroups(row.groupIds)))) {
      fail('external_source_unavailable', 503)
    }
    // Existing photo sources already map a selected SFTP directory.  Treat
    // them as virtual roots without rewriting or broadening their access.
    return value.map(row => isVirtualRoot(row) ? { ...row, kind: 'virtual', groupIds: row.groupIds ?? [] } : row)
  }
  function selected(principal, id, state = store.read()) {
    const root = roots(state).find(row => row.id === id)
    if (!root) return null
    const isVirtual = root.kind === 'virtual'
    const owner = root.owner === principal?.id
    const groupAllowed = isVirtual && principal?.kind === 'user' && principal.credential?.kind === 'session' && Array.isArray(principal.groupIds) &&
      root.groupIds.some(id => principal.groupIds.includes(id))
    if (isVirtual ? !canManageVirtualPhotos(principal) && !groupAllowed : !owner) return null
    const source = locations(state).find(row => row.id === root.sourceId)
    if (!source || source.type !== 'sftp') fail('conflict', 409)
    const canManage = isVirtual && canManageVirtualPhotos(principal) && visible(principal, source)
    if (isVirtual ? !canManage && !groupAllowed : !hasOwn(principal, 'storage:access') || !visible(principal, source)) return null
    // A virtual grant delegates only this pinned root; it must never grant the
    // underlying SFTP source through the ordinary file APIs.
    if (isVirtual && !source.subjects.includes(root.owner)) fail('conflict', 409)
    if (connectionBinding(source) !== root.connectionBinding) fail('conflict', 409)
    const binding = createHash('sha256').update(JSON.stringify([root, source])).digest('hex')
    return { id: root.id, label: root.label, kind: isVirtual ? 'virtual' : 'ordinary', canManage, binding, root, source }
  }
  async function resolve({ principal, sourceId, signal }) {
    signal.throwIfAborted()
    const found = selected(principal, sourceId)
    if (!found) return null
    // A pinned local mount keeps the existing account/group grants and source
    // revision binding, but does not depend on SSH availability or its policy.
    if (!localRoot(found)) await authorizeSftpSource(found.source, verifyPolicy, signal)
    else if (found.source.enabled !== true) fail('conflict', 409)
    signal.throwIfAborted()
    const current = selected(principal, sourceId)
    return current?.binding === found.binding ? found : null
  }
  async function sources({ principal, signal }) {
    const state = store.read(), candidates = roots(state).filter(row => row.owner === principal.id || row.kind === 'virtual' &&
      (canManageVirtualPhotos(principal) || Array.isArray(principal.groupIds) && row.groupIds.some(id => principal.groupIds.includes(id))))
    const result = []
    for (const row of candidates) {
      signal.throwIfAborted()
      const source = await resolve({ principal, sourceId: row.id, signal })
      if (source) result.push({ id: source.id, label: source.label, kind: source.kind, canManage: source.canManage })
    }
    return result
  }
  async function current(principal, source, signal) {
    const next = await resolve({ principal, sourceId: source.id, signal })
    if (!next || next.binding !== source.binding) fail('conflict', 409)
    return next
  }
  function recordId(principal, source) {
    return createHmac('sha256', Buffer.from(photoSafety.secret, 'base64url')).update('nas-photo-invalidations-v1\0')
      .update(JSON.stringify([principal.id, source.id, source.binding])).digest('base64url')
  }
  function snapshot(principal, source) {
    return photoSafety.read(source.source.id, recordId(principal, source))
  }
  // The policy verifier is local. This path does not connect to SFTP.
  async function cache({ principal, sourceId, signal, reauthorize }) {
    if (typeof reauthorize !== 'function' || await reauthorize() !== true) fail('forbidden', 403)
    let id = sourceId
    if (id === undefined) {
      const state = store.read()
      for (const root of roots(state)) {
        if (root.owner !== principal.id) continue
        if (selected(principal, root.id)) { id = root.id; break }
      }
      if (id === undefined) return null
    }
    const source = await resolve({ principal, sourceId: id, signal })
    if (!source) fail('external_source_not_found', 404)
    if (!photoSafety) fail('external_source_unavailable', 503)
    let before, after
    try { before = snapshot(principal, source) } catch { fail('external_source_unavailable', 503) }
    if (before.record.blocked) fail('external_source_conflict', 409)
    const material = photoCacheMaterial(photoSafety.secret, principal, source, before.epoch)
    if (!material) fail('external_source_unavailable', 503)
    await current(principal, source, signal)
    try { after = snapshot(principal, source) } catch { fail('external_source_unavailable', 503) }
    if (JSON.stringify(before) !== JSON.stringify(after)) fail('external_source_conflict', 409)
    if (await reauthorize() !== true) fail('forbidden', 403)
    return { source, material, invalidated: before.record.invalidated, invalidationRevision: before.record.revision, cacheEpoch: before.epoch }
  }
  async function recordOutcome({ principal, source, signal, reauthorize, identity, outcome, expectedRevision, expectedEpoch }) {
    if (!photoSafety || typeof reauthorize !== 'function' || await reauthorize() !== true) return false
    await current(principal, source, signal)
    const recordKey = recordId(principal, source)
    try {
      photoSafety.update(source.source.id, recordKey, expectedEpoch, outcome === 'restore' ? expectedRevision : undefined, (root, previous) => {
        const latest = selected(principal, source.id, root)
        if (!latest || latest.binding !== source.binding) throw Object.assign(new Error('photo_cache_context_changed'), { code: 'photo_cache_context_changed' })
        const pair = identity && { cacheId: identity.cacheId, cacheVersion: identity.cacheVersion }
        let invalidated = previous.invalidated.filter(item => !pair || item.cacheId !== pair.cacheId || item.cacheVersion !== pair.cacheVersion)
        let blocked = previous.blocked
        if (outcome === 'source_changed') blocked = true
        else if (outcome === 'invalidate' && pair) invalidated.push(pair)
        else if (outcome !== 'restore') throw new Error('invalid_photo_cache_outcome')
        if (invalidated.length > 256) { blocked = true; invalidated = [] }
        return { revision: previous.revision + 1, blocked, invalidated }
      })
      return true
    } catch {
      // The independent journal fences uncertain writes and retains its dirty
      // marker; it never calls the shared cloud-cache failClosed operation.
      return false
    }
  }
  async function list({ principal, source, parts, cursor, signal }) {
    if (!Array.isArray(parts) || parts.some(part => !validPart(part))) fail('invalid_input', 400)
    if (cursor !== null && (typeof cursor !== 'string' || !/^(?:0|[1-9][0-9]*)$/.test(cursor) || !Number.isSafeInteger(Number(cursor)))) {
      fail('invalid_input', 400)
    }
    const value = await current(principal, source, signal)
    const lease = leaseSource(value.source.id, signal)
    try {
      const local = localRoot(value)
      let result
      if (local) {
        try { result = await localPhoto.bridge.photoList(local.locationId, parts, Number(cursor ?? 0), lease.signal) }
        catch (error) { localFailure(error) }
      } else {
        await ensureDependencies()
        const scope = { rootParts: value.root.parts, canonicalRoot: value.root.canonicalRoot }
        result = await listSftpDirectory(value.source, sftpSegments([...value.root.parts, ...parts]), lease.signal, Number(cursor ?? 0), scope)
      }
      await current(principal, source, lease.signal)
      return { entries: result.entries, nextCursor: result.nextCursor == null ? null : String(result.nextCursor),
        ...(typeof result.directoryVersion === 'string' && { directoryVersion: result.directoryVersion }) }
    } finally { lease.release() }
  }
  async function open({ principal, source, parts, signal }) {
    if (!Array.isArray(parts) || !parts.length || parts.some(part => !validPart(part))) fail('invalid_input', 400)
    const value = await current(principal, source, signal)
    const lease = leaseSource(value.source.id, signal)
    let file, handedOff = false
    try {
      const local = localRoot(value)
      if (local) {
        try {
          const transfer = await localPhoto.bridge.openDownload(local.locationId, parts, { signal: lease.signal })
          file = { body: transfer.stream }
        } catch (error) { localFailure(error) }
      } else {
        await ensureDependencies()
        const scope = { rootParts: value.root.parts, canonicalRoot: value.root.canonicalRoot }
        file = await openSftpFile(value.source, sftpSegments([...value.root.parts, ...parts]), lease.signal, scope)
      }
      await current(principal, source, lease.signal)
      const body = Readable.from((async function* () {
        try {
          for await (const chunk of file.body) {
            lease.signal.throwIfAborted()
            yield chunk
          }
        } finally { file.body.destroy() }
      })(), { objectMode: false })
      body.on('error', () => {})
      const abort = () => body.destroy(new SftpReadError('forbidden', 403))
      lease.signal.addEventListener('abort', abort, { once: true })
      body.once('close', () => { lease.signal.removeEventListener('abort', abort); file.body.destroy(); lease.release() })
      if (lease.signal.aborted) abort()
      handedOff = true
      return { body }
    } finally { if (!handedOff) { file?.body.destroy(); lease.release() } }
  }
  async function openRange({ principal, source, parts, signal }) {
    if (!Array.isArray(parts) || !parts.length || parts.some(part => !validPart(part))) fail('invalid_input', 400)
    const value=await current(principal,source,signal), lease=leaseSource(value.source.id,signal)
    let reader, handedOff=false, closed=false
    async function close() {
      if(closed)return
      closed=true
      try { await reader?.close() } finally { lease.release() }
    }
    try {
      const local = localRoot(value)
      if (local) {
        try {
          const info = await localPhoto.bridge.photoInfo(local.locationId, parts, lease.signal)
          if (info.size < 16) fail('unsupported_file_type', 415)
          reader = {
            size: info.size,
            async readAt(offset, length) {
              try { return await localPhoto.bridge.photoRead(local.locationId, parts, info.fingerprint, offset, length, lease.signal) }
              catch (error) { localFailure(error) }
            },
            async verify() {
              try {
                const next = await localPhoto.bridge.photoInfo(local.locationId, parts, lease.signal)
                if (next.fingerprint !== info.fingerprint) fail('conflict', 409)
              } catch (error) { localFailure(error) }
            },
            async close() {},
          }
        } catch (error) { localFailure(error) }
      } else {
        await ensureDependencies()
        const scope={rootParts:value.root.parts,canonicalRoot:value.root.canonicalRoot}
        reader=await openSftpRangeFile(value.source,sftpSegments([...value.root.parts,...parts]),lease.signal,scope)
      }
      await current(principal,source,lease.signal)
      async function verify(){ await reader.verify(); await current(principal,source,lease.signal) }
      handedOff=true
      return Object.freeze({size:reader.size,readAt:reader.readAt,verify,close})
    } finally { if(!handedOff)await close() }
  }
  async function check({ principal, source, parts, signal }) {
    if (!Array.isArray(parts) || !parts.length || parts.some(part => !validPart(part))) fail('invalid_input', 400)
    const value = await current(principal, source, signal), lease = leaseSource(value.source.id, signal)
    let file
    try {
      const local = localRoot(value)
      try {
        if (local) {
          try { file = await localPhoto.bridge.photoInfo(local.locationId, parts, lease.signal) }
          catch (error) { localFailure(error) }
        } else {
          await ensureDependencies()
          const scope = { rootParts: value.root.parts, canonicalRoot: value.root.canonicalRoot }
          file = await openSftpFile(value.source, sftpSegments([...value.root.parts, ...parts]), lease.signal, scope)
        }
      }
      catch (error) {
        if (lease.signal.aborted) lease.signal.throwIfAborted()
        if (['forbidden', 'not_found'].includes(error?.code)) return { state: 'photo_unavailable' }
        if (error?.code === 'conflict') return { state: 'source_changed' }
        throw error
      }
      await current(principal, source, lease.signal)
      if (!Number.isSafeInteger(file.size) || file.size < 0 || typeof file.updatedAt !== 'string') fail('external_source_unavailable', 503)
      return { state: 'available', size: file.size, updatedAt: file.updatedAt }
    } finally { file?.body?.destroy(); lease.release() }
  }
  return Object.freeze({ sources, resolve, list, open, openRange, cache, check, recordOutcome, canManageVirtual: canManageVirtualPhotos })
}

export function registerPhotoSourceActions(ctx, { store, settings, manager, getManaged, commitSourceChange,
  verifyPolicy, ensureDependencies, sameConnection }) {
  const sourceShape = { type: 'string', minLength: 1, maxLength: 128 }
  const labelShape = { type: 'string', minLength: 1, maxLength: 100 }
  const partsShape = { type: 'array', minItems: 1, maxItems: 32, items: { type: 'string', minLength: 1, maxLength: 255 } }
  const groupsShape = { type: 'array', maxItems: 128, uniqueItems: true, items: { type: 'string', pattern: groupId.source } }
  const virtualId = { type: 'string', pattern: photoId.source }
  const virtualDetails = object({ id: virtualId, label: labelShape, sourceId: sourceShape, parts: partsShape,
    canonicalRoot: { type: 'string', minLength: 1, maxLength: 8192 }, groupIds: groupsShape })
  function requirePhotoAdmin(principal) {
    if (!canManageVirtualPhotos(principal)) fail('forbidden', 403)
  }
  function managedVirtual(id, principal, state) {
    const row = (settings(state).photoSources ?? []).find(value => value.id === id && isVirtualRoot(value))
    if (!row) fail('not_found', 404)
    const source = getManaged(row.sourceId, principal, state)
    if (source.type !== 'sftp' || connectionBinding(source) !== row.connectionBinding) fail('conflict', 409)
    return { row, source }
  }
  ctx.platformActions.register('photo-virtual-detail', {
    title: '查看虚拟相册目录', description: '查看管理员创建的相册目录及其来源和授权用户组。',
    permission: 'storage:access', readOnly: true, exposeToAi: false, inputSchema: object({ id: virtualId }), outputSchema: virtualDetails,
  }, async ({ input, principal, reauthorize }) => {
    requirePhotoAdmin(principal)
    if (typeof reauthorize !== 'function' || await reauthorize() !== true) fail('forbidden', 403)
    const { row } = managedVirtual(input.id, principal, store.read())
    if (await reauthorize() !== true) fail('forbidden', 403)
    return { id: row.id, label: row.label, sourceId: row.sourceId, parts: [...row.parts],
      canonicalRoot: row.canonicalRoot, groupIds: [...(row.groupIds ?? [])] }
  })
  ctx.platformActions.register('photo-virtual-save', {
    title: '保存虚拟相册目录', description: '授权指定用户组只读访问一个已选 SFTP 目录。',
    permission: 'storage:access', readOnly: false, exposeToAi: false,
    inputSchema: object({ id: virtualId, source: sourceShape, label: labelShape, parts: partsShape, groupIds: groupsShape },
      ['source', 'label', 'parts', 'groupIds']), outputSchema: output,
  }, async ({ input, principal, signal, reauthorize }) => {
    requirePhotoAdmin(principal)
    if (typeof input.label !== 'string' || !input.label.trim() || input.label.length > 100 ||
        !validParts(input.parts) || !validGroups(input.groupIds)) fail('invalid_input', 400)
    const state = store.read(), previous = input.id ? managedVirtual(input.id, principal, state).row : null
    // Changing the underlying connection would require an atomic invalidation
    // of two source leases; create another virtual entry instead.
    if (previous && previous.sourceId !== input.source) fail('conflict', 409)
    const source = getManaged(input.source, principal, state)
    if (source.type !== 'sftp') fail('invalid_input', 400)
    if (typeof reauthorize !== 'function' || await reauthorize() !== true) fail('forbidden', 403)
    await authorizeSftpSource(source, verifyPolicy, signal)
    await ensureDependencies()
    const canonicalRoot = await resolveSftpPhotoRoot(source, input.parts, signal)
    if (await reauthorize() !== true) fail('forbidden', 403)
    const next = { id: previous?.id ?? 'photo-' + randomUUID().replaceAll('-', ''), kind: 'virtual', label: input.label.trim(),
      owner: previous?.owner ?? principal.id, sourceId: source.id, parts: [...input.parts], canonicalRoot,
      connectionBinding: connectionBinding(source), groupIds: [...input.groupIds].sort() }
    return commitSourceChange(source.id, root => {
      const current = settings(root), connection = getManaged(source.id, principal, root)
      if (!sameConnection(source, connection)) fail('conflict', 409)
      if (current.photoSources === undefined) current.photoSources = []
      if (!Array.isArray(current.photoSources) || !previous && current.photoSources.length >= 128) fail('invalid_input', 400)
      if (previous) {
        const latest = current.photoSources.find(row => row.id === previous.id && isVirtualRoot(row))
        if (!latest || JSON.stringify(latest) !== JSON.stringify(previous)) fail('conflict', 409)
      }
      if (current.photoSources.some(row => isVirtualRoot(row) && row.sourceId === source.id &&
          row.canonicalRoot === canonicalRoot && row.id !== next.id)) fail('conflict', 409)
      current.photoSources = [...current.photoSources.filter(row => row.id !== next.id), next]
      return { id: next.id, label: next.label }
    })
  })
  ctx.platformActions.register('photo-virtual-remove', {
    title: '移除虚拟相册目录', description: '移除虚拟目录及授权，不修改原文件。',
    permission: 'storage:access', readOnly: false, exposeToAi: false,
    inputSchema: object({ id: virtualId }), outputSchema: object({ ok: { type: 'boolean' } }),
  }, async ({ input, principal, reauthorize }) => {
    requirePhotoAdmin(principal)
    if (typeof reauthorize !== 'function' || await reauthorize() !== true) fail('forbidden', 403)
    const previous = managedVirtual(input.id, principal, store.read()).row
    return commitSourceChange(previous.sourceId, root => {
      const state = settings(root), latest = managedVirtual(input.id, principal, root).row
      if (JSON.stringify(latest) !== JSON.stringify(previous)) fail('conflict', 409)
      state.photoSources = state.photoSources.filter(row => row.id !== previous.id)
      return { ok: true }
    })
  })
  ctx.platformActions.register('photo-source-add', {
    title: '添加相册来源', description: '使用已授权的只读 SFTP 目录作为相册来源。', permission: 'plugins:develop',
    readOnly: false, exposeToAi: false,
    inputSchema: object({ source: { type: 'string', minLength: 1, maxLength: 128 },
      label: { type: 'string', minLength: 1, maxLength: 100 },
      parts: { type: 'array', minItems: 1, maxItems: 32, items: { type: 'string', minLength: 1, maxLength: 255 } } }),
    outputSchema: output,
  }, async ({ input, principal, signal, reauthorize }) => {
    if (!manager(principal) || !canManageVirtualPhotos(principal)) fail('forbidden', 403)
    if (typeof input?.label !== 'string' || !input.label.trim() || input.label.length > 100 || !validParts(input.parts)) fail('invalid_input', 400)
    const source = getManaged(input.source, principal)
    if (source.type !== 'sftp') fail('invalid_input', 400)
    if (typeof reauthorize !== 'function' || await reauthorize() !== true) fail('forbidden', 403)
    await authorizeSftpSource(source, verifyPolicy, signal)
    await ensureDependencies()
    // Resolve and pin the selected non-root directory without reading a file.
    const canonicalRoot = await resolveSftpPhotoRoot(source, input.parts, signal)
    if (await reauthorize() !== true) fail('forbidden', 403)
    const next = { id: 'photo-' + randomUUID().replaceAll('-', ''), label: input.label.trim(),
      owner: principal.id, sourceId: source.id, parts: [...input.parts], canonicalRoot, connectionBinding: connectionBinding(source) }
    return commitSourceChange(source.id, root => {
      const state = settings(root), current = getManaged(source.id, principal, state)
      if (!sameConnection(source, current)) fail('conflict', 409)
      if (state.photoSources === undefined) state.photoSources = []
      if (!Array.isArray(state.photoSources) || state.photoSources.length >= 128) fail('invalid_input', 400)
      state.photoSources.push(next)
      return { id: next.id, label: next.label }
    })
  })
  ctx.platformActions.register('photo-source-remove', {
    title: '移除相册来源', description: '移除相册来源设置，不修改原文件。', permission: 'plugins:develop',
    readOnly: false, exposeToAi: false, inputSchema: object({ id: { type: 'string', pattern: photoId.source } }),
    outputSchema: object({ ok: { type: 'boolean' } }),
  }, async ({ input, principal, reauthorize }) => {
    if (!manager(principal) || !canManageVirtualPhotos(principal) || typeof reauthorize !== 'function' || await reauthorize() !== true) fail('forbidden', 403)
    const state = settings(store.read()), selected = Array.isArray(state.photoSources) && state.photoSources.find(row => row.id === input.id && row.owner === principal.id)
    if (!selected) fail('not_found', 404)
    return commitSourceChange(selected.sourceId, root => {
      const current = settings(root), rows = current.photoSources
      if (!Array.isArray(rows) || !rows.some(row => row.id === input.id && row.owner === principal.id)) fail('not_found', 404)
      current.photoSources = rows.filter(row => row.id !== input.id || row.owner !== principal.id)
      return { ok: true }
    })
  })
}
