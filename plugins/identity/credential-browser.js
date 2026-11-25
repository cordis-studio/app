// Personal credentials use only identity's same-origin session API. Secret values
// are retained solely by the currently open dialog and never enter URLs or storage.
import { describeCredentialPermission } from './credential-permission-copy.js'

const personalRoot = '#/app/plugins/identity/me'
const detailRoot = `${personalRoot}/credentials/`
const builtInTypes = new Map([
  ['platform-api', { issuer: 'identity', label: 'platformApiCredential' }],
  ['model-api', { issuer: 'model-services', label: 'modelApiCredential' }],
  ['proxy-subscription', { issuer: 'proxy-services', label: 'proxySubscriptionCredential' }],
])
const issuerLabels = new Map([
  ['identity', 'credentialIssuerIdentity'], ['model-services', 'credentialIssuerModels'],
  ['proxy-services', 'credentialIssuerProxy'],
])
const reservedIssuers = new Set([...issuerLabels.keys(), 'platform', 'cordiss'])
const slug = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const actionNames = new Set(['rotate', 'disable', 'enable', 'revoke', 'delete', 'reveal'])
function invalidResponse() { return Object.assign(new Error('invalid_response'), { status: 200 }) }
const controlCharacters = /[\p{Cc}\p{Cf}\p{Cs}]/u
const sensitiveLabel = /(?:\b[a-z][a-z0-9+.-]*:\/\/|\bBearer\s+[A-Za-z0-9_.~+/-]{12,}|(?:ckey_|cgk_|ccv1_|p-)[A-Za-z0-9_-]{43})/i

function validSlug(value) {
  return typeof value === 'string' && value.length <= 63 && slug.test(value)
}

function credentialIssuer(type) {
  const builtIn = builtInTypes.get(type)
  if (builtIn) return builtIn.issuer
  if (typeof type !== 'string' || type.length > 127) return undefined
  const [issuer, localType, extra] = type.split('.')
  if (extra === undefined && validSlug(issuer) && validSlug(localType) && !reservedIssuers.has(issuer)) return issuer
}

function publicLabel(value) {
  const checkedText = label => typeof label === 'string' && label.trim() && label.length <= 100 &&
    !controlCharacters.test(label) && !sensitiveLabel.test(label) ? label.trim() : undefined
  if (typeof value === 'string') return checkedText(value)
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const chinese = checkedText(value['zh-CN'])
    const english = checkedText(value.en)
    if (chinese || english) return { 'zh-CN': chinese, en: english }
  }
}

function validId(type, id) {
  const pattern = builtInTypes.has(type) ? /^[a-z0-9-]{1,256}$/i : /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
  return typeof id === 'string' && pattern.test(id)
}
function validEventId(id) {
  return typeof id === 'string' && id.length > 0 && id.length <= 256 && !controlCharacters.test(id)
}

export function personalCredentialDetail(hash) {
  if (typeof hash !== 'string') return undefined
  const prefix = hash.startsWith('#') ? detailRoot : detailRoot.slice(1)
  if (!hash.startsWith(prefix)) return undefined
  const parts = hash.slice(prefix.length).split('/')
  if (parts.length !== 2 || !credentialIssuer(parts[0])) return undefined
  try {
    const id = decodeURIComponent(parts[1])
    return validId(parts[0], id) ? { type: parts[0], id } : undefined
  } catch { return undefined }
}

export function personalCredentialDetailHash(type, id) {
  return credentialIssuer(type) && validId(type, id) ? `${detailRoot}${type}/${encodeURIComponent(id)}` : undefined
}

// Never copy arbitrary response properties into long-lived component state.
function publicCredential(item) {
  const issuer = credentialIssuer(item?.type)
  if (!issuer || issuer !== item.issuer || !validId(item.type, item.id) || typeof item.name !== 'string') return null
  return {
    type: item.type, id: item.id, name: item.name, issuer: item.issuer,
    permissions: Array.isArray(item.permissions) ? item.permissions.filter(value => typeof value === 'string') : [],
    createdAt: item.createdAt, expiresAt: item.expiresAt,
    disabled: item.disabled === true, revokedAt: item.revokedAt, generation: item.generation,
  }
}

function publicType(item) {
  const issuer = credentialIssuer(item?.type)
  if (!issuer || issuer !== item.issuer || !Array.isArray(item.actions)) return null
  return { type: item.type, issuer, label: publicLabel(item.label), canIssue: item.canIssue === true && item.available !== false,
    actions: [...new Set(item.actions.filter(action => actionNames.has(action)))] }
}

function publicEvent(item) {
  if (!item || !validEventId(item.id) || (item.time !== null && !Number.isFinite(item.time))) return null
  const result = { id: item.id, time: item.time }
  for (const field of ['pluginId', 'operation', 'model', 'method', 'route']) {
    if (typeof item[field] === 'string') result[field] = item[field]
  }
  if (typeof item.status === 'string' || Number.isInteger(item.status)) result.status = item.status
  for (const field of ['durationMs', 'inputTokens', 'outputTokens', 'totalTokens', 'images', 'videoSeconds', 'audioRequests', 'toolRequests']) {
    if (Number.isFinite(item[field]) && item[field] >= 0) result[field] = item[field]
  }
  return result
}

const metricKeys = {
  total: 'credentialTotal', requests: 'credentialRequests', inputTokens: 'credentialInputTokens',
  outputTokens: 'credentialOutputTokens', totalTokens: 'credentialTotalTokens', images: 'credentialImages',
  videoSeconds: 'credentialVideoSeconds', audioRequests: 'credentialAudioRequests', toolRequests: 'credentialToolRequests',
}

export function createCredentialViews({ React, Button, shared, icons, personal, useTranslation, useAction, useAutoReload,
  useWorkspaceBreadcrumbs }) {
  const { createElement: h, Fragment, useEffect, useId, useRef, useState } = React
  const { ResourceTable, SchemaForm, StatusMessage, Tabs, TabsList, TabsTrigger, TabsContent,
    Dialog, DialogPanel, Popover, PopoverTrigger, PopoverContent, PageToolbar, ToolbarSearch } = shared
  const icon = name => icons[name] ? h(icons[name], { 'aria-hidden': true, size: 18, strokeWidth: 1.8 }) : null
  function IconButton({ icon: name, children, ...props }) {
    return h(Button, { type: 'button', ...props }, icon(name), children)
  }
  function Feedback({ text, error = false }) {
    return text ? h(StatusMessage, { kind: error ? 'error' : 'info' }, text) : null
  }
  function ModelCredentialGuidance({ types, t }) {
    if (types.some(type => type.type === 'model-api' && type.canIssue)) return null
    return h('p', { className: 'cordiss-identity__hint cordiss-credential-model-hint', role: 'status' },
      t('modelCredentialUnavailable'))
  }
  const typeLabel = (type, metadata, t, locale) => {
    const builtIn = builtInTypes.get(type)
    if (builtIn) return t(builtIn.label)
    const label = metadata?.label
    if (typeof label === 'string') return label
    return label?.[locale] ?? label?.['zh-CN'] ?? label?.en ?? credentialIssuer(type) ?? t('credential')
  }
  const issuerLabel = (issuer, t) => issuerLabels.has(issuer) ? t(issuerLabels.get(issuer))
    : validSlug(issuer) ? issuer : t('keyUnknown')
  const formatTime = (value, locale) => {
    if (value == null || value === '') return undefined
    const date = new Date(value)
    return Number.isFinite(date.getTime()) ? new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(date) : undefined
  }
  const stateOf = entry => entry.revokedAt != null ? 'revoked'
    : entry.expiresAt != null && Number.isFinite(new Date(entry.expiresAt).getTime()) && new Date(entry.expiresAt).getTime() <= Date.now()
      ? 'keyExpired' : entry.disabled ? 'keyDisabled' : 'keyActive'
  const availableActions = (entry, type) => (type?.actions ?? []).filter(action => {
    if (action === 'reveal') return entry.type === 'proxy-subscription' && stateOf(entry) === 'keyActive'
    if (action === 'delete') return true
    if (entry.revokedAt != null) return false
    if (action === 'enable') return entry.disabled && stateOf(entry) !== 'keyExpired'
    if (action === 'disable') return !entry.disabled
    return true
  })

  function SecretDialog({ secret, close, restoreFocus }) {
    const { t } = useTranslation()
    const [copyStatus, setCopyStatus] = useState()
    const warning = useRef(null)
    const secretInput = useRef(null)
    const subscription = secret.kind === 'url'
    useEffect(() => { warning.current?.focus() }, [])
    return h(Dialog, { open: true, onOpenChange: open => { if (!open) close() } },
      h(DialogPanel, { title: t(subscription ? 'subscriptionLink' : 'credentialGenerated'), icon: icon(subscription ? 'Link2' : 'KeyRound'),
        closeLabel: t('close'), closeOnBackdrop: false,
        onCloseAutoFocus(event) { if (restoreFocus?.()) event.preventDefault() },
        footer: h(IconButton, { icon: 'Copy', onClick: async () => {
          try {
            if (typeof navigator.clipboard?.writeText === 'function') {
              await navigator.clipboard.writeText(secret.value)
              setCopyStatus('copied')
              return
            }
          } catch { /* Try copying the selected existing field below. */ }
          let copied = false
          const input = secretInput.current
          if (input) {
            input.focus()
            input.select()
            try { copied = typeof document.execCommand === 'function' && document.execCommand('copy') === true } catch { /* Keep the selection for manual copying. */ }
          }
          setCopyStatus(copied ? 'copied' : 'copyCredentialFailed')
        } }, t(subscription ? 'copySubscriptionLink' : 'copyKey')) },
        h('p', { className: 'cordiss-identity__hint', ref: warning, tabIndex: -1 },
          t(subscription ? 'subscriptionLinkHint' : 'saveKeyWarning')),
        h('input', { ref: secretInput, className: 'cordiss-identity__token', 'aria-label': t(subscription ? 'subscriptionLink' : 'keyLabel'),
          type: 'text', value: secret.value, readOnly: true, spellCheck: false, autoComplete: 'off',
          onFocus: event => event.currentTarget.select() }),
        h(Feedback, { text: copyStatus && t(copyStatus), error: copyStatus === 'copyCredentialFailed' }),
      ))
  }

  function PermissionChoices({ selected, options, onChange, disabled }) {
    const { t } = useTranslation()
    const id = useId()
    const selectedPermissions = new Set(selected)
    const checked = options.filter(permission => selectedPermissions.has(permission))
    const all = options.length > 0 && checked.length === options.length
    const mixed = checked.length > 0 && !all
    const ref = useRef(null)
    useEffect(() => { if (ref.current) ref.current.indeterminate = mixed }, [mixed])
    return h('fieldset', { className: 'cordiss-ui-fieldset cordiss-credential-permissions', disabled },
      h('legend', null, h('span', { className: 'cordiss-ui-field-heading' }, icon('ShieldCheck'), t('permissions'))),
      h('label', { className: 'cordiss-credential-permission-all' }, h('input', { type: 'checkbox', ref, checked: all,
        'aria-checked': mixed ? 'mixed' : undefined, disabled: !options.length,
        onChange: event => onChange(event.currentTarget.checked ? [...options] : []) }), t('selectAllKeyPermissions')),
      options.length ? h('div', { className: 'cordiss-credential-permission-scroll' },
        h('div', { className: 'cordiss-credential-permission-grid' }, ...options.map((permission, index) => {
          const { label, description } = describeCredentialPermission(permission, t)
          const labelId = `${id}-${index}-label`
          const keyId = `${id}-${index}-key`
          const descriptionId = `${id}-${index}-description`
          const hasLabel = label !== permission
          const describedBy = [hasLabel && keyId, description && descriptionId].filter(Boolean).join(' ') || undefined
          return h('label', { key: permission, className: 'cordiss-credential-permission' },
            h('input', { type: 'checkbox', checked: selectedPermissions.has(permission),
              'aria-labelledby': hasLabel ? labelId : keyId, 'aria-describedby': describedBy,
              onChange: event => onChange(event.currentTarget.checked ? [...checked, permission] : checked.filter(value => value !== permission)) }),
            h('span', { className: 'cordiss-credential-permission-copy' },
              hasLabel && h('span', { id: labelId }, label),
              h('code', { id: keyId }, permission),
              description && h('small', { id: descriptionId }, description),
            ))
        }))) : h('small', { className: 'cordiss-identity__hint' }, t('noPermissionChoices')))
  }

  function ManageButtons({ entry, type, principal, onExpired, onChanged }) {
    const { t } = useTranslation()
    const action = useAction(onExpired)
    const reveal = useAction(onExpired)
    const [open, setOpen] = useState(false)
    const [operation, setOperation] = useState()
    const [secret, setSecret] = useState()
    const [permissions, setPermissions] = useState([])
    const trigger = useRef(null)
    const secretOrigin = useRef(null)
    const skipFocus = useRef(false)
    const available = availableActions(entry, type)
    const menu = available.filter(value => value !== 'reveal')
    const allowed = [...new Set((principal.permissions ?? []).filter(value => !value.startsWith('identity:')))].sort()
    const entitled = entry.permissions.filter(value => allowed.includes(value))
    const entitledSignature = JSON.stringify(entitled)
    useEffect(() => {
      setPermissions(current => {
        const next = current.filter(permission => entitled.includes(permission))
        return next.length === current.length ? current : next
      })
    }, [entitledSignature])
    const actionLabels = { rotate: 'rotate', disable: 'disableKey', enable: 'enableKey', revoke: 'revoke', delete: 'deleteKey' }
    const warnings = { rotate: 'credentialRotateWarning', disable: 'credentialDisableWarning', enable: 'credentialEnableWarning',
      revoke: 'credentialRevokeWarning', delete: 'credentialDeleteWarning' }

    function navigateMenu(event) {
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
      const nodes = [...event.currentTarget.querySelectorAll('[role="menuitem"]:not(:disabled)')]
      if (!nodes.length) return
      event.preventDefault()
      const index = nodes.indexOf(document.activeElement)
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? nodes.length - 1
        : event.key === 'ArrowDown' ? (index + 1) % nodes.length : (index <= 0 ? nodes.length - 1 : index - 1)
      nodes[next].focus()
    }
    async function showLink() {
      await reveal.run(signal => personal.manageCredential({ type: entry.type, id: entry.id, operation: 'reveal' }, { signal }), payload => {
        if (typeof payload?.url !== 'string' || !payload.url) throw invalidResponse()
        setSecret({ kind: 'url', value: payload.url })
      })
    }
    async function confirm() {
      const body = { type: entry.type, id: entry.id, operation,
        ...(operation === 'rotate' && entry.type === 'platform-api' && {
          permissions: permissions.filter(permission => entitled.includes(permission)),
        }) }
      await action.run(signal => personal.manageCredential(body, { signal }), payload => {
        const updated = publicCredential(payload?.credential)
        if (payload?.credential && (!updated || updated.type !== entry.type || updated.id !== entry.id)) throw invalidResponse()
        onChanged(updated, operation, entry)
        setOperation(undefined)
        if (operation === 'rotate' && typeof payload?.token === 'string' && payload.token) setSecret({ kind: 'token', value: payload.token })
        // URLs may only be exposed by an explicit reveal; discard all others.
      })
    }
    return h('div', { className: 'cordiss-credential-actions' },
      available.includes('reveal') && h(IconButton, { icon: 'Link2', variant: 'ghost', size: 'icon',
        'aria-label': t('viewSubscriptionLink'), title: t('viewSubscriptionLink'), disabled: reveal.pending,
        onClick: event => { secretOrigin.current = event.currentTarget; void showLink() } }),
      menu.length > 0 && h(Popover, { open, onOpenChange: setOpen },
        h(PopoverTrigger, { asChild: true }, h(IconButton, { icon: 'Ellipsis', ref: trigger, variant: 'ghost', size: 'icon',
          'aria-label': t('credentialMore', { name: entry.name }), title: t('more'), 'aria-haspopup': 'menu' })),
        h(PopoverContent, { align: 'end', role: 'menu', className: 'cordiss-identity__key-menu',
          'aria-label': t('credentialMore', { name: entry.name }), onKeyDown: navigateMenu,
          onCloseAutoFocus(event) { if (skipFocus.current) { event.preventDefault(); skipFocus.current = false } } },
          ...menu.map(value => h(IconButton, { key: value, role: 'menuitem', variant: 'ghost',
            icon: ({ rotate: 'RefreshCw', disable: 'Ban', enable: 'ShieldCheck', revoke: 'Ban', delete: 'Trash2' })[value],
            onClick: () => { secretOrigin.current = trigger.current; skipFocus.current = true; setOpen(false); action.clear(); setPermissions([...entitled]); setOperation(value) } }, t(actionLabels[value]))))),
      reveal.error && (shared.Notification ? h(shared.Notification, { kind: 'error' }, reveal.error)
        : h(Feedback, { text: reveal.error, error: true })),
      operation && h(Dialog, { open: true, onOpenChange: next => { if (!next && !action.pending) setOperation(undefined) } },
        h(DialogPanel, { title: t(actionLabels[operation]), description: t(entry.type === 'proxy-subscription' && operation === 'rotate'
          ? 'proxyCredentialRotateWarning' : entry.type === 'proxy-subscription' && operation === 'revoke'
            ? 'proxyCredentialRevokeWarning' : warnings[operation]), closeLabel: t('close'),
          closeDisabled: action.pending, onCloseAutoFocus(event) { if (trigger.current?.isConnected) { event.preventDefault(); trigger.current.focus() } },
          footer: h(Fragment, null, h(Button, { variant: 'outline', disabled: action.pending, onClick: () => setOperation(undefined) }, t('cancel')),
            h(Button, { variant: ['revoke', 'delete'].includes(operation) ? 'destructive' : 'default', disabled: action.pending,
              onClick: () => void confirm() }, t(actionLabels[operation]))) },
          operation === 'rotate' && entry.type === 'platform-api' && h(PermissionChoices, {
            options: entitled, selected: permissions, onChange: setPermissions, disabled: action.pending,
          }), h(Feedback, { text: action.error, error: true }))),
      secret && h(SecretDialog, { secret, close: () => setSecret(undefined), restoreFocus: () => {
        if (!secretOrigin.current?.isConnected) return false
        secretOrigin.current.focus()
        return true
      } }),
    )
  }

  function CreatePage({ types, principal, onExpired, onCreated, onDone, onDetailChange }) {
    const { t, locale } = useTranslation()
    const formId = useId()
    const issueTypes = types.filter(type => type.canIssue)
    const [initial] = useState(() => ({ type: issueTypes[0]?.type ?? '', name: '', expiresInDays: 30, permissions: [] }))
    const [value, setValue] = useState(initial)
    const formValue = issueTypes.some(type => type.type === value.type) ? value : { ...value, type: '' }
    const [secret, setSecret] = useState()
    const [invalid, setInvalid] = useState(false)
    const resolveSecret = useRef(null)
    const action = useAction(onExpired)
    const dirty = JSON.stringify(value) !== JSON.stringify(initial)
    const grantable = [...new Set((principal.permissions ?? []).filter(item => !item.startsWith('identity:')))].sort()
    const grantableSignature = JSON.stringify(grantable)
    useEffect(() => {
      setValue(current => {
        const permissions = current.permissions.filter(permission => grantable.includes(permission))
        return permissions.length === current.permissions.length ? current : { ...current, permissions }
      })
    }, [grantableSignature])
    const secretRef = useRef(secret)
    secretRef.current = secret
    useEffect(() => { onDetailChange(true); return () => { onDetailChange(false); resolveSecret.current?.(false) } }, [])

    async function save(forLeave = false) {
      if (!issueTypes.some(type => type.type === value.type) || !value.name.trim() ||
          [...value.name.trim()].length > 96) { setInvalid(true); return false }
      const body = { type: value.type, name: value.name.trim(), ...(value.type === 'platform-api' && {
        permissions: value.permissions.filter(permission => grantable.includes(permission)), expiresInDays: value.expiresInDays,
      }) }
      let issuedSecret
      const ok = await action.run(signal => personal.issueCredential(body, { signal }), payload => {
        const entry = publicCredential(payload?.credential)
        if (!entry || entry.type !== value.type) throw invalidResponse()
        onCreated(entry)
        if (typeof payload?.token === 'string' && payload.token) {
          issuedSecret = payload.token
          setSecret({ kind: 'token', value: issuedSecret })
        }
      })
      if (!ok) return false
      if (issuedSecret) {
        if (forLeave) return new Promise(resolve => { resolveSecret.current = resolve })
      } else if (!forLeave) onDone()
      return true
    }
    const guard = shared.usePageFormGuard ? shared.usePageFormGuard({ dirty, pending: action.pending, onSave: () => save(true) })
      : { attempt: fn => fn(), dialog: null }
    const cancel = () => guard.attempt(onDone)
    const hosted = useWorkspaceBreadcrumbs([{ label: t('credentials'), onActivate: cancel, disabled: action.pending },
      { label: t('createCredential'), icon: icons.Plus }], { back: { label: t('back'), onActivate: cancel, disabled: action.pending } })
    const schema = { type: 'object', required: ['type', 'name'], properties: {
      type: { title: t('credentialType'), type: 'string', enum: issueTypes.map(item => item.type), readOnly: !issueTypes.length,
        optionLabels: issueTypes.map(item => typeLabel(item.type, item, t, locale)) },
      name: { title: t('name'), type: 'string', maxLength: 96 },
      ...(formValue.type === 'platform-api' && { expiresInDays: { title: t('keyLifetime'), type: 'integer', enum: [7, 30, 90, 0],
        optionLabels: [7, 30, 90].map(count => t('keyDays', { count })).concat(t('keyNeverExpires')) } }),
    } }
    const fieldIcons = Object.fromEntries(Object.entries({ type: 'KeyRound', name: 'Tag', expiresInDays: 'Clock3' })
      .filter(([, name]) => icons[name]).map(([field, name]) => [field, icon(name)]))
    return h('div', { className: 'cordiss-credential-create' },
      !hosted && h('div', { className: 'cordiss-identity__detail-heading' },
        h(IconButton, { icon: 'ArrowLeft', variant: 'ghost', onClick: cancel }, t('back')), h('h2', null, t('createCredential'))),
      shared.PageFormActions ? h(shared.PageFormActions, { formId, dirty, pending: action.pending, onCancel: cancel,
        onReset: () => { setValue(initial); setInvalid(false); action.clear() } })
        : h('div', { className: 'cordiss-credential-form-actions' },
          h(Button, { variant: 'outline', onClick: cancel, disabled: action.pending }, t('cancel')),
          h(Button, { type: 'submit', form: formId, disabled: action.pending }, t('create'))),
      h('div', { className: 'cordiss-credential-form-body' },
        h('div', { className: 'cordiss-credential-basic-fields' }, h(SchemaForm, { id: formId, schema, value: formValue, onChange: next => {
          setInvalid(false)
          setValue(current => formValue.type !== value.type && next.type === formValue.type
            ? { ...next, type: current.type } : next)
        },
          onSubmit: () => void save(), fieldIcons, hideDefaultActions: true, pending: action.pending,
          error: invalid ? t('invalidInput') : action.error })),
        h(ModelCredentialGuidance, { types, t }),
        formValue.type === 'platform-api' && h(PermissionChoices, { options: grantable,
          selected: formValue.permissions,
          onChange: permissions => setValue({ ...value, permissions }), disabled: action.pending })),
      !secret && guard.dialog,
      secret && h(SecretDialog, { secret, close: () => {
        setSecret(undefined)
        if (resolveSecret.current) { const resolve = resolveSecret.current; resolveSecret.current = null; resolve(true) }
        else onDone()
      } }),
    )
  }

  function Usage({ entry, onExpired, updateEntry, updateError }) {
    const { t, locale } = useTranslation()
    const [usage, setUsage] = useState()
    const load = useAction(onExpired)
    const more = useAction(onExpired)
    const statusKeys = { pending: 'credentialPending', unknown: 'keyUnknown', completed: 'credentialCompleted',
      reconciled: 'credentialReconciled', failed: 'credentialFailed', cancelled: 'credentialCancelled' }
    async function fetchPage(action, cursor) {
      return action.run(async signal => {
        const result = await personal.credentialUsage(entry.type, entry.id, { signal, cursor })
        const credential = publicCredential(result?.credential)
        if (!credential || credential.type !== entry.type || credential.id !== entry.id || !Array.isArray(result.events) ||
            !(result.nextCursor == null || typeof result.nextCursor === 'string' && result.nextCursor.length > 0 && result.nextCursor.length <= 2048) ||
            cursor != null && result.nextCursor === cursor) {
          throw invalidResponse()
        }
        const events = result.events.map(publicEvent)
        if (events.some(event => !event)) throw invalidResponse()
        const summary = {}
        for (const key of Object.keys(metricKeys)) {
          if (Number.isFinite(result.summary?.[key]) && result.summary[key] >= 0) summary[key] = result.summary[key]
        }
        if (result.summary?.lastUsedAt != null) summary.lastUsedAt = result.summary.lastUsedAt
        return { credential, events, summary, nextCursor: result.nextCursor }
      }, result => {
        updateEntry(result.credential)
        setUsage(previous => {
          if (cursor == null) return result
          const existing = new Set((previous?.events ?? []).map(event => event.id))
          return { ...result, events: [...(previous?.events ?? []), ...result.events.filter(event => !existing.has(event.id))] }
        })
      })
    }
    useEffect(() => { void fetchPage(load) }, [entry.type, entry.id])
    useEffect(() => { updateError(load.error) }, [load.error])
    const metrics = event => Object.entries(metricKeys).filter(([key]) => key !== 'total' && key !== 'requests' && event[key] != null)
      .map(([key, label]) => `${t(label)}: ${event[key].toLocaleString(locale)}`).join(' · ') || '—'
    const columns = [
      { id: 'time', header: t('credentialTime'), render: row => formatTime(row.time, locale) ?? t('keyUnknown') },
      { id: 'plugin', header: t('credentialConsumer'), render: row => issuerLabel(row.pluginId, t) },
      { id: 'call', header: t('credentialOperation'), render: row => {
        const endpoint = [row.method, row.route].filter(Boolean).join(' ')
        return [row.operation, endpoint && endpoint !== row.operation ? endpoint : null].filter(Boolean).join(' · ') || '—'
      } },
      { id: 'model', header: t('credentialModel'), render: row => row.model || '—' },
      { id: 'result', header: t('credentialResult'), render: row => typeof row.status === 'number' ? String(row.status)
        : row.status && statusKeys[row.status] ? t(statusKeys[row.status]) : t('keyUnknown') },
      { id: 'usage', header: t('credentialUsage'), render: metrics },
      { id: 'duration', header: t('credentialDuration'), render: row => row.durationMs == null ? '—' : t('keyDurationMs', { count: row.durationMs }) },
    ]
    return h('div', { className: 'cordiss-credential-usage' },
      !usage && !load.error && h(Feedback, { text: t('loading') }),
      load.error && h(Fragment, null, h(Feedback, { text: load.error, error: true }),
        h(Button, { variant: 'outline', disabled: load.pending, onClick: () => void fetchPage(load) }, t('retry'))),
      usage && h(Fragment, null,
        Object.keys(usage.summary).length > 0 && h('dl', { className: 'cordiss-identity__usage-summary' },
          ...Object.entries(metricKeys).filter(([key]) => usage.summary[key] != null).map(([key, label]) =>
            h('div', { key }, h('dt', null, t(label)), h('dd', null, usage.summary[key].toLocaleString(locale)))),
          usage.summary.lastUsedAt != null && h('div', null, h('dt', null, t('credentialLastUsed')),
            h('dd', null, formatTime(usage.summary.lastUsedAt, locale) ?? t('keyUnknown')))),
        h('div', { className: 'cordiss-credential-usage-table' }, h(ResourceTable, {
          rows: usage.events, rowKey: row => row.id, columns, emptyLabel: t('credentialNoUsage'),
        })),
        more.error && h(Feedback, { text: more.error, error: true }),
        usage.nextCursor != null && h(Button, { variant: 'outline', disabled: more.pending,
          onClick: () => void fetchPage(more, usage.nextCursor) }, t('keyLoadMore')),
      ))
  }

  function Detail({ detail, entry, type, principal, onExpired, onChanged, onBack, hosted }) {
    const { t, locale } = useTranslation()
    const [view, setView] = useState('details')
    const [current, setCurrent] = useState(entry)
    const [usageError, setUsageError] = useState()
    const focus = useRef(null)
    useEffect(() => { if (entry) setCurrent(entry) }, [entry])
    useEffect(() => { focus.current?.focus() }, [])
    const selected = current ?? entry ?? { type: detail.type, id: detail.id }
    const attributes = current && [
      ['credentialType', typeLabel(current.type, type, t, locale)], ['credentialIssuer', issuerLabel(current.issuer, t)],
      ['keyState', t(stateOf(current))], ['keyCreatedAt', formatTime(current.createdAt, locale) ?? t('keyUnknown')],
      ['keyExpiresAt', current.expiresAt == null ? t('keyNeverExpires') : formatTime(current.expiresAt, locale) ?? t('keyUnknown')],
      ...(Number.isSafeInteger(current.generation) && current.generation >= 0 ? [['credentialGeneration', String(current.generation)]] : []),
      ...(current.type === 'platform-api' || (!builtInTypes.has(current.type) && current.permissions.length)
        ? [['permissions', current.permissions.length ? current.permissions.join(', ') : '—']] : []),
    ]
    return h('section', { className: 'cordiss-credential-detail', tabIndex: -1, ref: focus },
      !hosted && h('div', { className: 'cordiss-identity__detail-heading' },
        h(IconButton, { icon: 'ArrowLeft', variant: 'ghost', onClick: onBack }, t('back')),
        h('h2', null, current?.name ?? typeLabel(detail.type, type, t, locale))),
      current && h(PageToolbar ?? 'div', PageToolbar ? { align: 'end' } : { className: 'cordiss-credential-fallback-tools' },
        h(ManageButtons, { entry: current, type, principal, onExpired, onChanged: (changed, op, previous) => {
          if (changed) setCurrent(changed)
          onChanged(changed, op, previous)
        } })),
      h(Tabs, { className: 'cordiss-credential-detail-tabs', value: view, onValueChange: setView },
        h(TabsList, { variant: 'line', 'aria-label': t('credential') },
          h(TabsTrigger, { value: 'details', icon: icons.KeyRound }, t('credentialDetails')),
          h(TabsTrigger, { value: 'usage', icon: icons.Clock3 }, t('credentialUsage'))),
        h(TabsContent, { value: 'details', className: 'cordiss-credential-detail-content' },
          attributes ? h('dl', { className: 'cordiss-credential-attributes' }, ...attributes.map(([label, value]) =>
            h('div', { key: label }, h('dt', null, t(label)), h('dd', null, value)))) : usageError
              ? h(Fragment, null, h(Feedback, { text: usageError, error: true }),
                h(Button, { variant: 'outline', onClick: () => setView('usage') }, t('retry')))
              : h(Feedback, { text: t('loading') })),
        // Mount the first page on entry so a shared link can resolve its name and metadata.
        h(TabsContent, { value: 'usage', forceMount: true, className: 'cordiss-credential-detail-content', hidden: view !== 'usage' },
          h(Usage, { key: `${detail.type}:${detail.id}`, entry: selected, onExpired, updateEntry: setCurrent, updateError: setUsageError }))),
    )
  }

  function CredentialsSection({ principal, onExpired, detail, openDetail, backDetail, onDetailChange }) {
    const { t, locale } = useTranslation()
    const [result, setResult] = useState()
    const [reload, setReload] = useState(0)
    const [query, setQuery] = useState('')
    const [creating, setCreating] = useState(false)
    const search = useRef(null)
    const create = useRef(null)
    const table = useRef(null)
    const previousDetail = useRef(detail)
    const restore = useRef(null)
    useAutoReload(() => setReload(count => count + 1), !detail, false)
    useEffect(() => {
      const controller = new AbortController()
      personal.credentials({ signal: controller.signal }).then(payload => {
        if (controller.signal.aborted) return
        if (!Array.isArray(payload?.credentials) || !Array.isArray(payload?.types)) throw invalidResponse()
        const credentials = payload.credentials.filter(item => item?.type !== 'proxy-connect').map(publicCredential)
        const types = payload.types.filter(item => item?.type !== 'proxy-connect').map(publicType)
        if (credentials.some(item => !item) || types.some(item => !item)) throw invalidResponse()
        setResult({ credentials, types })
      }).catch(error => {
        if (controller.signal.aborted) return
        if (error?.status === 401) onExpired()
        else setResult(previous => previous?.credentials && error?.status !== 403 ? { ...previous, stale: true } : { error })
      })
      return () => controller.abort()
    }, [reload, onExpired])
    useEffect(() => {
      if (previousDetail.current && !detail) restore.current = previousDetail.current
      previousDetail.current = detail
      if (detail || !restore.current || !result) return
      const previous = restore.current
      const target = [...(table.current?.querySelectorAll('[data-credential-id]') ?? [])]
        .find(node => node.dataset.credentialId === previous.id && node.dataset.credentialType === previous.type)
      ;(target ?? search.current ?? create.current)?.focus()
      restore.current = null
    }, [detail, result])
    function changed(entry, operation, previous) {
      setResult(current => {
        if (!current?.credentials) return current
        const next = current.credentials.filter(item => !(item.type === previous.type && item.id === previous.id))
        return { ...current, credentials: operation === 'delete' ? next : entry ? [entry, ...next] : current.credentials }
      })
      if (operation === 'delete' && detail) backDetail()
      setReload(count => count + 1)
    }
    const entry = result?.credentials?.find(item => item.type === detail?.type && item.id === detail?.id)
    const type = result?.types?.find(item => item.type === detail?.type)
    const breadcrumbItems = detail ? [{ label: t('credentials'), onActivate: backDetail },
      { label: entry?.name ?? typeLabel(detail.type, type, t, locale), icon: icons.KeyRound }] : []
    // CreatePage owns its breadcrumb while mounted.
    const hosted = useWorkspaceBreadcrumbs(creating ? [] : breadcrumbItems,
      detail ? { back: { label: t('back'), onActivate: backDetail } } : undefined)
    if (creating) return h(CreatePage, { types: result?.stale ? [] : result?.types ?? [], principal, onExpired, onDetailChange,
      onCreated: entry => setResult(current => ({ ...current, credentials: [entry, ...(current?.credentials ?? [])] })),
      onDone: () => { setCreating(false); setReload(count => count + 1); requestAnimationFrame(() => create.current?.focus()) },
    })
    if (detail) return h(Detail, { key: `${detail.type}:${detail.id}`, detail, entry, type, principal, onExpired,
      onChanged: changed, onBack: backDetail, hosted })
    if (!result) return h(Feedback, { text: t('loading') })
    if (result.error) return h(Fragment, null, h(Feedback, { text: t(result.error.status === 403 ? 'forbidden' :
      typeof result.error.status === 'number' ? 'failure' : 'offline'), error: true }),
      h(ModelCredentialGuidance, { types: [], t }),
      h(Button, { variant: 'outline', onClick: () => { setResult(undefined); setReload(count => count + 1) } }, t('retry')))
    const issuable = !result.stale && result.types.some(item => item.canIssue)
    const typeById = new Map(result.types.map(item => [item.type, item]))
    const labelFor = item => typeLabel(item.type, typeById.get(item.type), t, locale)
    const rows = result.credentials.filter(item => [item.name, labelFor(item), issuerLabel(item.issuer, t)]
      .some(value => value.toLocaleLowerCase(locale).includes(query.trim().toLocaleLowerCase(locale))))
    const columns = [
      { id: 'name', header: t('name'), render: item => h('div', { className: 'cordiss-identity__key-item' }, icon('KeyRound'),
        h('div', { className: 'cordiss-identity__key-name' }, h('a', { href: personalCredentialDetailHash(item.type, item.id),
          'data-credential-id': item.id, 'data-credential-type': item.type, className: 'cordiss-identity__key-link',
          onClick: event => openDetail(event, item.type, item.id) }, item.name),
          h('small', { className: 'cordiss-credential-mobile-type' }, labelFor(item)))) },
      { id: 'type', header: t('credentialType'), render: labelFor },
      { id: 'issuer', header: t('credentialIssuer'), render: item => issuerLabel(item.issuer, t) },
      { id: 'state', header: t('keyState'), render: item => h('span', { className: 'cordiss-identity__key-status',
        'data-state': stateOf(item) }, t(stateOf(item))) },
      { id: 'actions', header: t('subjectActions'), render: item => h(ManageButtons, { entry: item,
        type: typeById.get(item.type), principal, onExpired, onChanged: changed }) },
    ]
    function openCreate() {
      setCreating(true)
      setReload(count => count + 1)
    }
    const createButton = issuable && (shared.ToolbarButton && icons.Plus
      ? h(shared.ToolbarButton, { icon: icons.Plus, ref: create, label: t('createCredential'), onClick: openCreate })
      : h(IconButton, { icon: 'Plus', ref: create, size: 'icon', 'aria-label': t('createCredential'),
        title: t('createCredential'), onClick: openCreate }))
    const toolbar = PageToolbar && ToolbarSearch ? h(PageToolbar, { align: 'end', className: 'cordiss-identity__page-tools' }, createButton,
      h(ToolbarSearch, { ref: search, label: t('searchCredentials'), value: query, onChange: setQuery, queryParam: 'identity-credentials-q' }))
      : h('div', { className: 'cordiss-credential-fallback-tools' }, createButton,
        h('label', null, t('searchCredentials'), h('input', { type: 'search', value: query, onChange: event => setQuery(event.target.value) })))
    return h(Fragment, null, toolbar, result.stale && shared.Notification && h(shared.Notification, { kind: 'error' }, t('offline')),
      h(ModelCredentialGuidance, { types: result.stale ? [] : result.types, t }),
      !result.credentials.length ? h('div', { className: 'cordiss-identity__key-empty' }, icon('KeyRound'),
        h('h2', null, t('credentialEmptyTitle')), h('p', { className: 'cordiss-identity__hint' }, t('credentialEmptyDescription')))
        : h('div', { className: 'cordiss-identity__key-list cordiss-credential-list', ref: table },
          h(ResourceTable, { rows, columns, rowKey: row => `${row.type}:${row.id}`, emptyLabel: t('noCredentialsMatch') })))
  }

  return { CredentialsSection }
}
