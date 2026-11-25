import { execFile } from 'node:child_process'
import { lstat, statfs } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const profileName = /^[a-z0-9][a-z0-9-]{0,62}$/
const unsupportedGuestPathCharacter = /[^A-Za-z0-9_./-]/
const filesystemRow = /^\S+\s+(\d+)\s+(\d+)\s+(\d+)\s+\d+%\s+\S+$/

export function createColimaCapacitySampler({ profile, socketPath }, {
  run = execute, inspectSocket = lstat, inspectFilesystem = statfs,
} = {}) {
  if (typeof profile !== 'string' || !profileName.test(profile) || profile.trim() !== profile || profile === 'default') {
    throw new TypeError('Docker standalone mode requires an explicit named Colima profile')
  }
  const colimaHome = join(homedir(), '.colima')
  const directory = join(colimaHome, profile)
  if (socketPath !== join(directory, 'docker.sock')) {
    throw new TypeError('Docker standalone mode requires the named Colima profile socket')
  }

  return async rootPath => {
    if (typeof rootPath !== 'string' || !rootPath.startsWith('/') || unsupportedGuestPathCharacter.test(rootPath)) {
      throw new TypeError('Unsupported Docker filesystem path')
    }
    const socket = await inspectSocket(socketPath)
    if (!socket.isSocket() || socket.uid !== process.getuid()) {
      throw new Error('Cannot verify the Colima Docker socket')
    }

    const [guest, host] = await Promise.all([
      run('colima', ['ssh', '--profile', profile, '--', '/usr/bin/env', 'LC_ALL=C',
        '/bin/df', '-Pk', '--', rootPath], {
        env: { ...process.env, COLIMA_HOME: colimaHome },
        timeout: 4_000,
        maxBuffer: 4096,
      }),
      inspectFilesystem(directory, { bigint: true }),
    ])
    const rows = guest.stdout.trim().split(/\r?\n/)
    const row = rows.length === 2 && filesystemRow.exec(rows[1])
    if (!row) throw new Error('Cannot read the Colima Docker filesystem')
    const [, total, used, available] = row
    const blocks = BigInt(total)
    const bfree = blocks - BigInt(used)
    const bavail = BigInt(available)
    if (blocks <= 0n || bfree < bavail) throw new Error('Invalid Colima Docker filesystem capacity')

    if (typeof host.bsize !== 'bigint' || host.bsize <= 0n || typeof host.bavail !== 'bigint' || host.bavail < 0n) {
      throw new Error('Invalid Colima host filesystem capacity')
    }
    if (host.bsize * host.bavail < 1024n * bavail) return host
    return { bsize: 1024n, blocks, bfree, bavail }
  }
}
