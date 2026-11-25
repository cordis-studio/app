import { lstat, mkdtemp, rename, rm, symlink } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { readLocalPlugin } from '../sdk/local-package.mjs'

export async function publishDevPluginBuild(packageRoot, current) {
  const { root } = await readLocalPlugin(packageRoot)
  const pointer = resolve(current)
  try {
    if (!(await lstat(pointer)).isSymbolicLink()) {
      throw new Error('Development build pointer must be a symbolic link: ' + pointer)
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }

  const temporary = await mkdtemp(join(dirname(pointer), '.cordiss-dev-'))
  try {
    const next = join(temporary, 'current')
    await symlink(root, next, 'dir')
    // Publish a complete directory with one rename rather than rewriting active output files.
    await rename(next, pointer)
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}
