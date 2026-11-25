import { randomUUID } from 'node:crypto'
import { chmod, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import nodemailer from 'nodemailer'
import { alertMetrics, createAlertEngine, initialAlertRules, runAlertScript, scriptForAlertRule, validateAlertRule } from './alert-rules.js'

const userId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const pluginId = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const email = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/
const hostName = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/
const priorities = new Set(['info', 'warning', 'critical'])
const maxSchedule = 366 * 24 * 60 * 60 * 1000

function text(value, max) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)
}
function isRecord(value) { return value !== null && typeof value === 'object' && !Array.isArray(value) }
function address(value) { return typeof value === 'string' && value.length <= 254 && email.test(value) }
function validUser(value) { return typeof value === 'string' && userId.test(value) }
function initialSettings(root) {
  if (root.version === undefined) Object.assign(root, { version: 1, users: {}, smtp: null,
    memory: { enabled: false, threshold: 90, seconds: 60, cooldownMinutes: 60, lastAlertAt: 0 } })
  if (root.version !== 1 || !isRecord(root.users) || !isRecord(root.memory)) throw new Error('Invalid notification settings')
  if (root.alertRules === undefined) root.alertRules = initialAlertRules(root.memory)
  if (!Array.isArray(root.alertRules) || root.alertRules.length > 40) throw new Error('Invalid alert rules')
  try { root.alertRules.forEach(validateAlertRule) } catch { throw new Error('Invalid alert rules') }
  return root
}

export async function openPlatformInbox({ dataDirectory, state, canReceive = () => false,
  transportFactory = options => nodemailer.createTransport(options), now = Date.now }) {
  const directory = join(dataDirectory, 'inbox')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const path = join(directory, 'inbox.sqlite')
  const db = new DatabaseSync(path)
  await chmod(path, 0o600)
  db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY, target TEXT, source TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
      priority TEXT NOT NULL, permission TEXT, created_at INTEGER NOT NULL, deliver_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS messages_due ON messages(deliver_at DESC);
    CREATE TABLE IF NOT EXISTS receipts (message_id TEXT NOT NULL, subject_id TEXT NOT NULL, read_at INTEGER NOT NULL,
      PRIMARY KEY(message_id, subject_id));
    CREATE TABLE IF NOT EXISTS mail_delivery (message_id TEXT NOT NULL, subject_id TEXT NOT NULL,
      state TEXT NOT NULL, PRIMARY KEY(message_id, subject_id));
    CREATE TABLE IF NOT EXISTS mail_dispatch (message_id TEXT PRIMARY KEY);`)
  // Delivery interrupted after SMTP submission may already have succeeded.
  db.exec("UPDATE mail_delivery SET state='uncertain' WHERE state='sending'")
  state.update(root => initialSettings(root))
  let closed = false
  let sending = false
  let aboveSince = null
  let lastSnapshot = null

  function config() { return initialSettings(state.read()) }
  function add(input, source, broadcast = false, permission = null) {
    if (closed || !isRecord(input) || !text(input.title, 160) || /[\r\n]/.test(input.title) || !text(input.body, 4000) ||
        !priorities.has(input.priority ?? 'info') || (!broadcast && (!validUser(input.userId) || !canReceive(input.userId, null)))) {
      throw new TypeError('Invalid message')
    }
    const created = now()
    const deliver = input.deliverAt === undefined ? created : Number(input.deliverAt)
    if (!Number.isSafeInteger(deliver) || deliver < created - 60_000 || deliver > created + maxSchedule) throw new TypeError('Invalid delivery time')
    const id = randomUUID()
    if (source.startsWith('plugin:') && db.prepare('SELECT COUNT(*) AS n FROM messages WHERE source=? AND created_at>?')
      .get(source, created - 60_000).n >= 100) throw new RangeError('Notification rate exceeded')
    db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      id, broadcast ? null : input.userId, source, input.title.trim(), input.body.trim(), input.priority ?? 'info', permission, created, deliver)
    if (input.priority === 'critical' && deliver <= created) queueMicrotask(() => { void flush().catch(() => {}) })
    return { id, deliverAt: deliver }
  }

  function list(principal) {
    if (!validUser(principal?.id)) throw new TypeError('Invalid user')
    const rows = db.prepare(`SELECT m.*, r.read_at, d.state AS mail_state FROM messages m
      LEFT JOIN receipts r ON r.message_id=m.id AND r.subject_id=?
      LEFT JOIN mail_delivery d ON d.message_id=m.id AND d.subject_id=?
      WHERE m.deliver_at<=? AND (m.target IS NULL OR m.target=?) ORDER BY m.deliver_at DESC LIMIT 1000`)
      .all(principal.id, principal.id, now(), principal.id)
      .filter(row => !row.permission || principal.permissions?.includes(row.permission))
    return { unread: rows.filter(row => row.read_at === null).length, messages: rows.map(row => ({
      id: row.id, title: row.title, body: row.body, priority: row.priority, source: row.source,
      createdAt: row.created_at, deliverAt: row.deliver_at, read: row.read_at !== null, mailState: row.mail_state,
    })) }
  }

  function markRead(principal, id) {
    if (!validUser(principal?.id) || typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) throw new TypeError('Invalid message')
    const row = db.prepare('SELECT target, permission, deliver_at FROM messages WHERE id=?').get(id)
    if (!row || row.deliver_at > now() || row.target && row.target !== principal.id ||
        row.permission && !principal.permissions?.includes(row.permission)) return false
    db.prepare('INSERT OR IGNORE INTO receipts VALUES (?, ?, ?)').run(id, principal.id, now())
    return true
  }

  function preferences(principal) {
    const current = config()
    const value = current.users[principal.id] ?? { email: '', enabled: false }
    return { email: value.email, enabled: value.enabled, mailReady: current.smtp?.enabled === true }
  }
  function savePreferences(principal, input) {
    if (!validUser(principal?.id) || !isRecord(input) || Object.keys(input).some(key => !['email', 'enabled'].includes(key)) ||
        typeof input.enabled !== 'boolean' || typeof input.email !== 'string' || (input.email !== '' && !address(input.email)) ||
        (input.enabled && !address(input.email))) throw new TypeError('Invalid preferences')
    return state.update(root => {
      const settings = initialSettings(root)
      settings.users[principal.id] = { email: input.email, enabled: input.enabled }
      return { ...settings.users[principal.id] }
    })
  }

  function mailSettings() {
    const { smtp, memory } = config()
    return { smtp: smtp ? { enabled: smtp.enabled, host: smtp.host, port: smtp.port, secure: smtp.secure,
      username: smtp.username, from: smtp.from, hasPassword: Boolean(smtp.password) } : null,
      memory: { enabled: memory.enabled, threshold: memory.threshold, seconds: memory.seconds, cooldownMinutes: memory.cooldownMinutes } }
  }
  function saveMailSettings(input) {
    if (!isRecord(input) || Object.keys(input).some(key => !['smtp', 'memory'].includes(key)) ||
        (!('smtp' in input) && !('memory' in input)) ||
        ('smtp' in input && !isRecord(input.smtp)) || ('memory' in input && !isRecord(input.memory))) throw new TypeError('Invalid settings')
    const { smtp, memory } = input
    const emptySmtp = smtp && smtp.enabled === false && !smtp.host && !smtp.from && !smtp.username && !smtp.password
    if (smtp && (Object.keys(smtp).some(key => !['enabled', 'host', 'port', 'secure', 'username', 'password', 'from'].includes(key)) ||
        typeof smtp.enabled !== 'boolean' || typeof smtp.secure !== 'boolean' || typeof smtp.host !== 'string' ||
        (!emptySmtp && !hostName.test(smtp.host)) ||
        !Number.isInteger(smtp.port) || smtp.port < 1 || smtp.port > 65535 || (!emptySmtp && !address(smtp.from)) ||
        typeof smtp.username !== 'string' || smtp.username.length > 254 || /[\r\n\0]/.test(smtp.username) ||
        smtp.password !== undefined && (typeof smtp.password !== 'string' || smtp.password.length > 1024 || /[\r\n\0]/.test(smtp.password)))) throw new TypeError('Invalid settings')
    if (memory && (Object.keys(memory).some(key => !['enabled', 'threshold', 'seconds', 'cooldownMinutes'].includes(key)) ||
        typeof memory.enabled !== 'boolean' || !Number.isInteger(memory.threshold) || memory.threshold < 50 || memory.threshold > 100 ||
        !Number.isInteger(memory.seconds) || memory.seconds < 10 || memory.seconds > 3600 ||
        !Number.isInteger(memory.cooldownMinutes) || memory.cooldownMinutes < 1 || memory.cooldownMinutes > 1440)) throw new TypeError('Invalid settings')
    state.update(root => {
      const settings = initialSettings(root)
      if (smtp) {
        if (emptySmtp) settings.smtp = settings.smtp ? { ...settings.smtp, enabled: false } : null
        else {
          const password = smtp.password || settings.smtp?.password || ''
          if (smtp.enabled && (!smtp.username || !password)) throw new TypeError('Missing SMTP credentials')
          settings.smtp = { ...smtp, password }
        }
      }
      if (memory) {
        settings.memory = { ...memory, lastAlertAt: settings.memory.lastAlertAt ?? 0 }
        const rule = settings.alertRules.find(item => item.id === 'memory' && item.kind === 'memory')
        if (rule) Object.assign(rule, memory)
      }
    })
    if (memory) aboveSince = null
    return mailSettings()
  }

  function observeMemory(memory) {
    if (closed || !memory || !Number.isFinite(memory.totalBytes) || memory.totalBytes <= 0 ||
        !Number.isFinite(memory.usedBytes)) return
    const current = config().memory
    if (!current.enabled || memory.usedBytes / memory.totalBytes * 100 < current.threshold) { aboveSince = null; return }
    const time = now()
    aboveSince ??= time
    if (time - aboveSince < current.seconds * 1000 || time - current.lastAlertAt < current.cooldownMinutes * 60_000) return
    const percent = Math.round(memory.usedBytes / memory.totalBytes * 100)
    add({ title: '内存使用率过高', body: `当前内存使用率为 ${percent}%。${memory.includesCache ? '该统计包含系统缓存。' : ''}`,
      priority: 'critical' }, 'system', true, 'device:read')
    state.update(root => { initialSettings(root).memory.lastAlertAt = time })
    aboveSince = null
  }

  function alertRules() {
    return { rules: config().alertRules.map(rule => ({ ...rule, status: alertEngine.status(rule.id) })) }
  }
  function prepareAlertRule(input, current) {
    if (!isRecord(input) || Object.keys(input).some(key => !['id', 'name', 'kind', 'enabled', 'threshold', 'seconds', 'cooldownMinutes', 'script'].includes(key))) {
      throw new TypeError('Invalid alert rule')
    }
    if (current && input.kind !== current.kind) throw new TypeError('Cannot change alert rule kind')
    return validateAlertRule({ ...input, id: current?.id ?? randomUUID(), script: input.script ?? '', lastAlertAt: current?.lastAlertAt ?? 0 })
  }
  function saveAlertRule(input) {
    return state.update(root => {
      const settings = initialSettings(root)
      const existing = input?.id ? settings.alertRules.find(rule => rule.id === input.id) : undefined
      if (input?.id && !existing) throw new TypeError('Unknown alert rule')
      if (!existing && settings.alertRules.length >= 40) throw new TypeError('Too many alert rules')
      const rule = prepareAlertRule(input, existing)
      if (existing) settings.alertRules[settings.alertRules.indexOf(existing)] = rule
      else settings.alertRules.push(rule)
      if (rule.id === 'memory' && rule.kind === 'memory') settings.memory = { enabled: rule.enabled,
        threshold: rule.threshold, seconds: Math.max(10, rule.seconds), cooldownMinutes: rule.cooldownMinutes, lastAlertAt: rule.lastAlertAt }
      return { rule: { ...rule, status: 'idle' } }
    })
  }
  function removeAlertRule(input) {
    if (!isRecord(input) || Object.keys(input).length !== 1 || typeof input.id !== 'string') throw new TypeError('Invalid alert rule')
    return state.update(root => {
      const settings = initialSettings(root)
      const index = settings.alertRules.findIndex(rule => rule.id === input.id)
      if (index < 0) throw new TypeError('Unknown alert rule')
      settings.alertRules.splice(index, 1)
      if (input.id === 'memory') settings.memory.enabled = false
      return { ok: true }
    })
  }
  async function testAlertRule(input) {
    const current = input?.id ? config().alertRules.find(rule => rule.id === input.id) : undefined
    if (input?.id && !current) throw new TypeError('Unknown alert rule')
    const rule = prepareAlertRule(input, current)
    const result = await runAlertScript({ script: scriptForAlertRule(rule), metrics: alertMetrics(lastSnapshot),
      parameters: { threshold: rule.threshold } })
    return result.error ? { ok: false, matched: false } : { ok: true, matched: result.events.length > 0 }
  }
  const alertEngine = createAlertEngine({ readRules: () => config().alertRules,
    saveLastAlert(id, time) { state.update(root => {
      const settings = initialSettings(root), rule = settings.alertRules.find(item => item.id === id)
      if (rule) rule.lastAlertAt = time
      if (id === 'memory') settings.memory.lastAlertAt = time
    }) },
    dispatch(notice) { if (!closed) add(notice, 'system', true, 'device:read') }, now })
  function observeSnapshot(snapshot) { lastSnapshot = snapshot; alertEngine.observe(snapshot) }

  async function flush() {
    if (closed || sending) return
    sending = true
    try {
      const { smtp, users } = config()
      const pending = db.prepare(`SELECT m.* FROM messages m LEFT JOIN mail_dispatch d ON d.message_id=m.id
        WHERE m.priority='critical' AND m.deliver_at<=? AND d.message_id IS NULL ORDER BY m.deliver_at LIMIT 100`).all(now())
      const create = db.prepare("INSERT OR IGNORE INTO mail_delivery VALUES (?, ?, 'queued')")
      for (const message of pending) {
        db.exec('BEGIN IMMEDIATE')
        try {
          const claimed = db.prepare('INSERT OR IGNORE INTO mail_dispatch VALUES (?)').run(message.id)
          if (claimed.changes && smtp?.enabled) for (const [id, preference] of Object.entries(users)) {
            if (preference.enabled && address(preference.email) && (!message.target || message.target === id) &&
                canReceive(id, message.permission)) create.run(message.id, id)
          }
          db.exec('COMMIT')
        } catch (error) { db.exec('ROLLBACK'); throw error }
      }
      if (!smtp?.enabled) {
        db.exec("UPDATE mail_delivery SET state='cancelled' WHERE state='queued'")
        return
      }
      const jobs = db.prepare(`SELECT d.message_id,d.subject_id,m.title,m.body,m.permission FROM mail_delivery d JOIN messages m ON m.id=d.message_id
        WHERE d.state='queued' ORDER BY m.deliver_at LIMIT 50`).all()
      for (const job of jobs) {
        if (closed) break
        const current = config(), recipient = current.users[job.subject_id]
        if (!current.smtp?.enabled || !recipient?.enabled || !address(recipient.email) || !canReceive(job.subject_id, job.permission)) {
          db.prepare("UPDATE mail_delivery SET state='cancelled' WHERE message_id=? AND subject_id=? AND state='queued'")
            .run(job.message_id, job.subject_id)
          continue
        }
        const claimed = db.prepare("UPDATE mail_delivery SET state='sending' WHERE message_id=? AND subject_id=? AND state='queued'")
          .run(job.message_id, job.subject_id)
        if (!claimed.changes) continue
        let transport
        try {
          transport = transportFactory({ host: current.smtp.host, port: current.smtp.port, secure: current.smtp.secure,
            requireTLS: !current.smtp.secure, auth: { user: current.smtp.username, pass: current.smtp.password },
            connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 20_000,
            disableFileAccess: true, disableUrlAccess: true })
          const result = await transport.sendMail({ from: current.smtp.from, to: recipient.email, subject: job.title, text: job.body })
          if (!Array.isArray(result?.accepted) || !result.accepted.some(item =>
            (typeof item === 'string' ? item : item?.address)?.toLowerCase() === recipient.email.toLowerCase())) throw new Error('Recipient not accepted')
          if (!closed) db.prepare("UPDATE mail_delivery SET state='sent' WHERE message_id=? AND subject_id=?").run(job.message_id, job.subject_id)
        } catch {
          if (!closed) db.prepare("UPDATE mail_delivery SET state='uncertain' WHERE message_id=? AND subject_id=?").run(job.message_id, job.subject_id)
        } finally {
          transport?.close?.()
        }
      }
    } finally { sending = false }
  }
  const timer = setInterval(() => { void flush().catch(() => {}) }, 15_000)
  timer.unref()

  return Object.freeze({
    list, markRead, preferences, savePreferences, mailSettings, saveMailSettings, observeMemory, observeSnapshot,
    alertRules, saveAlertRule, removeAlertRule, testAlertRule, flush,
    announce(input) { return add(input, 'announcement', true) },
    forPlugin(id) {
      if (!pluginId.test(id)) throw new TypeError('Invalid plugin')
      return Object.freeze({ send(input) { return add(input, `plugin:${id}`) } })
    },
    close() { if (!closed) { closed = true; alertEngine.close(); clearInterval(timer); db.close() } },
  })
}
