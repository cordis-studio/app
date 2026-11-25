import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { Script } from 'node:vm'

const runner = fileURLToPath(new URL('./alert-script-runner.js', import.meta.url))
const kinds = new Set(['cpu', 'memory', 'storage', 'custom'])
const priorities = new Set(['info', 'warning', 'critical'])
const ruleId = /^(?:cpu|memory|storage|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/
const fields = new Set(['id', 'name', 'kind', 'enabled', 'threshold', 'seconds', 'cooldownMinutes', 'script', 'lastAlertAt'])
const presetScripts = Object.freeze({
  cpu: "if (metrics.cpuPercent !== null && metrics.cpuPercent >= parameters.threshold) notify({ title: 'CPU 使用率过高', body: `当前 CPU 使用率为 ${metrics.cpuPercent.toFixed(1)}%。`, priority: 'critical' })",
  memory: "if (metrics.memoryPercent !== null && metrics.memoryPercent >= parameters.threshold) notify({ title: '内存使用率过高', body: `当前内存使用率为 ${metrics.memoryPercent.toFixed(1)}%。${metrics.memoryIncludesCache ? '该统计包含系统缓存。' : ''}`, priority: 'critical' })",
  storage: "if (metrics.storagePercent !== null && metrics.storagePercent >= parameters.threshold) notify({ title: '数据卷用量过高', body: `当前数据卷使用率为 ${metrics.storagePercent.toFixed(1)}%。`, priority: 'critical' })",
})

export function initialAlertRules(memory) {
  const preset = (id, name, enabled = false) => ({ id, name, kind: id, enabled, threshold: 90,
    seconds: 60, cooldownMinutes: 60, script: '', lastAlertAt: 0 })
  return [
    { ...preset('memory', '内存使用率', memory.enabled), threshold: memory.threshold, seconds: memory.seconds,
      cooldownMinutes: memory.cooldownMinutes, lastAlertAt: memory.lastAlertAt ?? 0 },
    preset('cpu', 'CPU 使用率'), preset('storage', '数据卷用量'),
  ]
}

export function validateAlertRule(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !fields.has(key)) ||
      typeof value.id !== 'string' || !ruleId.test(value.id) || typeof value.name !== 'string' ||
      !value.name.trim() || value.name.length > 100 || /[\r\n\0]/.test(value.name) || !kinds.has(value.kind) ||
      typeof value.enabled !== 'boolean' || !Number.isFinite(value.threshold) || value.threshold < 0 || value.threshold > 100 ||
      !Number.isInteger(value.seconds) || value.seconds < (value.kind === 'custom' ? 0 : 10) || value.seconds > 3600 ||
      !Number.isInteger(value.cooldownMinutes) || value.cooldownMinutes < 1 || value.cooldownMinutes > 1440 ||
      typeof value.script !== 'string' || value.script.length > 8192 || value.kind === 'custom' && !value.script.trim() ||
      !Number.isSafeInteger(value.lastAlertAt) || value.lastAlertAt < 0) throw new TypeError('Invalid alert rule')
  if (value.kind === 'custom') {
    try { new Script(`(async function(metrics, parameters, notify) {\n${value.script}\n})`) }
    catch { throw new TypeError('Invalid alert script') }
  }
  return { ...value, name: value.name.trim() }
}

export function scriptForAlertRule(rule) { return rule.kind === 'custom' ? rule.script : presetScripts[rule.kind] }

export function alertMetrics(snapshot) {
  const ratio = (used, total) => Number.isFinite(used) && Number.isFinite(total) && total > 0
    ? Math.max(0, Math.min(100, used / total * 100)) : null
  return { sampledAt: Number.isFinite(snapshot?.sampledAt) ? snapshot.sampledAt : null,
    cpuPercent: Number.isFinite(snapshot?.cpu?.usage) ? Math.max(0, Math.min(100, snapshot.cpu.usage * 100)) : null,
    memoryPercent: ratio(snapshot?.memory?.usedBytes, snapshot?.memory?.totalBytes),
    memoryIncludesCache: snapshot?.memory?.includesCache === true,
    storagePercent: ratio(snapshot?.storage?.usedBytes, snapshot?.storage?.totalBytes),
    downloadBytesPerSecond: Number.isFinite(snapshot?.network?.rxBytesPerSecond) ? snapshot.network.rxBytesPerSecond : null,
    uploadBytesPerSecond: Number.isFinite(snapshot?.network?.txBytesPerSecond) ? snapshot.network.txBytesPerSecond : null }
}

// Custom scripts run as the CordisS OS user, in a separate bounded process with
// no inherited application environment or stdout/stderr logging.
export function runAlertScript({ script, metrics, parameters }, { signal, timeoutMs = 5000 } = {}) {
  return new Promise(resolve => {
    if (signal?.aborted) return resolve({ error: true })
    let child, timer, settled = false
    const finish = result => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      if (child?.pid && process.platform !== 'win32') { try { process.kill(-child.pid, 'SIGKILL') } catch {} }
      else child?.kill('SIGKILL')
      resolve(result)
    }
    const abort = () => finish({ error: true })
    try {
      child = spawn(process.execPath, ['--max-old-space-size=64', runner], { detached: process.platform !== 'win32',
        env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'C.UTF-8' }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
      timer = setTimeout(abort, timeoutMs)
      timer.unref?.()
      signal?.addEventListener('abort', abort, { once: true })
      child.once('error', abort)
      child.once('exit', () => finish({ error: true }))
      child.once('message', message => finish(message && Array.isArray(message.events) ? { events: message.events.slice(0, 4) } : { error: true }))
      child.send({ script, metrics, parameters }, error => { if (error) abort() })
    } catch { abort() }
  })
}

function validNotice(notice) {
  return notice && typeof notice === 'object' && !Array.isArray(notice) &&
    typeof notice.title === 'string' && notice.title.trim() && notice.title.length <= 160 && !/[\r\n\0]/.test(notice.title) &&
    typeof notice.body === 'string' && notice.body.trim() && notice.body.length <= 4000 && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(notice.body) &&
    priorities.has(notice.priority ?? 'warning')
}
function signature(rule) { return JSON.stringify([rule.kind, rule.script, rule.threshold, rule.seconds, rule.cooldownMinutes, rule.enabled]) }

export function createAlertEngine({ readRules, saveLastAlert, dispatch, run = runAlertScript, now = Date.now }) {
  const above = new Map(), states = new Map()
  const controller = new AbortController()
  let running = false, lastStarted = -Infinity, closed = false
  async function evaluate(snapshot) {
    if (closed || running) return false
    running = true
    const sample = alertMetrics(snapshot), rules = readRules().filter(rule => rule.enabled)
    const currentIds = new Set(rules.map(rule => rule.id))
    for (const id of above.keys()) if (!currentIds.has(id)) above.delete(id)
    let index = 0
    try {
      await Promise.all(Array.from({ length: Math.min(4, rules.length) }, async () => {
        while (!closed && index < rules.length) {
          const rule = rules[index++]
          const result = await run({ script: scriptForAlertRule(rule), metrics: sample,
            parameters: { threshold: rule.threshold } }, { signal: controller.signal })
          if (closed) return
          const latest = readRules().find(entry => entry.id === rule.id)
          if (!latest?.enabled || signature(latest) !== signature(rule)) { above.delete(rule.id); continue }
          const event = result?.events?.find(validNotice)
          states.set(rule.id, result?.error ? 'error' : 'ready')
          if (!event) { above.delete(rule.id); continue }
          const time = now(), previous = above.get(rule.id)
          const since = previous?.signature === signature(rule) ? previous.since : time
          above.set(rule.id, { since, signature: signature(rule) })
          if (time - since < rule.seconds * 1000 || time - latest.lastAlertAt < rule.cooldownMinutes * 60_000) continue
          dispatch({ title: event.title.trim(), body: event.body.trim(), priority: event.priority ?? 'warning' }, rule)
          saveLastAlert(rule.id, time)
          above.delete(rule.id)
        }
      }))
      return true
    } finally { running = false }
  }
  function observe(snapshot) {
    const time = now()
    if (closed || running || time - lastStarted < 5000) return
    lastStarted = time
    void evaluate(snapshot).catch(() => {})
  }
  return { observe, evaluate, status: id => states.get(id) ?? 'idle', close() { closed = true; controller.abort() } }
}
