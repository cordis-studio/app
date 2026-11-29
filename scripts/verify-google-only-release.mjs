import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { manifestSha256 } from './google-only-release-pin.mjs'
import { collectPaths, digest, filePath, fixed, invalid, isHash, readSealed, trustedPath, validateManifest } from './google-only-release-lib.mjs'

// This verifier authenticates code and non-secret transport pins only. It never
// opens the separate grant or proves the installed /data plugin revision.
export async function verifyGoogleOnlyRelease(input) {
  try {
    if (!input || Object.getPrototypeOf(input) !== Object.prototype ||
        Object.keys(input).sort().join(',') !== 'preflightPath,releaseRoot' ||
        input.releaseRoot !== '/app' || input.preflightPath !== '/run/cordiss-preflight.mjs') throw invalid()
    const root = input.releaseRoot
    if (fileURLToPath(import.meta.url) !== join(root, 'scripts/verify-google-only-release.mjs')) throw invalid()
    trustedPath(root, { directory: true })
    if (!isHash(manifestSha256)) throw invalid()
    const pin = readSealed(join(root, 'scripts/google-only-release-pin.mjs'), 1024, { nonempty: true })
    if (!pin.equals(Buffer.from(`export const manifestSha256 = '${manifestSha256}'\n`))) throw invalid()
    const raw = readSealed(join(root, 'scripts/google-only-release.json'), 512 * 1024, { nonempty: true })
    if (digest(raw) !== manifestSha256) throw invalid()
    const manifest = JSON.parse(raw)
    const names = validateManifest(manifest, raw)
    const actual = collectPaths(root)
    if (names.length !== actual.length || names.some((name, index) => name !== actual[index])) throw invalid()
    for (const name of names) {
      const bytes = readSealed(filePath(root, name), 64 * 1024 * 1024, { nonempty: fixed.includes(name) })
      if (digest(bytes) !== manifest.files[name]) throw invalid()
    }
    if (digest(readSealed(input.preflightPath, 1024 * 1024, { nonempty: true })) !== manifest.preflightSha256) throw invalid()
    return Object.freeze({ gatewayPort: manifest.gatewayPort, gatewayCertificateSha256: manifest.gatewayCertificateSha256 })
  } catch { throw invalid() }
}
