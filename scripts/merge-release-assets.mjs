import { createHash } from 'node:crypto'
import { copyFile, lstat, mkdir, readFile, readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'

// Old hashed bundles are a browser compatibility cache, never product source.
const cache = resolve('.cordiss-static-cache/assets')
const destination = resolve('dist/assets')
let entries
try {
  const info = await lstat(cache)
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('invalid static cache')
  entries = await readdir(cache, { withFileTypes: true })
} catch (error) {
  if (error.code === 'ENOENT') process.exit(0)
  throw error
}
await mkdir(destination, { recursive: true })
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
for (const entry of entries) {
  if (!entry.isFile() || entry.isSymbolicLink() || !/^[A-Za-z0-9_.-]+\.(?:js|css)$/.test(entry.name)) {
    throw new Error('invalid static cache')
  }
  const source = join(cache, entry.name), target = join(destination, entry.name)
  const info = await lstat(source)
  if (!info.isFile() || info.isSymbolicLink() || info.size > 32 * 1024 * 1024) throw new Error('invalid static cache')
  try {
    const existing = await lstat(target)
    if (!existing.isFile() || existing.isSymbolicLink() || hash(await readFile(source)) !== hash(await readFile(target))) {
      throw new Error('static cache collision')
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    await copyFile(source, target)
  }
}
