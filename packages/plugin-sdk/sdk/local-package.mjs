import { constants } from 'node:fs'
import { lstat, open, readFile, realpath, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { PLUGIN_MANIFEST_FILENAME, validateManifest } from './manifest.mjs'

async function requirePackagedFile(root, relativeFile) {
  let file = root
  const parts = relativeFile.split('/')
  for (const [index, part] of parts.entries()) {
    file = join(file, part)
    const info = await lstat(file)
    const isLast = index === parts.length - 1
    if (!(isLast ? info.isFile() : info.isDirectory())) {
      throw new Error(`Plugin file must use package files and directories: ${relativeFile}`)
    }
  }
  return file
}

export async function readLocalPlugin(packageRoot) {
  const root = await realpath(resolve(packageRoot))
  if (!(await stat(root)).isDirectory()) throw new TypeError('Plugin package root must be a directory')
  const manifestFile = await requirePackagedFile(root, PLUGIN_MANIFEST_FILENAME)
  const source = await readFile(manifestFile, 'utf8')
  let input
  try {
    input = JSON.parse(source)
  } catch (error) {
    throw new TypeError(`Invalid JSON in ${PLUGIN_MANIFEST_FILENAME}`, { cause: error })
  }
  const manifest = validateManifest(input)
  const files = {}
  if (manifest.documentation) {
    files.documentation = Object.freeze(await Promise.all(manifest.documentation.pages
      .map(({ path }) => requirePackagedFile(root, 'handbook/' + path))))
  }
  for (const type of ['styles', 'assets']) {
    files[type] = Object.freeze(await Promise.all(manifest.entries[type].map(file => requirePackagedFile(root, file))))
  }
  for (const side of ['backend', 'browser']) {
    if (manifest.entries[side]) files[side] = await requirePackagedFile(root, manifest.entries[side])
  }
  return Object.freeze({ manifest, root, files: Object.freeze(files) })
}

export async function readPackageBytes(file, limit) {
  // The publisher may rebuild while the store is open. Never copy a symlink,
  // an unbounded replacement, or bytes from an unexpected path.
  if (await realpath(file) !== file) throw new Error('Plugin source changed path')
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const before = await handle.stat({ bigint: true })
    if (!before.isFile() || before.size > BigInt(limit)) throw new Error('Invalid plugin package file size')

    const bytes = Buffer.alloc(Number(before.size))
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
      if (bytesRead === 0) throw new Error('Plugin source changed while copying')
      offset += bytesRead
    }
    const after = await lstat(file, { bigint: true })
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
        before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs || await realpath(file) !== file) {
      throw new Error('Plugin source changed while copying')
    }
    return bytes
  } finally {
    await handle.close()
  }
}
