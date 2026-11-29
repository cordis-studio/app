import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const requireFromRoot = createRequire(new URL('../../package.json', import.meta.url))
const expected = fileURLToPath(new URL('../../node_modules/ssh2/lib/index.js', import.meta.url))

// Resolve from the sealed application root, not a nested plugin directory.
export function loadSsh2() {
  if (requireFromRoot.resolve('ssh2') !== expected) throw new Error('sftp_dependency_integrity')
  return requireFromRoot('ssh2')
}
