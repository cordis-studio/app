import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { TextDecoder } from 'node:util'
import { isJsonObject, maxActionRequestBytes } from '@personal-platform/action-protocol'
import { CliError } from './cli-errors.mjs'

const decoder = new TextDecoder('utf-8', { fatal: true })

export async function readLocalFile(path, maxBytes, error, { privateConfig = false } = {}) {
  let handle
  const uid = process.getuid?.()
  try {
    const noFollow = privateConfig ? constants.O_NOFOLLOW : 0
    if (privateConfig && (noFollow === undefined || uid === undefined)) {
      await lstat(path)
      throw error
    }
    handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | noFollow)
  } catch (cause) {
    if (cause.code === 'ENOENT') return undefined
    throw error
  }

  try {
    const stats = await handle.stat()
    if (!stats.isFile() || stats.size > maxBytes) throw error
    if (privateConfig && (stats.uid !== uid || (stats.mode & 0o077) !== 0)) {
      throw error
    }
    const buffer = Buffer.alloc(maxBytes + 1)
    let offset = 0
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset)
      if (bytesRead === 0) return decoder.decode(buffer.subarray(0, offset))
      offset += bytesRead
    }
    throw error
  } catch {
    throw error
  } finally {
    await handle.close().catch(() => {})
  }
}

export async function readPipedInput(stdin, maxBytes, error) {
  if (stdin.isTTY) throw error
  let length = 0
  const chunks = []
  try {
    for await (const chunk of stdin) {
      const buffer = Buffer.from(chunk)
      length += buffer.length
      if (length > maxBytes) throw error
      chunks.push(buffer)
    }
    return decoder.decode(Buffer.concat(chunks, length))
  } catch {
    throw error
  }
}

export async function readActionInput(values, stdin) {
  const useStdin = values['input-stdin'] === true
  const inputPath = values['input-file']
  if (!useStdin && inputPath === undefined) return {}

  const error = new CliError('Provide a UTF-8 JSON object up to 64 KiB in a file or piped stdin.', {
    code: 'invalid_input',
  })
  const text = useStdin
    ? await readPipedInput(stdin, maxActionRequestBytes, error)
    : await readLocalFile(inputPath, maxActionRequestBytes, error)

  let input
  try {
    input = JSON.parse(text)
  } catch {
    throw error
  }
  if (!isJsonObject(input)) throw error
  return input
}
