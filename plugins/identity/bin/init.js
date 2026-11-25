#!/usr/bin/env node
import { createInterface } from 'node:readline/promises'
import { Writable } from 'node:stream'
import { parseArgs } from 'node:util'
import { IdentityError } from '../src/errors.js'
import { openIdentityStore } from '../src/store.js'

async function passwordFromInput() {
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

  const mute = new Writable({ write(_chunk, _encoding, callback) { callback() } })
  const controller = new AbortController()
  const readline = createInterface({ input: process.stdin, output: mute, terminal: true })
  readline.once('SIGINT', () => controller.abort())
  try {
    process.stderr.write('Password: ')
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

async function main() {
  const { values } = parseArgs({ options: {
    database: { type: 'string' },
    username: { type: 'string' },
    permission: { type: 'string', multiple: true, default: [] },
    help: { type: 'boolean' },
  } })
  if (values.help || !values.database || !values.username) {
    console.log('Usage: cordiss-identity-init --database /absolute/path.sqlite --username <username> [--permission <scope>]…')
    if (!values.help) process.exitCode = 2
    return
  }
  const password = await passwordFromInput()
  const store = openIdentityStore({ databasePath: values.database })
  try {
    const user = await store.bootstrapAdministrator({ username: values.username, password, permissions: values.permission })
    console.log(`Initialized identity administrator ${user.username}.`)
  } finally {
    store.close()
  }
}

try {
  await main()
} catch (error) {
  if (error?.name === 'AbortError') process.exitCode = 130
  else {
    const code = error instanceof IdentityError ? error.code : 'check_arguments_or_database'
    console.error(`Identity initialization failed (${code}).`)
    process.exitCode = 1
  }
}
