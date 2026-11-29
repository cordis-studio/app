import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const sourceId = /^[a-z][a-z0-9-]{0,39}$/
const intervals = new Set([1, 6, 12, 24, 168])
const maxEntries = 100000
const badName = /[/\\\p{Cc}\p{Cs}]/u
const has = (principal, permission) => (principal.permissions ?? []).includes(permission) ||
  (principal.permissions ?? []).includes(`${permission}:user:${principal.id}`)
const fail = (code, status = 400) => { throw Object.assign(new Error(code), { code, status }) }
const safeName = value => typeof value === 'string' && value.trim() && value !== '.' && value !== '..' &&
  !badName.test(value) && Buffer.byteLength(value) <= 255
const publicPlan = plan => ({ id: plan.id, folderId: plan.folderId, name: plan.name, sourceId: plan.sourceId,
  intervalHours: plan.intervalHours, enabled: plan.enabled, nextAt: plan.nextAt, lastStatus: plan.lastStatus ?? null,
  lastFinishedAt: plan.lastFinishedAt ?? null })
function timestamp() { return new Date().toISOString().replace(/[:-]|\.\d{3}/g, '') + '-' + randomBytes(4).toString('hex') }
function sourceHeaders(source) {
  const password = source.password ?? (source.passwordEnv && process.env[source.passwordEnv])
  if (source.passwordEnv && !password) fail('credentials_unavailable', 503)
  return source.username ? { Authorization: 'Basic ' + Buffer.from(source.username + ':' + (password ?? '')).toString('base64') } : {}
}
function davUrl(source, segments, directory = false) {
  const base = new URL(source.url)
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash ||
      segments.some(name => !safeName(name))) fail('invalid_input')
  const prefix = base.pathname.replace(/\/+$/, '')
  base.pathname = prefix + '/' + segments.map(encodeURIComponent).join('/') + (directory ? '/' : '')
  return base
}
async function consumeResponse(response) { try { await response.body?.cancel() } catch {} }
async function mkdirDav(fetcher, source, path, signal) {
  const response = await fetcher(davUrl(source, path, true), { method: 'MKCOL', headers: sourceHeaders(source), redirect: 'error', signal })
  if (response.status !== 201) { await consumeResponse(response); fail('backup_destination_unavailable', 502) }
  await consumeResponse(response)
}
async function writeDav(fetcher, source, path, entry, input, signal, authorize) {
  const digest = createHash('sha256'); let count = 0, checked = 0
  const body = Readable.from((async function* () {
    for await (const chunk of input) {
      signal.throwIfAborted(); count += chunk.length; digest.update(chunk)
      if (count > entry.size) fail('backup_source_changed', 409)
      if (count - checked >= 1024 * 1024) { if (!await authorize()) fail('forbidden', 403); checked = count }
      yield chunk
    }
    if (count !== entry.size) fail('backup_source_changed', 409)
    if (!await authorize()) fail('forbidden', 403)
  })())
  let response
  try { response = await fetcher(davUrl(source, path), { method: 'PUT', redirect: 'error', signal, duplex: 'half',
    headers: { ...sourceHeaders(source), 'Content-Type': 'application/octet-stream', 'Content-Length': String(entry.size), 'If-None-Match': '*' }, body }) }
  finally { input.destroy() }
  if (![200, 201, 204].includes(response.status)) { await consumeResponse(response); fail('backup_destination_unavailable', 502) }
  await consumeResponse(response)
  const expected = digest.digest('hex')
  if (!await authorize()) fail('forbidden', 403)
  const verify = await fetcher(davUrl(source, path), { method: 'GET', redirect: 'error', signal,
    headers: { ...sourceHeaders(source), 'Accept-Encoding': 'identity' } })
  const length = verify.headers.get('content-length')
  if (!verify.ok || !verify.body || length !== null && (!/^\d+$/.test(length) || Number(length) !== entry.size) ||
      ![null, 'identity'].includes(verify.headers.get('content-encoding'))) { await consumeResponse(verify); fail('backup_verification_failed', 502) }
  const actual = createHash('sha256'); let read = 0
  for await (const chunk of verify.body) {
    signal.throwIfAborted(); read += chunk.byteLength; if (read > entry.size) fail('backup_verification_failed', 502)
    actual.update(chunk)
    if (read % (1024 * 1024) < chunk.byteLength && !await authorize()) fail('forbidden', 403)
  }
  if (read !== entry.size || actual.digest('hex') !== expected) fail('backup_verification_failed', 502)
  return { sha256: expected, size: entry.size }
}
async function enumerate(access, folderId, signal) {
  const queue = [{ id: folderId, path: [], depth: 0 }], seen = new Set(), folders = [], snapshots = []
  let entries = 0
  for (let cursor = 0; cursor < queue.length; cursor++) {
    signal.throwIfAborted()
    const folder = queue[cursor]
    if (seen.has(folder.id) || folder.depth > 64) fail('backup_invalid_source', 409)
    seen.add(folder.id)
    const children = await access.list(folder.id)
    if (!Array.isArray(children)) fail('backup_invalid_source', 409)
    const snapshot = children.map(item => [item.id, item.name, item.kind, item.size, item.updatedAt]).sort((a, b) => a[0].localeCompare(b[0]))
    snapshots.push({ id: folder.id, snapshot }); folders.push({ ...folder, children })
    for (const item of children) {
      if (++entries > maxEntries || !safeName(item.name) || !uuid.test(item.id) || !['file','directory'].includes(item.kind) ||
          item.kind === 'file' && (!Number.isSafeInteger(item.size) || item.size < 0)) fail('backup_invalid_source', 409)
      if (item.kind === 'directory') queue.push({ id: item.id, path: [...folder.path, item.name], depth: folder.depth + 1 })
    }
  }
  return { folders, snapshots, entries }
}
async function verifySource(access, snapshots, signal) {
  for (const item of snapshots) {
    signal.throwIfAborted()
    const children = await access.list(item.id)
    const current = children.map(row => [row.id, row.name, row.kind, row.size, row.updatedAt]).sort((a, b) => a[0].localeCompare(b[0]))
    if (JSON.stringify(current) !== JSON.stringify(item.snapshot)) fail('backup_source_changed', 409)
  }
}

export function registerCloudBackups(ctx, { store, locations, visible, sameConnection, fetcher, google, lifecycle, getBackupDelegation, respond }) {
  let timer, stopped = false, running = false, launch = null
  // This is a process-wide migration gate, not a change to the saved plans.
  // Treat unexpected configured values as paused, so typos fail closed.
  const maintenanceValue = process.env.CORDISS_CLOUD_BACKUP_MAINTENANCE
  const schedulerPaused = maintenanceValue !== undefined && maintenanceValue !== '0'
  function requireSchedulingEnabled() { if (schedulerPaused) fail('backup_maintenance', 503) }
  const active = new AbortController()
  const signal = AbortSignal.any([lifecycle.signal, active.signal])
  function plans(root) { root.cloudBackupPlans ??= []; if (!Array.isArray(root.cloudBackupPlans)) throw new Error('invalid_state'); return root.cloudBackupPlans }
  function owner(principal) {
    if (principal?.kind !== 'user' || principal.credential?.kind !== 'session' || !uuid.test(principal.id ?? '')) fail('forbidden', 403)
    return principal.id
  }
  function getSource(plan) {
    const source = locations().find(item => item.id === plan.sourceId && item.subjects?.includes(plan.ownerId))
    return source && sourceMatches(plan, source) ? source : null
  }
  function sourceMatches(plan, source) {
    return source.type === 'google-drive' ? Boolean(source.google?.grantId && source.google.grantId === plan.sourceGrant)
      : digestConnection(source) === plan.sourceGrant
  }
  function delegateAuthorized(plan, principal) {
    const actor = getBackupDelegation?.()?.resolve(plan.token)
    return Boolean(has(principal, 'storage:read') && has(principal, 'tasks:start') && actor?.kind === 'user' &&
      actor.id === plan.ownerId && has(actor, 'storage:read') && has(actor, 'tasks:start'))
  }
  function digestConnection(source) {
    return createHash('sha256').update(JSON.stringify([source.url, source.username, source.password,
      source.passwordEnv && process.env[source.passwordEnv], source.subjects])).digest('hex')
  }
  const shape = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false })
  const planSchema = shape({ id: { type: 'string' }, folderId: { type: 'string' }, name: { type: 'string' }, sourceId: { type: 'string' },
    intervalHours: { type: 'integer' }, enabled: { type: 'boolean' }, nextAt: { type: 'integer' },
    lastStatus: { anyOf: [{ type: 'null' }, { type: 'string' }] }, lastFinishedAt: { anyOf: [{ type: 'null' }, { type: 'integer' }] } })
  ctx.platformRoutes.register('backup-plans', { permission: 'storage:access' }, (request, { principal }) => {
    try {
      const id = owner(principal), query = new URL(request.url, 'http://localhost').searchParams
      if ([...query.keys()].some(key => !['folderId', 'sourceId'].includes(key)) ||
          query.getAll('folderId').length > 1 || query.getAll('sourceId').length > 1) fail('invalid_input')
      const folder = query.get('folderId')
      if (folder && !uuid.test(folder)) fail('invalid_input')
      const selectedSource = query.get('sourceId')
      if (query.has('sourceId') && !sourceId.test(selectedSource ?? '')) fail('invalid_input')
      const root = store.read()
      const source = selectedSource && locations(root).find(item => item.id === selectedSource && visible(principal, item))
      if (selectedSource && !source) fail('external_source_not_found', 404)
      return { schedulerPaused, plans: plans(root).filter(plan => plan.ownerId === id && (!folder || plan.folderId === folder) &&
        (!selectedSource || plan.sourceId === selectedSource)).map(plan => ({ ...publicPlan(plan),
        ...(source && { boundToCurrentConnection: sourceMatches(plan, source), delegateAuthorized: delegateAuthorized(plan, principal) }) })) }
    } catch (error) { return respondError(error) }
  })
  function respondError(error) { return respond(error?.status ?? 500, { error: error?.code ?? 'unavailable' }) }
  ctx.platformActions.register('create-backup-plan', { title: '创建定时备份', description: '定期将当前用户文件夹备份到已授权云盘。',
    permission: 'storage:access', readOnly: false, exposeToAi: false,
    inputSchema: shape({ folderId: { type: 'string', pattern: uuid.source }, name: { type: 'string', minLength: 1, maxLength: 255 },
      sourceId: { type: 'string', pattern: sourceId.source }, intervalHours: { type: 'integer', enum: [...intervals] } }),
    outputSchema: shape({ plan: planSchema }) }, async ({ input, principal, reauthorize }) => {
    const ownerId = owner(principal)
    requireSchedulingEnabled()
    if (!safeName(input.name) || !sourceId.test(input.sourceId) || !intervals.has(input.intervalHours)) fail('invalid_input')
    if (!has(principal, 'storage:read') || !has(principal, 'tasks:start') || !await reauthorize()) fail('forbidden', 403)
    const source = locations().find(item => item.id === input.sourceId && visible(principal, item))
    if (!source) fail('external_source_not_found', 404)
    await ctx.platformStorage.list(principal, 'user:' + ownerId, { parentId: input.folderId })
    if (!await reauthorize()) fail('forbidden', 403)
    const delegation = getBackupDelegation?.()
    if (!delegation) fail('unavailable', 503)
    const issued = delegation.create(principal, 'CordisS 定时备份 ' + randomBytes(4).toString('hex'))
    try {
      if (!await reauthorize()) fail('forbidden', 403)
      return store.update(root => {
        const current = locations(root).find(item => item.id === source.id && item.subjects?.includes(ownerId))
        if (!current || !sameConnection(current, source)) fail('external_source_conflict', 409)
        const list = plans(root)
        if (list.length >= 128 || list.filter(item => item.ownerId === ownerId).length >= 30) fail('unavailable', 503)
        const plan = { id: randomUUID(), ownerId, folderId: input.folderId, name: input.name, sourceId: source.id,
          sourceGrant: source.type === 'google-drive' ? source.google.grantId : digestConnection(source),
          intervalHours: input.intervalHours, enabled: true, nextAt: Date.now() + input.intervalHours * 3600000,
          token: issued.token, keyId: issued.key.id, lastStatus: null, lastFinishedAt: null }
        list.push(plan); return { plan: publicPlan(plan) }
      })
    } catch (error) { try { delegation.revoke(principal, issued.key.id) } catch {} throw error }
  })
  ctx.platformActions.register('remove-backup-plan', { title: '移除定时备份', description: '移除备份计划，不删除云端已有文件。',
    permission: 'storage:access', readOnly: false, exposeToAi: false, inputSchema: shape({ id: { type: 'string', pattern: uuid.source } }),
    outputSchema: shape({ ok: { const: true } }) }, async ({ input, principal, reauthorize }) => {
    const ownerId = owner(principal)
    requireSchedulingEnabled()
    if (!await reauthorize()) fail('forbidden', 403)
    const plan = plans(store.read()).find(item => item.id === input.id && item.ownerId === ownerId)
    if (!plan) fail('not_found', 404)
    const delegation = getBackupDelegation?.()
    if (!delegation) fail('unavailable', 503)
    delegation.revoke(principal, plan.keyId)
    store.update(root => { root.cloudBackupPlans = plans(root).filter(item => !(item.id === plan.id && item.ownerId === ownerId)) })
    return { ok: true }
  })
  ctx.platformActions.register('set-backup-plan', { title: '修改定时备份', description: '调整备份频率或启停计划。',
    permission: 'storage:access', readOnly: false, exposeToAi: false,
    inputSchema: shape({ id: { type: 'string', pattern: uuid.source }, enabled: { type: 'boolean' }, intervalHours: { type: 'integer', enum: [...intervals] } }),
    outputSchema: shape({ plan: planSchema }) }, async ({ input, principal, reauthorize }) => {
    const ownerId = owner(principal)
    requireSchedulingEnabled()
    if (!await reauthorize()) fail('forbidden', 403)
    return store.update(root => {
      const plan = plans(root).find(item => item.id === input.id && item.ownerId === ownerId)
      if (!plan) fail('not_found', 404)
      const delegation = getBackupDelegation?.()
      if (input.enabled && (!delegation?.resolve(plan.token) || !getSource(plan))) fail('forbidden', 403)
      plan.enabled = input.enabled; plan.intervalHours = input.intervalHours
      plan.nextAt = Date.now() + input.intervalHours * 3600000
      if (!input.enabled && plan.lastStatus !== 'running') plan.lastStatus = 'paused'
      return { plan: publicPlan(plan) }
    })
  })
  ctx.platformActions.register('set-location-backup-plan', { title: '修改定时备份', description: '调整当前位置的备份计划。',
    permission: 'storage:access', readOnly: false, exposeToAi: false,
    inputSchema: shape({ id: { type: 'string', pattern: uuid.source }, sourceId: { type: 'string', pattern: sourceId.source },
      enabled: { type: 'boolean' }, intervalHours: { type: 'integer', enum: [...intervals] } }),
    outputSchema: shape({ ok: { const: true } }) }, async ({ input, principal, reauthorize }) => {
    const ownerId = owner(principal)
    requireSchedulingEnabled()
    if (!await reauthorize()) fail('forbidden', 403)
    return store.update(root => {
      const plan = plans(root).find(item => item.id === input.id && item.ownerId === ownerId && item.sourceId === input.sourceId)
      if (!plan) fail('backup_not_found', 404)
      if (input.enabled) {
        const source = locations(root).find(item => item.id === input.sourceId && visible(principal, item))
        if (!source || !sourceMatches(plan, source) || !delegateAuthorized(plan, principal)) {
          fail('forbidden', 403)
        }
      }
      plan.enabled = input.enabled
      if (input.enabled) {
        plan.intervalHours = input.intervalHours
        plan.nextAt = Date.now() + input.intervalHours * 3600000
      }
      if (input.enabled && plan.lastStatus === 'authorization_required') plan.lastStatus = null
      if (!input.enabled && !['running', 'authorization_required'].includes(plan.lastStatus)) plan.lastStatus = 'paused'
      return { ok: true }
    })
  })
  ctx.platformActions.register('run-backup-plan', { title: '立即备份', description: '立即执行当前用户的备份计划。',
    permission: 'storage:access', readOnly: false, exposeToAi: false,
    inputSchema: shape({ id: { type: 'string', pattern: uuid.source } }), outputSchema: shape({ ok: { const: true } }) },
    async ({ input, principal, reauthorize }) => {
      const ownerId = owner(principal)
      requireSchedulingEnabled()
      if (!await reauthorize()) fail('forbidden', 403)
      store.update(root => {
        const plan = plans(root).find(item => item.id === input.id && item.ownerId === ownerId)
        if (!plan || !plan.enabled || !getBackupDelegation?.()?.resolve(plan.token) || !getSource(plan)) fail('forbidden', 403)
        plan.nextAt = Date.now()
      })
      if (!running && !stopped) { clearTimeout(timer); timer = setTimeout(tick, 0) }
      return { ok: true }
    })
  async function runPlan(plan, actor, source, taskSignal, reportProgress) {
    const namespace = 'user:' + plan.ownerId, delegation = getBackupDelegation()
    const access = { list: parentId => ctx.platformStorage.list(actor, namespace, { parentId }), read: id => ctx.platformStorage.read(actor, namespace, id) }
    const authorized = async () => {
      const current = delegation.resolve(plan.token)
      return Boolean(!taskSignal.aborted && current?.id === plan.ownerId && has(current, 'storage:read') &&
        has(current, 'tasks:start') && getSource(plan) && plans(store.read()).some(item => item.id === plan.id && item.enabled))
    }
    if (!await authorized()) fail('forbidden', 403)
    await reportProgress({ phase: 'collecting' })
    const tree = await enumerate(access, plan.folderId, taskSignal)
    if (!await authorized()) fail('forbidden', 403)
    let prefix = plan.name
    while (Buffer.byteLength(prefix) > 180) prefix = Array.from(prefix).slice(0, -1).join('')
    const rootName = prefix + ' - ' + timestamp(), remoteRoots = new Map([['', source.type === 'google-drive' ?
      await google.createFolder(source, 'root', rootName, taskSignal) : (await mkdirDav(fetcher, source, [rootName], taskSignal), [rootName])]])
    let completed = 0
    const manifestEntries = []
    for (const folder of tree.folders) {
      if (!await authorized()) fail('forbidden', 403)
      const parent = remoteRoots.get(JSON.stringify(folder.path)) ?? (folder.path.length === 0 ? remoteRoots.get('') : null)
      if (!parent) fail('backup_destination_unavailable', 502)
      for (const entry of folder.children) {
        taskSignal.throwIfAborted()
        if (!await authorized()) fail('forbidden', 403)
        if (entry.kind === 'directory') {
          const child = source.type === 'google-drive' ? await google.createFolder(source, parent, entry.name, taskSignal) :
            (await mkdirDav(fetcher, source, [...parent, entry.name], taskSignal), [...parent, entry.name])
          remoteRoots.set(JSON.stringify([...folder.path, entry.name]), child)
          manifestEntries.push({ path: [...folder.path, entry.name].join('/'), kind: 'directory' })
        } else {
          const file = await access.read(entry.id)
          if (file.entry.id !== entry.id || file.entry.name !== entry.name || file.entry.size !== entry.size || file.entry.updatedAt !== entry.updatedAt) {
            file.stream.destroy(); fail('backup_source_changed', 409)
          }
          const saved = source.type === 'google-drive' ? await google.uploadFile(source, parent, entry, file.stream, taskSignal, authorized) :
            await writeDav(fetcher, source, [...parent, entry.name], entry, file.stream, taskSignal, authorized)
          manifestEntries.push({ path: [...folder.path, entry.name].join('/'), kind: 'file', size: entry.size, sha256: saved.sha256 })
        }
        completed++; await reportProgress({ phase: 'uploading', completed, total: tree.entries })
      }
    }
    await verifySource(access, tree.snapshots, taskSignal)
    if (!await authorized()) fail('forbidden', 403)
    const marker = Buffer.from(JSON.stringify({ format: 'cordiss-cloud-backup-v1', entries: manifestEntries, finishedAt: new Date().toISOString() }))
    const markerEntry = { name: '.cordiss-complete-' + randomUUID() + '.json', size: marker.length }
    const root = remoteRoots.get('')
    if (source.type === 'google-drive') await google.uploadFile(source, root, markerEntry, Readable.from([marker]), taskSignal, authorized)
    else await writeDav(fetcher, source, [...root, markerEntry.name], markerEntry, Readable.from([marker]), taskSignal, authorized)
    return { files: tree.entries }
  }
  async function tick() {
    if (stopped || signal.aborted) return
    if (running) {
      // A task can fail its host authorization guard before our worker is entered.
      // Invalidate a stuck launch so it cannot later start a second backup.
      if (launch && !launch.started && Date.now() - launch.createdAt > 60000) {
        launch.invalidated = true
        const pending = launch
        launch = null
        running = false
        try { store.update(root => { const plan = plans(root).find(item => item.id === pending.planId)
          if (plan?.lastStatus === 'running') { plan.lastStatus = 'failed'; plan.lastFinishedAt = Date.now(); plan.nextAt = Date.now() + plan.intervalHours * 3600000 } }) } catch {}
      }
      timer = setTimeout(tick, 30000)
      return
    }
    let selected
    try {
      selected = plans(store.read()).find(plan => plan.enabled && plan.nextAt <= Date.now() && plan.lastStatus !== 'running')
      if (!selected) { timer = setTimeout(tick, 30000); return }
      const delegation = getBackupDelegation?.(), actor = delegation?.resolve(selected.token), source = getSource(selected)
      if (!actor || actor.id !== selected.ownerId || !has(actor, 'storage:read') || !has(actor, 'tasks:start') || !source) {
        store.update(root => { const plan = plans(root).find(item => item.id === selected.id); if (plan) { plan.enabled = false; plan.lastStatus = 'authorization_required' } })
      } else {
        running = true
        const execution = { planId: selected.id, createdAt: Date.now(), started: false, invalidated: false }
        launch = execution
        store.update(root => { const plan = plans(root).find(item => item.id === selected.id); if (plan) plan.lastStatus = 'running' })
        await ctx.platformTasks.start(actor, { kind: 'external-storage.backup', signal,
          async run({ signal: taskSignal, reportProgress }) {
            if (execution.invalidated) throw Object.assign(new Error('task_interrupted'), { code: 'task_interrupted' })
            execution.started = true
            let status = 'succeeded'
            try { return await runPlan(selected, actor, source, taskSignal, reportProgress) }
            catch (error) { status = ['forbidden', 'credentials_unavailable'].includes(error?.code) ? 'authorization_required' : 'failed'; throw error }
            finally {
              try { store.update(root => { const plan = plans(root).find(item => item.id === selected.id)
                if (plan) { plan.lastStatus = plan.enabled ? status : 'paused'; plan.lastFinishedAt = Date.now(); plan.nextAt = Date.now() + plan.intervalHours * 3600000
                  if (status === 'authorization_required') plan.enabled = false } }) } catch {}
              if (launch === execution) { launch = null; running = false }
            }
          } })
      }
    } catch {
      running = false; launch = null
      if (selected) try { store.update(root => { const plan = plans(root).find(item => item.id === selected.id)
        if (plan) { plan.lastStatus = 'failed'; plan.lastFinishedAt = Date.now(); plan.nextAt = Date.now() + plan.intervalHours * 3600000 } }) } catch {}
    }
    if (!stopped && !signal.aborted) timer = setTimeout(tick, 30000)
  }
  ctx.effect(() => {
    if (!schedulerPaused) {
      store.update(root => { for (const plan of plans(root)) if (plan.lastStatus === 'running') { plan.lastStatus = 'interrupted'; plan.nextAt = Date.now() + plan.intervalHours * 3600000 } })
      timer = setTimeout(tick, 1000)
    }
    return () => { stopped = true; clearTimeout(timer); active.abort() }
  }, 'scheduled cloud backups')
}
