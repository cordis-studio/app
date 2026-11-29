import { writeFile } from 'node:fs/promises'
import { validateReleaseManagedPlugins } from '../src/release-managed-plugins.js'

const encoded = process.argv[2] ?? ''
if (process.argv.length !== 3 || !/^[A-Za-z0-9_-]*$/.test(encoded)) throw new Error('Invalid release-managed plugins')
const value = encoded ? JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) : {}
const plugins = validateReleaseManagedPlugins(value)
await writeFile(new URL('./release-managed-plugins.json', import.meta.url),
  JSON.stringify({ version: 1, plugins }) + '\n', { mode: 0o644, flag: 'wx' })
