import { lstat, readFile, realpath, stat } from 'node:fs/promises'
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
  for (const type of ['styles', 'assets']) {
    files[type] = Object.freeze(await Promise.all(manifest.entries[type].map(file => requirePackagedFile(root, file))))
  }
  for (const side of ['backend', 'browser']) {
    if (manifest.entries[side]) files[side] = await requirePackagedFile(root, manifest.entries[side])
  }
  return Object.freeze({ manifest, root, files: Object.freeze(files) })
}
