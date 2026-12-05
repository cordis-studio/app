import './ui.css'
import './vault-upload-approval.css'
import { createElement, Fragment, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Clock3 } from 'lucide-react'
import { VaultCredentials, VaultGlyph, messages as vaultMessages } from '@personal-platform/private-vault/browser'
import { createVaultClient } from '@personal-platform/private-vault/client'
import { Select } from './components/ui/select.jsx'
import { Button } from './components/ui/button.jsx'
import { applyAppearance, initializeTheme } from './theme-preference.js'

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
const credentials = createRoot(field('approval-credentials'))
const durationControl = createRoot(field('duration-control'))
let owner,
  request,
  source,
  working = false
let approvalPending = false
let credentialError
let duration
let stateTimer
initializeTheme()
const messages = {
  credentials: '密码未能打开对应空间。请核对密码。旧版第二个空间需要先在新版网页按原方式打开一次。',
  folder_missing: '所选空间中没有这个目标目录。请核对目录后让 Agent 重新申请。',
  password_reused: '有空间使用了相同密码。请先在私密空间网页设置独立密码。',
  invalid_ttl: '请输入有效期，例如 30m、2h 或 90s。',
  request_unavailable: '请求已结束或不可用，请让 Agent 重新申请。',
  forbidden: '账号会话或权限已变更，请重新打开授权页。',
  source_missing: '源文件或文件夹不存在，请让 Agent 重新选择。',
  source_changed: '源文件或文件夹已变化，请让 Agent 重新申请。',
  source_too_large: '文件夹信息过多，暂时无法通过此方式移动。',
  body_too_large: '文件夹信息过多，暂时无法通过此方式移动。',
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
  if (lifetime.signal.aborted) return
  const message = messages[error.code] ?? '操作未完成，请核对网络和授权状态后重试。'
  status(message)
  if (approvalPending) {
    credentialError = message
    renderCredentials()
  }
}
function durationText(total) {
  const units = [['d', 86400, '天'], ['h', 3600, '小时'], ['m', 60, '分钟'], ['s', 1, '秒']]
  for (const [unit, factor, label] of units) {
    if (total % factor === 0) return { value: `${total / factor}${unit}`, label: `${total / factor} ${label}` }
  }
}
function DurationPicker({ suggested, disabled, onChange }) {
  const recommended = durationText(suggested)
  const [selected, setSelected] = useState(recommended.value)
  const [custom, setCustom] = useState('')
  const options = [
    { value: '15m', label: '15 分钟' },
    { value: '30m', label: '30 分钟' },
    { value: '1h', label: '1 小时' },
    { value: '4h', label: '4 小时' },
    { value: '8h', label: '8 小时' },
    { value: '1d', label: '1 天' },
  ]
  if (!options.some(option => option.value === recommended.value)) options.unshift(recommended)
  options.push({ value: 'custom', label: '自定义' })
  function choose(value) {
    setSelected(value)
    onChange(value === 'custom' ? custom : value)
  }
  return createElement(Fragment, null,
    createElement('label', { htmlFor: 'duration' }, '有效期'),
    createElement(Select, { id: 'duration', value: selected, icon: Clock3, disabled, onValueChange: choose },
      ...options.map(option => createElement('option', { key: option.value, value: option.value }, option.label))),
    selected === 'custom' && createElement(Fragment, null,
      createElement('label', { htmlFor: 'custom-duration' }, '自定义有效期'),
      createElement('input', {
        id: 'custom-duration', value: custom, disabled, placeholder: '例如 90s 或 2h',
        onChange: event => {
          setCustom(event.target.value)
          onChange(event.target.value)
        },
      }),
      createElement('small', null, 's 表示秒，m 表示分钟，h 表示小时，d 表示天。')),
    createElement('small', null, request.kind === 'move'
      ? '到期后会完成已经开始的移动。' : '到期后只收完已经开始的文件。'),
  )
}
function renderDuration() {
  durationControl.render(createElement(DurationPicker, {
    suggested: request.recommended_seconds, disabled: working, onChange: value => { duration = value },
  }))
}
function renderCredentials() {
  const t = key => key === 'vault.error.unlock' && credentialError ? credentialError : vaultMessages['zh-CN'][key] ?? key
  credentials.render(createElement(Fragment, null,
    createElement('div', { className: 'vault-gate-symbol' }, createElement(VaultGlyph, { size: 24 })),
    createElement(VaultCredentials, {
      mode: 'unlock',
      level: 'outer',
      busy: working,
      Button,
      error: credentialError ? 'vault.error.unlock' : undefined,
      Feedback: ({ kind, children }) => createElement('p', {
        className: 'approval-credential-feedback',
        role: kind === 'error' ? 'alert' : 'status',
      }, children),
      t,
      fieldLabel: '目标空间密码',
      submitText: request.kind === 'move' ? '允许移动' : '允许上传',
      backText: '拒绝',
      credentialAutoComplete: 'off',
      onSubmit: password => decide('allow', password),
      onBack: () => void decide('deny'),
      onCryptoIssue: issue => status(t(issue === 'insecure_context' ? 'vault.error.secureContext' : 'vault.error.cryptoUnavailable')),
    }),
  ))
}
function render(state, expiresAt) {
  clearTimeout(stateTimer)
  if (state === 'approved' || state === 'draining') {
    const delay = state === 'draining' ? 2000 : Math.max(100, Math.min(2147483647, expiresAt - Date.now() + 100))
    stateTimer = setTimeout(() => void load(), delay)
  }
  approvalPending = state === 'pending'
  show('approval', approvalPending)
  show('approval-context', approvalPending)
  if (approvalPending) {
    renderDuration()
    renderCredentials()
  } else {
    durationControl.render(null)
    credentials.render(null)
  }
  show('revoke', state === 'approved' || state === 'draining')
  if (state === 'approved') status(request.kind === 'move'
    ? '已允许移动。可以关闭此页，Agent 会继续操作。需要撤销时，重新打开这个链接。'
    : '已允许上传。可以关闭此页，Agent 会继续上传。需要撤销时，重新打开这个链接。')
  else if (state === 'pending') status(request.kind === 'move' ? '请确认这次移动申请。' : '请确认这次上传申请。')
  else if (state === 'draining') status(request.kind === 'move'
    ? '授权已到期，正在完成已经开始的移动。' : '授权已到期，正在收完已开始的文件。')
  else status('该请求已结束。')
}
async function load() {
  if (working) return
  try {
    const { principal } = await api('/v1/plugins/identity/me')
    if (principal?.credential?.kind !== 'session' || principal.kind !== 'user') {
      owner = null
      source = undefined
      initializeTheme()
      approvalPending = false
      durationControl.render(null)
      credentials.render(null)
      show('approval', false)
      show('approval-context', false)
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
    const isMove = data.kind === 'move'
    source = isMove && data.state === 'pending' ? await api(requestPath + '/source') : undefined
    if (source) {
      const total = source.entries.reduce((sum, item) => sum + (item.kind === 'file' ? item.size : 0), 0)
      if (!Number.isSafeInteger(total)) throw Object.assign(new Error(), { code: 'source_too_large' })
      if (data.requested_seconds === null) data.recommended_seconds = Math.max(1800,
        Math.ceil(((total / 1024 ** 2) * 1.25 + 120) / 60) * 60)
      data.size = total
    }
    void api('/v1/system/preferences').then(preferences => {
      if (!lifetime.signal.aborted && owner === principal.id && preferences?.subjectId === principal.id) {
        applyAppearance(preferences.preferences)
      }
    }).catch(() => {})
    field('account').textContent = principal.username ?? principal.name ?? owner
    field('client').textContent = data.client
    field('code').textContent = data.user_code
    field('folder').textContent = data.folder
    field('approval-title').textContent = isMove ? '私密空间移动授权' : '私密空间上传授权'
    document.title = field('approval-title').textContent + ' · CordisS'
    field('file-label').textContent = isMove ? '来源' : '预计上传'
    field('approval-note').textContent = isMove
      ? '请核对 Agent 显示的核对码、来源路径和目标目录。输入哪个空间的密码，就移动到哪个空间。确认副本完整后，原文件会移入回收站。'
      : '请核对 Agent 显示的核对码。输入哪个空间的密码，就允许它在有效期内向该空间的目标目录新增多份文件。NAS 通过 HTTPS 接收原文，分块加密后写盘。'
    field('revoke').textContent = isMove ? '撤销移动授权' : '撤销上传授权'
    field('file').textContent = isMove
      ? (source?.path ?? data.source.id) + (data.size === null ? '' : ' · ' + data.size.toLocaleString() + ' 字节')
      : [data.name, data.size === null ? null : data.size.toLocaleString() + ' 字节'].filter(Boolean).join(' · ') || '未指定文件'
    duration = durationText(data.recommended_seconds).value
    show('details', true)
    render(data.state, data.expires_at)
  } catch (error) {
    approvalPending = false
    durationControl.render(null)
    credentials.render(null)
    show('approval', false)
    show('approval-context', false)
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
async function decide(decision, password) {
  if (!owner || !request || working) return
  working = true
  credentialError = undefined
  field('revoke').disabled = true
  if (approvalPending) {
    renderDuration()
    renderCredentials()
  }
  let layer
  try {
    const data = { decision, expected_owner: owner }
    if (decision === 'allow') {
      data.duration_seconds = seconds(duration)
      const client = createVaultClient({
        request: (input) => api(root + '/objects', { ...input, expectedPrincipalId: owner }),
      })
      const opening = client.unlockSpace(password, { signal: lifetime.signal })
      password = undefined
      layer = await opening
      data.binding = source
        ? await layer.prepareAgentMove(requestId, request.folder, source.entries)
        : await layer.prepareAgentUpload(requestId, request.folder)
      if (source) data.source_entries = source.entries
      layer.lock()
    }
    const result = await api(requestPath + '/decision', data)
    render(result.state, result.expires_at)
  } catch (error) {
    failure(error)
  } finally {
    password = undefined
    layer?.lock()
    working = false
    field('revoke').disabled = false
    if (approvalPending && !lifetime.signal.aborted) {
      renderDuration()
      renderCredentials()
    }
  }
}
field('revoke').addEventListener('click', () => void decide('revoke'))
field('refresh').addEventListener('click', () => void load())
window.addEventListener('focus', () => {
  if (!owner) void load()
})
window.addEventListener(
  'pagehide',
  () => {
    clearTimeout(stateTimer)
    lifetime.abort()
    durationControl.unmount()
    credentials.unmount()
  },
  { once: true },
)
window.addEventListener('pageshow', (event) => {
  if (event.persisted) location.reload()
})
if (window.isSecureContext && /^[0-9a-f]{64}$/.test(requestId)) void load()
else status('请使用 CordisS 提供的 HTTPS 授权链接。')
