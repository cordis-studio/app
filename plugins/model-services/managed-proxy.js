import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import { constants, createReadStream } from 'node:fs'
import { chmod, link, lstat, mkdir, mkdtemp, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { isAbsolute, join, resolve } from 'node:path'
import { isDeepStrictEqual, promisify } from 'node:util'
import { parseDocument } from 'yaml'
import { proxyBinaryPlatform, relocateProxyConfig } from './managed-proxy-migration.js'
import { createManagedIdentity } from './managed-proxy-identity.js'
import { createPinnedTransport } from './managed-pinned-transport.js'
import { beginFreshConfig, beginManagedConfig, discardFreshConfig, recoverFreshConfig, recoverManagedConfig } from './managed-proxy-config-transaction.js'
import { inspectManagedProcess, recordManagedProcess, recoverManagedProcess, releaseManagedProcess } from './managed-proxy-process.js'
import { managedProxyError } from './managed-proxy-errors.js'
import { assertManagedConfigMutation, managedConfigSnapshot, sameManagedConfig } from './managed-proxy-config-guard.js'

const run = promisify(execFile)
const version = '8.0.67'
// Release asset digests are pinned to the publisher's v8.0.67 release.
const releases = {
  'darwin-arm64': ['darwin_aarch64', 'ea5bc14e874f422b0049ada5bcc0552636340fab0fac791d7dda6af4fe70fccf'],
  'darwin-x64': ['darwin_amd64', 'ca0600e743748afd6103d1fc57be93b59b211fa88d9215e1ff3462ab58ad4214'],
  'linux-arm64': ['linux_aarch64', '716744c8e41762e4621eea841138be908c0ffbe373a31d5674331def8d700ad7'],
  'linux-x64': ['linux_amd64', '5edaf5180be7d1aa31a0aaae0fc115d715b43001b7572c69709ed155f3a7d876'],
}
const maxArchiveBytes = 40 * 1024 * 1024
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

async function freePort() {
  const listener = createServer()
  await new Promise((resolve, reject) => {
    listener.once('error', reject)
    listener.listen(0, '127.0.0.1', resolve)
  })
  const port = listener.address().port
  await new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()))
  return port
}

async function fileDigest(path) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

export function createManagedProxy({ dataDirectory, read, update, download = fetch,
  platformKey = `${process.platform}-${process.arch}`, releaseCatalog = releases, spawnProcess = spawn,
  transportFactory = createPinnedTransport, identityFactory = createManagedIdentity, startupAttempts = 75, startupDelay = 200,
  shutdownTimeout = 3000, killTimeout = 1000, configTransactionFactory = beginManagedConfig, freshConfigFactory = beginFreshConfig,
  processRelease = releaseManagedProcess }) {
  const directory = join(dataDirectory, 'model-services', 'cli-proxy')
  const legacyBinary = join(directory, `cli-proxy-api-${version}`)
  const shutdown = new AbortController()
  let child
  let unconfirmedChild
  let pendingStoppedGeneration
  let stopping
  let generation
  let syncTimer
  let queue = Promise.resolve()
  let managementQueue = Promise.resolve()
  let closed = false

  function serial(operation) {
    const pending = queue.then(operation)
    queue = pending.catch(() => {})
    return pending
  }

  function binaryPath(platform) {
    if (platform === undefined) return legacyBinary
    if (!Object.hasOwn(releases, platform) && !Object.hasOwn(releaseCatalog, platform)) throw new Error('Unsupported platform')
    return join(directory, `cli-proxy-api-${version}-${platform}`)
  }

  async function binaryPlatform(path) {
    const handle = await open(path, 'r')
    try {
      const header = Buffer.alloc(32), { bytesRead } = await handle.read(header, 0, header.length, 0)
      return proxyBinaryPlatform(header.subarray(0, bytesRead))
    } finally { await handle.close() }
  }

  async function offlineArchive(name) {
    const releaseDirectory = join(directory, 'releases')
    const path = join(releaseDirectory, `CLIProxyAPI_${version}_${name}.tar.gz`)
    let directoryInfo, fileInfo
    try { directoryInfo = await lstat(releaseDirectory) } catch (error) {
      if (error?.code === 'ENOENT') return null
      throw new Error('Offline archive unavailable')
    }
    if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink()) throw new Error('Offline archive invalid')
    try { fileInfo = await lstat(path) } catch (error) {
      if (error?.code === 'ENOENT') return null
      throw new Error('Offline archive unavailable')
    }
    if (!fileInfo.isFile() || fileInfo.isSymbolicLink() || fileInfo.nlink !== 1 ||
        fileInfo.size < 1 || fileInfo.size > maxArchiveBytes) throw new Error('Offline archive invalid')
    let handle
    try {
      handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
      const actual = await handle.stat()
      if (!actual.isFile() || actual.dev !== fileInfo.dev || actual.ino !== fileInfo.ino ||
          actual.nlink !== 1 || actual.size !== fileInfo.size) throw new Error('Offline archive invalid')
      return handle
    } catch (error) {
      await handle?.close().catch(() => {})
      if (error?.message === 'Offline archive invalid') throw error
      throw new Error('Offline archive unavailable')
    }
  }

  async function publishOfflineBinary(executable, target, digest) {
    const executableInfo = await lstat(executable)
    if (!executableInfo.isFile() || executableInfo.isSymbolicLink() || executableInfo.nlink !== 1) throw new Error('Invalid proxy executable')
    try {
      // The stage and target are on the same filesystem: link is atomic and never replaces an existing target.
      await link(executable, target)
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      let handle
      try {
        const info = await lstat(target)
        if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size !== executableInfo.size ||
            (info.mode & 0o777) !== 0o700) throw new Error()
        handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW)
        const actual = await handle.stat()
        if (!actual.isFile() || actual.dev !== info.dev || actual.ino !== info.ino || actual.nlink !== 1 ||
            actual.size !== info.size || (actual.mode & 0o777) !== 0o700) throw new Error()
        const hash = createHash('sha256')
        for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk)
        if (hash.digest('hex') !== digest) throw new Error()
      } catch { throw new Error('Offline proxy target already exists') }
      finally { await handle?.close().catch(() => {}) }
    }
  }

  async function publishOfflineReference(source, target) {
    const info = await lstat(source)
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) throw new Error('Invalid proxy reference')
    try { await link(source, target) } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      const existing = await lstat(target)
      if (!existing.isFile() || existing.isSymbolicLink() || existing.nlink !== 1 || existing.size !== info.size ||
          await fileDigest(target) !== await fileDigest(source)) throw new Error('Offline proxy reference already exists')
    }
  }

  async function install(signal, { target, expectedDigest, references = false }) {
    const release = releaseCatalog[platformKey]
    if (!release) throw new Error('Unsupported platform')
    await mkdir(directory, { recursive: true, mode: 0o700 })
    await chmod(directory, 0o700)
    const stage = await mkdtemp(join(directory, '.install-'))
    let localArchive
    try {
      const [name, expected] = release
      if (!/^[a-z0-9_]+$/.test(name) || !/^[a-f0-9]{64}$/.test(expected)) throw new Error('Unsupported platform')
      const url = `https://github.com/router-for-me/CLIProxyAPI/releases/download/v${version}/CLIProxyAPI_${version}_${name}.tar.gz`
      const combinedSignal = AbortSignal.any([shutdown.signal, signal, AbortSignal.timeout(90_000)].filter(Boolean))
      if (platformKey === 'linux-arm64') localArchive = await offlineArchive(name)
      combinedSignal.throwIfAborted()
      let body
      if (localArchive) body = localArchive.createReadStream({ autoClose: false, signal: combinedSignal })
      else {
        const response = await download(url, { signal: combinedSignal })
        if (!response.ok || !response.body || Number(response.headers.get('content-length')) > maxArchiveBytes) throw new Error('Download failed')
        body = response.body
      }
      const archive = join(stage, 'package.tar.gz')
      const output = await open(archive, 'wx', 0o600)
      const hash = createHash('sha256')
      let size = 0
      try {
        for await (const chunk of body) {
          size += chunk.byteLength
          if (size > maxArchiveBytes) throw new Error('Download too large')
          hash.update(chunk)
          await output.writeFile(chunk)
        }
        await output.sync()
      } finally { await output.close() }
      if (hash.digest('hex') !== expected) throw new Error(localArchive ? 'Offline archive checksum mismatch' : 'Download checksum mismatch')
      await run('tar', ['-xzf', archive, '-C', stage, 'cli-proxy-api', 'LICENSE', 'config.example.yaml'], { timeout: 30_000, maxBuffer: 64 * 1024 })
      const executable = join(stage, 'cli-proxy-api')
      if (localArchive) {
        const info = await lstat(executable)
        if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1) throw new Error('Invalid proxy executable')
      }
      const digest = await fileDigest(executable)
      if (expectedDigest && digest !== expectedDigest) throw new Error('Installed proxy changed')
      const detectedPlatform = await binaryPlatform(executable)
      if (detectedPlatform && detectedPlatform !== platformKey) throw new Error('Proxy platform mismatch')
      await chmod(executable, 0o700)
      if (localArchive && !expectedDigest) await publishOfflineBinary(executable, target, digest)
      else await rename(executable, target)
      if (references) {
        if (localArchive) {
          await publishOfflineReference(join(stage, 'LICENSE'), join(directory, 'LICENSE'))
          await publishOfflineReference(join(stage, 'config.example.yaml'), join(directory, 'config.template.yaml'))
        } else {
          await rename(join(stage, 'LICENSE'), join(directory, 'LICENSE'))
          await rename(join(stage, 'config.example.yaml'), join(directory, 'config.template.yaml'))
        }
      }
      return digest
    } finally {
      await localArchive?.close().catch(() => {})
      await rm(stage, { recursive: true, force: true })
    }
  }

  async function ensureInstalled(settings, signal) {
    if (settings.version !== version || !/^[a-f0-9]{64}$/.test(settings.binaryDigest ?? '')) throw new Error('Invalid installed proxy version')
    const previousPath = binaryPath(settings.binaryPlatform)
    let digest
    try { digest = await fileDigest(previousPath) } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
    const previousPlatform = settings.binaryPlatform ?? (digest === settings.binaryDigest ? await binaryPlatform(previousPath) : null)
    if (previousPlatform && previousPlatform !== platformKey) {
      if (digest && digest !== settings.binaryDigest) throw new Error('Installed proxy changed')
      const nextPath = binaryPath(platformKey)
      const nextDigest = await install(signal, { target: nextPath })
      return { binary: nextPath, settings: { ...settings, binaryPlatform: platformKey, binaryDigest: nextDigest }, migrated: true }
    }
    if (digest !== settings.binaryDigest) {
      // A missing or damaged same-platform executable is replaced only if the
      // pinned release yields the already-recorded executable digest.
      await install(signal, { target: previousPath, expectedDigest: settings.binaryDigest })
    }
    return { binary: previousPath, settings }
  }

  async function prepareExistingConfig(settings, { skipFreshRecovery = false } = {}) {
    await recoverManagedProcess(directory)
    if (!skipFreshRecovery) await recoverFreshConfig(directory, read())
    await recoverManagedConfig(directory, settings.managementKey)
    const path = join(directory, 'config.yaml')
    const before = await readFile(path, 'utf8')
    const change = relocateProxyConfig(before, directory)
    async function verifyAuth() {
      if (typeof change.authPath !== 'string' || !change.authPath || change.authPath.startsWith('~') ||
          /^[A-Za-z]:[\\/]/.test(change.authPath)) throw new Error('Migrated authorization directory unavailable')
      const authPath = isAbsolute(change.authPath) ? change.authPath : resolve(directory, change.authPath)
      let authInfo
      try { authInfo = await stat(authPath) } catch { throw new Error('Migrated authorization directory unavailable') }
      if (!authInfo.isDirectory()) throw new Error('Migrated authorization directory unavailable')
    }
    if (change.needsAuth) await verifyAuth()
    const configInfo = await lstat(path)
    if (!configInfo.isFile()) throw new Error('Managed proxy configuration is not a regular file')
    let transaction, candidateText
    return {
      verifyAuth,
      async apply(identity, freshMarker) {
        if (await readFile(path, 'utf8') !== before) throw new Error('Managed proxy configuration changed')
        const document = parseDocument(change.text)
        if (document.errors.length) throw new Error('Invalid proxy configuration')
        const host = document.getIn(['server', 'host']) ?? document.get('host')
        const port = document.getIn(['server', 'port']) ?? document.get('port')
        if (host !== '127.0.0.1' || port !== settings.port) throw new Error('Managed proxy listener configuration changed')
        document.setIn(['server', 'tls', 'enable'], true)
        document.setIn(['server', 'tls', 'cert'], identity.certificatePath)
        document.setIn(['server', 'tls', 'key'], identity.privateKeyPath)
        candidateText = document.toString()
        await freshMarker?.setCandidate(candidateText)
        transaction = await configTransactionFactory(directory, before, candidateText, settings.managementKey)
      },
      get candidateText() { return candidateText },
      async arm(pid) { if (!transaction) throw new Error('Managed proxy configuration changed'); await transaction.arm(pid) },
      async commit() { if (!transaction) throw new Error('Managed proxy configuration changed'); await transaction.commit() },
      async rollback(childExited) { if (transaction) await transaction.rollback(childExited) },
    }
  }

  async function performStop() {
    clearInterval(syncTimer)
    syncTimer = undefined
    const process = child ?? unconfirmedChild
    child = undefined
    const previous = generation ?? pendingStoppedGeneration
    generation = undefined
    previous?.transport.close()
    async function waitForExit(timeout) {
      if (process.exitCode !== null || process.signalCode !== null) return
      await new Promise(resolve => {
        const timer = setTimeout(() => { process.off('exit', onExit); resolve() }, timeout)
        function onExit() { clearTimeout(timer); resolve() }
        process.once('exit', onExit)
      })
    }
    if (process && process.exitCode === null && process.signalCode === null) {
      try { process.kill('SIGTERM') } catch { /* absence of confirmation remains a failure */ }
      await waitForExit(shutdownTimeout)
      if (process.exitCode === null && process.signalCode === null) {
        try { process.kill('SIGKILL') } catch { /* do not assume a failed signal stopped the child */ }
        await waitForExit(killTimeout)
      }
    }
    if (process && process.exitCode === null && process.signalCode === null) {
      unconfirmedChild = process
      pendingStoppedGeneration = previous
      process.once('exit', () => {
        if (unconfirmedChild === process) unconfirmedChild = undefined
      })
      return { exited: false, cleaned: false }
    }
    if (unconfirmedChild === process) unconfirmedChild = undefined
    let cleaned = true, identityCleaned = true
    try { await previous?.identity.dispose() } catch { cleaned = false; identityCleaned = false }
    // Keep the durable process record if private identity cleanup failed.
    if (identityCleaned && previous?.leaseRecorded) try { await processRelease(directory, previous.id) } catch { cleaned = false }
    pendingStoppedGeneration = cleaned ? undefined : previous
    return { exited: true, cleaned }
  }

  function stop() {
    if (!stopping) stopping = performStop().finally(() => { stopping = undefined })
    return stopping
  }

  function stopError(result) {
    if (!result.exited) return managedProxyError('managed_proxy_shutdown_unconfirmed', 'Managed proxy shutdown unconfirmed')
    if (!result.cleaned) return managedProxyError('managed_proxy_recovery_required', 'Managed proxy cleanup requires recovery')
    return null
  }

  function assertReady(source, state) {
    const current = generation
    if (!current || !current.ready || !child || child !== current.child || child.exitCode !== null || child.signalCode !== null || closed) {
      throw managedProxyError('managed_proxy_unavailable', 'Managed proxy unavailable')
    }
    const settings = state?.managedProxy
    const live = Array.isArray(state?.upstreams) && state.upstreams.find(row => row.id === current.sourceId && row.managed && row.enabled)
    if (!source?.managed || source.enabled === false || source.id !== current.sourceId || source.provider !== 'cli-proxy' ||
        !live || live.provider !== 'cli-proxy' ||
        settings?.sourceId !== current.sourceId || settings.enabled === false || settings.port !== current.port ||
        settings.version !== current.version || settings.binaryDigest !== current.binaryDigest || settings.binaryPlatform !== current.binaryPlatform ||
        settings.apiKey !== current.apiKey || settings.managementKey !== current.managementKey ||
        source.baseUrl !== live.baseUrl || source.managementUrl !== live.managementUrl ||
        source.credential !== live.credential || source.managementCredential !== live.managementCredential ||
        source.credential !== current.apiKey || source.managementCredential !== current.managementKey ||
        new URL(source.baseUrl).origin !== current.endpoint || new URL(source.managementUrl).origin !== current.endpoint) {
      throw managedProxyError('managed_proxy_unavailable', 'Managed proxy changed')
    }
    return current.id
  }

  async function fetchFor(source, input, init = {}) {
    assertReady(source, read())
    const current = generation
    const request = new Request(input, init)
    const target = new URL(request.url)
    if (target.origin !== current.endpoint) throw new Error('Managed proxy target changed')
    let decoded = target.pathname, onceDecoded
    try {
      for (let count = 0; count < 3; count++) {
        const next = decodeURIComponent(decoded)
        if (count === 0) onceDecoded = next
        if (next === decoded) break
        decoded = next
      }
    } catch { throw managedProxyError('managed_proxy_protected_field', 'Invalid managed proxy request path') }
    if (!/^\/v[08]\/management(?:\/|$)/.test(decoded) || ['GET', 'HEAD'].includes(request.method)) {
      return current.transport.fetch(request)
    }
    if (!/^\/v[08]\/management(?:\/|$)/.test(onceDecoded ?? decoded)) {
      throw managedProxyError('managed_proxy_protected_field', 'Invalid managed proxy request path')
    }
    const pending = managementQueue.then(async () => {
      assertReady(source, read())
      if (generation !== current) throw managedProxyError('managed_proxy_unavailable', 'Managed proxy changed')
      const config = await readFile(join(directory, 'config.yaml'), 'utf8')
      if (!sameManagedConfig(config, current.protectedConfig)) throw managedProxyError('managed_proxy_recovery_required', 'Managed proxy configuration changed')
      await assertManagedConfigMutation(request, config, current.protectedConfig)
      let outgoing = request
      const path = decodeURIComponent(target.pathname)
      if (/^\/v8\/management\/config(?:\.yaml|\/|$)/.test(path)) {
        const tag = `"${createHash('sha256').update(config).digest('hex')}"`
        const supplied = request.headers.get('if-match')
        if (supplied && supplied !== '*' && !supplied.split(',').map(value => value.trim()).includes(tag)) {
          return new Response(null, { status: 412 })
        }
        const headers = new Headers(request.headers)
        headers.set('if-match', tag)
        outgoing = new Request(request, { headers })
      }
      const response = await current.transport.fetch(outgoing)
      let valid = false
      try { valid = sameManagedConfig(await readFile(join(directory, 'config.yaml'), 'utf8'), current.protectedConfig) } catch { /* fail closed */ }
      if (!valid) {
        try { await response.body?.cancel() } catch { /* fail closed */ }
        if (generation === current) {
          const error = stopError(await stop())
          if (error) throw error
        }
        throw managedProxyError('managed_proxy_protected_field', 'Managed proxy configuration changed')
      }
      return response
    })
    managementQueue = pending.catch(() => {})
    return pending
  }

  async function syncModels() {
    if (closed || !child || child.exitCode !== null || child.signalCode !== null) return
    const root = read()
    const settings = root.managedProxy
    const source = root.upstreams.find(item => item.id === settings?.sourceId && item.managed && item.enabled)
    if (!source) return
    const response = await fetchFor(source, new URL('models', source.baseUrl), {
      headers: { Authorization: 'Bearer ' + settings.apiKey }, signal: AbortSignal.timeout(5000), redirect: 'error',
    })
    if (!response.ok || Number(response.headers.get('content-length')) > 2 * 1024 * 1024) { await response.body?.cancel(); return }
    const chunks = []
    let length = 0
    for await (const chunk of response.body ?? []) {
      length += chunk.byteLength
      if (length > 2 * 1024 * 1024) throw new Error('Model list too large')
      chunks.push(chunk)
    }
    const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (!Array.isArray(payload.data)) return
    const models = [...new Set(payload.data.map(item => item?.id).filter(value => typeof value === 'string' && value.length > 0 &&
      value.length <= 256 && value.trim() === value && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value)))]
    update(current => {
      const target = current.upstreams.find(item => item.id === settings.sourceId && item.managed && item.enabled)
      if (target) target.models = models
    })
  }
  function beginSync() {
    clearInterval(syncTimer)
    syncModels().catch(() => {})
    syncTimer = setInterval(() => syncModels().catch(() => {}), 30_000)
    syncTimer.unref?.()
  }

  async function start(settings, signal, initialize = false, executable = binaryPath(settings.binaryPlatform), configChange) {
    if (closed || shutdown.signal.aborted || unconfirmedChild || pendingStoppedGeneration) throw new Error('Proxy stopped')
    if (settings.binaryPlatform && settings.binaryPlatform !== platformKey || await fileDigest(executable) !== settings.binaryDigest) throw new Error('Installed proxy changed')
    const port = settings.port
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid proxy port')
    const authDirectory = join(directory, 'auth')
    let freshBefore, freshMarker
    if (initialize) {
      await mkdir(authDirectory, { recursive: true, mode: 0o700 })
      await chmod(authDirectory, 0o700)
      const document = parseDocument(await readFile(join(directory, 'config.template.yaml'), 'utf8'))
      if (document.errors.length) throw new Error('Invalid proxy configuration template')
      document.setIn(['server', 'host'], '127.0.0.1')
      document.setIn(['server', 'port'], port)
      document.setIn(['server', 'max-request-body-bytes'], 25165824)
      document.setIn(['management', 'allow-remote'], false)
      document.setIn(['management', 'secret-key'], settings.managementKey)
      document.setIn(['management', 'disable-control-panel'], true)
      document.setIn(['management', 'disable-auto-update-panel'], true)
      document.setIn(['access', 'api-keys'], [settings.apiKey])
      document.setIn(['oauth', 'auth-dir'], authDirectory)
      document.setIn(['plugins', 'dir'], join(directory, 'plugins'))
      document.setIn(['observability', 'logs', 'debug'], false)
      document.setIn(['observability', 'logs', 'logging-to-file'], false)
      document.setIn(['observability', 'logs', 'request-log'], false)
      document.set('api-keys', { gemini: [], interactions: [], vertex: [], codex: [], claude: [], xai: [], meta: [], 'openai-compatibility': [] })
      const config = document.toString()
      const temporary = join(directory, `.config-${randomUUID()}`)
      try {
        await writeFile(temporary, config, { mode: 0o600, flag: 'wx' })
        freshMarker = await freshConfigFactory(directory, settings.sourceId, config)
        await link(temporary, join(directory, 'config.yaml'))
        freshBefore = config
      } catch (error) {
        await freshMarker?.clear().catch(() => {})
        throw error
      } finally { await rm(temporary, { force: true }).catch(() => {}) }
    } else await readFile(join(directory, 'config.yaml'))
    if (closed || shutdown.signal.aborted || signal?.aborted) throw new Error('Proxy stopped')
    const endpoint = `https://127.0.0.1:${port}`
    let identity
    try {
      identity = await identityFactory(directory, port)
      const transport = transportFactory({ origin: endpoint, certificate: identity.certificate })
      generation = { id: randomUUID(), identity, transport, endpoint, port, sourceId: settings.sourceId, ready: false,
        version: settings.version, binaryDigest: settings.binaryDigest, binaryPlatform: settings.binaryPlatform,
        apiKey: settings.apiKey, managementKey: settings.managementKey }
      configChange ??= await prepareExistingConfig(settings, { skipFreshRecovery: initialize })
      await configChange.apply(identity, freshMarker)
      if (closed || shutdown.signal.aborted || signal?.aborted) throw new Error('Proxy stopped')
      // The shell cannot execute the verified proxy until its PID is durable in
      // the recovery journal. Parent death before release gives the shell EOF.
      child = spawnProcess('/bin/sh', ['-c', 'IFS= read -r ready || exit 1; [ "$ready" = start ] || exit 1; exec "$@"',
        'managed-proxy', executable, '-config', join(directory, 'config.yaml'), '-local-model'],
      { cwd: directory, stdio: ['pipe', 'ignore', 'ignore'] })
      generation.child = child
      child.on('error', () => {})
      await configChange.arm(child.pid)
      await recordManagedProcess(directory, { pid: child.pid, id: generation.id, binaryDigest: settings.binaryDigest })
      generation.leaseRecorded = true
      child.stdin.on('error', () => {})
      child.stdin.end('start\n')
      for (let attempt = 0; attempt < startupAttempts; attempt++) {
        if (closed || shutdown.signal.aborted || signal?.aborted || child.exitCode !== null || child.signalCode !== null) break
        try {
          const response = await transport.fetch(endpoint + '/v8/management/credentials', {
            headers: { Authorization: 'Bearer ' + settings.managementKey }, signal: AbortSignal.timeout(1000), redirect: 'error',
          })
          await response.body?.cancel()
          if (response.ok && child.exitCode === null && child.signalCode === null) {
            generation.protectedConfig = await managedConfigSnapshot(await readFile(join(directory, 'config.yaml'), 'utf8'), {
              port, certificatePath: identity.certificatePath, privateKeyPath: identity.privateKeyPath,
              apiKey: settings.apiKey, managementKey: settings.managementKey,
            })
            await identity.removePrivateKey()
            return { port, endpoint, configChange, freshBefore, freshMarker }
          }
        } catch { /* startup may not yet have opened its authenticated listener */ }
        await delay(startupDelay)
      }
      throw new Error('Proxy startup failed')
    } catch (error) {
      let result = { exited: !child && !unconfirmedChild, cleaned: true }, rollbackFailed = false
      if (!generation) { try { await identity?.dispose() } catch { result.cleaned = false } }
      else result = await stop()
      try { await configChange?.rollback(result.exited) } catch { rollbackFailed = true }
      if (result.exited && result.cleaned && !rollbackFailed && initialize && freshBefore && !read().managedProxy) {
        try {
          await discardFreshConfig(directory, freshBefore, configChange?.candidateText, settings.managementKey)
          await freshMarker?.clear()
        } catch { rollbackFailed = true }
      }
      const stopFailure = stopError(result)
      if (stopFailure) throw stopFailure
      if (rollbackFailed) throw managedProxyError('managed_proxy_recovery_required', 'Managed proxy configuration recovery required')
      throw error
    }
  }

  async function restore() {
    return serial(async () => {
      const snapshot = read(), settings = snapshot.managedProxy
      if (!settings || closed) return
      if (settings.enabled === false) {
        try {
          const lease = await inspectManagedProcess(directory)
          if (lease && !lease.gone) console.warn('CordisS detected a prior managed proxy process; inspect its PID before enabling:', lease.pid)
        } catch { console.warn('CordisS cannot verify a prior managed proxy process; inspect the process record before enabling.') }
        return
      }
      const source = snapshot.upstreams.find(item => item.id === settings.sourceId && item.managed)
      if (!source || source.enabled === false) return
      if (child && child.exitCode === null && child.signalCode === null) return
      if (generation || pendingStoppedGeneration) {
        const error = stopError(await stop())
        if (error) throw error
      }
      let configChange
      try {
        configChange = await prepareExistingConfig(settings)
        const candidate = await ensureInstalled(settings, shutdown.signal)
        if (candidate.migrated) await configChange.verifyAuth()
        const started = await start(candidate.settings, shutdown.signal, false, candidate.binary, configChange)
        await configChange.commit()
        if (!generation || !child || child.exitCode !== null || child.signalCode !== null) throw new Error('Proxy stopped')
        update(root => {
          if (root.managedProxy?.sourceId !== settings.sourceId || root.managedProxy.binaryDigest !== settings.binaryDigest ||
              root.managedProxy.binaryPlatform !== settings.binaryPlatform || root.managedProxy.enabled === false) throw new Error('Managed proxy changed')
          const source = root.upstreams.find(item => item.id === settings.sourceId && item.managed)
          if (!source || source.enabled === false) throw new Error('Managed proxy changed')
          root.managedProxy.binaryPlatform = candidate.settings.binaryPlatform
          root.managedProxy.binaryDigest = candidate.settings.binaryDigest
          source.baseUrl = started.endpoint + '/v1/'; source.managementUrl = started.endpoint + '/v8/management/'
        })
        if (generation) generation.ready = true
        beginSync()
      } catch (error) {
        const stopped = await stop()
        let rollbackFailed = false
        try { await configChange?.rollback(stopped.exited) } catch { rollbackFailed = true }
        const stopFailure = stopError(stopped)
        if (stopFailure) error = stopFailure
        else if (rollbackFailed) error = managedProxyError('managed_proxy_recovery_required', 'Managed proxy cleanup requires recovery')
        const known = new Set(['Ambiguous managed proxy paths', 'Migrated authorization directory unavailable',
          'Managed proxy configuration changed', 'Managed proxy configuration is not a regular file', 'Invalid proxy configuration',
          'Unsupported platform', 'Invalid installed proxy version', 'Installed proxy changed', 'Proxy platform mismatch',
          'Download failed', 'Download too large', 'Download checksum mismatch', 'Offline archive unavailable', 'Offline archive invalid',
          'Offline archive checksum mismatch', 'Invalid proxy executable', 'Offline proxy target already exists', 'Invalid proxy reference',
          'Offline proxy reference already exists', 'Managed proxy process requires inspection', 'Managed proxy cleanup requires recovery',
          'Managed proxy shutdown unconfirmed', 'Proxy startup failed', 'Managed proxy changed'])
        console.warn('CordisS could not restore the managed model proxy:', known.has(error?.message) ? error.message : 'unavailable')
      }
    })
  }

  async function enable(reauthorize, signal) {
    return serial(async () => {
      const existing = read().managedProxy
      if (existing) {
        const source = read().upstreams.find(item => item.id === existing.sourceId && item.managed)
        if (!source) throw new Error('Managed proxy state invalid')
        if (!child || child.exitCode !== null || child.signalCode !== null) {
          if (generation || pendingStoppedGeneration) {
            const error = stopError(await stop())
            if (error) throw error
          }
          const configChange = await prepareExistingConfig(existing)
          const candidate = await ensureInstalled(existing, signal)
          if (candidate.migrated) await configChange.verifyAuth()
          if (!await reauthorize() || signal?.aborted) throw new Error('Authorization changed')
          try {
            const started = await start(candidate.settings, signal, false, candidate.binary, configChange)
            if (!await reauthorize() || signal?.aborted) throw new Error('Authorization changed')
            await configChange.commit()
            if (!await reauthorize() || signal?.aborted || !generation || !child || child.exitCode !== null || child.signalCode !== null) {
              throw new Error('Authorization changed')
            }
            const source = update(root => {
              const target = root.upstreams.find(item => item.id === existing.sourceId && item.managed)
              if (!target || root.managedProxy?.sourceId !== existing.sourceId || root.managedProxy.binaryDigest !== existing.binaryDigest ||
                  root.managedProxy.binaryPlatform !== existing.binaryPlatform) throw new Error('Managed proxy changed')
              root.managedProxy.binaryPlatform = candidate.settings.binaryPlatform
              root.managedProxy.binaryDigest = candidate.settings.binaryDigest
              root.managedProxy.enabled = true
              target.enabled = true
              target.baseUrl = started.endpoint + '/v1/'
              target.managementUrl = started.endpoint + '/v8/management/'
              return { ...target }
            })
            if (generation) generation.ready = true
            beginSync()
            return source
          } catch (error) {
            const stopped = await stop()
            let rollbackFailed = false
            try { await configChange.rollback(stopped.exited) } catch { rollbackFailed = true }
            const stopFailure = stopError(stopped)
            if (stopFailure) throw stopFailure
            if (rollbackFailed) throw managedProxyError('managed_proxy_recovery_required', 'Managed proxy configuration recovery required')
            throw error
          }
        }
        return source
      }
      if (pendingStoppedGeneration) {
        const error = stopError(await stop())
        if (error) throw error
      }
      await recoverManagedProcess(directory)
      await recoverFreshConfig(directory, read())
      const binary = binaryPath(platformKey)
      const digest = await install(signal, { target: binary, references: true })
      if (!await reauthorize() || signal?.aborted) throw new Error('Authorization changed')
      const settings = { version, binaryDigest: digest, binaryPlatform: platformKey, sourceId: randomUUID(), port: await freePort(), enabled: true,
        apiKey: 'cmp_' + randomBytes(32).toString('base64url'), managementKey: 'cmm_' + randomBytes(32).toString('base64url') }
      const started = await start(settings, signal, true)
      let createdSource
      try {
        if (!await reauthorize() || signal?.aborted) throw new Error('Authorization changed')
        await started.configChange.commit()
        if (!await reauthorize() || signal?.aborted || !generation || !child || child.exitCode !== null || child.signalCode !== null) {
          throw new Error('Authorization changed')
        }
        const source = update(root => {
          if (root.managedProxy) throw new Error('Managed proxy already configured')
          root.managedProxy = settings
          const source = { id: settings.sourceId, name: '本机订阅代理', managed: true, provider: 'cli-proxy',
            baseUrl: started.endpoint + '/v1/', managementUrl: started.endpoint + '/v8/management/',
            credential: settings.apiKey, managementCredential: settings.managementKey, models: [], enabled: true,
            capabilities: ['chat', 'responses', 'messages', 'gemini', 'images', 'videos', 'audio', 'embeddings'], createdAt: new Date().toISOString() }
          root.upstreams.push(source)
          return { ...source }
        })
        createdSource = structuredClone(source)
        await started.freshMarker?.clear()
        if (generation) generation.ready = true
        beginSync()
        return source
      } catch (error) {
        const stopped = await stop()
        let rollbackFailed = false
        try { await started.configChange.rollback(stopped.exited) } catch { rollbackFailed = true }
        if (createdSource && !stopped.exited) throw managedProxyError('managed_proxy_shutdown_unconfirmed', 'Managed proxy shutdown unconfirmed')
        if (createdSource) {
          try {
            update(root => {
              const index = root.upstreams.findIndex(item => item.id === settings.sourceId)
              if (!isDeepStrictEqual(root.managedProxy, settings) || index < 0 || !isDeepStrictEqual(root.upstreams[index], createdSource)) {
                throw managedProxyError('managed_proxy_recovery_required', 'Managed proxy configuration recovery required')
              }
              delete root.managedProxy
              root.upstreams.splice(index, 1)
            })
          } catch { throw managedProxyError('managed_proxy_recovery_required', 'Managed proxy configuration recovery required') }
        }
        if (stopped.exited && stopped.cleaned && !rollbackFailed && started.freshBefore && !read().managedProxy) {
          try {
            await discardFreshConfig(directory, started.freshBefore, started.configChange.candidateText, settings.managementKey)
            await started.freshMarker?.clear()
          } catch { rollbackFailed = true }
        }
        const stopFailure = stopError(stopped)
        if (stopFailure) throw stopFailure
        if (rollbackFailed) throw managedProxyError('managed_proxy_recovery_required', 'Managed proxy configuration recovery required')
        throw error
      }
    })
  }

  async function disable(reauthorize) {
    return serial(async () => {
      if (!await reauthorize()) throw new Error('Authorization changed')
      const stopped = await stop()
      const stopFailure = stopError(stopped)
      if (stopFailure) throw stopFailure
      if (!await reauthorize()) throw new Error('Authorization changed')
      update(root => {
        const sourceId = root.managedProxy?.sourceId
        if (root.managedProxy) root.managedProxy.enabled = false
        const source = root.upstreams.find(item => item.id === sourceId && item.managed)
        if (source) source.enabled = false
      })
    })
  }

  async function close() {
    closed = true
    shutdown.abort()
    const result = await stop()
    if (stopError(result)) console.warn('CordisS could not fully stop or clean up the managed proxy.')
  }
  return { restore, enable, disable, close, fetchFor, assertReady }
}
