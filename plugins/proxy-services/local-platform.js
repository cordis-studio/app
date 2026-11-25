import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { access, link, lstat, mkdir, open, realpath, unlink } from 'node:fs/promises'
import { release, userInfo } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

const serviceIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
const proxyFields = ['HTTPEnable', 'HTTPProxy', 'HTTPPort', 'HTTPSEnable', 'HTTPSProxy', 'HTTPSPort', 'ExceptionsList']
const maxFileSize = 192 * 1024
const loginStates = ['enabled', 'permissionDenied', 'pending', 'unavailable']

export class LocalProxyPlatformError extends Error {
  constructor(code) {
    super(code)
    this.code = code
  }
}

function fail(code) {
  throw new LocalProxyPlatformError(code)
}

function systemEndpoint(endpoint) {
  return endpoint?.host === '127.0.0.1' && Number.isInteger(endpoint.port) &&
    endpoint.port >= 1024 && endpoint.port <= 65535
}

function validSnapshot(snapshot) {
  return snapshot && typeof snapshot === 'object' && Object.keys(snapshot).length === proxyFields.length &&
    proxyFields.every(key => {
      const value = snapshot[key]
      if (value === null) return true
      if (key === 'ExceptionsList') return Array.isArray(value) && value.every(item => typeof item === 'string')
      if (key.endsWith('Enable')) return [0, 1, true, false].includes(value)
      if (key.endsWith('Port')) return Number.isInteger(value) && value >= 0 && value <= 65535
      return typeof value === 'string'
    })
}

function selectedProxy(snapshot, endpoint) {
  const bypass = [...new Set([...(snapshot.ExceptionsList ?? []), 'localhost', '127.0.0.1', '::1'])]
  return {
    HTTPEnable: 1, HTTPProxy: endpoint.host, HTTPPort: endpoint.port,
    HTTPSEnable: 1, HTTPSProxy: endpoint.host, HTTPSPort: endpoint.port,
    ExceptionsList: bypass,
  }
}

function state(state, { available = true, enabled = false } = {}) {
  return { available, enabled, state }
}

function errorState(error) {
  return ({
    localConflict: 'conflict', localPermissionDenied: 'permissionDenied', localUnsupported: 'unsupported',
  })[error?.code] ?? 'unavailable'
}

function fileError(error) {
  if (error instanceof LocalProxyPlatformError) throw error
  if (error?.code === 'EACCES' || error?.code === 'EPERM') fail('localPermissionDenied')
  if (error?.code === 'ELOOP' || error?.code === 'EEXIST') fail('localConflict')
  fail('localUnavailable')
}

async function secureDirectory(path, uid, create = false) {
  if (create) await mkdir(path, { recursive: true, mode: 0o700 })
  const info = await lstat(path)
  if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o022) !== 0) fail('localConflict')
}

async function readOwnedFile(path, uid) {
  let handle
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const info = await handle.stat()
    if (!info.isFile() || info.uid !== uid || (info.mode & 0o077) !== 0 || info.size > maxFileSize) {
      fail('localConflict')
    }
    return { text: await handle.readFile('utf8'), info }
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    fileError(error)
  } finally {
    await handle?.close()
  }
}

async function syncDirectory(path) {
  const directory = await open(path, constants.O_RDONLY | constants.O_DIRECTORY)
  try { await directory.sync() } finally { await directory.close() }
}

async function createOwnedFile(path, text) {
  const directory = dirname(path)
  const temporary = join(directory, '.' + basename(path) + '.' + randomUUID())
  try {
    const file = await open(temporary, 'wx', 0o600)
    try {
      await file.writeFile(text, 'utf8')
      await file.sync()
    } finally {
      await file.close()
    }
    await link(temporary, path)
    await syncDirectory(directory)
  } catch (error) {
    fileError(error)
  } finally {
    await unlink(temporary).catch(() => {})
  }
}

async function removeOwnedFile(path, expected, uid) {
  try {
    const seen = await readOwnedFile(path, uid)
    if (!seen || seen.info.ino !== expected.info.ino || seen.info.dev !== expected.info.dev ||
        seen.text !== expected.text) fail('localConflict')
    await unlink(path)
    await syncDirectory(dirname(path))
  } catch (error) {
    fileError(error)
  }
}

function journalFromFile(file, driver) {
  if (!file) return null
  let entry
  try { entry = JSON.parse(file.text) } catch { fail('localConflict') }
  if (entry?.version !== 1 || entry.scope !== driver.scope || !validSnapshot(entry.before) ||
      !systemEndpoint(entry.endpoint) ||
      !isDeepStrictEqual(entry.installed, selectedProxy(entry.before, entry.endpoint))) fail('localConflict')
  return { ...entry, file }
}

export function createLocalProxyPlatform({ system, login, journalPath, uid = process.getuid?.() } = {}) {
  let writeTail = Promise.resolve()
  function queue(operation) {
    const pending = writeTail.then(operation)
    writeTail = pending.catch(() => {})
    return pending
  }

  async function readJournalFile() {
    try { await secureDirectory(dirname(journalPath), uid) } catch (error) {
      if (error?.code === 'ENOENT') return null
      fileError(error)
    }
    return readOwnedFile(journalPath, uid)
  }

  async function systemState() {
    const file = await readJournalFile()
    const journal = journalFromFile(file, system)
    const device = await system.read()
    if (!validSnapshot(device?.snapshot)) fail('localUnavailable')
    const ours = journal && isDeepStrictEqual(journal.installed, device.snapshot)
    const original = journal && isDeepStrictEqual(journal.before, device.snapshot)
    return { device, journal, ours, original }
  }

  async function systemStatus(endpoint) {
    if (!system) return state('unsupported', { available: false })
    const { device, journal, ours, original } = await systemState()
    if (!device.writable) return state('permissionDenied', { enabled: Boolean(ours), available: false })
    if (ours) {
      const ready = device.active && systemEndpoint(endpoint) && isDeepStrictEqual(journal.endpoint, endpoint)
      return state(ready ? 'enabled' : 'unavailable', { enabled: true })
    }
    if ((journal && !original) || device.blocked) return state('conflict', { available: false })
    if (!device.active || !systemEndpoint(endpoint)) return state('unavailable', { available: false })
    return state('disabled')
  }

  async function loginStatus() {
    if (!login) return state('unsupported', { available: false })
    return login.status()
  }

  async function status({ endpoint } = {}) {
    const safeStatus = operation => operation().catch(error => state(errorState(error), { available: false }))
    const [systemProxy, loginStartup] = await Promise.all([
      safeStatus(() => systemStatus(endpoint)),
      safeStatus(loginStatus),
    ])
    return { systemProxy, loginStartup }
  }

  async function exchange(before, after, requireFree) {
    await system.exchange({ before, after, requireFree })
    const actual = await system.read()
    if (!isDeepStrictEqual(actual?.snapshot, after)) fail('localConflict')
  }

  async function restore(record) {
    await exchange(record.installed, record.before, false)
    await removeOwnedFile(journalPath, record.file, uid)
  }

  async function setSystem(enabled, endpoint, authorize) {
    if (!system) fail('localUnsupported')
    const { device, journal, ours, original } = await systemState()
    if (journal && !ours && !original) fail('localConflict')
    if (enabled) {
      if (!systemEndpoint(endpoint)) fail('localProxyNotReady')
      if (ours) {
        if (!device.active || !isDeepStrictEqual(journal.endpoint, endpoint)) fail('localConflict')
        return
      }
      if (!device.writable) fail('localPermissionDenied')
      if (device.blocked) fail('localConflict')
      if (!device.active) fail('localUnavailable')
    }
    if (!enabled && !journal) return
    if (!enabled && ours && !device.writable) fail('localPermissionDenied')

    await authorize?.()
    if (original) await removeOwnedFile(journalPath, journal.file, uid)
    if (!enabled) {
      if (ours) await restore(journal)
      return
    }

    await secureDirectory(dirname(journalPath), uid, true).catch(fileError)
    const before = device.snapshot
    const installed = selectedProxy(before, endpoint)
    await createOwnedFile(journalPath, JSON.stringify({ version: 1, scope: system.scope, before, installed, endpoint }))
    let committed = false
    try {
      await system.exchange({ before, after: installed, requireFree: true })
      committed = true
      const actual = await system.read()
      if (!isDeepStrictEqual(actual?.snapshot, installed)) fail('localConflict')
    } catch (error) {
      // The helper can fail after committing, so reconcile with a fresh scoped read before removing recovery data.
      try {
        const result = await systemState()
        if (!committed && error instanceof LocalProxyPlatformError && error.code === 'localConflict') {
          await removeOwnedFile(journalPath, result.journal.file, uid)
        } else if (result.ours) await restore(result.journal)
        else if (result.original) await removeOwnedFile(journalPath, result.journal.file, uid)
      } catch { /* A later explicit disable can retry recovery. */ }
      throw error
    }
  }

  return {
    status,
    set({ feature, enabled, endpoint, authorize }) {
      return queue(async () => {
        if (typeof enabled !== 'boolean') fail('localUnavailable')
        if (feature === 'systemProxy') await setSystem(enabled, endpoint, authorize)
        else if (feature === 'loginStartup' && login) await login.set(enabled, authorize)
        else fail('localUnsupported')
        return status({ endpoint })
      })
    },
    restoreSystemProxy() {
      return queue(async () => {
        if (!system || !await readJournalFile()) return
        await setSystem(false)
      })
    },
  }
}

function callHelper(executable, args, input, sudo = false) {
  return new Promise((resolve, reject) => {
    const options = { stdio: ['pipe', 'pipe', 'ignore'], env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' } }
    const child = sudo
      ? spawn('/usr/bin/sudo', ['-n', '--', executable, ...args], options)
      : spawn(executable, args, options)
    let output = ''
    let failed = false
    const timer = setTimeout(() => { failed = true; child.kill('SIGTERM') }, 5_000)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', part => {
      if (output.length + part.length > maxFileSize) {
        failed = true
        child.kill('SIGTERM')
        return
      }
      output += part
    })
    child.stdin.on('error', () => {})
    child.once('error', () => {
      clearTimeout(timer)
      reject(new LocalProxyPlatformError('localUnavailable'))
    })
    child.once('close', code => {
      clearTimeout(timer)
      if (failed || code !== 0) {
        const error = code === 77 || (sudo && code === 1) ? 'localPermissionDenied'
          : code === 73 ? 'localConflict' : 'localUnavailable'
        reject(new LocalProxyPlatformError(error))
        return
      }
      try { resolve(JSON.parse(output)) } catch { reject(new LocalProxyPlatformError('localUnavailable')) }
    })
    child.stdin.end(input === undefined ? undefined : JSON.stringify(input))
  })
}

async function trustedExecutable(path, uid, elevated = false) {
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) fail('localUnavailable')
  const actual = await realpath(path).catch(fileError)
  const info = await lstat(actual).catch(fileError)
  if (!info.isFile() || (info.mode & 0o022) !== 0 ||
      (info.uid !== 0 && (elevated || info.uid !== uid))) fail('localConflict')
  await access(actual, constants.X_OK).catch(fileError)
  for (let parent = dirname(actual); ; parent = dirname(parent)) {
    const info = await lstat(parent).catch(fileError)
    if (!info.isDirectory() || (info.mode & 0o022) !== 0 ||
        (info.uid !== 0 && (elevated || info.uid !== uid))) fail('localConflict')
    if (dirname(parent) === parent) break
  }
  return actual
}

function plistEscape(value) {
  return value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[char])
}

function agentDefinition(label, executable) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${plistEscape(label)}</string>
  <key>ProgramArguments</key>
  <array><string>${plistEscape(executable)}</string></array>
  <key>RunAtLoad</key>
  <true/>
  <key>LimitLoadToSessionType</key>
  <string>Aqua</string>
</dict>
</plist>
`
}

export function createLoginStartupDriver({ directory, label, executable, uid, inspect, checkExecutable }) {
  const path = join(directory, label + '.plist')
  const template = agentDefinition(label, executable)
  async function readAgent() {
    await secureDirectory(dirname(directory), uid).catch(fileError)
    const info = await lstat(directory).catch(error => error.code === 'ENOENT' ? null : fileError(error))
    if (!info) return null
    await secureDirectory(directory, uid)
    const file = await readOwnedFile(path, uid)
    if (file && file.text !== template) fail('localConflict')
    return file
  }
  return {
    async status() {
      const file = await readAgent()
      if (!file) {
        await checkExecutable()
        return state('disabled')
      }
      try {
        await checkExecutable()
        const actual = await inspect(path)
        return state(loginStates.includes(actual) ? actual : 'unavailable', { enabled: true })
      } catch (error) {
        return state(errorState(error), { enabled: true })
      }
    },
    async set(enabled, authorize) {
      const file = await readAgent()
      if (enabled === Boolean(file)) return
      if (enabled) await checkExecutable()
      await authorize?.()
      if (enabled) {
        await secureDirectory(directory, uid, true).catch(fileError)
        await createOwnedFile(path, template)
      } else {
        await removeOwnedFile(path, file, uid)
      }
    },
  }
}

export function createLocalProxyPlatformFromEnv({ env = process.env, dataDirectory } = {}) {
  const uid = process.getuid?.()
  if (process.platform !== 'darwin' || uid == null || typeof dataDirectory !== 'string' ||
      !env.CORDISS_PROXY_MACOS_HELPER) return createLocalProxyPlatform()
  const helper = env.CORDISS_PROXY_MACOS_HELPER
  const scope = env.CORDISS_PROXY_SYSTEM_SERVICE_ID
  const sudo = env.CORDISS_PROXY_SYSTEM_SUDO === '1'
  const command = async (args, input, elevated = false) => {
    const executable = await trustedExecutable(helper, uid, elevated)
    return callHelper(executable, args, input, elevated)
  }
  const system = serviceIdPattern.test(scope) ? {
    scope,
    read: () => command(['system-read', scope], undefined, sudo),
    exchange: payload => command(['system-exchange', scope], payload, sudo),
  } : undefined
  const executable = env.CORDISS_PROXY_LOGIN_EXECUTABLE
  const login = uid !== 0 && Number.parseInt(release(), 10) >= 22 &&
      typeof executable === 'string' && isAbsolute(executable) &&
      !/[\x00-\x1f]/.test(executable) ? createLoginStartupDriver({
      directory: join(userInfo().homedir, 'Library', 'LaunchAgents'),
      label: 'com.cordiss.proxy.' + createHash('sha256').update(resolve(dataDirectory)).digest('hex').slice(0, 20),
      executable,
      uid,
      checkExecutable: async () => {
        // Launchd must run the exact path that was approved, with no final symlink.
        if (await trustedExecutable(executable, uid) !== executable) fail('localConflict')
        await trustedExecutable(helper, uid)
      },
      inspect: async path => (await command(['login-status', path])).state,
    }) : undefined
  return createLocalProxyPlatform({
    system, login, uid, journalPath: join(resolve(dataDirectory), 'proxy-services-local', 'system-proxy.json'),
  })
}
