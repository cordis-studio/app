import { ApiError } from './client.mjs'

export class CliError extends Error {
  constructor(message, { code = 'invalid_usage', exitCode = 2 } = {}) {
    super(message)
    this.code = code
    this.exitCode = exitCode
  }
}

export function formatCliError(error) {
  let exitCode = 1
  let details = { code: 'internal_error', message: 'The command could not complete.' }
  if (error instanceof CliError) {
    exitCode = error.exitCode
    details = { code: error.code, message: error.message }
  } else if (error instanceof ApiError) {
    details = { code: error.code, message: error.message }
    if (error.status !== undefined) details.status = error.status
    if (error.status === 401 || error.status === 403) {
      exitCode = 3
    } else if (error.code === 'network_error' || error.code === 'request_timeout') {
      exitCode = 5
    } else if (error.status === undefined && ['invalid_config', 'invalid_input'].includes(error.code)) {
      exitCode = 2
    } else {
      exitCode = 4
    }
  }
  return { exitCode, payload: { ok: false, error: details } }
}
