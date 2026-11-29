// Seal only a clean, reviewed root-owned release; do not pass grant material.
import { constants, closeSync, fsyncSync, openSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { collectPaths, digest, filePath, fixed, invalid, isHash, readSealed, trustedPath } from './google-only-release-lib.mjs'

const [root, preflight, portText, certificateSha] = process.argv.slice(2)
try {
  if (process.argv.length !== 6 || process.geteuid?.() !== 0 || typeof portText !== 'string' ||
      !/^[1-9][0-9]{0,4}$/.test(portText) || !isHash(certificateSha)) throw invalid()
  const port = Number(portText)
  if (!Number.isSafeInteger(port) || port > 65535) throw invalid()
  trustedPath(root, { directory: true })
  const preflightSha256 = digest(readSealed(preflight, 1024 * 1024, { nonempty: true }))
  const files = Object.create(null)
  for (const name of collectPaths(root)) {
    files[name] = digest(readSealed(filePath(root, name), 64 * 1024 * 1024, { nonempty: fixed.includes(name) }))
  }
  const body = Buffer.from(JSON.stringify({ version: 1, gatewayPort: port,
    gatewayCertificateSha256: certificateSha, preflightSha256, files }) + '\n')
  if (body.length > 512 * 1024) throw invalid()
  const manifest = join(root, 'scripts/google-only-release.json')
  const pin = join(root, 'scripts/google-only-release-pin.mjs')
  const exclusive = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW
  function writeNew(path, bytes) {
    const fd = openSync(path, exclusive, 0o644)
    try { writeFileSync(fd, bytes); fsyncSync(fd) } finally { closeSync(fd) }
  }
  writeNew(manifest, body)
  writeNew(pin, Buffer.from(`export const manifestSha256 = '${digest(body)}'\n`))
  const directory = openSync(join(root, 'scripts'), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try { fsyncSync(directory) } finally { closeSync(directory) }
  process.stdout.write(JSON.stringify({ status: 'synthetic_or_reviewed_release_sealed', manifestSha256: digest(body) }) + '\n')
} catch {
  process.stderr.write('Google-only release sealing failed.\n')
  process.exitCode = 1
}
