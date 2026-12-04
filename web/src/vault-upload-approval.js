import './vault-upload-approval.css'
import { createVaultClient } from '@personal-platform/private-vault/client'

const field = (id) => document.getElementById(id)
const show = (id, value) => {
  field(id).hidden = !value
}
const status = (text) => {
  field('status').textContent = text
}
const requestId = location.pathname.split('/').at(-1)
const root = '/v1/plugins/private-vault'
const requestPath = root + '/agent/requests/' + requestId
const lifetime = new AbortController()
let owner,
  request,
  working = false
let stateTimer
const messages = {
  credentials: '密码未能打开对应空间。请核对密码。旧版第二个空间需要先在新版网页按原方式打开一次。',
  folder_missing: '所选空间中没有这个目标目录。请核对目录后让 Agent 重新申请。',
  password_reused: '有空间使用了相同密码。请先在私密空间网页设置独立密码。',
  invalid_ttl: '请输入有效期，例如 30m、2h 或 90s。',
  request_unavailable: '请求已结束或不可用，请让 Agent 重新申请。',
  forbidden: '账号会话或权限已变更，请重新打开授权页。',
}
async function api(path, input) {
  const response = await fetch(path, {
    method: input === undefined ? 'GET' : 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    signal: lifetime.signal,
    ...(input !== undefined && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) }),
  })
  const value = await response.json()
  if (!response.ok || value.error) throw Object.assign(new Error('request failed'), { code: value.error })
  return value
}
function failure(error) {
  if (!lifetime.signal.aborted) status(messages[error.code] ?? '操作未完成，请核对网络和授权状态后重试。')
}
function render(state, expiresAt) {
  clearTimeout(stateTimer)
  if (state === 'approved' || state === 'draining') {
    const delay = state === 'draining' ? 2000 : Math.max(100, Math.min(2147483647, expiresAt - Date.now() + 100))
    stateTimer = setTimeout(() => void load(), delay)
  }
  show('approval', state === 'pending')
  show('revoke', state === 'approved' || state === 'draining')
  if (state === 'approved') status('已允许上传。可以关闭此页，Agent 会继续上传。需要撤销时，重新打开这个链接。')
  else if (state === 'pending') status('请确认这次上传申请。')
  else if (state === 'draining') status('授权已到期，正在收完已开始的文件。')
  else status('该请求已结束。')
}
async function load() {
  if (working) return
  try {
    const { principal } = await api('/v1/plugins/identity/me')
    if (principal?.credential?.kind !== 'session' || principal.kind !== 'user') {
      owner = null
      show('approval', false)
      show('revoke', false)
      show('details', false)
      show('login', true)
      status('请先登录你的 CordisS 账号，再回到这里授权。')
      return
    }
    show('login', false)
    const data = await api(requestPath)
    owner = principal.id
    request = data
    field('account').textContent = principal.username ?? principal.name ?? owner
    field('client').textContent = data.client
    field('code').textContent = data.user_code
    field('folder').textContent = data.folder
    field('file').textContent =
      [data.name, data.size === null ? null : data.size.toLocaleString() + ' 字节'].filter(Boolean).join(' · ') ||
      '未指定文件'
    field('duration').value =
      data.recommended_seconds % 60 === 0 ? data.recommended_seconds / 60 + 'm' : data.recommended_seconds + 's'
    show('details', true)
    render(data.state, data.expires_at)
  } catch (error) {
    show('approval', false)
    show('revoke', false)
    failure(error)
  }
}
function seconds(text) {
  const match = /^([1-9]\d*)(s|m|h|d)$/.exec(text.trim())
  const value = match && Number(match[1]) * { s: 1, m: 60, h: 3600, d: 86400 }[match[2]]
  if (!Number.isSafeInteger(value) || value <= 0 || value > 253402300799 - Date.now() / 1000)
    throw Object.assign(new Error(), { code: 'invalid_ttl' })
  return value
}
async function decide(decision) {
  if (!owner || !request || working) return
  working = true
  for (const id of ['allow', 'deny', 'revoke']) field(id).disabled = true
  let layer
  try {
    const data = { decision, expected_owner: owner }
    if (decision === 'allow') {
      data.duration_seconds = seconds(field('duration').value)
      const client = createVaultClient({
        request: (input) => api(root + '/objects', { ...input, expectedPrincipalId: owner }),
      })
      const opening = client.unlockSpace(field('password').value, { signal: lifetime.signal })
      field('password').value = ''
      layer = await opening
      data.binding = await layer.prepareAgentUpload(requestId, request.folder)
      layer.lock()
    }
    const result = await api(requestPath + '/decision', data)
    render(result.state, result.expires_at)
  } catch (error) {
    failure(error)
  } finally {
    field('password').value = ''
    layer?.lock()
    working = false
    for (const id of ['allow', 'deny', 'revoke']) field(id).disabled = false
  }
}
field('approval').addEventListener('submit', (event) => {
  event.preventDefault()
  void decide('allow')
})
field('deny').addEventListener('click', () => void decide('deny'))
field('revoke').addEventListener('click', () => void decide('revoke'))
field('refresh').addEventListener('click', () => void load())
window.addEventListener('focus', () => {
  if (!owner) void load()
})
window.addEventListener(
  'pagehide',
  () => {
    clearTimeout(stateTimer)
    field('password').value = ''
    lifetime.abort()
  },
  { once: true },
)
window.addEventListener('pageshow', (event) => {
  if (event.persisted) location.reload()
})
if (window.isSecureContext && /^[0-9a-f]{64}$/.test(requestId)) void load()
else status('请使用 CordisS 提供的 HTTPS 授权链接。')
