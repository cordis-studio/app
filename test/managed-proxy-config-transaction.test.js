import assert from 'node:assert/strict'
import { lstat, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { hash } from 'bcryptjs'
import { randomUUID } from 'node:crypto'
import { beginFreshConfig, beginManagedConfig, recoverFreshConfig, recoverManagedConfig } from '../plugins/model-services/managed-proxy-config-transaction.js'

const password = 'synthetic-management-secret'
const original = `tls:\n  enable: false\nmanagement:\n  secret-key: ${password}\noauth:\n  auth-dir: /old/auth\n`
const candidate = `tls:\n  enable: false\nserver:\n  tls:\n    enable: true\n    cert: /private/cert\n    key: /private/key\nmanagement:\n  secret-key: ${password}\noauth:\n  auth-dir: /new/auth\n`
async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'cordiss-config-transaction-'))
  const config = join(directory, 'config.yaml')
  await writeFile(config, original, { mode: 0o600 })
  t.after(() => rm(directory, { recursive: true, force: true }))
  return { directory, config }
}
async function assertClean(directory) {
  assert.deepEqual((await readdir(directory)).filter(name => name.startsWith('.proxy-config-')), [])
}

test('failed startup restores exact old config after verified bcrypt rewrite', async t => {
  const f = await fixture(t), transaction = await beginManagedConfig(f.directory, original, candidate, password)
  assert.equal((await lstat(join(f.directory, '.proxy-config-backup'))).mode & 0o777, 0o600)
  await transaction.arm(987654)
  const hashed = await hash(password, 4)
  await writeFile(f.config, candidate.replace(password, hashed))
  await transaction.rollback(true)
  assert.equal(await readFile(f.config, 'utf8'), original)
  await assertClean(f.directory)
})

test('wrong bcrypt or additional changes preserve recovery files and never overwrite config', async t => {
  const f = await fixture(t), transaction = await beginManagedConfig(f.directory, original, candidate, password)
  await transaction.arm(987654)
  const changed = candidate.replace(password, await hash('different-synthetic-secret', 4))
  await writeFile(f.config, changed)
  await assert.rejects(transaction.rollback(true), /recovery required/)
  assert.equal(await readFile(f.config, 'utf8'), changed)
  assert.equal(await readFile(join(f.directory, '.proxy-config-backup'), 'utf8'), original)
})

test('recovery blocks on a live or unverified armed child, then restores once known gone', async t => {
  const f = await fixture(t), transaction = await beginManagedConfig(f.directory, original, candidate, password)
  await transaction.arm(987654)
  await assert.rejects(recoverManagedConfig(f.directory, password, () => false), /recovery required/)
  assert.equal(await readFile(f.config, 'utf8'), candidate)
  await recoverManagedConfig(f.directory, password, () => true)
  assert.equal(await readFile(f.config, 'utf8'), original)
  await assertClean(f.directory)
})

test('prepared recovery restores original config before waiting child is allowed to exec', async t => {
  const f = await fixture(t)
  await beginManagedConfig(f.directory, original, candidate, password)
  await recoverManagedConfig(f.directory, password)
  assert.equal(await readFile(f.config, 'utf8'), original)
  await assertClean(f.directory)
})

test('successful transaction preserves upstream management changes and removes snapshots', async t => {
  const f = await fixture(t), transaction = await beginManagedConfig(f.directory, original, candidate, password)
  await transaction.arm(987654)
  const changed = candidate + 'routing:\n  retry: 7\n'
  await writeFile(f.config, changed)
  await transaction.commit()
  assert.equal(await readFile(f.config, 'utf8'), changed)
  await assertClean(f.directory)
})

test('fresh recovery removes only its own uncommitted config after crash', async t => {
  const f = await fixture(t), id = randomUUID()
  const fresh = await beginFreshConfig(f.directory, id, original)
  await fresh.setCandidate(candidate)
  const transaction = await beginManagedConfig(f.directory, original, candidate, password)
  await transaction.arm(987654); await transaction.commit()
  await writeFile(f.config, candidate.replace(password, await hash(password, 4)))
  await recoverFreshConfig(f.directory, { upstreams: [] })
  await assert.rejects(lstat(f.config), { code: 'ENOENT' })
  await assert.rejects(lstat(join(f.directory, '.proxy-fresh-config')), { code: 'ENOENT' })
})

test('fresh recovery retains a committed matching source and blocks conflicting changes', async t => {
  const f = await fixture(t), id = randomUUID()
  const fresh = await beginFreshConfig(f.directory, id, original)
  await fresh.setCandidate(candidate)
  const transaction = await beginManagedConfig(f.directory, original, candidate, password)
  await transaction.arm(987654); await transaction.commit()
  await recoverFreshConfig(f.directory, { managedProxy: { sourceId: id, managementKey: password } })
  assert.equal(await readFile(f.config, 'utf8'), candidate)
  const second = await beginFreshConfig(f.directory, randomUUID(), original)
  await second.setCandidate(candidate)
  await assert.rejects(recoverFreshConfig(f.directory, { managedProxy: { sourceId: id, managementKey: password } }),
    { code: 'managed_proxy_recovery_required' })
  assert.equal(await readFile(f.config, 'utf8'), candidate)
})
