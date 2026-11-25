// Test-only child process. Every path and credential is supplied by the
// temporary fixture; it never reads the application's data directory.
import { existsSync, mkdirSync, renameSync, rmdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Readable } from 'node:stream'
import identity, { openIdentityStore } from '@personal-platform/identity-plugin'
import { createHost, httpResponse } from '../../../../src/host.js'
import { createStorageRoutesPlugin } from '../../src/routes.js'
import { createStorageService } from '../../src/storage.js'

function signal(event, extra = {}) {
  process.send?.({ event, ...extra })
}

function waitForMarker(path) {
  const shared = new Int32Array(new SharedArrayBuffer(4))
  const deadline = Date.now() + 15000
  while (!existsSync(path)) {
    if (Date.now() >= deadline) throw new Error('Test barrier timed out')
    Atomics.wait(shared, 0, 0, 10)
  }
}

async function hostProcess(config) {
  const service = await createStorageService({ directory: join(config.directory, 'storage') })
  const host = await createHost()
  const address = await host.listen(config.port ?? 0)
  const origin = `http://${address.address}:${address.port}`
  let guard
  let mode = config.mode
  await host.mountPlugin('identity', identity, {
    databasePath: config.databasePath, origin, origins: [origin], resolveRequestOrigin: host.resolveRequestOrigin, respond: httpResponse,
    onLockedSession: value => { guard = value },
  })
  await host.mountPlugin('storage', createStorageRoutesPlugin({
    storage: service, origin, respond: httpResponse,
    verifyPrincipal: principal => host.context.get('platformRefreshPrincipal', false)?.(principal) ?? null,
    acquireLockedSession(principal) {
      signal('guard-attempt')
      if (!guard) throw new Error('Missing identity guard')
      const lease = guard(principal)
      if (mode === 'async-provider') {
        mode = undefined
        return Promise.resolve(lease)
      }
      if (mode === 'before') {
        signal('locked-before')
        waitForMarker(config.marker)
      }
      if (mode === 'rename-failure') {
        // Temporarily make only the inventory target unreplaceable. Restore
        // it in the same critical section after the real rename fails.
        mode = undefined
        const path = join(config.directory, 'storage', 'inventory.json')
        const backup = path + '.test-backup'
        renameSync(path, backup)
        mkdirSync(path)
        return { principal: lease.principal, release() {
          try {
            rmdirSync(path)
            renameSync(backup, path)
          } finally { lease.release() }
        } }
      }
      return { principal: lease.principal, release() {
        try {
          if (mode === 'after') {
            signal('locked-after')
            waitForMarker(config.marker)
          }
        } finally { lease.release() }
      } }
    },
  }))
  let source = config.source
  if (!source) {
    const bytes = Buffer.from('independent process source')
    source = await service.write(config.principal, 'user:' + config.principal.id, {
      name: 'source.txt', size: bytes.length, body: Readable.from(bytes),
    })
  }
  signal('ready', { origin, source })
  process.on('message', async message => {
    if (message?.event !== 'stop') return
    try {
      await host.close()
      await service.close()
      signal('stopped')
      process.disconnect()
    } catch (error) {
      signal('error', { message: error.stack })
      process.disconnect()
    }
  })
}

function writerProcess(config) {
  const db = new DatabaseSync(config.databasePath)
  try {
    db.exec('PRAGMA busy_timeout = 10000; PRAGMA foreign_keys = ON')
    signal('writer-attempt')
    db.exec('BEGIN IMMEDIATE')
    signal('writer-locked')
    if (config.removePermissions) {
      const row = db.prepare('SELECT permissions FROM groups WHERE id = ?').get(config.groupId)
      const next = JSON.parse(row.permissions).filter(value => !config.removePermissions.includes(value))
      db.prepare('UPDATE groups SET permissions = ? WHERE id = ?').run(JSON.stringify(next), config.groupId)
    } else if (config.setPermissions) {
      db.prepare('UPDATE groups SET permissions = ? WHERE id = ?')
        .run(JSON.stringify(config.setPermissions), config.groupId)
    } else if (config.sessionDigest) {
      db.prepare('DELETE FROM sessions WHERE digest = ?').run(config.sessionDigest)
    }
    signal('writer-prepared')
    if (config.marker) waitForMarker(config.marker)
    db.exec('COMMIT')
    signal('writer-committed')
  } finally {
    db.close()
  }
  process.disconnect()
}

function identityWriterProcess(config) {
  const store = openIdentityStore({ databasePath: config.databasePath })
  try {
    const actor = store.resolveSession(config.token)
    if (!actor) throw new Error('Fixture identity session is unavailable')
    signal('writer-ready')
    waitForMarker(config.marker)
    signal('writer-attempt')
    store.updateGroup(actor, { id: config.groupId, permissions: config.permissions })
    signal('writer-committed')
  } finally { store.close() }
  process.disconnect()
}

process.once('message', config => {
  Promise.resolve().then(() => config.role === 'host' ? hostProcess(config)
    : config.role === 'identity-writer' ? identityWriterProcess(config) : writerProcess(config))
    .catch(error => {
      signal('error', { message: error.stack })
      process.exitCode = 1
      process.disconnect()
    })
})
