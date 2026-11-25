import { isAbsolute } from 'node:path'
import { archiveLegacyWriterLeases } from '../src/disk.js'

const [flag, directory, ...extra] = process.argv.slice(2)
if (flag !== '--all-old-writers-and-restarters-stopped' || !directory || !isAbsolute(directory) || extra.length) {
  console.error('Usage: node migrate-legacy-leases.mjs --all-old-writers-and-restarters-stopped /absolute/store/directory')
  process.exitCode = 2
} else {
  try {
    const result = await archiveLegacyWriterLeases(directory, { allOldWritersStopped: true })
    console.log(`Archived ${result.archived} legacy writer lease(s).`)
  } catch {
    console.error('Legacy lease migration failed; leave old writers stopped and inspect the protected directory.')
    process.exitCode = 1
  }
}
