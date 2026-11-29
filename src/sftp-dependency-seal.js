import { createHash } from 'node:crypto'
import { lstat, readFile, readdir } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

export const sftpDependencyVersions = Object.freeze({ ssh2: '1.17.0', asn1: '0.2.6', 'safer-buffer': '2.1.2',
  'bcrypt-pbkdf': '1.0.2', tweetnacl: '0.14.5', 'cpu-features': '0.0.10', nan: '2.30.0', buildcheck: '0.0.7' })
const defaultRoot = fileURLToPath(new URL('../', import.meta.url))
const invalid = () => new Error('sftp_dependency_integrity')

export async function buildSftpDependencyManifest(root = defaultRoot) {
  const base = resolve(root), files = []
  for (const path of [base, join(base, 'node_modules')]) {
    const entry = await lstat(path)
    if (!entry.isDirectory() || entry.isSymbolicLink()) throw invalid()
  }
  async function visit(relative) {
    const path = resolve(base, relative)
    if (!path.startsWith(base + sep)) throw invalid()
    const info = await lstat(path)
    if (info.isSymbolicLink()) throw invalid()
    if (info.isDirectory()) {
      for (const name of (await readdir(path)).sort()) await visit(relative + '/' + name)
      return
    }
    if (!info.isFile() || relative.endsWith('.node')) throw invalid()
    const data = await readFile(path)
    files.push({ path: relative, sha256: createHash('sha256').update(data).digest('hex') })
  }
  await visit('package.json'); await visit('package-lock.json')
  for (const [name, version] of Object.entries(sftpDependencyVersions)) {
    const packageRoot = 'node_modules/' + name
    await visit(packageRoot)
    const metadata = JSON.parse(await readFile(join(base, packageRoot, 'package.json'), 'utf8'))
    if (metadata.name !== name || metadata.version !== version) throw invalid()
  }
  files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
  return { version: 1, packages: sftpDependencyVersions, files }
}

export async function verifySftpDependencySeal(root = defaultRoot) {
  const path = join(resolve(root), 'src', 'sftp-dependency-seal.json')
  const metadata = await lstat(path)
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > 512 * 1024) throw invalid()
  const expected = JSON.parse(await readFile(path, 'utf8'))
  const actual = await buildSftpDependencyManifest(root)
  if (JSON.stringify(expected) !== JSON.stringify(actual)) throw invalid()
  return true
}
