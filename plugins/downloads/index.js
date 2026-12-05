import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import { createDownloadTransport, normalizeDownloadOrigins, parseDownloadUrl } from './transport.js'

export { normalizeDownloadOrigins } from './transport.js'

const downloadType = 'downloads.fetch'
const progressStep = 512 * 1024
const maxActiveDownloads = 4
const maxPerUser = 2
const scopeId = /^[a-z0-9][a-z0-9._-]{0,127}$/
const entryId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const sha256 = /^[a-fA-F0-9]{64}$/
const object = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false })

function failure(code, status) {
  return Object.assign(new Error(code), { code, status })
}

function ownsPermission(principal, permission) {
  const capabilities = new Set(principal.permissions)
  return capabilities.has(permission) || capabilities.has(`${permission}:user:${principal.id}`)
}

function normalizeInput(input, allowedOrigins) {
  let url
  try {
    url = parseDownloadUrl(input.url)
  } catch {
    throw failure('invalid_input', 400)
  }
  if (allowedOrigins.length && !allowedOrigins.includes(url.origin)) throw failure('forbidden', 403)
  if (typeof input.name !== 'string' || !input.name.trim() || input.name === '.' || input.name === '..' ||
      /[\/\\\p{Cc}\p{Cs}]/u.test(input.name) || Buffer.byteLength(input.name.normalize('NFC')) > 255 ||
      (input.parentId !== undefined && !entryId.test(input.parentId)) ||
      (input.expectedSha256 !== undefined && !sha256.test(input.expectedSha256))) throw failure('invalid_input', 400)
  return { url, name: input.name.normalize('NFC'), parentId: input.parentId ?? null, expectedSha256: input.expectedSha256?.toLowerCase() }
}

async function* trackDownload(stream, size, signal, reportProgress, expectedSha256) {
  let bytes = 0
  let progress = 0
  const hash = expectedSha256 ? createHash('sha256') : null
  for await (const chunk of stream) {
    signal.throwIfAborted()
    bytes += chunk.length
    if (!Number.isSafeInteger(bytes) || (size !== undefined && bytes > size)) throw new Error('Download length mismatch')
    hash?.update(chunk)
    yield chunk
    if (bytes - progress >= progressStep && (size === undefined || bytes < size)) {
      progress = bytes
      await reportProgress({ phase: 'downloading', completed: bytes, ...(size !== undefined && { total: size }) })
    }
  }
  if (size !== undefined && bytes !== size) throw new Error('Download length mismatch')
  signal.throwIfAborted()
  const total = size ?? bytes
  if (hash) {
    await reportProgress({ phase: 'verifying_checksum', completed: bytes, total })
    if (hash.digest('hex') !== expectedSha256) {
      await reportProgress({ phase: 'checksum_mismatch', completed: bytes, total })
      // Failing the stream before EOF prevents the staged upload from committing.
      throw new Error('Download checksum mismatch')
    }
  }
  await reportProgress({ phase: 'saving', completed: bytes, total })
}

export function createDownloadsPlugin({ allowedOrigins, transport = createDownloadTransport() } = {}) {
  const sources = normalizeDownloadOrigins(allowedOrigins)
  return {
    name: 'downloads',
    inject: ['platformActions', 'platformStorage', 'platformTasks'],
    apply(ctx) {
      const lifetime = new AbortController()
      const running = new Map()
      let active = 0
      ctx.effect(() => () => lifetime.abort(), 'download task lifetime')

      ctx.platformActions.register('settings', {
        title: '下载设置', description: '查看下载来源配置。',
        permission: 'storage:access', readOnly: true, exposeToAi: true,
        inputSchema: object({}),
        outputSchema: object({ allowedOrigins: { type: 'array', items: { type: 'string' } } }),
      }, () => ({ allowedOrigins: sources }))

      ctx.platformActions.register('start', {
        title: '下载到文件', description: '从公网 HTTP 或 HTTPS 来源下载文件并保存到调用者的普通文件空间。',
        permission: 'tasks:start', readOnly: false, exposeToAi: true,
        inputSchema: object({
          url: { type: 'string', minLength: 1, maxLength: 4096 }, name: { type: 'string', minLength: 1, maxLength: 255 },
          parentId: { type: 'string', pattern: entryId.source },
          expectedSha256: { type: 'string', minLength: 64, maxLength: 64, pattern: sha256.source },
        }, ['url', 'name']),
        outputSchema: object({ taskId: { type: 'string', minLength: 1 } }),
      }, async ({ input, principal, reauthorize }) => {
        if (principal?.kind !== 'user' || !['session', 'api-key'].includes(principal.credential?.kind) || !scopeId.test(principal.id) ||
            !ownsPermission(principal, 'storage:access') || !ownsPermission(principal, 'storage:write')) throw failure('forbidden', 403)
        const owner = principal.id
        const namespace = `user:${owner}`
        const { url, name, parentId, expectedSha256 } = normalizeInput(input, sources)
        const saturated = () => active >= maxActiveDownloads || (running.get(owner) ?? 0) >= maxPerUser
        if (saturated()) throw failure('task_unavailable', 503)

        const taskId = await ctx.platformTasks.start(principal, {
          kind: downloadType, label: name, signal: lifetime.signal,
          async run({ signal: taskSignal, reportProgress }) {
            if (saturated()) {
              await reportProgress({ phase: 'busy' })
              throw new Error('Download capacity reached')
            }
            active++
            running.set(owner, (running.get(owner) ?? 0) + 1)
            const signal = AbortSignal.any([taskSignal, lifetime.signal])
            let source
            try {
              if (await reauthorize() !== true) throw new Error('Download authorization changed')
              signal.throwIfAborted()
              await reportProgress({ phase: 'connecting' })
              try {
                source = await transport(url, signal, { allowedOrigins: sources })
              } catch (error) {
                signal.throwIfAborted()
                await reportProgress({ phase: 'source_unavailable' })
                throw error
              }
              try {
                if (await reauthorize() !== true) throw new Error('Download authorization changed')
                const { stream, size } = source
                const deadline = source.signal ?? signal
                deadline.throwIfAborted()
                await reportProgress({ phase: 'downloading', completed: 0, ...(size !== undefined && { total: size }) })
                const { id, name: savedName, size: savedSize } = await ctx.platformStorage.write(principal, namespace, {
                  body: Readable.from(trackDownload(stream, size, deadline, reportProgress, expectedSha256)),
                  ...(size !== undefined && { size }), name, parentId, signal: deadline,
                })
                return { fileId: id, name: savedName, size: savedSize, ...(expectedSha256 && { sha256: expectedSha256 }) }
              } catch (error) {
                signal.throwIfAborted()
                if (error?.code === 'conflict' || error?.code === 'quota_exceeded') await reportProgress({ phase: error.code })
                throw error
              }
            } finally {
              source?.stream.destroy()
              active--
              const remaining = running.get(owner) - 1
              if (remaining) running.set(owner, remaining)
              else running.delete(owner)
            }
          },
        })
        return { taskId }
      })
    },
  }
}
