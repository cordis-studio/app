#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import packageMetadata from '../package.json' with { type: 'json' }
import { createApiClient } from '../src/client.mjs'
import { baseCliOptions, resolveCliSettings } from '../src/cli-config.mjs'
import { CliError, formatCliError } from '../src/cli-errors.mjs'
import { createMcpServer } from '../src/mcp.mjs'

const usage = `Usage: cordiss-mcp [--base-url URL] [--config PATH] [--allow-remote]

Set CORDISS_API_KEY in the MCP server process environment.
Set CORDISS_BASE_URL or use --base-url to select the CordisS API.
The stdio connection carries MCP messages. Remote APIs require HTTPS and --allow-remote.
`

try {
  let values
  try {
    ({ values } = parseArgs({ options: baseCliOptions }))
  } catch {
    throw new CliError('Invalid options. Run cordiss-mcp --help for usage.')
  }
  if (values.help) {
    process.stderr.write(usage)
  } else {
    const settings = await resolveCliSettings({ values, credentials: true })
    const client = createApiClient(settings)
    serveStdio(() => createMcpServer(client, packageMetadata.version), {
      onerror: () => process.stderr.write('CordisS MCP transport error.\n'),
    })
  }
} catch (error) {
  const { exitCode, payload } = formatCliError(error)
  process.stderr.write(`${JSON.stringify(payload)}\n`)
  process.exitCode = exitCode
}
