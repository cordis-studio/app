import { createElement as h, useEffect, useId, useRef, useState } from 'react'
import { useDefaultVaultTranslation } from './messages.js'
import { readVaultIdleLock, saveVaultIdleLock, startVaultIdleLock, vaultIdleLockKey, vaultIdleLockMinutes } from './idle-lock.js'
import { CHUNK_BYTES } from './index-tree.js'
import { vaultCryptoIssue } from './crypto.js'

const HOLD_MS = 650
const HOLD_DISTANCE = 10
const REFRESH_DELAY_MS = 120
const PIN_KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', null, '0']
const initialScreen = { mode: 'loading', level: 'outer' }
const compactFilesQuery = '(max-width: 45rem)'

function FallbackButton({ children, variant, className, size, ...props }) {
  return h('button', { ...props, className: `${className} vault-button-fallback`, 'data-variant': variant }, children)
}

function VaultButton({ Button = FallbackButton, ...props }) {
  return h(Button, { type: 'button', variant: 'outline', className: 'vault-button', ...props })
}

export function VaultGlyph({ size = 20, className, strokeWidth = 1.75 }) {
  return h('svg', { className, width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
    strokeWidth, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
  h('rect', { x: 4, y: 11, width: 16, height: 10, rx: 2 }),
  h('path', { d: 'M8 11V7a4 4 0 1 1 8 0v4' }))
}

function IdleLockControl({ minutes, onChange, t, Select, Clock3 }) {
  const label = t('vault.lock.idle')
  if (Select) return h(Select, { value: String(minutes), 'aria-label': label, title: label, icon: Clock3,
    onChange: event => onChange(Number(event.target.value)) },
  vaultIdleLockMinutes.map(value => h('option', { key: value, value }, t(`vault.lock.${value}`))))
  return h('label', { className: 'vault-idle-lock' },
    h('svg', { width: 17, height: 17, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
      strokeWidth: 1.75, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
      h('circle', { cx: 12, cy: 12, r: 9 }), h('path', { d: 'M12 7v5l3 2' })),
    h('select', { value: minutes, 'aria-label': label, title: label, onChange: event => onChange(Number(event.target.value)) },
      vaultIdleLockMinutes.map(value => h('option', { key: value, value }, t(`vault.lock.${value}`)))))
}

function VaultLockButton({ Button, ToolbarButton, label, revealEnabled, onReveal, onLock }) {
  const hold = useRef(null)
  const suppressClick = useRef(false)

  function cancel() {
    clearTimeout(hold.current?.timer)
    hold.current = null
  }

  useEffect(() => cancel, [revealEnabled])

  const actions = {
    className: 'vault-lock-button',
    onPointerDown(event) {
      if (!revealEnabled || !event.isPrimary || event.button !== 0 || hold.current) return
      suppressClick.current = false
      const { clientX, clientY, pointerId } = event
      const timer = setTimeout(() => {
        cancel()
        suppressClick.current = true
        onReveal()
      }, HOLD_MS)
      hold.current = { timer, clientX, clientY, pointerId }
    },
    onPointerMove(event) {
      const start = hold.current
      if (start?.pointerId === event.pointerId &&
          Math.hypot(event.clientX - start.clientX, event.clientY - start.clientY) > HOLD_DISTANCE) cancel()
    },
    onPointerUp: cancel,
    onPointerCancel: cancel,
    onPointerLeave: cancel,
    onLostPointerCapture: cancel,
    onBlur: cancel,
    onContextMenu(event) { event.preventDefault() },
    onKeyDown(event) {
      if (!revealEnabled || (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10'))) return
      event.preventDefault()
      if (!event.repeat) {
        cancel()
        onReveal()
      }
    },
    onClick(event) {
      if (suppressClick.current) {
        suppressClick.current = false
        event.preventDefault()
        return
      }
      onLock()
    },
  }
  return ToolbarButton
    ? h(ToolbarButton, { ...actions, label, icon: VaultGlyph })
    : h(VaultButton, { ...actions, Button, className: 'vault-button vault-lock-button',
      variant: 'ghost', size: 'icon', 'aria-label': label, title: label }, h(VaultGlyph, { size: 20 }))
}

function CredentialField({ field, label, autoComplete, initialRef, disabled, errorId, hintId }) {
  return h('label', { className: 'cordiss-ui-field vault-field' }, label,
    h('input', { type: 'password', name: field, required: true, autoComplete, disabled, ref: initialRef,
      'aria-invalid': errorId ? true : undefined, 'aria-describedby': [hintId, errorId].filter(Boolean).join(' ') || undefined,
      spellCheck: false, autoCapitalize: 'none' }))
}

export function Credentials({
  mode, level, busy, error, onSubmit, onRecover, onCreate, onBack, onCryptoIssue,
  Button, Feedback, Notification, t, fieldLabel, submitText, backText, credentialAutoComplete,
}) {
  const first = useRef(null)
  const messageId = useId()
  const setupTitleId = useId()
  const setupHintId = useId()
  const [mismatch, setMismatch] = useState(false)
  const [digits, setDigits] = useState('')
  const [confirmation, setConfirmation] = useState('')
  const [confirming, setConfirming] = useState(false)
  const [keyboard, setKeyboard] = useState(false)
  const recover = mode === 'recover'
  const unlock = mode === 'unlock'
  const setup = mode === 'setup'
  const keypad = !recover && !keyboard
  const pinStep = confirming ? confirmation : digits
  const passwordLabel = fieldLabel ?? t(recover ? 'vault.field.newPassword' : setup ? 'vault.field.setPassword' : 'vault.field.password')
  const pinLabel = fieldLabel ?? t(setup ? (confirming ? 'vault.field.repeatPassword' : 'vault.field.setPassword') : 'vault.field.password')
  const submitLabel = submitText ?? t(recover ? 'vault.action.recover' : unlock ? 'vault.action.unlock' : 'vault.action.create')
  const errorText = mismatch || error ? t(mismatch ? 'vault.password.mismatch' : error) : undefined
  const pinReady = digits.length === 6 && (unlock || confirmation.length === 6)

  useEffect(() => { if (!busy) first.current?.focus({ preventScroll: true }) }, [busy, keypad, confirming])

  function append(digit) {
    const issue = vaultCryptoIssue()
    if (issue) {
      resetPin()
      onCryptoIssue(issue)
      return
    }
    first.current?.focus({ preventScroll: true })
    if (mismatch) setMismatch(false)
    if (confirming) {
      setConfirmation(value => value.length < 6 ? value + digit : value)
      return
    }
    if (digits.length === 6) return
    const next = digits + digit
    setDigits(next)
    if (!unlock && next.length === 6) setConfirming(true)
  }

  function erase() {
    first.current?.focus({ preventScroll: true })
    if (mismatch) setMismatch(false)
    if (confirming && confirmation.length) setConfirmation(value => value.slice(0, -1))
    else {
      setConfirming(false)
      setDigits(value => value.slice(0, -1))
    }
  }

  function resetPin() {
    setDigits('')
    setConfirmation('')
    setConfirming(false)
  }

  function submit(event) {
    event.preventDefault()
    const form = event.currentTarget
    const issue = vaultCryptoIssue()
    if (issue) {
      form.reset()
      resetPin()
      onCryptoIssue(issue)
      return
    }
    const values = new FormData(form)
    const password = keypad ? digits : values.get('password')
    if (!password || busy || keypad && !pinReady) return
    if (!unlock && password !== (keypad ? confirmation : values.get('confirm'))) {
      setMismatch(true)
      if (keypad) {
        setConfirmation('')
        first.current?.focus()
      } else form.elements.namedItem('confirm').focus()
      return
    }
    form.reset()
    resetPin()
    setMismatch(false)
    void onSubmit(password, values.get('recovery'))
  }

  function pressKey(event) {
    if (!keypad || busy || event.ctrlKey || event.metaKey || event.altKey || event.nativeEvent.isComposing) return
    if (/^[0-9]$/.test(event.key)) append(event.key)
    else if (event.key === 'Backspace') erase()
    else if (event.key === 'Enter' && pinReady && event.target === first.current) event.currentTarget.requestSubmit()
    else return
    event.preventDefault()
  }

  return h('form', { className: 'vault-form', autoComplete: 'off', 'aria-busy': busy, onSubmit: submit,
    'aria-labelledby': setup ? setupTitleId : undefined,
    onKeyDown: pressKey,
    onInput(event) {
      const issue = vaultCryptoIssue()
      if (issue) {
        event.currentTarget.reset()
        resetPin()
        onCryptoIssue(issue)
      } else if (mismatch) setMismatch(false)
    } },
  setup && h('header', { className: 'vault-setup-heading' },
    h('h2', { id: setupTitleId }, t('vault.setup.title')),
    h('p', { id: setupHintId, className: 'vault-note' }, t(keypad ? 'vault.setup.pinHint' : 'vault.setup.keyboardHint'))),
  level === 'inner' && !unlock && h('p', { className: 'vault-note' }, t('vault.password.independent')),
  recover && h(CredentialField, { field: 'recovery', label: t('vault.field.recoveryCode'),
    autoComplete: 'off', initialRef: first, disabled: busy, errorId: error === 'vault.error.recover' ? messageId : undefined }),
  keypad ? h('div', { className: 'vault-field' },
    h('span', { 'aria-live': setup ? 'polite' : undefined, 'aria-atomic': setup ? 'true' : undefined }, pinLabel),
    h('div', { className: 'vault-pin-display', ref: first, tabIndex: 0, role: 'group', 'aria-label': pinLabel,
      'aria-invalid': errorText ? true : undefined,
      'aria-describedby': [setup && setupHintId, errorText && messageId].filter(Boolean).join(' ') || undefined },
    h('output', { 'data-length': pinStep.length }, '•'.repeat(pinStep.length) + '○'.repeat(6 - pinStep.length))),
    h('div', { className: 'vault-keypad' },
      ...PIN_KEYS.map(digit => digit === null ? h('span', { key: 'empty' })
        : h(VaultButton, { Button, key: digit, onClick: () => append(digit), disabled: busy || pinStep.length === 6 }, digit)),
      h(VaultButton, { Button, 'aria-label': t('vault.action.eraseDigit'), disabled: busy || !pinStep.length && !confirming, onClick: erase }, '⌫')))
    : h(CredentialField, { key: 'password', field: 'password', label: passwordLabel,
      autoComplete: credentialAutoComplete ?? (unlock ? 'current-password' : 'new-password'), initialRef: recover ? undefined : first, disabled: busy,
      hintId: setup ? setupHintId : undefined,
      errorId: ['vault.password.requirements', 'vault.password.independent', 'vault.error.unlock'].includes(error) ? messageId : undefined }),
  !unlock && !keypad && h(CredentialField, { field: 'confirm', label: t(recover ? 'vault.field.confirmNewPassword' : 'vault.field.repeatPassword'),
    autoComplete: 'new-password', disabled: busy, errorId: mismatch ? messageId : undefined }),
  errorText && (Notification
    ? h(Notification, { id: messageId, placement: 'bottom-end', kind: 'error' }, errorText)
    : h('div', { id: messageId }, h(Feedback, { kind: 'error' }, errorText))),
  busy && h(Feedback, { kind: 'status' }, t('vault.status.working')),
  h('div', { className: 'vault-credential-actions' },
    h(VaultButton, { Button, type: 'submit', variant: 'default', disabled: busy || keypad && !pinReady }, submitLabel),
    unlock && onRecover && h(VaultButton, { Button, onClick: onRecover, disabled: busy }, t('vault.action.recover')),
    unlock && onCreate && h(VaultButton, { Button, onClick: onCreate, disabled: busy }, t('vault.action.create')),
    onBack && h(VaultButton, { Button, variant: 'ghost', onClick: onBack, disabled: busy }, backText ?? t('vault.action.back'))),
  !recover && h(VaultButton, { Button, variant: 'ghost', disabled: busy, onClick: () => {
    resetPin()
    setMismatch(false)
    setKeyboard(!keyboard)
  } }, t(keypad ? 'vault.action.keyboard' : 'vault.action.keypad')))
}

function RecoveryReceipt({ code, onDone, Button, Feedback, t }) {
  const [notice, setNotice] = useState(null)
  const heading = useId()
  const headingNode = useRef(null)
  useEffect(() => { headingNode.current?.focus({ preventScroll: true }) }, [])

  async function copy() {
    try {
      await navigator.clipboard.writeText(code)
      setNotice({ kind: 'status', key: 'vault.status.copied' })
    } catch {
      setNotice({ kind: 'error', key: 'vault.error.copy' })
    }
  }

  return h('section', { 'aria-labelledby': heading, className: 'vault-form' },
    h('h2', { id: heading, tabIndex: -1, ref: headingNode }, t('vault.recovery.title')),
    h('p', { className: 'vault-note' }, t('vault.recovery.note')),
    h('code', { className: 'vault-recovery-code', 'aria-label': t('vault.field.recoveryCode') }, code),
    notice && h(Feedback, { kind: notice.kind }, t(notice.key)),
    h('div', { className: 'vault-actions' },
      h(VaultButton, { Button, onClick: () => void copy() }, t('vault.action.copy')),
      h(VaultButton, { Button, variant: 'default', onClick: onDone }, t('vault.action.saved'))))
}

function downloadName(name) {
  return name.replace(/[\\/\u0000-\u001f\u007f]/g, '_').replace(/^\.+$/, '')
}

function invalidDownload() {
  return Object.assign(new Error('Invalid vault download'), { code: 'integrity' })
}

// The browser cannot dismiss a picker or interrupt createWritable(), and the
// vault client cannot yet accept a per-download signal during its index read.
// Stop waiting immediately and dispose any resource that arrives afterwards.
async function waitForDownloadResource(promise, signal, dispose) {
  let onAbort
  const aborted = new Promise((resolve, reject) => {
    onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    signal.throwIfAborted()
    return await Promise.race([promise, aborted])
  } catch (error) {
    if (signal.aborted && dispose) void Promise.resolve(promise).then(dispose).catch(() => {})
    throw error
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

// A destination is closed only after the complete expected byte count has been
// authenticated. Reading and writing one vault chunk at a time bounds the
// native path and lets cancellation propagate in both directions.
async function writeVerifiedDownload(stream, writable, expectedSize, signal, wipeChunks) {
  let reader
  let writer
  let chunk
  let received = 0
  const abort = () => {
    void reader?.cancel(signal.reason).catch(() => {})
    void writer?.abort(signal.reason).catch(() => {})
  }
  try {
    reader = stream.getReader()
    writer = writable.getWriter()
    signal.addEventListener('abort', abort, { once: true })
    signal.throwIfAborted()
    for (;;) {
      const result = await reader.read()
      chunk = result.value
      signal.throwIfAborted()
      if (result.done) break
      if (!(chunk instanceof Uint8Array) || !chunk.byteLength || chunk.byteLength > CHUNK_BYTES ||
          received + chunk.byteLength > expectedSize) throw invalidDownload()
      received += chunk.byteLength
      await writer.write(chunk)
      if (wipeChunks) chunk.fill(0)
      chunk = undefined
    }
    if (received !== expectedSize) throw invalidDownload()
    signal.throwIfAborted()
    await writer.close()
  } catch (error) {
    await Promise.allSettled([reader?.cancel(error), writer?.abort(error)])
    throw error
  } finally {
    signal.removeEventListener('abort', abort)
    if (chunk instanceof Uint8Array) chunk.fill(0)
    reader?.releaseLock()
    writer?.releaseLock()
  }
}

export async function saveDownload(layer, file, suggestedName, signal, publishBlob) {
  if (!Number.isSafeInteger(file?.size) || file.size < 0) throw invalidDownload()
  signal.throwIfAborted()
  if (typeof globalThis.showSaveFilePicker === 'function') {
    const handle = await waitForDownloadResource(globalThis.showSaveFilePicker({ suggestedName }), signal)
    signal.throwIfAborted()
    const writable = await waitForDownloadResource(handle.createWritable(), signal, late => late.abort())
    try {
      signal.throwIfAborted()
      const stream = await waitForDownloadResource(layer.download(file.id), signal, late => late.cancel())
      await writeVerifiedDownload(stream, writable, file.size, signal, true)
    } catch (error) {
      if (!writable.locked) await writable.abort().catch(() => {})
      throw error
    }
    return
  }

  signal.throwIfAborted()
  const stream = await waitForDownloadResource(layer.download(file.id), signal, late => late.cancel())
  const chunks = []
  try {
    await writeVerifiedDownload(stream, new WritableStream({ write: chunk => { chunks.push(chunk) } }), file.size, signal, false)
    signal.throwIfAborted()
    publishBlob(new Blob(chunks, { type: 'application/octet-stream' }), suggestedName)
  } finally {
    for (const chunk of chunks) chunk.fill(0)
  }
}

const operationErrors = {
  insecure_context: 'vault.error.secureContext',
  crypto_unavailable: 'vault.error.cryptoUnavailable',
  duplicate: 'vault.error.duplicate',
  invalid_name: 'vault.error.invalidName',
  invalid_parent: 'vault.error.invalidParent',
  cycle: 'vault.error.cycle',
}

function VaultPath({ trail, pending, onNavigate, Button = FallbackButton, Breadcrumbs, ChevronRight, t }) {
  const path = useRef(null)
  useEffect(() => {
    if (path.current) path.current.scrollLeft = path.current.scrollWidth
  }, [trail])

  if (!trail.length) return null
  const folders = [{ id: null, name: t('vault.files.current') }, ...trail]
  if (Breadcrumbs) return h(Breadcrumbs, { label: t('vault.files.path'), className: 'storage-breadcrumbs',
    itemClassName: 'storage-breadcrumb-item', currentTag: 'span', currentLabel: 'location',
    items: folders.map((folder, index) => ({ id: folder.id ?? 'root', label: folder.name, disabled: pending,
      onActivate: () => void onNavigate(trail.slice(0, index)) })) })
  return h('nav', { className: 'storage-breadcrumbs', 'aria-label': t('vault.files.path'), ref: path },
    h('ol', null, folders.map((folder, index) => {
      const label = h('span', { title: folder.name }, folder.name)
      const className = 'storage-breadcrumb-item'
      return h('li', { key: folder.id ?? 'root' },
        index > 0 && (ChevronRight ? h(ChevronRight, { 'aria-hidden': true }) : h('span', { 'aria-hidden': true }, '/')),
        index === trail.length
          ? h('span', { className, 'aria-current': 'location' }, label)
          : h(Button, { type: 'button', variant: 'ghost', size: 'sm', className, disabled: pending,
            onClick: () => void onNavigate(trail.slice(0, index)) }, label))
    })))
}

function VaultFiles({ level, layer, ui, fileUI, renderToolbar, onBack, onLock, onReveal, idleMinutes, onIdleMinutes, locale, t }) {
  const { Button, ToolbarButton, Select, Feedback, Notification, Dialog, DialogPanel, ConfirmAction } = ui
  const { Popover, PopoverTrigger, PopoverContent } = ui
  const { FileCollection, createFileClipboard, useFileInteractions, useFileContextMenu, FileContextMenu, getFileIcon, icons } = fileUI
  const { ChevronRight, ClipboardPaste, Clock3, Download, FolderOpen, FolderPlus, Info, LayoutGrid, List, Scissors, Search, Trash2, Upload } = icons
  const picker = useRef(null)
  const canvas = useRef(null)
  const searchField = useRef(null)
  const folderOrigin = useRef(null)
  const infoOrigin = useRef(null)
  const currentFolder = useRef(null)
  const createForm = useId()
  const [clipboard] = useState(createFileClipboard)
  const [trail, setTrail] = useState([])
  const [creating, setCreating] = useState(false)
  const [layout, setLayout] = useState('grid')
  const [compact, setCompact] = useState(() => matchMedia(compactFilesQuery).matches)
  const [menu, setMenu] = useState(null)
  const [info, setInfo] = useState(null)
  const operation = useRef(null)
  const background = useRef(null)
  const hasVerifiedFiles = useRef(false)
  const refreshAfterOperation = useRef(false)
  const downloadUrls = useRef(new Map())
  const [files, setFiles] = useState(null)
  const [query, setQuery] = useState('')
  const [searchOpen, setSearchOpen] = useState(false)
  const [pending, setPending] = useState(true)
  const [downloadCancellable, setDownloadCancellable] = useState(false)
  const [error, setError] = useState('')

  function revoke(url) {
    clearTimeout(downloadUrls.current.get(url))
    downloadUrls.current.delete(url)
    URL.revokeObjectURL(url)
  }

  function publishBlob(blob, name) {
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = name
    document.body.append(link)
    try {
      link.click()
    } finally {
      link.remove()
      downloadUrls.current.set(url, setTimeout(() => revoke(url), 1000))
    }
  }

  async function readFiles(signal) {
    const entries = await layer.list(currentFolder.current)
    if (!signal.aborted) {
      hasVerifiedFiles.current = true
      setFiles(previous => JSON.stringify(previous) === JSON.stringify(entries) ? previous : entries)
    }
  }

  async function refreshQuietly() {
    if (document.hidden || navigator.onLine === false) return
    if (operation.current) {
      refreshAfterOperation.current = true
      return
    }
    if (background.current && !background.current.signal.aborted) return

    const controller = new AbortController()
    background.current = controller
    const initialRead = !hasVerifiedFiles.current
    try {
      await readFiles(controller.signal)
      if (initialRead && !controller.signal.aborted) setError('')
    } catch (error) {
      if (!controller.signal.aborted && currentFolder.current !== null && error?.code === 'invalid_parent') {
        setFiles(null)
        setInfo(null)
        setMenu(null)
        setError('vault.error.invalidParent')
      }
      // Keep the last verified list on transient failures.
    } finally {
      if (background.current === controller) background.current = null
    }
  }

  async function run(work, { refresh = true, mutation = false, cancellable = false } = {}) {
    if (operation.current) return false
    if (!refresh && background.current) refreshAfterOperation.current = true
    background.current?.abort()
    const controller = new AbortController()
    operation.current = controller
    setPending(true)
    setDownloadCancellable(cancellable)
    setError('')
    try {
      const signal = controller.signal
      await work(signal)
      signal.throwIfAborted()
      if (refresh) await readFiles(signal)
      return true
    } catch (error) {
      if (operation.current === controller && !controller.signal.aborted && error?.name !== 'AbortError') {
        setError(Object.hasOwn(operationErrors, error?.code) ? operationErrors[error.code] : 'vault.error.operation')
        if (mutation) refreshAfterOperation.current = true
      }
      return false
    } finally {
      if (operation.current === controller) {
        operation.current = null
        setPending(false)
        setDownloadCancellable(false)
        if (refreshAfterOperation.current) {
          refreshAfterOperation.current = false
          void refreshQuietly()
        }
      }
    }
  }

  function reload() { void run(() => {}) }

  async function navigate(nextTrail) {
    const parentId = nextTrail.at(-1)?.id ?? null
    const opened = await run(async signal => {
      const entries = await layer.list(parentId)
      signal.throwIfAborted()
      currentFolder.current = parentId
      hasVerifiedFiles.current = true
      setTrail(nextTrail)
      setFiles(entries)
      setQuery('')
      setSearchOpen(false)
      setMenu(null)
    }, { refresh: false })
    if (opened) canvas.current?.focus({ preventScroll: true })
  }

  useEffect(() => {
    let refreshTimer
    function scheduleRefresh() {
      if (refreshTimer !== undefined || document.hidden || navigator.onLine === false) return
      refreshTimer = setTimeout(() => {
        refreshTimer = undefined
        void refreshQuietly()
      }, REFRESH_DELAY_MS)
    }

    reload()
    const interval = setInterval(scheduleRefresh, 30_000)
    window.addEventListener('focus', scheduleRefresh)
    window.addEventListener('online', scheduleRefresh)
    document.addEventListener('visibilitychange', scheduleRefresh)
    return () => {
      window.removeEventListener('focus', scheduleRefresh)
      window.removeEventListener('online', scheduleRefresh)
      document.removeEventListener('visibilitychange', scheduleRefresh)
      clearInterval(interval)
      clearTimeout(refreshTimer)
      operation.current?.abort()
      operation.current = null
      background.current?.abort()
      background.current = null
      hasVerifiedFiles.current = false
      refreshAfterOperation.current = false
      clipboard.write(null)
      for (const url of downloadUrls.current.keys()) revoke(url)
    }
  }, [layer])

  useEffect(() => {
    const media = matchMedia(compactFilesQuery)
    const update = () => setCompact(media.matches)
    media.addEventListener('change', update)
    return () => media.removeEventListener('change', update)
  }, [])

  const needle = query.trim().normalize('NFC').toLocaleLowerCase(locale)
  const rows = needle ? (files ?? []).filter(file => file.name.normalize('NFC').toLocaleLowerCase(locale).includes(needle)) : files ?? []
  const confirmedMenuFile = menu && rows.find(file => file.id === menu.id)
  const parentId = trail.at(-1)?.id ?? null
  const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 })
  const dateTime = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' })

  function fileSize(size) {
    const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
    let index = 0
    while (size >= 1024 && index < units.length - 1) {
      size /= 1024
      index++
    }
    return number.format(size) + ' ' + units[index]
  }

  function openInfo(file, origin = document.activeElement) {
    infoOrigin.current = origin
    setInfo(file)
  }

  function openEntry(file) {
    if (file.kind === 'directory') void navigate([...trail, file])
    else openInfo(file)
  }

  function download(file) {
    const suggestedName = downloadName(file.name) || t('vault.download.fallbackName')
    return run(signal => saveDownload(layer, file, suggestedName, signal, publishBlob), { refresh: false, cancellable: true })
  }

  const interactions = useFileInteractions({
    rows, clipboard, scope: level, folderKey: parentId, compact,
    busy: pending || Boolean(info || creating), onOpen: openEntry, onPreview: openEntry,
    canMove: () => true,
    accepts(transfer, destination) {
      return transfer.scope === level && transfer.mode === 'move' &&
        transfer.folderKey !== (destination?.id ?? parentId) &&
        !transfer.entries.some(entry => trail.some(folder => folder.id === entry.id))
    },
    onPaste(transfer, destination) {
      return run(() => layer.moveMany(transfer.entries.map(entry => entry.id), destination?.id ?? parentId), { mutation: true })
    },
  })
  const context = useFileContextMenu({
    disabled: pending || Boolean(info || creating),
    resolveTarget(element) {
      const source = element.closest('[data-file-entry]')
      const id = source?.getAttribute('data-file-entry')
      return rows.some(file => file.id === id) ? { id, source } : null
    },
    onOpen: setMenu,
  })

  function fileEntry(file) {
    const { icon, tone } = getFileIcon(file.name, file.kind)
    const Icon = icons[icon] ?? (file.kind === 'directory' ? icons.Folder ?? icons.File : icons.File)
    const { 'aria-selected': selected, ...entry } = interactions.entryProps(file)
    const cut = interactions.clipboardEntry?.folderKey === parentId &&
      interactions.clipboardEntry.entries.some(item => item.id === file.id)
    return h(VaultButton, {
      Button, ...entry, variant: 'ghost', className: 'storage-file-name', disabled: pending,
      'aria-pressed': selected, 'aria-label': file.name, title: file.name, 'aria-keyshortcuts': 'Shift+F10',
      'data-file-cut': cut ? 'true' : undefined,
    }, Icon && h(Icon, { 'data-file-tone': tone, 'aria-hidden': true }), h('span', { title: file.name }, file.name))
  }

  const columns = [
    { id: 'name', header: t('vault.files.name'), render: fileEntry },
    { id: 'size', header: t('vault.files.size'), render: file => file.kind === 'directory' ? '' : fileSize(file.size) },
    { id: 'modifiedAt', header: t('vault.files.updatedAt'), render: file => dateTime.format(file.modifiedAt) },
  ]

  function iconButton(Icon, label, options) {
    if (Icon && ToolbarButton) return h(ToolbarButton, { ...options, label, icon: Icon })
    return h(VaultButton, { Button, ...options, title: label, 'aria-label': label, size: 'icon' },
      Icon ? h(Icon, { 'aria-hidden': true }) : label)
  }

  function changeSearch(value) {
    setQuery(value)
    setMenu(null)
  }

  const searchLabel = t('vault.files.search')
  const clearSearchLabel = t('vault.files.clearSearch')
  const toolbar = h('div', { className: 'vault-toolbar', 'data-vault-private': '' },
      h('div', { className: 'vault-actions' },
        files && h('div', { className: 'storage-tool-group' },
          iconButton(LayoutGrid, t('vault.files.grid'), { variant: layout === 'grid' ? 'secondary' : 'ghost',
            'aria-pressed': layout === 'grid', onClick: () => setLayout('grid') }),
          iconButton(List, t('vault.files.list'), { variant: layout === 'list' ? 'secondary' : 'ghost',
            'aria-pressed': layout === 'list', onClick: () => setLayout('list') }),
          iconButton(Upload, t('vault.files.upload'), {
            variant: 'ghost', disabled: pending, onClick: () => picker.current?.click(),
          }),
          iconButton(FolderPlus ?? FolderOpen, t('vault.files.mkdir'), {
            variant: 'ghost', disabled: pending, onClick(event) {
              folderOrigin.current = event.currentTarget
              setError('')
              setCreating(true)
            },
          }),
          interactions.canPaste && iconButton(ClipboardPaste, t('vault.files.paste'), {
            variant: 'ghost', async onClick() {
              if (await interactions.paste()) canvas.current?.focus({ preventScroll: true })
            },
          })),
        h(Popover, { open: searchOpen, onOpenChange: setSearchOpen },
          h(PopoverTrigger, { asChild: true }, iconButton(Search, searchLabel, {
            className: 'storage-search-trigger', 'data-filter-active': Boolean(needle) || undefined,
          })),
          h(PopoverContent, {
            align: 'end', collisionPadding: 8, className: 'storage-search-popover vault-search',
            'aria-label': searchLabel, 'data-vault-private': '',
            onOpenAutoFocus(event) { event.preventDefault(); searchField.current?.focus() },
            onEscapeKeyDown(event) { if (event.isComposing) event.preventDefault() },
          }, h('div', { className: 'storage-search' },
            Search && h(Search, { className: 'storage-search-icon', 'aria-hidden': true }),
            h('input', {
              ref: searchField, type: 'search', value: query, maxLength: 255, autoComplete: 'off', autoCorrect: 'off',
              autoCapitalize: 'none', spellCheck: false, 'aria-label': searchLabel, placeholder: searchLabel,
              onChange: event => changeSearch(event.target.value),
              onKeyDown(event) {
                if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
                event.preventDefault(); setSearchOpen(false)
              },
            }),
            query && h(Button ?? FallbackButton, {
              type: 'button', variant: 'ghost', size: 'icon', 'aria-label': clearSearchLabel, title: clearSearchLabel,
              onClick() { changeSearch(''); searchField.current?.focus() },
            }, Trash2 ? h(Trash2, { 'aria-hidden': true }) : h('span', { 'aria-hidden': true }, '⌫')),
          )),
        ),
        onBack && h(VaultButton, { Button, variant: 'ghost', onClick() { operation.current?.abort(); onBack() } }, t('vault.action.back')),
        h(IdleLockControl, { minutes: idleMinutes, onChange: onIdleMinutes, t, Select, Clock3 }),
        h(VaultLockButton, { Button, ToolbarButton, label: t('vault.action.lock'), onLock() { operation.current?.abort(); onLock() },
          revealEnabled: level === 'outer' && !pending,
          onReveal() { if (!operation.current) onReveal() } })),
    )
  return h('div', { className: 'vault-files' },
    renderToolbar ? renderToolbar(toolbar) : toolbar,
    h(VaultPath, { trail, pending, onNavigate: navigate, Button, Breadcrumbs: ui.Breadcrumbs, ChevronRight, t }),
    pending && h('div', { className: 'vault-operation-status' },
      h(Feedback, { kind: 'status' }, t(files ? 'vault.status.working' : 'vault.status.loading')),
      downloadCancellable && h(VaultButton, { Button, variant: 'ghost', onClick() { operation.current?.abort() } }, t('vault.action.cancel'))),
    error && !creating && h(Notification ?? Feedback, { kind: 'error' }, t(error)),
    files ? h('section', {
      ...interactions.canvasProps, ...context, ref: canvas, className: 'storage-canvas vault-file-canvas',
      'aria-label': t('vault.files.current'),
      onKeyDown(event) { if (!menu && !context.onKeyDown(event)) interactions.canvasProps.onKeyDown(event) },
    },
      h('input', {
        ref: picker, type: 'file', multiple: true, hidden: true, disabled: pending, 'aria-label': t('vault.files.upload'),
        onChange(event) {
          const selected = Array.from(event.currentTarget.files)
          event.currentTarget.value = ''
          if (selected.length) void run(async signal => {
            for (const file of selected) {
              signal.throwIfAborted()
              await layer.upload(file, { parentId, signal })
            }
          }, { mutation: true })
        },
      }),
      rows.length === 0 && h('div', { className: 'storage-empty', role: 'status' },
        FolderOpen && h(FolderOpen, { 'aria-hidden': true }),
        h('p', null, t(needle ? 'vault.files.noMatches' : 'vault.files.empty')),
      ),
      h(FileCollection, {
        rows, columns, layout, iconSize: 'medium', gridLabel: t('vault.files.grid'), renderEntry: fileEntry,
      }),
    ) : !pending && h(VaultButton, { Button, onClick: reload }, t('vault.action.retry')),
    h(FileContextMenu, {
      label: t('vault.files.actions'), active: confirmedMenuFile ? menu : null, compact,
      onOpenChange(open) { if (!open) setMenu(null) },
    }, rememberFocus => confirmedMenuFile && h('div', { className: 'vault-file-menu' },
      confirmedMenuFile.kind === 'directory' ? h(VaultButton, { Button, variant: 'ghost', disabled: pending, onClick() {
        rememberFocus()
        setMenu(null)
        openEntry(confirmedMenuFile)
      } }, FolderOpen && h(FolderOpen, { 'aria-hidden': true }), t('vault.files.open'))
        : h(VaultButton, { Button, variant: 'ghost', disabled: pending, onClick() {
          rememberFocus()
          setMenu(null)
          void download(confirmedMenuFile)
        } }, Download && h(Download, { 'aria-hidden': true }), t('vault.files.download')),
      interactions.canCutSelection(confirmedMenuFile) && h(VaultButton, { Button, variant: 'ghost', onClick() {
        interactions.cut(confirmedMenuFile)
        rememberFocus()
        setMenu(null)
      } }, Scissors && h(Scissors, { 'aria-hidden': true }), t('vault.files.cut')),
      confirmedMenuFile.kind !== 'directory' && h(VaultButton, { Button, variant: 'ghost', disabled: pending, onClick() {
        rememberFocus()
        setMenu(null)
        openInfo(confirmedMenuFile, menu.source)
      } }, Info && h(Info, { 'aria-hidden': true }), t('vault.files.info')),
      h(ConfirmAction, {
        label: t('vault.files.remove'), confirmLabel: t('vault.files.confirmRemove'),
        cancelLabel: t('vault.action.cancel'), closeLabel: t('vault.action.close'),
        triggerVariant: 'ghost', confirmVariant: 'destructive',
        triggerIcon: Trash2 && h(Trash2, { 'aria-hidden': true }),
        detail: h('span', { 'data-vault-private': '' }, confirmedMenuFile.name,
          confirmedMenuFile.kind === 'directory' && h('span', { className: 'vault-remove-folder-note' }, t('vault.files.removeFolder'))),
        pending, error: error ? t(error) : undefined,
        async onConfirm() {
          const removed = await run(() => layer.remove(confirmedMenuFile.id), { mutation: true })
          if (removed) {
            setMenu(null)
            canvas.current?.focus({ preventScroll: true })
          }
          return removed
        },
      }),
    )),
    creating && h(Dialog, { open: true, onOpenChange(open) { if (!open && !pending) { setCreating(false); setError('') } } },
      h(DialogPanel, {
        title: t('vault.files.mkdir'), icon: FolderPlus && h(FolderPlus, { 'aria-hidden': true }), 'data-vault-private': '',
        closeLabel: t('vault.action.close'), closeDisabled: pending,
        onOpenAutoFocus(event) {
          event.preventDefault()
          document.getElementById(createForm)?.elements.namedItem('name')?.focus()
        },
        onCloseAutoFocus(event) {
          event.preventDefault()
          if (folderOrigin.current?.isConnected) folderOrigin.current.focus({ preventScroll: true })
        },
        footer: h('div', { className: 'vault-actions' },
          h(VaultButton, { Button, disabled: pending, onClick() { setCreating(false); setError('') } }, t('vault.action.cancel')),
          h(VaultButton, { Button, type: 'submit', form: createForm, variant: 'default', disabled: pending }, t('vault.files.create'))),
      },
      h('form', { id: createForm, className: 'vault-form', async onSubmit(event) {
        event.preventDefault()
        const name = new FormData(event.currentTarget).get('name')
        const created = await run(() => layer.mkdir(name, parentId), { mutation: true })
        if (created) setCreating(false)
      } },
      h('label', { className: 'vault-field' }, t('vault.files.name'),
        h('input', { name: 'name', required: true, maxLength: 1024, autoComplete: 'off', autoCapitalize: 'none', spellCheck: false,
          'aria-invalid': error === 'vault.error.invalidName' || error === 'vault.error.duplicate' || undefined })),
      error && h(Feedback, { kind: 'error' }, t(error)))),
    ),
    info && h(Dialog, { open: true, onOpenChange(open) { if (!open) setInfo(null) } },
      h(DialogPanel, {
        title: t('vault.files.info'), icon: Info && h(Info, { 'aria-hidden': true }), 'data-vault-private': '',
        closeLabel: t('vault.action.close'),
        onCloseAutoFocus(event) {
          event.preventDefault()
          const target = infoOrigin.current?.isConnected ? infoOrigin.current : canvas.current
          target?.focus({ preventScroll: true })
        },
      }, h('dl', { className: 'storage-file-details' },
        h('dt', null, t('vault.files.name')), h('dd', null, info.name),
        h('dt', null, t('vault.files.size')), h('dd', null, fileSize(info.size)),
        h('dt', null, t('vault.files.updatedAt')), h('dd', null, dateTime.format(info.modifiedAt)),
      )),
    ),
  )
}

function credentialErrorKey(error, mode) {
  if (error?.code === 'insecure_context') return 'vault.error.secureContext'
  if (error?.code === 'crypto_unavailable' || error?.name === 'NotSupportedError') return 'vault.error.cryptoUnavailable'
  if (error?.code === 'password' && mode !== 'unlock') return 'vault.password.requirements'
  if (error?.code === 'password_reused') return 'vault.password.independent'
  if (mode === 'unlock' && ['credentials', 'password'].includes(error?.code)) return 'vault.error.unlock'
  if (mode === 'recover' && error?.code === 'credentials') return 'vault.error.recover'
  return mode === 'setup' ? 'vault.error.create' : 'vault.error.unavailable'
}

function VaultCryptoUnavailable({ ui, useTranslation = useDefaultVaultTranslation, issue }) {
  const { t } = useTranslation()
  const { Feedback } = ui
  const message = issue === 'insecure_context' ? 'vault.error.secureContext' : 'vault.error.cryptoUnavailable'
  return h('section', { className: 'vault-page', 'aria-label': t('vault.title'), 'data-view': 'gate' },
    h('div', { className: 'vault-gate' },
      h('div', { className: 'vault-gate-symbol' }, h(VaultGlyph, { size: 24 })),
      h('div', { className: 'vault-form' }, h(Feedback, { kind: 'error' }, t(message)))))
}

export function VaultPage(props) {
  const issue = vaultCryptoIssue()
  if (issue) return h(VaultCryptoUnavailable, { ...props, issue })
  return h(AvailableVaultPage, props)
}

function AvailableVaultPage({ client, ui, fileUI = ui.fileUI, renderToolbar, useTranslation = useDefaultVaultTranslation }) {
  const { locale, t } = useTranslation()
  const { Button, Feedback, Notification } = ui
  const root = useRef(null)
  const layers = useRef({ outer: null, inner: null })
  const active = useRef(null)
  const idleCleanup = useRef(null)
  const hidden = useRef(false)
  const [screen, setScreen] = useState(initialScreen)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [idleMinutes, setIdleMinutes] = useState(readVaultIdleLock)
  const [lockedByIdle, setLockedByIdle] = useState(false)
  const { mode, level } = screen
  const open = Boolean(layers.current.outer)
  const currentCryptoIssue = vaultCryptoIssue()

  function clear(level) {
    active.current = null
    layers.current.inner?.lock()
    layers.current.inner = null
    if (level === 'outer') {
      idleCleanup.current?.()
      idleCleanup.current = null
      layers.current.outer?.lock()
      layers.current.outer = null
    }
  }

  function go(mode, level, code) {
    setError('')
    setBusy(false)
    setLockedByIdle(false)
    setScreen({ mode, level, code })
  }

  async function start(work, accept, reject) {
    if (active.current || hidden.current) return
    const token = {}
    active.current = token
    setError('')
    setBusy(true)
    try {
      const result = await work()
      if (active.current === token) {
        active.current = null
        setBusy(false)
        accept(result)
      } else {
        (result?.layer ?? result)?.lock?.()
      }
    } catch (reason) {
      if (active.current !== token) return
      active.current = null
      setBusy(false)
      reject(reason)
    }
  }

  function inspect(level) {
    if (active.current || hidden.current || level === 'inner' && !layers.current.outer) return
    const issue = vaultCryptoIssue()
    if (issue) {
      clear('outer')
      go(issue, 'outer')
      return
    }
    go('loading', level)
    return start(
      () => level === 'outer' ? client.inspect() : layers.current.outer.inspectNext(),
      exists => go(exists ? 'unlock' : 'setup', level),
      reason => {
        const issue = vaultCryptoIssue() ?? (reason?.name === 'NotSupportedError' ? 'crypto_unavailable' :
          ['insecure_context', 'crypto_unavailable'].includes(reason?.code) ? reason.code : undefined)
        if (issue) {
          clear('outer')
          go(issue, 'outer')
        } else go('unavailable', level)
      },
    )
  }

  useEffect(() => {
    if (currentCryptoIssue) clear('outer')
  }, [currentCryptoIssue])

  useEffect(() => {
    hidden.current = false
    void inspect('outer')

    function hide() {
      hidden.current = true
      if (root.current) root.current.hidden = true
      // Dialog portals sit outside the page root and may be visible before React settles a BFCache transition.
      for (const overlay of document.querySelectorAll('[data-vault-private]')) overlay.hidden = true
      clear('outer')
      go('loading', 'outer')
    }

    function show(event) {
      if (!event.persisted || !hidden.current) return
      hidden.current = false
      void inspect('outer')
    }

    window.addEventListener('pagehide', hide)
    window.addEventListener('pageshow', show)
    return () => {
      window.removeEventListener('pagehide', hide)
      window.removeEventListener('pageshow', show)
      clear('outer')
    }
  }, [client])

  useEffect(() => {
    if (!hidden.current && screen.mode !== 'loading' && root.current) root.current.hidden = false
  }, [screen])

  useEffect(() => {
    function syncIdlePreference(event) {
      if (event.key === vaultIdleLockKey || event.key === null) setIdleMinutes(readVaultIdleLock())
    }
    window.addEventListener('storage', syncIdlePreference)
    return () => window.removeEventListener('storage', syncIdlePreference)
  }, [])

  useEffect(() => {
    if (!open) return
    const stop = startVaultIdleLock(document, idleMinutes, () => {
      if (layers.current.outer && !hidden.current) lock(true)
    })
    idleCleanup.current = stop
    return () => {
      stop()
      if (idleCleanup.current === stop) idleCleanup.current = null
    }
  }, [client, open, idleMinutes, level])

  function backToOuter() {
    clear('inner')
    if (layers.current.outer) go('files', 'outer')
  }

  function lock(idle) {
    clear('outer')
    go('unlock', 'outer')
    if (idle === true) setLockedByIdle(true)
  }

  function changeIdleMinutes(minutes) {
    if (!vaultIdleLockMinutes.includes(minutes)) return
    saveVaultIdleLock(minutes)
    setIdleMinutes(minutes)
  }

  function submit(password, recovery) {
    const owner = level === 'outer' ? client : layers.current.outer
    if (!owner) return
    const suffix = level === 'outer' ? 'Outer' : 'Next'
    const verb = mode === 'recover' ? 'recover' : mode === 'unlock' ? 'unlock' : 'create'
    return start(
      () => mode === 'recover' ? owner[verb + suffix](recovery, password) : owner[verb + suffix](password),
      result => {
        layers.current[level] = result.layer ?? result
        go(result.recoveryCode ? 'receipt' : 'files', level, result.recoveryCode)
      },
      reason => {
        if (['insecure_context', 'crypto_unavailable'].includes(reason?.code) || reason?.name === 'NotSupportedError') {
          clear('outer')
          go(reason?.name === 'NotSupportedError' ? 'crypto_unavailable' : reason.code, 'outer')
        } else if (mode === 'setup' && reason?.code === 'conflict') void inspect(level)
        else setError(credentialErrorKey(reason, mode))
      },
    )
  }

  if (currentCryptoIssue || mode === 'insecure_context' || mode === 'crypto_unavailable') {
    return h(VaultCryptoUnavailable, { ui, useTranslation, issue: currentCryptoIssue ?? mode })
  }

  const onBack = mode === 'recover' ? () => go('unlock', level) : level === 'inner' ? backToOuter : undefined
  let content
  if (mode === 'files') {
    content = h(VaultFiles, { key: level, level, layer: layers.current[level], ui, fileUI, renderToolbar, onBack, onLock: lock, idleMinutes,
      onIdleMinutes: changeIdleMinutes, locale, t,
      onReveal: () => void inspect('inner') })
  } else {
    let panel
    if (mode === 'loading') {
      panel = h(Feedback, { kind: 'status' }, t('vault.status.loading'))
    } else if (mode === 'unavailable') {
      panel = h('div', { className: 'vault-form' },
        h(Notification ?? Feedback, { kind: 'error' }, t('vault.error.unavailable')),
        h('div', { className: 'vault-actions' },
          onBack && h(VaultButton, { Button, variant: 'ghost', onClick: onBack }, t('vault.action.back')),
          h(VaultButton, { Button, onClick: () => void inspect(level) }, t('vault.action.retry'))))
    } else if (mode === 'receipt') {
      panel = h(RecoveryReceipt, { code: screen.code, onDone: () => go('files', level), Button, Feedback, t })
    } else {
      panel = h(Credentials, { key: `${level}/${mode}`, mode, level, busy, error, Button, Feedback, Notification, onBack, onSubmit: submit, t,
        onCryptoIssue: issue => { clear('outer'); go(issue, 'outer') },
        onCreate: level === 'inner' ? () => go('setup', level) : undefined,
        onRecover: () => go('recover', level) })
    }
    content = h('div', { className: 'vault-gate', key: `${level}/${mode}` },
      h('div', { className: 'vault-gate-symbol' }, h(VaultGlyph, { size: 24 })), panel)
  }

  return h('section', { className: 'vault-page', 'aria-label': t('vault.title'), 'data-view': mode === 'files' ? 'files' : 'gate', ref: root },
    content, lockedByIdle && h(Notification ?? Feedback, { kind: 'info' }, t('vault.lock.autoLocked')))
}
