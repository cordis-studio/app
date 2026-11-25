// Decode common subscription links into the same narrow proxy descriptors used
// for YAML. Unknown options are rejected rather than silently changing routes.
const schemes = new Set(['vless', 'trojan', 'hysteria2', 'hy2', 'vmess', 'ss'])
const base64 = /^[A-Za-z0-9+/_-]*={0,2}$/

function decodeBase64(value) {
  const input = value.replace(/\s/g, '').replace(/-/g, '+').replace(/_/g, '/')
  if (!input || !base64.test(input) || input.replace(/=+$/, '').length % 4 === 1) throw new Error('invalid')
  const bytes = Buffer.from(input, 'base64')
  if (bytes.toString('base64').replace(/=+$/, '') !== input.replace(/=+$/, '')) throw new Error('invalid')
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
}

export function subscriptionLinks(content, maxItems) {
  const candidates = [content]
  try { candidates.push(decodeBase64(content)) } catch { /* YAML or an invalid encoded subscription */ }
  for (const candidate of candidates) {
    const lines = candidate.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('#'))
    if (!lines.some(line => /^[a-z][a-z0-9+.-]*:\/\//i.test(line))) continue
    if (lines.length > maxItems) throw new Error('too_many')
    return lines
  }
  return null
}

function options(url, accepted) {
  const entries = new Map()
  for (const [key, value] of url.searchParams) {
    if (!value) continue
    if (!accepted.has(key) || entries.has(key)) throw new Error('unsupported')
    entries.set(key, value)
  }
  return entries
}

function flag(value) {
  if (value === undefined || value === '0' || value === 'false') return false
  if (value === '1' || value === 'true') return true
  throw new Error('invalid')
}

function common(url, fallbackName, allowPassword = false) {
  if ((!allowPassword && url.password) || !url.hostname || !url.port || !['', '/'].includes(url.pathname)) throw new Error('invalid')
  const server = url.hostname.replace(/^\[|\]$/g, '')
  const name = url.hash ? decodeURIComponent(url.hash.slice(1)) : fallbackName ?? `${server}:${url.port}`
  return { name, server, port: Number(url.port) }
}

function tlsOptions(result, values, security) {
  if (!['', 'none', 'tls', 'reality'].includes(security)) throw new Error('unsupported')
  if (security === 'tls' || security === 'reality') result.tls = true
  if (values.get('sni')) result[result.type === 'trojan' ? 'sni' : 'servername'] = values.get('sni')
  if (values.get('fp')) result['client-fingerprint'] = values.get('fp')
  if (flag(values.get('insecure') ?? values.get('allowInsecure'))) result['skip-cert-verify'] = true
  if (security === 'reality') {
    if (!values.get('pbk')) throw new Error('invalid')
    result['reality-opts'] = { 'public-key': values.get('pbk'), ...(values.get('sid') && { 'short-id': values.get('sid') }) }
  } else if (values.get('pbk') || values.get('sid')) throw new Error('invalid')
}

function transportOptions(result, values) {
  const network = values.get('type') ?? values.get('network') ?? 'tcp'
  if (!['tcp', 'ws', 'grpc'].includes(network)) throw new Error('unsupported')
  if (values.get('headerType') && values.get('headerType') !== 'none' ||
      values.get('quicSecurity') && values.get('quicSecurity') !== 'none') throw new Error('unsupported')
  result.network = network
  if (network === 'ws') {
    result['ws-opts'] = { ...(values.get('path') && { path: values.get('path') }),
      ...(values.get('host') && { headers: { Host: values.get('host') } }) }
  } else if (network === 'grpc') {
    if (values.get('path') || values.get('host')) throw new Error('unsupported')
    if (values.get('serviceName')) result['grpc-opts'] = { 'grpc-service-name': values.get('serviceName') }
  } else if (values.get('path') || values.get('host') || values.get('serviceName')) throw new Error('unsupported')
}

function standardLink(line, scheme) {
  const url = new URL(line)
  const commonKeys = ['security', 'sni', 'fp', 'insecure', 'allowInsecure', 'type', 'network', 'headerType', 'quicSecurity',
    'path', 'host', 'serviceName', 'pbk', 'sid', 'flow', 'encryption', 'pcs']
  const hysteriaKeys = ['insecure', 'sni', 'mport', 'ports', 'pinSHA256', 'obfs', 'obfs-password', 'up', 'down', 'alpn']
  const values = options(url, new Set(scheme === 'hysteria2' || scheme === 'hy2' ? hysteriaKeys : commonKeys))
  const result = { ...common(url), type: scheme === 'hy2' ? 'hysteria2' : scheme }
  const credential = decodeURIComponent(url.username)
  if (!credential) throw new Error('invalid')
  if (result.type === 'hysteria2') {
    result.password = credential
    if (values.get('sni')) result.sni = values.get('sni')
    if (flag(values.get('insecure'))) result['skip-cert-verify'] = true
    if (values.get('pinSHA256')) result.fingerprint = values.get('pinSHA256')
    for (const key of ['mport', 'ports', 'obfs', 'obfs-password', 'up', 'down']) if (values.get(key)) result[key] = values.get(key)
    if (values.get('alpn')) result.alpn = values.get('alpn').split(',')
    return result
  }
  if (values.get('pcs') || values.get('encryption') && values.get('encryption') !== 'none') throw new Error('unsupported')
  if (result.type === 'vless') result.uuid = credential
  else result.password = credential
  if (values.get('flow')) result.flow = values.get('flow')
  tlsOptions(result, values, values.get('security') ?? (result.type === 'trojan' ? 'tls' : ''))
  transportOptions(result, values)
  return result
}

function vmessLink(line) {
  const data = JSON.parse(decodeBase64(line.slice('vmess://'.length).split('#', 1)[0]))
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('invalid')
  const allowed = new Set(['v', 'ps', 'add', 'port', 'id', 'aid', 'scy', 'net', 'type', 'host', 'path', 'tls', 'sni', 'fp', 'alpn'])
  if (Object.entries(data).some(([key, value]) => !allowed.has(key) && value !== '' && value !== null && value !== undefined)) throw new Error('unsupported')
  if (data.type && data.type !== 'none') throw new Error('unsupported')
  const result = { name: data.ps || `${data.add}:${data.port}`, type: 'vmess', server: data.add, port: Number(data.port),
    uuid: data.id, alterId: Number(data.aid || 0), cipher: data.scy || 'auto' }
  const values = new Map(Object.entries({ type: data.net || 'tcp', host: data.host, path: data.path, sni: data.sni, fp: data.fp }).filter(([, value]) => value))
  tlsOptions(result, values, data.tls === 'tls' ? 'tls' : data.tls || '')
  transportOptions(result, values)
  if (data.alpn) result.alpn = String(data.alpn).split(',')
  return result
}

function shadowsocksLink(line) {
  // Older links encode the whole authority. Decode it before URL parsing,
  // which otherwise lowercases base64 characters in the hostname.
  const parts = /^ss:\/\/([^?#]+)([?#].*)?$/i.exec(line)
  if (!parts) throw new Error('invalid')
  const authority = parts[1].includes('@') ? parts[1] : decodeBase64(parts[1])
  const url = new URL('ss://' + authority + (parts[2] || ''))
  const values = options(url, new Set())
  if (values.size) throw new Error('unsupported')
  const raw = decodeURIComponent(url.username) + (url.password ? ':' + decodeURIComponent(url.password) : '')
  let credential = raw
  if (!raw.includes(':')) credential = decodeBase64(raw)
  const separator = credential.indexOf(':')
  if (separator <= 0 || separator === credential.length - 1) throw new Error('invalid')
  return { ...common(url, undefined, true), type: 'ss', cipher: credential.slice(0, separator), password: credential.slice(separator + 1) }
}

export function decodeProxyLink(line) {
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(line)?.[1]?.toLowerCase()
  if (!schemes.has(scheme)) return null
  try {
    if (scheme === 'vmess') return vmessLink(line)
    if (scheme === 'ss') return shadowsocksLink(line)
    return standardLink(line, scheme)
  } catch { return null }
}
