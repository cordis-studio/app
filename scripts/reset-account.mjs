import { closeSync, constants, fstatSync, openSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { DatabaseSync } from 'node:sqlite'
import { Writable } from 'node:stream'
import { parseArgs } from 'node:util'
import { hashPassword, passwordAcceptable } from '../plugins/identity/src/credentials.js'
import { identitySchemaVersion, openDatabase, transaction } from '../plugins/identity/src/database.js'
import { IdentityError } from '../plugins/identity/src/errors.js'
import { readConfiguration } from '../src/configuration.js'

const identityApplicationId = 0x43494453
const usernamePattern = /^[a-z][a-z0-9._-]{0,63}$/

async function readNewPassword() {
  if (!process.stdin.isTTY) {
    let input = ''
    process.stdin.setEncoding('utf8')
    for await (const chunk of process.stdin) {
      input += chunk
      if (Buffer.byteLength(input, 'utf8') > 1026) throw new IdentityError('invalid_password', 400)
    }
    const password = input.replace(/\r?\n$/, '')
    if (/[\r\n]/.test(password)) throw new IdentityError('invalid_password', 400)
    return password
  }

  const muted = new Writable({ write(_chunk, _encoding, callback) { callback() } })
  const controller = new AbortController()
  const readline = createInterface({ input: process.stdin, output: muted, terminal: true })
  readline.once('SIGINT', () => controller.abort())
  try {
    process.stderr.write('New password: ')
    const password = await readline.question('', { signal: controller.signal })
    process.stderr.write('\nConfirm password: ')
    const confirmation = await readline.question('', { signal: controller.signal })
    if (password !== confirmation) throw new IdentityError('password_mismatch', 400)
    return password
  } finally {
    readline.close()
    process.stderr.write('\n')
  }
}

function verifyExistingIdentityDatabase(path) {
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const stat = fstatSync(descriptor)
    if (!stat.isFile() || (stat.mode & 0o077) !== 0) throw new Error('Invalid identity database')
  } finally {
    closeSync(descriptor)
  }
  const database = new DatabaseSync(path, { readOnly: true })
  try {
    const application = database.prepare('PRAGMA application_id').get().application_id
    const version = database.prepare('PRAGMA user_version').get().user_version
    if (application !== identityApplicationId || version < 1 || version > identitySchemaVersion) {
      throw new Error('Unsupported identity database')
    }
  } finally {
    database.close()
  }
}

async function main() {
  const { values } = parseArgs({ options: { username: { type: 'string' }, help: { type: 'boolean' } } })
  if (values.help) {
    console.log('Usage: npm run account:reset -- --username <username>')
    return
  }
  if (typeof values.username !== 'string' || values.username.length > 128 ||
      !usernamePattern.test(values.username.trim().toLowerCase())) {
    throw new IdentityError('invalid_username', 400)
  }
  const username = values.username.trim().toLowerCase()
  const password = await readNewPassword()
  if (!passwordAcceptable(password)) throw new IdentityError('invalid_password', 400)
  const { dataDirectory } = await readConfiguration()
  const databasePath = join(dataDirectory, 'identity', 'identity.sqlite')
  verifyExistingIdentityDatabase(databasePath)
  const verifier = await hashPassword(password)
  const database = openDatabase(databasePath)
  try {
    transaction(database, () => {
      const row = database.prepare("SELECT id FROM subjects WHERE username = ? AND kind = 'user' AND disabled = 0").get(username)
      if (!row) throw new IdentityError('subject_not_found', 404)
      const result = database.prepare("UPDATE subjects SET verifier = ? WHERE id = ? AND kind = 'user' AND disabled = 0")
        .run(verifier, row.id)
      if (result.changes !== 1) throw new IdentityError('subject_not_found', 404)
      database.prepare('DELETE FROM sessions WHERE subject_id = ?').run(row.id)
    })
  } finally {
    database.close()
  }
  console.log('Account password reset completed.')
}

try {
  await main()
} catch (error) {
  if (error?.name === 'AbortError') process.exitCode = 130
  else {
    const code = error instanceof IdentityError ? error.code : 'check_arguments_or_database'
    console.error(`Account password reset failed (${code}).`)
    process.exitCode = 1
  }
}
