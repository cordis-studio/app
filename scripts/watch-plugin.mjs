import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { watch } from 'node:fs'
import { copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'
import { PLUGIN_MANIFEST_FILENAME, validateManifest } from '@cordiss/plugin-sdk'
import { publishDevPluginBuild } from '@cordiss/plugin-sdk/host/dev-build'
import { readLocalPlugin } from '../packages/plugin-sdk/sdk/local-package.mjs'

const buildDirectories = new Set(['dist', 'build', 'out', 'coverage', 'tmp', 'temp'])
const toolingDirectories = new Set(['node_modules', '.git', '.vite', '.cache', '.turbo'])
const quietPeriod = 150
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
const useProcessGroup = process.platform !== 'win32'

function declaredFiles({ entries }) {
  return [entries.backend, entries.browser, ...entries.styles, ...entries.assets].filter(Boolean)
}

function isWithin(directory, path) {
  const name = relative(directory, path)
  return name !== '..' && !name.startsWith('..' + sep) && !isAbsolute(name)
}

async function readPlan(source) {
  const [pkg, manifest] = await Promise.all(['package.json', PLUGIN_MANIFEST_FILENAME]
    .map(async name => JSON.parse(await readFile(join(source, name), 'utf8'))))
  if (typeof pkg?.scripts?.build !== 'string' || !pkg.scripts.build.trim()) {
    throw new Error('The plugin package must declare an npm build script')
  }
  return validateManifest(manifest)
}

async function requirePointer(path) {
  try {
    if (!(await lstat(path)).isSymbolicLink()) {
      throw new Error('The publication pointer must be a symbolic link: ' + path)
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

async function runBuild(source, signal) {
  signal.throwIfAborted()
  const child = spawn(npm, ['run', 'build'], {
    cwd: source,
    stdio: 'inherit',
    detached: useProcessGroup,
    shell: !useProcessGroup,
  })
  let killTimer

  function sendSignal(name) {
    if (child.pid === undefined) return
    try {
      process.kill(useProcessGroup ? -child.pid : child.pid, name)
    } catch (error) {
      if (error.code !== 'ESRCH') console.error('Could not stop the plugin build:', error.message)
    }
  }

  function stop() {
    sendSignal('SIGTERM')
    killTimer = setTimeout(() => sendSignal('SIGKILL'), 1500)
  }

  signal.addEventListener('abort', stop, { once: true })
  if (signal.aborted) stop()
  try {
    const [exitCode, exitSignal] = await once(child, 'close')
    signal.throwIfAborted()
    if (exitCode !== 0) throw new Error('npm run build failed (' + (exitSignal ?? exitCode) + ')')
  } finally {
    if (killTimer) {
      clearTimeout(killTimer)
      if (useProcessGroup) sendSignal('SIGKILL')
    }
    signal.removeEventListener('abort', stop)
  }
}

function createPublisher(source, pointer, generations, initialManifest) {
  let outputs = new Set(declaredFiles(initialManifest).map(name => resolve(source, name)))
  const recent = []

  function isOutput(filename, duringBuild) {
    if (filename === null) return false
    const path = resolve(source, filename)
    if (!isWithin(source, path) || path === pointer || isWithin(generations, path)) return true
    const parts = relative(source, path).split(sep)
    return buildDirectories.has(parts[0]) ||
      parts.some(part => toolingDirectories.has(part) || part.startsWith('.cordiss-dev-')) ||
      /(?:^\.DS_Store$|~$|\.(?:tmp|swp|swo|tsbuildinfo)$)/i.test(basename(path)) ||
      (duringBuild && outputs.has(path))
  }

  async function build(signal, isStale = () => false) {
    const plan = await readPlan(source)
    if (plan.id !== initialManifest.id) throw new Error('The watched plugin ID changed')
    outputs = new Set(declaredFiles(plan).map(name => resolve(source, name)))
    await runBuild(source, signal)
    if (isStale()) return
    const { manifest, root } = await readLocalPlugin(source)
    if (manifest.id !== initialManifest.id) throw new Error('The build changed the watched plugin ID')

    const generation = await mkdtemp(join(generations, manifest.id + '-'))
    let published = false
    try {
      for (const name of declaredFiles(manifest)) {
        signal.throwIfAborted()
        const destination = join(generation, name)
        await mkdir(dirname(destination), { recursive: true })
        await copyFile(join(root, name), destination)
      }
      await writeFile(join(generation, PLUGIN_MANIFEST_FILENAME), JSON.stringify(manifest, null, 2) + '\n')
      signal.throwIfAborted()
      if (isStale()) return
      try {
        await publishDevPluginBuild(generation, pointer)
      } catch (error) {
        // The pointer rename may have succeeded before SDK temporary-file cleanup failed.
        if (await realpath(pointer).catch(() => undefined) !== generation) throw error
        console.error('Published the plugin build but could not finish pointer cleanup:', error.message)
      }
      published = true
      console.log('Published ' + manifest.id + ' → ' + pointer)
    } finally {
      if (!published) await rm(generation, { recursive: true, force: true })
    }

    recent.push(generation)
    // Keep the previous generation available while the host prepares its snapshot.
    if (recent.length > 2) {
      const retired = recent.shift()
      await rm(retired, { recursive: true, force: true }).catch(error => {
        console.error('Could not retire an old plugin build:', error.message)
      })
    }
  }

  return { build, isOutput }
}

async function watchSource(source, publisher, signal) {
  const stop = new AbortController()
  const active = AbortSignal.any([signal, stop.signal])
  let revision = 0
  let requested = true
  let scheduled
  let running

  function drain() {
    if (!requested || running || active.aborted) return
    requested = false
    const started = revision
    running = publisher.build(active, () => started !== revision)
      .catch(error => {
        if (!active.aborted) console.error('Plugin build was not published:', error.message)
      })
      .finally(() => {
        running = undefined
        if (scheduled === undefined) drain()
      })
  }

  const watcher = watch(source, { recursive: true, signal: active }, (_event, filename) => {
    if (publisher.isOutput(filename, Boolean(running))) return
    revision += 1
    requested = true
    clearTimeout(scheduled)
    scheduled = setTimeout(() => {
      scheduled = undefined
      drain()
    }, quietPeriod)
  })
  const closed = once(watcher, 'close')
  try {
    drain()
    await closed
  } finally {
    stop.abort()
    watcher.close()
    clearTimeout(scheduled)
    await running
  }
}

async function main(signal) {
  const { values } = parseArgs({
    options: { source: { type: 'string' }, pointer: { type: 'string' }, once: { type: 'boolean' } },
  })
  if (!values.source?.trim() || !values.pointer?.trim()) {
    throw new Error('Usage: node scripts/watch-plugin.mjs --source <package-dir> --pointer <publish-pointer> [--once]')
  }
  const source = await realpath(values.source)
  if (!(await stat(source)).isDirectory()) throw new Error('The plugin source must be a directory')
  const manifest = await readPlan(source)
  const desired = resolve(values.pointer)
  await mkdir(dirname(desired), { recursive: true })
  const directory = await realpath(dirname(desired))
  const pointer = join(directory, basename(desired))
  await requirePointer(pointer)
  const generations = join(directory, '.cordiss-builds')
  if (isWithin(generations, source)) throw new Error('Place the source outside the publication generation directory')
  await mkdir(generations, { mode: 0o700, recursive: true })
  if (!(await lstat(generations)).isDirectory()) throw new Error('Build generations must use a local directory')
  signal.throwIfAborted()
  const publisher = createPublisher(source, pointer, generations, manifest)
  if (values.once) await publisher.build(signal)
  else await watchSource(source, publisher, signal)
}

const shutdown = new AbortController()
const stopOnInterrupt = () => { shutdown.abort(); process.exitCode = 130 }
const stopOnTerminate = () => { shutdown.abort(); process.exitCode = 143 }
process.once('SIGINT', stopOnInterrupt)
process.once('SIGTERM', stopOnTerminate)
try {
  await main(shutdown.signal)
} catch (error) {
  if (!shutdown.signal.aborted) {
    console.error(error.message)
    process.exitCode = 1
  }
} finally {
  process.removeListener('SIGINT', stopOnInterrupt)
  process.removeListener('SIGTERM', stopOnTerminate)
}
