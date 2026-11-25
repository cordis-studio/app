import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, readFile, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { compare } from 'bcryptjs'
import { parseDocument } from 'yaml'
import { managedProxyError } from './managed-proxy-errors.js'

const digest = text => createHash('sha256').update(text).digest('hex')
const safeHash = /^\$2[aby]\$(0[4-9]|1[0-2])\$[./A-Za-z0-9]{53}$/
const problem = () => managedProxyError('managed_proxy_recovery_required', 'Managed proxy configuration recovery required')

function files(directory) {
  return { config: join(directory, 'config.yaml'), backup: join(directory, '.proxy-config-backup'),
    candidate: join(directory, '.proxy-config-candidate'), journal: join(directory, '.proxy-config-journal'),
    fresh: join(directory, '.proxy-fresh-config') }
}
async function readOptional(path) {
  try {
    const info = await lstat(path)
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || (info.mode & 0o077) !== 0) throw problem()
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      const actual = await handle.stat()
      if (actual.dev !== info.dev || actual.ino !== info.ino || !actual.isFile() || actual.nlink !== 1) throw problem()
      return await handle.readFile('utf8')
    } finally { await handle.close() }
  } catch (error) { if (error?.code === 'ENOENT') return null; throw error }
}
async function syncDirectory(directory) {
  const handle = await open(directory, 'r')
  try { await handle.sync() } finally { await handle.close() }
}
async function createPrivate(path, text) {
  const handle = await open(path, 'wx', 0o600)
  try { await handle.writeFile(text); await handle.sync() } finally { await handle.close() }
}
async function replacePrivate(path, text, directory) {
  const temporary = join(directory, `.proxy-config-write-${randomUUID()}`)
  try { await createPrivate(temporary, text); await rename(temporary, path); await syncDirectory(directory) }
  finally { await rm(temporary, { force: true }).catch(() => {}) }
}
function yamlValue(text) {
  const doc = parseDocument(text)
  if (doc.errors.length) throw problem()
  const value = doc.toJS({ maxAliasCount: 100 })
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw problem()
  return value
}
async function matchesExpectedOrVerifiedHash(current, expected, managementKey) {
  if (current === expected) return true
  const actual = yamlValue(current), prior = yamlValue(expected)
  if (isDeepStrictEqual(actual, prior)) return true
  // v8 takes precedence over the v0 root alias. A second changed alias or any
  // other modified configuration value makes the transaction unrecoverable.
  const group = prior.management?.['secret-key'] !== undefined ? 'management' : 'remote-management'
  const initial = prior[group]?.['secret-key'], hashed = actual[group]?.['secret-key']
  if (typeof managementKey !== 'string' || !managementKey || Buffer.byteLength(managementKey, 'utf8') > 72 ||
      initial !== managementKey || typeof hashed !== 'string' || !safeHash.test(hashed)) return false
  if (!await compare(managementKey, hashed)) return false
  actual[group]['secret-key'] = initial
  return isDeepStrictEqual(actual, prior)
}

// Only for a configuration created exclusively by the current failed fresh
// install, after its child is known to have exited and before state creation.
export async function discardFreshConfig(directory, before, candidate, managementKey) {
  const path = files(directory).config
  const current = await readOptional(path)
  if (current === null) return
  if (current !== before && (!candidate || !await matchesExpectedOrVerifiedHash(current, candidate, managementKey))) throw problem()
  await rm(path)
  await syncDirectory(directory)
}

export async function beginFreshConfig(directory, sourceId, before) {
  if (typeof sourceId !== 'string' || !/^[a-f0-9-]{36}$/.test(sourceId) || typeof before !== 'string') throw problem()
  const path = files(directory).fresh
  const marker = { version: 1, sourceId, before, candidate: null }
  await createPrivate(path, JSON.stringify(marker))
  await syncDirectory(directory)
  return {
    async setCandidate(candidate) {
      marker.candidate = candidate
      await replacePrivate(path, JSON.stringify(marker), directory)
    },
    async clear() { await rm(path, { force: true }); await syncDirectory(directory) },
  }
}

// Recover only after any recorded child PID has been checked separately.
export async function recoverFreshConfig(directory, state) {
  const path = files(directory).fresh
  const text = await readOptional(path)
  if (text === null) return
  if (Buffer.byteLength(text, 'utf8') > 16 * 1024 * 1024) throw problem()
  let marker
  try { marker = JSON.parse(text) } catch { throw problem() }
  if (marker?.version !== 1 || typeof marker.before !== 'string' ||
      typeof marker.sourceId !== 'string' || !/^[a-f0-9-]{36}$/.test(marker.sourceId) ||
      !(marker.candidate === null || typeof marker.candidate === 'string')) throw problem()
  const config = yamlValue(marker.before)
  const managementKey = config.management?.['secret-key']
  if (typeof managementKey !== 'string' || !managementKey) throw problem()
  await recoverManagedConfig(directory, managementKey)
  const current = await readOptional(files(directory).config)
  if (state?.managedProxy) {
    if (state.managedProxy.sourceId !== marker.sourceId || state.managedProxy.managementKey !== managementKey || current === null ||
        current !== marker.before && (!marker.candidate || !await matchesExpectedOrVerifiedHash(current, marker.candidate, managementKey))) throw problem()
  } else if (current !== null) await discardFreshConfig(directory, marker.before, marker.candidate, managementKey)
  await rm(path)
  await syncDirectory(directory)
}
function processIsGone(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false
  try { process.kill(pid, 0); return false } catch (error) { return error?.code === 'ESRCH' }
}
async function removeArtifacts(paths, directory) {
  await rm(paths.backup, { force: true })
  await rm(paths.candidate, { force: true })
  await rm(paths.journal, { force: true })
  await syncDirectory(directory)
}

// The caller guarantees one writer in an owner-only data directory and that
// the child cannot exec until its PID has been durably marked as armed.
export async function recoverManagedConfig(directory, managementKey, isGone = processIsGone) {
  const paths = files(directory)
  const [before, candidate, journalText, current] = await Promise.all([
    readOptional(paths.backup), readOptional(paths.candidate), readOptional(paths.journal), readOptional(paths.config),
  ])
  if (before === null && candidate === null && journalText === null) return
  if (journalText === null) {
    // Crash while preparing snapshots, before the journal was published.
    if (before !== null && current === before) { await removeArtifacts(paths, directory); return }
    throw problem()
  }
  let journal
  try { journal = JSON.parse(journalText) } catch { throw problem() }
  if (!journal || journal.version !== 1 || !['prepared', 'armed', 'committed'].includes(journal.phase)) throw problem()
  if (journal.phase !== 'prepared' && !isGone(journal.childPid)) throw problem()
  if (journal.phase === 'committed') {
    if (current === null) throw problem()
    await removeArtifacts(paths, directory); return
  }
  if (before === null || candidate === null || digest(before) !== journal.before || digest(candidate) !== journal.candidate || current === null) throw problem()
  if (current !== before && !await matchesExpectedOrVerifiedHash(current, candidate, managementKey)) throw problem()
  if (current !== before) await replacePrivate(paths.config, before, directory)
  await removeArtifacts(paths, directory)
}

export async function beginManagedConfig(directory, before, candidate, managementKey) {
  const paths = files(directory)
  if (await readOptional(paths.config) !== before || await readOptional(paths.backup) !== null ||
      await readOptional(paths.candidate) !== null || await readOptional(paths.journal) !== null) throw problem()
  const journal = { version: 1, phase: 'prepared', before: digest(before), candidate: digest(candidate) }
  let prepared = false
  try {
    await createPrivate(paths.backup, before)
    await createPrivate(paths.candidate, candidate)
    await createPrivate(paths.journal, JSON.stringify(journal))
    await syncDirectory(directory)
    prepared = true
    await replacePrivate(paths.config, candidate, directory)
  } catch (error) {
    // Once the journal exists, a later recovery owns cleanup and rollback.
    if (!prepared && await readOptional(paths.config) === before) await removeArtifacts(paths, directory).catch(() => {})
    throw error
  }
  return {
    async arm(childPid) {
      if (!Number.isSafeInteger(childPid) || childPid < 1 || journal.phase !== 'prepared') throw problem()
      journal.phase = 'armed'; journal.childPid = childPid
      await replacePrivate(paths.journal, JSON.stringify(journal), directory)
    },
    async commit() {
      if (journal.phase !== 'armed') throw problem()
      journal.phase = 'committed'
      await replacePrivate(paths.journal, JSON.stringify(journal), directory)
      await removeArtifacts(paths, directory)
    },
    // Only invoke after confirmed child exit; recovery rejects uncertain PIDs.
    async rollback(childExited) {
      if (!childExited) throw problem()
      await recoverManagedConfig(directory, managementKey, () => true)
    },
  }
}
