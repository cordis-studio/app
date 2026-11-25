import { identityMessages } from './messages.js'
import { createCredentialViews, personalCredentialDetail, personalCredentialDetailHash } from './credential-browser.js'
import { passkeyAvailable, performPasskey, providerLabel, redirectForSso } from './auth-browser.js'

export { identityMessages, personalCredentialDetail }

const labelKey = 'moduleTitle'
const defaultCatalog = identityMessages['zh-CN']
const fallback = Object.freeze({
  locale: 'zh-CN',
  t(key, values = {}) {
    return defaultCatalog[key]?.replace(/\{([a-z]+)\}/g, (_, name) => values[name] ?? '')
  },
})

function useDefaultTranslation() {
  return fallback
}

function certificatePlatform(browser) {
  const ua = browser?.userAgent ?? ''
  const platform = browser?.userAgentData?.platform ?? browser?.platform ?? ''
  if (/iPhone|iPad|iPod/i.test(ua) || /iPhone|iPad|iPod|iOS/i.test(platform) ||
      (/Mac/i.test(platform) && Number(browser?.maxTouchPoints) > 1)) return 'ios'
  if (/Android/i.test(ua) || /Android/i.test(platform)) return 'android'
  if (/Windows/i.test(ua) || /Win/i.test(platform)) return 'windows'
  if (/Macintosh|Mac OS/i.test(ua) || /Mac/i.test(platform)) return 'mac'
}

const capabilities = {
  subjects: 'identity:subjects:manage',
  groups: 'identity:groups:manage',
  keys: 'identity:keys:manage',
  selfKeys: 'identity:keys:self',
}
const sections = {
  sessions: { label: 'sessions', icon: 'Monitor' },
  security: { label: 'security', icon: 'ShieldCheck' },
  subjects: { label: 'subjects', icon: 'UserRound', search: 'searchSubjects', create: 'createSubject', empty: 'noSubjects' },
  groups: { label: 'groups', icon: 'UsersRound', search: 'searchGroups', create: 'createGroup', empty: 'noGroups' },
  keys: { label: 'keys', icon: 'KeyRound', search: 'searchKeys', create: 'createKey', empty: 'noKeys' },
  credentials: { label: 'credentials', icon: 'KeyRound' },
}
const actions = {
  subjects: { list: 'identity.list-subjects', create: 'identity.create-subject',
    update: 'identity.update-subject', delete: 'identity.delete-subject' },
  groups: { list: 'identity.list-groups', create: 'identity.create-group', update: 'identity.update-group' },
}

class IdentityResponseError extends Error {
  constructor(status, code) {
    super(`Identity request failed (${status})`)
    this.status = status
    this.code = code
  }
}

function errorMessageKey(error, login = false) {
  if (error?.code === 'incorrect_current_password') return 'incorrectCurrentPassword'
  if (error?.code === 'password_changed') return 'failure'
  if (error?.code === 'last_admin') return 'lastAdmin'
  if (error?.code === 'last_dashboard_manager') return 'lastDashboardManager'
  if (error?.name === 'NotAllowedError' || error?.code === 'ERROR_CEREMONY_ABORTED' || error?.cause?.name === 'NotAllowedError') return 'passkeyCancelled'
  if (error?.code === 'passkey_ceremony_expired') return 'passkeyExpired'
  if (error?.code === 'passkey_invalid') return 'passkeyFailed'
  if (error?.code === 'passkey_exists' || error?.code === 'ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED') return 'passkeyExists'
  if (error?.code === 'sso_provider_unavailable') return 'ssoUnavailable'
  switch (error?.status) {
    case 400: case 422: return 'invalidInput'
    case 401: return login ? 'invalidCredentials' : 'expired'
    case 403: return 'forbidden'
    case 404: return 'notFound'
    case 409: return 'conflict'
    case 429: return 'rateLimited'
    default: return typeof error?.status === 'number' ? 'failure' : 'offline'
  }
}

function validSessionResponse(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || !Object.hasOwn(payload, 'principal')) return false
  const principal = payload.principal
  if (principal === null) return true
  const profile = payload.profile
  if (profile != null && (typeof profile !== 'object' || Array.isArray(profile) ||
      ['username', 'displayName', 'avatar'].some(key => profile[key] != null && typeof profile[key] !== 'string'))) return false
  return Boolean(principal && typeof principal === 'object' && !Array.isArray(principal) &&
    typeof principal.id === 'string' && principal.id.trim() && ['user', 'service'].includes(principal.kind) &&
    principal.credential && !Array.isArray(principal.credential) && ['session', 'api-key'].includes(principal.credential.kind) &&
    (principal.credential.kind !== 'session' || principal.kind === 'user') &&
    Array.isArray(principal.permissions) && principal.permissions.every(value => typeof value === 'string') &&
    (principal.groupIds === undefined || Array.isArray(principal.groupIds) && principal.groupIds.every(value => typeof value === 'string')))
}

function transientSessionFailure(error) {
  const status = error?.status
  return typeof status !== 'number' || status >= 500 || status >= 200 && status < 300 || status === 408 || status === 429
}

function explicitlyChangedSession(payload, previous) {
  const principal = payload?.principal
  if (!previous || !principal || typeof principal !== 'object' || Array.isArray(principal)) return false
  const id = principal.id
  return (id != null && (typeof id !== 'string' || id.trim()) && id !== previous.id) ||
    (principal.kind != null && principal.kind !== previous.kind) ||
    (principal.credential?.kind != null && principal.credential.kind !== 'session')
}

function createSessionClient(basePath) {
  if (typeof basePath !== 'string' || !/^\/v1\/plugins\/[a-z0-9]+(?:-[a-z0-9]+)*$/.test(basePath)) {
    throw new TypeError('Identity browser API must use a same-origin plugin namespace')
  }
  async function request(endpoint, { method = 'GET', body, signal }) {
    const response = await fetch(`${basePath}/${endpoint}`, {
      method,
      signal,
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const payload = await response.json().catch(() => undefined)
    if (!response.ok || payload === undefined) throw new IdentityResponseError(response.status, payload?.error)
    return payload
  }
  return {
    me: ({ signal }) => request('me', { signal }),
    login: (body, { signal }) => request('login', { method: 'POST', body, signal }),
    logout: ({ signal }) => request('logout', { method: 'POST', body: {}, signal }),
    profile: ({ signal }) => request('me/profile', { signal }),
    updateProfile: (body, { signal }) => request('me/profile', { method: 'POST', body, signal }),
    publicProfile: (subjectId, { signal }) => request('profiles/' + encodeURIComponent(subjectId), { signal }),
    profileVisibility: ({ signal }) => request('me/profile/visibility', { signal }),
    sessions: ({ signal }) => request('me/sessions', { signal }),
    loginHistory: ({ signal }) => request('me/login-history', { signal }),
    revokeSession: (id, { signal }) => request('me/sessions/revoke', { method: 'POST', body: { id }, signal }),
    revokeOtherSessions: ({ signal }) => request('me/sessions/revoke-others', { method: 'POST', body: {}, signal }),
    updateProfileVisibility: (published, { signal }) => request('me/profile/visibility', {
      method: 'POST', body: { published }, signal,
    }),
    changePassword: (body, { signal }) => request('me/password', { method: 'POST', body, signal }),
    loginOptions: ({ signal }) => request('login-options', { signal }),
    security: ({ signal }) => request('me/security', { signal }),
    authentication(endpoint, body, signal) {
      return request(endpoint, { method: 'POST', body, signal })
    },
    credentials: ({ signal }) => request('me/credentials', { signal }),
    issueCredential: (body, { signal }) => request('me/credentials', { method: 'POST', body, signal }),
    credentialUsage(type, id, { signal, cursor } = {}) {
      const query = cursor == null ? '' : '?cursor=' + encodeURIComponent(cursor)
      return request('me/credentials/' + encodeURIComponent(type) + '/' + encodeURIComponent(id) + '/usage' + query, { signal })
    },
    manageCredential: (body, { signal }) => request('me/credentials/manage', { method: 'POST', body, signal }),
    keys: ({ signal }) => request('me/keys', { signal }),
    keyUsage(id, { signal, cursor } = {}) {
      const query = cursor == null ? '' : '?cursor=' + encodeURIComponent(cursor)
      return request('me/keys/' + encodeURIComponent(id) + '/usage' + query, { signal })
    },
    changeKey(operation, body, { signal }) {
      const path = operation === 'create' ? 'me/keys' : 'me/keys/' + operation
      return request(path, { method: 'POST', body, signal })
    },
  }
}

const profileImageMimeTypes = 'image/png,image/jpeg,image/webp'
const defaultCover = '/images/profile-cover.jpg'
const maxBioLength = 200

function isValidProfileImage(file) {
  return profileImageMimeTypes.split(',').includes(file.type) && file.size <= 8 * 1024 * 1024
}

async function readAvatar(file) {
  if (!isValidProfileImage(file)) {
    throw new IdentityResponseError(400, 'invalid_avatar')
  }
  const bitmap = await createImageBitmap(file)
  try {
    const side = Math.min(bitmap.width, bitmap.height)
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = Math.min(side, 192)
    const context = canvas.getContext('2d')
    if (!context || !side) throw new IdentityResponseError(400, 'invalid_avatar')
    context.drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2,
      side, side, 0, 0, canvas.width, canvas.height)
    return canvas.toDataURL('image/png')
  } finally {
    bitmap.close()
  }
}

async function readCover(file) {
  if (!isValidProfileImage(file)) throw new IdentityResponseError(400, 'invalid_cover')
  const bitmap = await createImageBitmap(file)
  try {
    const scale = Math.min(1, 2048 / bitmap.width, 1024 / bitmap.height)
    const canvas = document.createElement('canvas')
    const context = canvas.getContext('2d', { alpha: false })
    if (!context || !bitmap.width || !bitmap.height) throw new IdentityResponseError(400, 'invalid_cover')
    // Scale in one step from the original for each candidate to keep the image sharp.
    for (const factor of [1, 0.75, 0.5]) {
      canvas.width = Math.max(1, Math.round(bitmap.width * scale * factor))
      canvas.height = Math.max(1, Math.round(bitmap.height * scale * factor))
      context.fillStyle = '#ffffff'
      context.fillRect(0, 0, canvas.width, canvas.height)
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
      for (const quality of [0.85, 0.65, 0.45]) {
        const result = canvas.toDataURL('image/jpeg', quality)
        const prefix = 'data:image/jpeg;base64,'
        if (result.startsWith(prefix)) {
          const data = result.slice(prefix.length)
          const bytes = data.length * 3 / 4 - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0)
          if (bytes <= 512 * 1024) return result
        }
      }
    }
    throw new IdentityResponseError(400, 'invalid_cover')
  } finally {
    bitmap.close()
  }
}

function accountKind(kind, t) {
  return t(kind === 'service' ? 'service' : 'user')
}

function grantableKeyScopes(permissions) {
  return [...new Set(permissions.filter(permission => !permission.startsWith('identity:')))].sort()
}

function intersection(permissions, allowed) {
  const set = new Set(allowed)
  return permissions.filter(permission => set.has(permission))
}

function textField(title, options = {}) {
  return { title, type: 'string', ...options }
}

function choiceField(title, entries) {
  return { title, type: 'string', enum: entries.map(entry => entry.id), optionLabels: entries.map(entry => entry.label) }
}

function multiChoiceField(title, entries, emptyLabel) {
  const choices = choiceField(title, entries)
  return {
    title, type: 'array', items: { type: 'string', enum: choices.enum }, optionLabels: choices.optionLabels,
    description: entries.length ? undefined : emptyLabel,
  }
}

function permissionsField(permissions, t) {
  return multiChoiceField(t('permissions'), [...permissions].sort().map(id => ({ id, label: id })), t('noPermissionChoices'))
}

function objectSchema(properties, required = []) {
  return { type: 'object', properties, required, additionalProperties: false }
}

const personalPageHash = '#/app/plugins/identity/me'
const personalCredentialListHash = `${personalPageHash}?tab=credentials`
const personalKeyDetailPrefix = `${personalPageHash}/keys/`
const identityManageHash = '#/app/plugins/identity/manage'
const groupDetailPrefix = `${identityManageHash}/groups/`
const keyIdShape = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

export function personalKeyDetailId(hash) {
  if (typeof hash !== 'string' || !hash.startsWith(personalKeyDetailPrefix)) return undefined
  const id = hash.slice(personalKeyDetailPrefix.length)
  return keyIdShape.test(id) ? id : undefined
}

function personalKeyDetailHash(id) {
  return typeof id === 'string' && keyIdShape.test(id) ? personalKeyDetailPrefix + id : undefined
}

export function groupDetailId(hash) {
  if (typeof hash !== 'string' || !hash.startsWith(groupDetailPrefix)) return undefined
  const id = hash.slice(groupDetailPrefix.length)
  return keyIdShape.test(id) ? id : undefined
}

function groupDetailHash(id) {
  return typeof id === 'string' && keyIdShape.test(id) ? groupDetailPrefix + id : undefined
}

export function createIdentityViews({
  React, Button, shared, icons = {}, invokeAction, useTranslation = useDefaultTranslation,
  useWorkspaceBreadcrumbs = () => false,
  useWorkspaceNavigation = () => null,
  basePath = '/v1/plugins/identity', personal = createSessionClient(basePath), session = personal, authOutcome,
} = {}) {
  const { ConfirmAction, ResourceTable, SchemaForm, StatusMessage, Tabs, TabsList, TabsTrigger, TabsContent,
    Dialog, DialogTrigger, DialogPanel, Popover, PopoverTrigger, PopoverContent } = shared ?? {}
  if (![React?.createElement, Button, ConfirmAction, ResourceTable, SchemaForm, StatusMessage,
    Tabs, TabsList, TabsTrigger, TabsContent, invokeAction].every(Boolean)) {
    throw new TypeError('Identity browser requires the host React, Button, shared UI and action client')
  }
  if (typeof useTranslation !== 'function') throw new TypeError('Identity translation must be a hook')
  const { createElement: h, Fragment, useEffect, useId, useRef, useState } = React

  function useAutoReload(load, enabled = true, initial = true) {
    const latest = useRef(load)
    latest.current = load
    useEffect(() => {
      if (!enabled) return
      function refresh() { if (!document.hidden && navigator.onLine !== false) void latest.current() }
      const timer = setInterval(refresh, 30_000)
      window.addEventListener('focus', refresh)
      window.addEventListener('online', refresh)
      document.addEventListener('visibilitychange', refresh)
      if (initial) refresh()
      return () => {
        clearInterval(timer)
        window.removeEventListener('focus', refresh)
        window.removeEventListener('online', refresh)
        document.removeEventListener('visibilitychange', refresh)
      }
    }, [enabled, initial])
  }

  function ButtonWithIcon({ icon, children, ...props }) {
    const Icon = icons[icon]
    return h(Button, { type: 'button', ...props }, Icon ? h(Icon, { 'aria-hidden': true, size: 18, strokeWidth: 1.8 }) : null, children)
  }

  function panelIcon(name) {
    const Icon = icons[name]
    return Icon && h(Icon, { 'aria-hidden': true, size: 18, strokeWidth: 1.8 })
  }

  function settingFieldIcons(iconNames) {
    return Object.fromEntries(Object.entries(iconNames).filter(([, icon]) => icons[icon])
      .map(([name, icon]) => [name, h(icons[icon], { size: 17, strokeWidth: 1.75 })]))
  }

  function focusFirstField(event) {
    const field = event.target.querySelector('input:not([type=hidden]), textarea')
    if (!field) return
    event.preventDefault()
    field.focus()
  }

  function Feedback({ text, error = false }) {
    return text && h(StatusMessage, { kind: error ? 'error' : 'info' }, text)
  }

  function useAction(onExpired, { finishOnUnmount = false } = {}) {
    const { t } = useTranslation()
    const controller = useRef()
    const mounted = useRef(true)
    const [pending, setPending] = useState(false)
    const [errorKey, setErrorKey] = useState()
    useEffect(() => {
      mounted.current = true
      return () => {
        mounted.current = false
        if (!finishOnUnmount) {
          controller.current?.abort()
          controller.current = undefined
        }
      }
    }, [finishOnUnmount])

    async function run(operation, onSuccess, { login = false } = {}) {
      if (controller.current) return false
      const current = new AbortController()
      controller.current = current
      setPending(true)
      setErrorKey(undefined)
      try {
        const payload = await operation(current.signal)
        if (current.signal.aborted) return false
        onSuccess(payload)
        return true
      } catch (failure) {
        if (current.signal.aborted || !mounted.current) return false
        if (failure?.status === 401 && failure?.code !== 'passkey_invalid' && !login && onExpired) onExpired()
        else setErrorKey(errorMessageKey(failure, login))
        return false
      } finally {
        if (controller.current === current) {
          controller.current = undefined
          if (mounted.current) setPending(false)
        }
      }
    }
    return { run, pending, error: errorKey && t(errorKey), clear: () => setErrorKey(undefined) }
  }

  const { CredentialsSection } = createCredentialViews({ React, Button, shared, icons, personal, useTranslation,
    useAction, useAutoReload, useWorkspaceBreadcrumbs })

  function Login({ onSignedIn = () => {}, showHeading = true, standalone = false }) {
    const { t, locale } = useTranslation()
    const [value, onChange] = useState({ rememberDevice: true })
    const action = useAction()
    const [options, setOptions] = useState()
    const [returnError, setReturnError] = useState(() => {
      const error = authOutcome === 'not-linked' ? 'ssoNotLinked' : authOutcome === 'sign-in-failed' ? 'ssoFailed' : undefined
      if (error) authOutcome = undefined
      return error
    })
    useEffect(() => {
      const controller = new AbortController()
      void personal.loginOptions({ signal: controller.signal }).then(setOptions).catch(() => {})
      return () => controller.abort()
    }, [])
    function authenticate(operation) {
      setReturnError(undefined)
      void action.run(operation, onSignedIn, { login: true })
    }
    const canonical = options && options.origin !== location.origin ? options.origin : undefined
    const canUsePasskey = options?.passkeys && passkeyAvailable()
    const schema = objectSchema({
      username: textField(t('username'), { autoComplete: 'username' }),
      password: textField(t('password'), { format: 'password', autoComplete: 'current-password' }),
      rememberDevice: { type: 'boolean', title: t('rememberDevice'), description: t('rememberDeviceDescription') },
    }, ['username', 'password'])
    return h('div', { className: 'cordiss-identity__editor cordiss-identity__login' },
      showHeading && h(standalone ? 'h1' : 'h2', { className: 'cordiss-identity__login-title' }, t('login')),
      canonical && h('a', { href: new URL(location.pathname === '/' ? '/overview' : location.pathname, canonical).href,
        className: 'cordiss-identity__canonical' }, t('openLoginOrigin')),
      h(SchemaForm, {
        schema, value, onChange, submitLabel: t('login'), pending: action.pending,
        fieldIcons: settingFieldIcons({ username: 'UserRound', password: 'KeyRound' }),
        error: action.error || (returnError && t(returnError)),
        onSubmit: input => authenticate(signal => session.login(input, { signal })),
      }),
      !canonical && (canUsePasskey || options?.providers?.length > 0) &&
        h('div', { className: 'cordiss-identity__login-methods' },
          canUsePasskey && h(ButtonWithIcon, { icon: 'Fingerprint', variant: 'outline',
            disabled: action.pending, onClick: () => passkeyAvailable() && authenticate(async signal => {
              const { ceremonyId, options: challenge } = await personal.authentication('passkeys/login/options', {
                rememberDevice: value.rememberDevice === true,
              }, signal)
              const response = await performPasskey('authenticate', challenge, signal)
              return session.loginWithPasskey({ ceremonyId, response }, { signal })
            }) }, t('usePasskey')),
          ...options.providers.map(provider => h(ButtonWithIcon, { key: provider.id, icon: 'ExternalLink', variant: 'outline',
            disabled: action.pending, onClick: () => {
              setReturnError(undefined)
              void action.run(signal => personal.authentication('sso/start', {
                providerId: provider.id, rememberDevice: value.rememberDevice === true,
              }, signal),
                ({ url }) => redirectForSso(url, true), { login: true })
            } }, t('signInWith', { name: providerLabel(provider, locale) }))),
        ),
    )
  }

  function CertificateGuide({ certificate, expanded = false }) {
    const { t } = useTranslation()
    const [open, setOpen] = useState(false)
    const [prepared, setPrepared] = useState(null)
    const [downloadError, setDownloadError] = useState(false)
    let downloadUrl
    let httpsUrl
    const fingerprint = certificate?.fingerprint
    if (certificate?.downloadUrl === '/v1/system/https-certificate' &&
        typeof fingerprint === 'string' && /^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(fingerprint)) {
      const url = new URL(certificate.downloadUrl, location.origin)
      if (url.origin === location.origin && !url.username && !url.password && !url.search && !url.hash &&
          url.pathname === certificate.downloadUrl) downloadUrl = url.pathname
    }
    if (typeof certificate?.httpsUrl === 'string' && /^https:\/\/[\x21-\x7e]+$/i.test(certificate.httpsUrl) &&
        !/[\\%?#]/.test(certificate.httpsUrl)) {
      try {
        const url = new URL(certificate.httpsUrl)
        if (url.protocol === 'https:' && url.hostname && !url.username && !url.password && !url.search && !url.hash &&
            url.pathname === '/' && url.origin === certificate.httpsUrl) httpsUrl = certificate.httpsUrl
      } catch { /* Ignore malformed host metadata. */ }
    }
    useEffect(() => {
      if (!downloadUrl || !(open || expanded)) return
      const controller = new AbortController()
      let objectUrl
      setPrepared(null)
      setDownloadError(false)
      void (async () => { try {
        const response = await fetch(downloadUrl, { signal: controller.signal, credentials: 'omit',
          cache: 'no-store', redirect: 'error' })
        const url = new URL(response.url)
        if (!response.ok || url.origin !== location.origin || url.pathname !== downloadUrl || url.search || url.hash) throw new Error('Invalid certificate response')
        const reader = response.body?.getReader()
        if (!reader) throw new Error('Invalid certificate response')
        const chunks = []
        let size = 0
        try {
          while (true) {
            const part = await reader.read()
            if (part.done) break
            size += part.value.byteLength
            if (size > 256 * 1024) { await reader.cancel(); throw new Error('Invalid certificate response') }
            chunks.push(part.value)
          }
        } finally { reader.releaseLock() }
        if (controller.signal.aborted) return
        if (!size) throw new Error('Invalid certificate response')
        objectUrl = URL.createObjectURL(new Blob(chunks, { type: 'application/x-x509-ca-cert' }))
        setPrepared({ source: downloadUrl, fingerprint, url: objectUrl })
      } catch {
        if (!controller.signal.aborted) setDownloadError(true)
      } })()
      return () => { controller.abort(); if (objectUrl) URL.revokeObjectURL(objectUrl) }
    }, [downloadUrl, fingerprint, open, expanded])
    const readyUrl = prepared && prepared.source === downloadUrl && prepared.fingerprint === fingerprint ? prepared.url : undefined
    const steps = [
      { id: 'mac', prefix: 'macOS: ', key: 'certificateMac' },
      { id: 'ios', prefix: 'iPhone / iPad: ', key: 'certificateIos' },
      { id: 'windows', key: 'certificateWindows' },
      { id: 'android', key: 'certificateAndroid' },
      { id: 'other', key: 'certificateOther' },
    ]
    const preferred = certificatePlatform(globalThis.navigator)
    const orderedSteps = preferred ? [...steps.filter(step => step.id === preferred), ...steps.filter(step => step.id !== preferred)] : steps
    const content = h('div', { className: 'cordiss-identity__certificate-content' },
        h('p', null, t('certificateFingerprintWarning')),
        downloadUrl && h('p', { className: 'cordiss-identity__fingerprint' },
          h('span', null, `${t('certificateFingerprint')}: `), h('code', null, fingerprint)),
        h('p', null, t('certificateCompareFile')),
        !downloadUrl || downloadError ? h(Feedback, { text: t('certificateUnavailable'), error: true })
          : readyUrl ? h(Button, { asChild: true, variant: 'outline' },
            h('a', { href: readyUrl, download: 'cordiss-ca.cer' }, t('downloadCertificate')))
            : h(Button, { type: 'button', variant: 'outline', disabled: true }, t('downloadCertificate')),
        h('p', null, t('certificateInstallHint')),
        h('p', null, t('certificateBrowserTrust')),
        h('ul', null, ...orderedSteps.map(step => h('li', { key: step.id },
          step.prefix && h('strong', null, step.prefix), t(step.key)))),
        httpsUrl && location.protocol === 'http:' && h('p', null, t('httpsAddressWarning')),
        httpsUrl && h('a', { href: httpsUrl, className: 'cordiss-identity__canonical' }, t('openHttpsAddress')),
      )
    return expanded ? content : h('details', { className: 'cordiss-identity__certificate', onToggle(event) {
      const next = event.currentTarget.open
      if (!next) setPrepared(null)
      setOpen(next)
    } },
      h('summary', null, t('installHttpsCertificate')), content)
  }

  function CertificateAction({ certificate }) {
    const { t } = useTranslation()
    const triggerRef = useRef(null)
    if (![Dialog, DialogTrigger, DialogPanel].every(Boolean)) return null
    const trigger = shared.ToolbarButton && icons.ShieldCheck
      ? h(shared.ToolbarButton, { ref: triggerRef, icon: icons.ShieldCheck, label: t('installHttpsCertificate') })
      : h(Button, { ref: triggerRef, type: 'button', variant: 'ghost', 'aria-label': t('installHttpsCertificate') },
        panelIcon('ShieldCheck'), t('installHttpsCertificate'))
    return h(Dialog, null,
      h(DialogTrigger, { asChild: true }, trigger),
      h(DialogPanel, { title: t('installHttpsCertificate'), icon: panelIcon('ShieldCheck'), closeLabel: t('close'), closeOnBackdrop: true,
        onOpenAutoFocus(event) { if (typeof event.target?.focus === 'function') { event.preventDefault(); event.target.focus() } },
        onCloseAutoFocus(event) { if (triggerRef.current?.isConnected) { event.preventDefault(); triggerRef.current.focus() } } },
        h(CertificateGuide, { certificate, expanded: true })),
    )
  }

  function HttpWorkspaceWarning() {
    const { t } = useTranslation()
    return location.protocol === 'http:' && h('div', { className: 'cordiss-identity__workspace-http-warning' }, t('httpWorkspaceWarning'))
  }

  function SignIn({ checked, unavailable, onRetry, logoutState, certificate }) {
    const { t } = useTranslation()
    const content = !checked ? h(Feedback, { text: t('loading') })
      : logoutState ? h('div', { className: 'cordiss-identity__editor' },
        h(Feedback, { text: `${t('logout')} · ${t(logoutState === 'failed' ? 'failure' : 'loading')}`, error: logoutState === 'failed' }),
        logoutState === 'failed' && h(ButtonWithIcon, { variant: 'outline', onClick: onRetry }, t('retry')))
        : unavailable ? h('div', { className: 'cordiss-identity__editor' },
          h(Feedback, { text: t('offline'), error: true }),
          h(ButtonWithIcon, { variant: 'outline', onClick: onRetry }, t('retry')))
          : h(Login, { standalone: true })
    return h(Fragment, null,
      location.protocol === 'http:' && h('p', { className: 'cordiss-identity__http-warning' }, t('httpPasswordWarning')),
      content,
      h(CertificateGuide, { certificate }),
    )
  }

  function SubjectEditor({ record, groups, principal, save, action, cancel }) {
    const { t } = useTranslation()
    const formId = useId()
    const [value, setValue] = useState(() => record
      ? { groupIds: record.groupIds, disabled: record.disabled }
      : { kind: 'user', groupIds: [] })
    const kind = record?.kind ?? value.kind
    const allowed = new Set(principal.permissions)
    const properties = record ? {} : {
      kind: choiceField(t('accountKind'), ['user', 'service'].map(id => ({ id, label: accountKind(id, t) }))),
      username: textField(t(kind === 'user' ? 'username' : 'name'), { maxLength: 64, autoComplete: 'off' }),
    }
    if (kind === 'user') properties.password = textField(t(record ? 'newPassword' : 'initialPassword'), {
      format: 'password', autoComplete: 'new-password', minLength: 12,
    })
    properties.groupIds = multiChoiceField(t('groups'), groups.filter(group => group.permissions.every(ability => allowed.has(ability)))
      .map(group => ({ id: group.id, label: group.name })), t('noGroupChoices'))
    if (record) properties.disabled = { type: 'boolean', title: t('disableAccount') }
    const required = record ? [] : kind === 'user' ? ['kind', 'username', 'password'] : ['kind', 'username']
    return h('div', { className: 'cordiss-identity__management-form' }, h(SchemaForm, {
      id: formId, hideDefaultActions: true,
      schema: objectSchema(properties, required), value,
      fieldIcons: settingFieldIcons({ kind: 'UserRound', username: 'Tag', password: 'KeyRound', groupIds: 'UsersRound', disabled: 'Ban' }),
      onChange(next) {
        if (next.kind === 'service') delete next.password
        setValue(next)
      },
      pending: action.pending, error: action.error,
      submitLabel: t(record ? 'save' : 'create'), onCancel: cancel, cancelLabel: t('cancel'),
      onSubmit(input) {
        if (!input.password) delete input.password
        if (record) input.id = record.id
        return save(record ? 'update' : 'create', input)
      },
    }), h('div', { className: 'cordiss-identity__management-footer' },
      h(Button, { type: 'button', variant: 'outline', disabled: action.pending, onClick: cancel }, t('cancel')),
      h(Button, { type: 'submit', form: formId, disabled: action.pending }, t(record ? 'save' : 'create')),
    ))
  }

  function GroupEditor({ record, principal, save, action, cancel, readOnly = false }) {
    const { t } = useTranslation()
    const formId = useId()
    const [value, onChange] = useState(() => ({ name: record?.name ?? '', description: record?.description ?? '',
      permissions: record?.permissions ?? [] }))
    return h('div', { className: 'cordiss-identity__management-form' }, h(SchemaForm, {
      id: formId, hideDefaultActions: true,
      schema: objectSchema({ name: textField(t('name'), { maxLength: 96, readOnly }),
        description: textField(t('groupDescription'), { maxLength: 200, readOnly }),
        permissions: { ...permissionsField(readOnly ? record?.permissions ?? [] : principal.permissions, t), readOnly } }, ['name']),
      fieldIcons: settingFieldIcons({ name: 'Tag', description: 'Pencil', permissions: 'ShieldCheck' }),
      value, onChange, pending: action.pending, error: action.error,
      submitLabel: t(record ? 'save' : 'create'), onCancel: cancel, cancelLabel: t('cancel'),
      onSubmit: input => !readOnly && save(record ? 'update' : 'create', record ? { ...input, id: record.id } : input),
    }), !readOnly && h('div', { className: 'cordiss-identity__management-footer' },
      h(Button, { type: 'button', variant: 'outline', disabled: action.pending, onClick: cancel }, t('cancel')),
      h(Button, { type: 'submit', form: formId, disabled: action.pending }, t(record ? 'save' : 'create')),
    ))
  }

  function KeyEditor({ record, principal, save, action, formId }) {
    const { t } = useTranslation()
    const grantable = grantableKeyScopes(principal.permissions)
    const entitled = record ? intersection(record.permissions, grantable) : grantable
    const [value, onChange] = useState(() => record
      ? { permissions: entitled } : { name: '', permissions: [], expiresInDays: 30 })
    const selected = intersection(value.permissions ?? [], entitled)
    const allSelected = entitled.length > 0 && selected.length === entitled.length
    const selectAll = useRef(null)
    useEffect(() => {
      if (selectAll.current) selectAll.current.indeterminate = selected.length > 0 && !allSelected
    }, [selected.length, allSelected])
    const schema = record ? objectSchema({}) : objectSchema({
      name: textField(t('name'), { maxLength: 96 }),
      expiresInDays: { type: 'integer', title: t('keyLifetime'), enum: [7, 30, 90, 0],
        optionLabels: [7, 30, 90].map(count => t('keyDays', { count })).concat(t('keyNeverExpires')) },
    }, ['name', 'expiresInDays'])
    const fieldIcons = settingFieldIcons({ name: 'Tag', expiresInDays: 'Clock3' })
    return h('div', { className: 'cordiss-identity__editor cordiss-identity__key-form' },
      record && h('p', { className: 'cordiss-identity__hint' }, t('rotateWarning')),
      h(SchemaForm, {
        id: formId, hideDefaultActions: true,
        schema, value, onChange, fieldIcons, pending: action.pending, error: action.error,
        onSubmit(input) {
          const permissions = intersection(input.permissions, entitled)
          return record ? save('rotate', { id: record.id, permissions }) : save('create', { ...input, permissions })
        },
      }),
      h('fieldset', { className: 'cordiss-ui-fieldset cordiss-ui-field cordiss-identity__key-permissions', disabled: action.pending },
        h('legend', null, h('span', { className: 'cordiss-ui-field-heading' }, panelIcon('ShieldCheck'), t('permissions'))),
        h('label', { className: 'cordiss-identity__select-all' },
          h('input', { type: 'checkbox', ref: selectAll, checked: allSelected, disabled: !entitled.length,
            onChange: event => onChange({ ...value, permissions: event.currentTarget.checked ? [...entitled] : [] }) }),
          t('selectAllKeyPermissions')),
        entitled.length ? h('div', { className: 'cordiss-identity__permission-options' },
          ...entitled.map(permission => h('label', { key: permission },
            h('input', { type: 'checkbox', checked: selected.includes(permission),
              onChange: event => onChange({ ...value, permissions: event.currentTarget.checked
                ? [...selected, permission] : selected.filter(item => item !== permission) }) }), permission)))
          : h('small', { className: 'cordiss-identity__hint' }, t('noPermissionChoices')),
      ),
    )
  }

  function KeyDrawer({ edit, principal, action, save, cancel, restoreFocus }) {
    const { t } = useTranslation()
    const formId = useId()
    const [copyStatus, setCopyStatus] = useState()
    const token = edit?.token
    const title = t(token ? 'keyGenerated' : edit?.record ? 'rotate' : 'createKey')
    useEffect(() => setCopyStatus(undefined), [token])

    if (!Dialog || !DialogPanel) return null
    const footer = token
      ? h(ButtonWithIcon, { icon: 'Copy', onClick: async () => {
        try {
          await navigator.clipboard.writeText(token)
          setCopyStatus('copied')
        } catch {
          setCopyStatus('copyFailed')
        }
      } }, t('copyKey'))
      : h(Button, { type: 'submit', form: formId, disabled: action.pending }, t(edit?.record ? 'rotate' : 'create'))
    return h(Dialog, { open: Boolean(edit), onOpenChange: open => { if (!open && !action.pending) cancel() } },
      h(DialogPanel, { title, icon: panelIcon('KeyRound'), closeLabel: t('close'), side: 'right', mobile: 'fullscreen',
        footer, closeDisabled: action.pending, closeOnBackdrop: !token, onOpenAutoFocus: focusFirstField,
        onCloseAutoFocus(event) { event.preventDefault(); restoreFocus() },
      },
        token ? h(Token, { token, copyStatus }) : edit && h(KeyEditor, {
          key: edit.record?.id ?? 'new-key', principal, record: edit.record, action, save, formId,
        }),
      ),
    )
  }

  function Token({ token, copyStatus }) {
    const { t } = useTranslation()
    const warning = useRef(null)
    useEffect(() => warning.current?.focus(), [])
    return h('div', { className: 'cordiss-identity__editor' },
      h('p', { className: 'cordiss-identity__hint', tabIndex: -1, ref: warning }, t('saveKeyWarning')),
      h('input', {
        className: 'cordiss-identity__token', 'aria-label': t('keyLabel'), type: 'text', value: token, readOnly: true,
        spellCheck: false, autoComplete: 'off', onFocus: event => event.currentTarget.select(),
      }),
      h(Feedback, { text: copyStatus && t(copyStatus) }),
    )
  }

  function keyStatus(record) {
    if (record.revokedAt != null) return 'revoked'
    if (Number.isFinite(record.expiresAt) && record.expiresAt <= Date.now()) return 'keyExpired'
    if (record.disabled === true || record.disabledAt != null) return 'keyDisabled'
    return 'keyActive'
  }

  function KeyMenu({ record, edit, operate, onExpired }) {
    const { t } = useTranslation()
    const availability = useAction(onExpired)
    const revoke = useAction(onExpired)
    const deletion = useAction(onExpired)
    const disabled = record.disabled === true || record.disabledAt != null
    const [menuOpen, setMenuOpen] = useState(false)
    const [confirm, setConfirm] = useState(null)
    const [busy, setBusy] = useState(false)
    const menuTrigger = useRef(null)
    const skipMenuFocus = useRef(false)
    const operation = confirm === 'revoke' ? revoke : deletion
    const waiting = busy || operation.pending
    const confirmLabel = t(confirm === 'revoke' ? 'revoke' : 'deleteKey')
    const confirmDetail = t(confirm === 'revoke' ? 'revokeWarning' : 'deleteKeyWarning', { name: record.name })
    function selectAction(kind) {
      skipMenuFocus.current = true
      setMenuOpen(false)
      ;(kind === 'revoke' ? revoke : deletion).clear()
      setConfirm(kind)
    }
    function navigateMenu(event) {
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
      const items = [...event.currentTarget.querySelectorAll('[role="menuitem"]:not(:disabled)')]
      if (!items.length) return
      event.preventDefault()
      const current = items.indexOf(document.activeElement)
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
        : event.key === 'ArrowDown' ? (current + 1) % items.length : (current <= 0 ? items.length - 1 : current - 1)
      items[next].focus()
    }
    return h('div', { className: 'cordiss-identity__key-actions' },
      keyStatus(record) === 'keyActive' && h(ButtonWithIcon, { icon: 'RefreshCw', variant: 'ghost', size: 'icon',
        'aria-label': t('rotate'), title: t('rotate'), onClick: event => edit(record, event.currentTarget) }),
      record.revokedAt == null && (!disabled || keyStatus(record) !== 'keyExpired') && h(ConfirmAction, {
        label: t(disabled ? 'enableKey' : 'disableKey'), confirmLabel: t(disabled ? 'enableKey' : 'disableKey'),
        cancelLabel: t('cancel'), closeLabel: t('close'), triggerVariant: 'ghost',
        triggerIcon: panelIcon(disabled ? 'ShieldCheck' : 'Ban'), triggerIconOnly: true,
        detail: t(disabled ? 'enableKeyWarning' : 'disableKeyWarning', { name: record.name }),
        pending: availability.pending, error: availability.error,
        onConfirm: () => operate(availability, disabled ? 'enable' : 'disable', { id: record.id }),
      }),
      h(Popover, { open: menuOpen, onOpenChange: setMenuOpen },
        h(PopoverTrigger, { asChild: true }, h(ButtonWithIcon, { icon: 'Ellipsis', ref: menuTrigger,
          className: 'cordiss-identity__menu-trigger', variant: 'ghost', size: 'icon',
          'aria-label': t('moreForKey', { name: record.name }), 'aria-haspopup': 'menu', title: t('more') })),
        h(PopoverContent, { className: 'cordiss-identity__key-menu', align: 'end', role: 'menu',
          'aria-label': t('moreForKey', { name: record.name }), onKeyDown: navigateMenu,
          onCloseAutoFocus(event) { if (skipMenuFocus.current) { event.preventDefault(); skipMenuFocus.current = false } } },
          record.revokedAt == null && h(ButtonWithIcon, { icon: 'Ban', role: 'menuitem', variant: 'ghost',
            onClick: () => selectAction('revoke') }, t('revoke')),
          h(ButtonWithIcon, { icon: 'Trash2', role: 'menuitem', variant: 'ghost',
            onClick: () => selectAction('delete') }, t('deleteKey')),
        ),
      ),
      h(Dialog, { open: confirm !== null, onOpenChange: next => { if (!next && !waiting) setConfirm(null) } },
        h(DialogPanel, { title: confirmLabel, icon: panelIcon(confirm === 'revoke' ? 'Ban' : 'Trash2'),
          description: confirmDetail, closeLabel: t('close'), closeDisabled: waiting,
          onCloseAutoFocus(event) {
            if (menuTrigger.current?.isConnected) { event.preventDefault(); menuTrigger.current.focus() }
          },
          footer: h(Fragment, null,
            h(Button, { type: 'button', variant: 'outline', disabled: waiting, onClick: () => setConfirm(null) }, t('cancel')),
            h(Button, { type: 'button', variant: 'destructive', disabled: waiting, onClick: async () => {
              if (!confirm || waiting) return
              setBusy(true)
              try { if (await operate(operation, confirm, { id: record.id })) setConfirm(null) }
              finally { setBusy(false) }
            } }, confirmLabel)) },
          h(Feedback, { text: operation.error, error: true }),
        ),
      ),
    )
  }

  function TableContext({ children, table, className }) {
    const touchHold = useRef()
    const origin = useRef()
    const stopHold = () => clearTimeout(touchHold.current)
    useEffect(() => () => clearTimeout(touchHold.current), [])

    function findMenu(element) {
      return element.closest('tr')?.querySelector('.cordiss-identity__menu-trigger')
    }
    function openMenu(trigger) {
      if (trigger.getAttribute('aria-expanded') !== 'true') trigger.click()
    }
    return h('div', {
      ref: table, className,
      onContextMenu(event) {
        if (event.target.closest('dialog')) return
        const menu = findMenu(event.target)
        if (!menu) return
        event.preventDefault()
        stopHold()
        openMenu(menu)
      },
      onPointerDown(event) {
        if (event.pointerType !== 'touch' || event.target.closest('button, summary, dialog')) return
        const menu = findMenu(event.target)
        if (!menu) return
        origin.current = [event.clientX, event.clientY]
        touchHold.current = setTimeout(() => openMenu(menu), 500)
      },
      onPointerMove(event) {
        if (origin.current && Math.hypot(event.clientX - origin.current[0], event.clientY - origin.current[1]) > 10) stopHold()
      },
      onPointerUp: stopHold,
      onPointerCancel: stopHold,
      onPointerLeave: stopHold,
    }, children)
  }

  function SubjectActions({ record, editable, edit, operate, onExpired }) {
    const { t } = useTranslation()
    const deletion = useAction(onExpired)
    const editLabel = t('editSubject', { name: record.username })
    return h('div', { className: 'cordiss-identity__account-actions' },
      editable && h(ButtonWithIcon, { icon: 'Pencil', variant: 'ghost', size: 'icon',
        'aria-label': editLabel, title: editLabel, onClick: () => edit(record) }, icons.Pencil ? null : '✎'),
      record.canDelete && h(ConfirmAction, {
        label: t('deleteSubject', { name: record.username }),
        confirmLabel: t('confirmDeleteSubject'), cancelLabel: t('cancel'), closeLabel: t('close'),
        triggerIcon: panelIcon('Trash2'), triggerIconOnly: true, triggerVariant: 'ghost',
        confirmVariant: 'destructive', detail: t('deleteSubjectWarning', { name: record.username }),
        pending: deletion.pending, error: deletion.error,
        onConfirm: () => operate(deletion, 'delete', { id: record.id }),
      }),
    )
  }

  function GroupActions({ record, editable, openGroupDetail, operate, onExpired }) {
    const { t } = useTranslation()
    const availability = useAction(onExpired)
    if (!editable) return null
    const disabled = record.disabled === true
    return h('div', { className: 'cordiss-identity__account-actions' },
      h(ButtonWithIcon, { icon: 'Pencil', variant: 'ghost', size: 'icon',
        'aria-label': t('editGroup', { name: record.name }), title: t('editGroup', { name: record.name }),
        onClick: event => openGroupDetail(event, record.id) }),
      h(ConfirmAction, { label: t(disabled ? 'enableKey' : 'disableKey'),
        confirmLabel: t(disabled ? 'enableKey' : 'disableKey'), cancelLabel: t('cancel'), closeLabel: t('close'),
        triggerIcon: panelIcon(disabled ? 'ShieldCheck' : 'Ban'), triggerIconOnly: true, triggerVariant: 'ghost',
        detail: t(disabled ? 'enableGroupWarning' : 'disableGroupWarning', { name: record.name }),
        pending: availability.pending, error: availability.error,
        onConfirm: () => operate(availability, 'update', { id: record.id, disabled: !disabled }) }),
    )
  }

  function ResourceList({ section, data, principal, edit, operate, onExpired, query, setQuery, table, createKeyButton, searchButton,
    openKeyDetail, openGroupDetail }) {
    const { locale, t } = useTranslation()
    const pane = sections[section]
    const match = query.trim().toLocaleLowerCase(locale)
    const rows = data[section].filter(row => (row.username ?? row.name).toLocaleLowerCase(locale).includes(match))
    const keys = section === 'keys'
    const subjects = section === 'subjects'
    const groups = section === 'groups'
    const createLabel = t(pane.create)
    const create = h(ButtonWithIcon, { icon: 'Plus', ref: keys ? createKeyButton : undefined,
      ...((subjects || keys || groups) && { 'aria-label': createLabel, title: createLabel, size: 'icon' }),
      onClick: event => edit({}, event.currentTarget) }, (subjects || keys || groups)
      ? icons.Plus ? null : h('span', { 'aria-hidden': true }, '+') : createLabel)
    const hostedToolbar = Boolean(shared.PageToolbar && shared.ToolbarSearch)
    const toolbar = hostedToolbar ? h(shared.PageToolbar, { align: 'end', className: 'cordiss-identity__page-tools' },
      create, h(shared.ToolbarSearch, { ref: searchButton, label: t(pane.search), value: query, onChange: setQuery,
        queryParam: `identity-${section}-q` })) : null
    if (keys && !data.keys.length) {
      const KeyRound = icons.KeyRound
      return h(Fragment, null, toolbar, h('div', { className: 'cordiss-identity__key-empty' },
        KeyRound && h(KeyRound, { 'aria-hidden': true, size: 24, strokeWidth: 1.6 }),
        h('h2', null, t('keyEmptyTitle')),
        h('p', { className: 'cordiss-identity__hint' }, t('keyEmptyDescription')),
        !hostedToolbar && create,
      ))
    }
    const formatDate = value => new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(new Date(value))
    const expires = record => Number.isFinite(record.expiresAt) ? formatDate(record.expiresAt) : t('keyNeverExpires')
    const allowed = new Set(principal.permissions)
    const canEdit = record => record.permissions.every(ability => allowed.has(ability))
    const name = { id: 'name', header: t('name'), render(record) {
      const text = record.username ?? record.name
      if (section === 'subjects') return record.kind === 'user'
        ? h('a', { href: `/profile/${record.id}`, className: 'cordiss-identity__account-link' }, text)
        : text
      if (keys) {
        const KeyRound = icons.KeyRound
        return h('div', { className: 'cordiss-identity__key-item' },
          KeyRound && h(KeyRound, { 'aria-hidden': true, size: 18, strokeWidth: 1.8 }),
          h('div', { className: 'cordiss-identity__key-name' },
            h('a', { href: personalKeyDetailHash(record.id), className: 'cordiss-identity__key-link', 'data-key-id': record.id,
              onClick: event => openKeyDetail(event, record.id) }, text),
            h('small', null, t('keyPermissionsSummary', { count: record.permissions.length })),
            h('small', { className: 'cordiss-identity__key-mobile-detail' },
              Number.isFinite(record.expiresAt) ? t('keyExpiresOn', { date: expires(record) }) : expires(record)),
          ),
        )
      }
      if (groups) return h('div', { className: 'cordiss-identity__group-name' },
        h('a', { href: groupDetailHash(record.id), className: 'cordiss-identity__account-link',
          onClick: event => openGroupDetail(event, record.id) }, text),
        record.disabled === true && h('span', { className: 'cordiss-identity__hint' }, t('disabled')))
      if (!canEdit(record)) return text
      return h(ButtonWithIcon, { variant: 'ghost', className: 'cordiss-identity__row-button', onClick: () => edit(record) }, text)
    } }
    const columns = [name]
    if (subjects) {
      const dateTime = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' })
      columns.push(
        { id: 'kind', header: t('accountKind'), render: record => [
          accountKind(record.kind, t), record.disabled && t('disabled'),
        ].filter(Boolean).join(' · ') },
        { id: 'groups', header: t('groups'), render: record => {
          const byId = new Map(data.groups.map(group => [group.id, group]))
          const matches = record.groupIds.map(id => byId.get(id)).filter(Boolean)
          if (!matches.length) return '—'
          return h('span', { className: 'cordiss-identity__group-links' }, matches.map(group =>
            principal.permissions.includes(capabilities.groups)
              ? h('a', { key: group.id, className: 'cordiss-identity__account-link', href: groupDetailHash(group.id),
                onClick: event => openGroupDetail(event, group.id) }, group.name)
              : h('span', { key: group.id }, group.name)))
        } },
        { id: 'lastLogin', header: t('lastLogin'), render: record => {
          if (!Number.isFinite(record.lastLoginAt)) return h('span', { className: 'cordiss-identity__hint' }, t('neverLoggedIn'))
          const date = new Date(record.lastLoginAt)
          return h('time', { dateTime: date.toISOString() }, dateTime.format(date))
        } },
        { id: 'edit', header: t('subjectActions'),
          render: record => h(SubjectActions, { record, editable: canEdit(record), edit, operate, onExpired }) },
      )
    }
    if (groups) columns.push(
      { id: 'description', header: t('groupDescription'), render: record => record.description || '—' },
      { id: 'actions', header: t('subjectActions'), render: record => h(GroupActions,
        { record, editable: canEdit(record), openGroupDetail, operate, onExpired }) },
    )
    if (keys) columns.push(
      { id: 'state', header: t('keyState'), render: record => {
        const state = keyStatus(record)
        return h('span', { className: 'cordiss-identity__key-status', 'data-state': state }, t(state))
      } },
      { id: 'created', header: t('keyCreatedAt'), render: record => formatDate(record.createdAt) },
      { id: 'expires', header: t('keyExpiresAt'), render: expires },
      { id: 'actions', header: t('subjectActions'),
        render: record => h(KeyMenu, { record, edit, operate, onExpired }) },
    )
    const Search = icons.Search
    const searchLabel = t(pane.search)
    return h(Fragment, null, toolbar, h(TableContext, { table, className: keys ? 'cordiss-identity__key-list'
      : 'cordiss-identity__compact-list' + (subjects ? ' cordiss-identity__account-list' : '') +
        (groups ? ' cordiss-identity__group-list' : '') },
      !hostedToolbar && h('div', { className: 'cordiss-identity__list-tools' },
        h('div', { className: 'cordiss-identity__list-search' },
          Search && h(Search, { size: 16, 'aria-hidden': true }),
          h('input', { type: 'search', 'aria-label': searchLabel, placeholder: searchLabel, value: query,
            onChange: event => setQuery(event.target.value) }),
        ),
        create,
      ),
      h(ResourceTable, { rows, rowKey: row => row.id, columns, emptyLabel: t(pane.empty) }),
    ))
  }

  function detailTitle(edit, section, t) {
    return edit.record?.username ?? edit.record?.name ?? t(sections[section].create)
  }

  function Detail({ edit, section, data, principal, cancel, save, action, hostedBreadcrumb }) {
    const { t } = useTranslation()
    const focus = useRef()
    useEffect(() => focus.current?.focus(), [])
    const Editor = section === 'subjects' ? SubjectEditor : GroupEditor
    return h('div', { className: 'cordiss-identity__editor cordiss-identity__editor--management',
      ...(hostedBreadcrumb && { ref: focus, tabIndex: -1 }) },
      !hostedBreadcrumb && h('div', { className: 'cordiss-identity__detail-heading' },
        h(ButtonWithIcon, { icon: 'ArrowLeft', variant: 'ghost', disabled: action.pending, onClick: cancel }, t('back')),
        h('h2', { ref: focus, tabIndex: -1 }, detailTitle(edit, section, t)),
      ),
      h(Editor, {
        key: edit.record?.id ?? 'new', principal, groups: data.groups, record: edit.record,
        readOnly: edit.readOnly, cancel, save, action,
      }),
    )
  }

  function KeyDetail({ id, name, onBack, onExpired }) {
    const { t, locale } = useTranslation()
    const [usage, setUsage] = useState()
    const load = useAction(onExpired)
    const more = useAction(onExpired)
    const heading = useRef(null)
    const formatter = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'medium' })
    const formatTime = value => {
      if (value == null || value === '') return undefined
      const date = new Date(value)
      return Number.isFinite(date.getTime()) ? formatter.format(date) : undefined
    }

    function requestUsage(action, cursor) {
      return action.run(async signal => {
        const result = await personal.keyUsage(id, { signal, cursor })
        if (result?.key?.id !== id || !Number.isSafeInteger(result?.summary?.total) || result.summary.total < 0 ||
            !Object.hasOwn(result.summary, 'lastUsedAt') || !Array.isArray(result.events) ||
            !result.events.every(event => event && typeof event.id === 'string') ||
            !(result.nextCursor == null || typeof result.nextCursor === 'string')) {
          throw new IdentityResponseError(200, 'invalid_response')
        }
        return result
      }, result => setUsage(previous => cursor == null ? result : {
        ...result, events: [...(previous?.events ?? []), ...result.events],
      }))
    }
    useEffect(() => { void requestUsage(load) }, [id])
    useEffect(() => { heading.current?.focus() }, [])

    const arrow = panelIcon('ArrowLeft') ?? h('svg', { 'aria-hidden': true, width: 18, height: 18,
      viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8,
      strokeLinecap: 'round', strokeLinejoin: 'round' }, h('path', { d: 'm12 19-7-7 7-7M5 12h14' }))
    const columns = [
      { id: 'route', header: t('keyCallRoute'), render: event =>
        [event.method, event.route].filter(value => typeof value === 'string' && value).join(' ') || t('keyUnknown') },
      { id: 'time', header: t('keyCallTime'), render: event => formatTime(event.time) ?? t('keyUnknown') },
      { id: 'result', header: t('keyCallResult'), render: event => event.status == null ? t('keyUnknown') : String(event.status) },
      { id: 'duration', header: t('keyCallDuration'), render: event =>
        Number.isFinite(event.durationMs) && event.durationMs >= 0 ? t('keyDurationMs', { count: event.durationMs }) : t('keyUnknown') },
    ]
    return h('section', { className: 'cordiss-identity__key-detail' },
      h('div', { className: 'cordiss-identity__detail-heading' },
        h(Button, { type: 'button', variant: 'ghost', onClick: onBack }, arrow, t('back')),
        h('h2', { ref: heading, tabIndex: -1 }, usage?.key?.name ?? name ?? t('keyLabel')),
      ),
      !usage && !load.error && h(Feedback, { text: t('loading') }),
      load.error && h(Fragment, null,
        h(Feedback, { text: load.error, error: true }),
        h(ButtonWithIcon, { variant: 'outline', disabled: load.pending, onClick: () => requestUsage(load) }, t('retry'))),
      usage && h(Fragment, null,
        h('section', { className: 'cordiss-identity__usage', 'aria-labelledby': 'key-usage-heading' },
          h('h3', { id: 'key-usage-heading' }, t('keyUsage')),
          h('p', { className: 'cordiss-identity__hint' }, t('keyHistoryRetention')),
          h('dl', { className: 'cordiss-identity__usage-summary' },
            h('div', null, h('dt', null, t('keyCallTotal')), h('dd', null, usage.summary.total.toLocaleString(locale))),
            h('div', null, h('dt', null, t('keyLastUsed')), h('dd', null,
              usage.summary.lastUsedAt == null ? t('keyNeverUsed') : formatTime(usage.summary.lastUsedAt) ?? t('keyUnknown'))),
          ),
        ),
        h('section', { className: 'cordiss-identity__usage', 'aria-labelledby': 'key-history-heading' },
          h('h3', { id: 'key-history-heading' }, t('keyCallHistory')),
          h(ResourceTable, { rows: usage.events, rowKey: event => event.id, columns, emptyLabel: t('keyNoCalls') }),
          more.error && h(Feedback, { text: more.error, error: true }),
          usage.nextCursor != null && h(ButtonWithIcon, { variant: 'outline', disabled: more.pending,
            onClick: () => requestUsage(more, usage.nextCursor) }, t('keyLoadMore')),
        ),
      ),
    )
  }

  function ManagementSection({ section, principal, onExpired, refreshPrincipal, keyDetail, openKeyDetail, backKeyDetail,
    groupDetail, openGroupDetail, backGroupDetail, onDetailChange }) {
    const { t } = useTranslation()
    const [result, setResult] = useState()
    const [edit, setEdit] = useState()
    const [reload, setReload] = useState(0)
    const [query, setQuery] = useState('')
    const table = useRef()
    const restoreSearch = useRef(false)
    const keyOrigin = useRef(null)
    const createKeyButton = useRef(null)
    const searchButton = useRef(null)
    const retryButton = useRef(null)
    const previousKeyDetail = useRef(keyDetail)
    const restoreKeyFocus = useRef(null)
    const action = useAction(onExpired)
    useAutoReload(() => setReload(count => count + 1), !edit && !action.pending && !keyDetail && !groupDetail, false)
    useEffect(() => {
      if (section === 'keys') return
      onDetailChange(Boolean(edit))
      return () => onDetailChange(false)
    }, [section, Boolean(edit)])
    useEffect(() => {
      const controller = new AbortController()
      const paths = [section]
      if (section === 'subjects') paths.push('groups')
      Promise.all(paths.map(async path => {
        const options = { signal: controller.signal }
        const payload = path === 'keys' ? await personal.keys(options) : await invokeAction(actions[path].list, {}, options)
        if (!Array.isArray(payload?.[path])) throw new IdentityResponseError(200, 'invalid_response')
        return [path, payload[path]]
      })).then(entries => {
        if (!controller.signal.aborted) {
          const data = Object.fromEntries(entries)
          setResult(previous => !previous?.stale && JSON.stringify(previous?.data) === JSON.stringify(data) ? previous : { data })
        }
      }).catch(error => {
        if (controller.signal.aborted) return
        if (error?.status === 401) onExpired()
        else {
          setResult(previous => error?.status !== 403 && previous?.data
            ? { ...previous, stale: true } : { errorKey: errorMessageKey(error) })
          if (error?.status === 403) refreshPrincipal()
        }
      })
      return () => controller.abort()
    }, [section, reload, onExpired, refreshPrincipal])

    useEffect(() => {
      if (edit || !restoreSearch.current || !table.current) return
      restoreSearch.current = false
      ;(searchButton.current ?? table.current.querySelector('input[type=search]'))?.focus()
    }, [edit, result])

    useEffect(() => {
      if (previousKeyDetail.current && !keyDetail) restoreKeyFocus.current = previousKeyDetail.current
      previousKeyDetail.current = keyDetail
      if (keyDetail || !restoreKeyFocus.current || !result) return
      if (table.current) {
        const id = restoreKeyFocus.current
        const target = [...table.current.querySelectorAll('[data-key-id]')].find(element => element.dataset.keyId === id)
        ;(target ?? searchButton.current ?? table.current.querySelector('input[type=search]'))?.focus()
        restoreKeyFocus.current = null
      } else {
        const target = createKeyButton.current ?? retryButton.current
        if (target) {
          target.focus()
          restoreKeyFocus.current = null
        }
      }
    }, [keyDetail, result])

    function operate(operationAction, kind, input) {
      const commit = signal => section === 'keys'
        ? personal.changeKey(kind, input, { signal })
        : invokeAction(actions[section][kind], input, { signal })
      return operationAction.run(commit, payload => {
        restoreSearch.current = kind === 'delete' || (section !== 'keys' && Boolean(edit))
        if (section === 'keys') {
          const entry = payload?.key ?? payload
          setResult(current => {
            if (!current?.data?.keys) return current
            const entries = current.data.keys
            if (kind === 'delete') return { data: { ...current.data, keys: entries.filter(record => record.id !== input.id) } }
            if (!entry || typeof entry.id !== 'string' || !Array.isArray(entry.permissions)) return current
            const keys = entries.some(record => record.id === entry.id)
              ? entries.map(record => record.id === entry.id ? entry : record) : [entry, ...entries]
            return { data: { ...current.data, keys } }
          })
        } else if (section === 'subjects' && kind === 'delete') {
          setResult(current => current?.data?.subjects ? { data: { ...current.data,
            subjects: current.data.subjects.filter(record => record.id !== input.id),
          } } : current)
        }
        setEdit(payload?.token ? { token: payload.token } : undefined)
        setReload(count => count + 1)
        if (section === 'groups' && groupDetail && kind === 'update') backGroupDetail()
        if (section !== 'keys') refreshPrincipal()
      })
    }

    function cancelEditing() {
      if (section === 'groups' && groupDetail) { backGroupDetail(); return }
      restoreSearch.current = section !== 'keys'
      action.clear()
      setEdit(undefined)
    }

    function editRecord(record, origin) {
      if (section === 'keys') keyOrigin.current = origin
      setEdit(record.id ? { record } : {})
    }

    const data = result?.data && { groups: [], ...result.data }
    const groupRecord = section === 'groups' && groupDetail && data?.groups?.find(record => record.id === groupDetail)
    const groupReadOnly = groupRecord && !groupRecord.permissions.every(permission => principal.permissions.includes(permission))
    const activeEdit = groupDetail && groupRecord ? { record: groupRecord, readOnly: groupReadOnly } : edit
    const editingDetails = section !== 'keys' && activeEdit && data
    const keyName = data?.keys?.find(record => record.id === keyDetail)?.name
    const hostedBreadcrumb = useWorkspaceBreadcrumbs(section === 'keys' ? (keyDetail ? [
      { label: t('keys'), onActivate: backKeyDetail }, { label: keyName ?? t('keyLabel') },
    ] : []) : [
      { label: t(sections[section].label), ...(editingDetails && { onActivate: cancelEditing, disabled: action.pending }) },
      ...(editingDetails ? [{ label: detailTitle(activeEdit, section, t) }] : []),
    ])
    if (section === 'keys' && keyDetail) return h(KeyDetail, {
      key: keyDetail, id: keyDetail, name: keyName, onBack: backKeyDetail, onExpired,
    })
    if (section === 'groups' && groupDetail && data && !groupRecord) return h(Fragment, null,
      h(ButtonWithIcon, { icon: 'ArrowLeft', variant: 'ghost', onClick: backGroupDetail }, t('back')),
      h(Feedback, { error: true, text: t('notFound') }))
    if (editingDetails) return h(Detail, {
      edit: activeEdit, section, data, principal, action, hostedBreadcrumb,
      cancel: cancelEditing,
      save: (kind, input) => operate(action, kind, input),
    })
    const list = !result ? h(Feedback, { text: t('loading') }) : result.errorKey ? h(Fragment, null,
      h(Feedback, { text: t(result.errorKey), error: true }),
      h(ButtonWithIcon, { ref: retryButton, variant: 'outline', onClick: () => { setResult(undefined); setReload(count => count + 1) } }, t('retry')),
    ) : h(ResourceList, {
      section, data, principal, onExpired, operate, query, setQuery, table, createKeyButton, searchButton, edit: editRecord,
      openKeyDetail, openGroupDetail,
    })
    return h(Fragment, null, result?.stale && shared.Notification && h(shared.Notification, { kind: 'error' }, t('offline')),
      list, section === 'keys' && h(KeyDrawer, {
      edit, principal, action, cancel: cancelEditing, save: (kind, input) => operate(action, kind, input),
      restoreFocus() {
        const target = keyOrigin.current?.isConnected ? keyOrigin.current : createKeyButton.current
        target?.focus()
      },
    }))
  }

  function SecurityHeading({ id, icon, title, description, action }) {
    return h('div', { className: 'cordiss-identity__security-heading' },
      h(SecurityEntry, { icon, name: title, description, headingId: id }),
      action,
    )
  }

  function SecurityEntry({ icon, name, description, headingId }) {
    const Icon = icons[icon]
    return h('div', { className: 'cordiss-identity__security-entry' },
      Icon && h(Icon, { className: 'cordiss-identity__security-icon', 'aria-hidden': true, size: 18, strokeWidth: 1.8 }),
      h('div', null,
        headingId ? h('h2', { id: headingId }, name) : h('strong', null, name),
        headingId ? h('p', { className: 'cordiss-identity__hint' }, description) : h('small', null, description),
      ),
    )
  }

  function ActiveSessions({ onExpired, headingId }) {
    const { t, locale } = useTranslation()
    const [records, setRecords] = useState()
    const [notice, setNotice] = useState(false)
    const read = useAction(onExpired)
    const action = useAction(onExpired)
    const revokeOthers = useAction(onExpired)
    const { LogOut } = icons
    const formatted = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' })

    function load() {
      return read.run(signal => personal.sessions({ signal }), result => setRecords(result.sessions))
    }
    useAutoReload(load, !action.pending && !revokeOthers.pending)

    const controls = h('div', { className: 'cordiss-identity__session-toolbar' },
      h('h2', { id: headingId, className: 'cordiss-identity__session-heading' }, panelIcon('Monitor'), t('activeSessions')),
      records?.some(record => !record.current) && h(ConfirmAction, {
        label: t('endOtherSessions'), confirmLabel: t('confirmEndOtherSessions'), cancelLabel: t('cancel'),
        detail: t('endOtherSessionsHint'),
        triggerIcon: LogOut && h(LogOut, { 'aria-hidden': true, size: 18, strokeWidth: 1.8 }),
        triggerVariant: 'outline', confirmVariant: 'destructive', pending: action.pending || revokeOthers.pending,
        error: revokeOthers.error,
        onConfirm: () => revokeOthers.run(signal => personal.revokeOtherSessions({ signal }), result => {
          setRecords(previous => previous.filter(session => session.current))
          setNotice({ key: 'otherSessionsEnded', parameters: { count: result.revokedCount } })
          void load()
        }),
      }),
    )
    if (!records) return h(Fragment, null, controls, read.error
      ? h(Fragment, null, h(Feedback, { text: read.error, error: true }), h(ButtonWithIcon, { onClick: load }, t('retry')))
      : h(Feedback, { text: t('loading') }))

    return h(Fragment, null,
      controls,
      notice && h(Feedback, { text: t(notice.key, notice.parameters) }),
      h('ul', { className: 'cordiss-identity__security-list' }, ...records.map(record => {
        const details = [record.createdAt != null && t('sessionStarted', { time: formatted.format(record.createdAt) }),
          t('sessionExpires', { time: formatted.format(record.expiresAt) })].filter(Boolean).join(' · ')
        return h('li', { key: record.id, className: 'cordiss-identity__security-row cordiss-identity__session-row' },
          h(SecurityEntry, { icon: 'Monitor', name: t(record.current ? 'currentSession' : 'otherSession'), description: details }),
          !record.current && h(ConfirmAction, {
            label: t('endSession'), confirmLabel: t('confirmEndSession'), cancelLabel: t('cancel'),
            triggerIcon: LogOut && h(LogOut, { 'aria-hidden': true, size: 18, strokeWidth: 1.8 }),
            triggerVariant: 'outline', confirmVariant: 'destructive', pending: action.pending || revokeOthers.pending, error: action.error,
            onConfirm: () => action.run(signal => personal.revokeSession(record.id, { signal }), () => {
              setRecords(previous => previous.filter(session => session.id !== record.id))
              setNotice({ key: 'sessionEnded' })
            }),
          }),
        )
      })),
    )
  }

  function LoginHistory({ onExpired }) {
    const { t, locale } = useTranslation()
    const [entries, setEntries] = useState()
    const read = useAction(onExpired)

    function load() {
      return read.run(signal => personal.loginHistory({ signal }), result => setEntries(result.entries))
    }
    useAutoReload(load)

    if (!entries) return read.error
      ? h(Fragment, null, h(Feedback, { text: read.error, error: true }), h(ButtonWithIcon, { onClick: load }, t('retry')))
      : h(Feedback, { text: t('loading') })
    if (!entries.length) return h(Feedback, { text: t('noLoginHistory') })

    const formatted = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' })
    const methods = { password: 'password', passkey: 'passkeys', sso: 'singleSignOn', unknown: 'unknownLoginMethod' }
    const columns = [
      { id: 'occurredAt', header: t('loginTime'), render: entry => {
        const date = new Date(entry.occurredAt)
        return h('time', { dateTime: date.toISOString() }, formatted.format(date))
      } },
      { id: 'method', header: t('loginMethod'), render: entry => t(methods[entry.method] ?? 'unknownLoginMethod') },
    ]
    return h(ResourceTable, { rows: entries, rowKey: entry => entry.id, columns })
  }

  function Sessions({ onExpired }) {
    const { t } = useTranslation()
    const activeHeading = useId()
    const historyHeading = useId()
    return h('div', { className: 'cordiss-identity__sessions' },
      h('section', { className: 'cordiss-ui-stack', 'aria-labelledby': activeHeading },
        h(ActiveSessions, { onExpired, headingId: activeHeading }),
      ),
      h('section', { className: 'cordiss-ui-stack', 'aria-labelledby': historyHeading },
        h('h2', { id: historyHeading, className: 'cordiss-identity__session-heading' }, panelIcon('Clock3'), t('loginHistory')),
        h(LoginHistory, { onExpired }),
      ),
    )
  }

  function PasswordEditor({ onExpired }) {
    const { t } = useTranslation()
    const formId = useId()
    const headingId = useId()
    const [editing, setEditing] = useState(false)
    const [value, setValue] = useState({})
    const [feedback, setFeedback] = useState()
    const action = useAction(onExpired)

    function close(success = false) {
      setValue({})
      setFeedback(success ? 'passwordUpdated' : undefined)
      setEditing(false)
      action.clear()
    }

    const fields = {
      currentPassword: textField(t('currentPassword'), { format: 'password', autoComplete: 'current-password' }),
      newPassword: textField(t('replacementPassword'), { format: 'password', autoComplete: 'new-password', minLength: 12 }),
      confirmPassword: textField(t('confirmNewPassword'), { format: 'password', autoComplete: 'new-password', minLength: 12 }),
    }
    return h('section', { className: 'cordiss-identity__security-section', 'aria-labelledby': headingId },
      h(Dialog, { open: editing, onOpenChange(open) {
        if (open) {
          setFeedback(undefined)
          setEditing(true)
        } else if (!action.pending) close()
      } },
        h(SecurityHeading, { id: headingId, icon: 'KeyRound', title: t('password'), description: t('passwordDescription'),
          action: h(DialogTrigger, { asChild: true },
            h(ButtonWithIcon, { icon: 'KeyRound', variant: 'outline', disabled: action.pending }, t('changePassword')),
          ),
        }),
        h(DialogPanel, { title: t('changePassword'), icon: panelIcon('KeyRound'), closeLabel: t('close'),
          closeDisabled: action.pending, closeOnBackdrop: true, onOpenAutoFocus: focusFirstField,
          footer: h(Button, { type: 'submit', form: formId, disabled: action.pending }, t('save')),
        },
          h(SchemaForm, {
            id: formId, hideDefaultActions: true,
            schema: objectSchema(fields, Object.keys(fields)),
            value, onChange: next => { setValue(next); setFeedback(undefined); action.clear() },
            pending: action.pending, error: feedback === 'passwordMismatch' ? t(feedback) : action.error,
            onSubmit: ({ currentPassword, newPassword, confirmPassword }) => {
              if (newPassword !== confirmPassword) {
                setFeedback('passwordMismatch')
                return
              }
              return action.run(signal => personal.changePassword({ currentPassword, newPassword }, { signal }), () => close(true))
            },
          }),
        ),
      ),
      feedback === 'passwordUpdated' && h(Feedback, { text: t(feedback) }),
    )
  }

  function Security({ onExpired, securityReturn }) {
    const { t, locale } = useTranslation()
    const [data, setData] = useState()
    const [editor, setEditor] = useState()
    const [value, setValue] = useState({})
    const [notice, setNotice] = useState(securityReturn === 'linked' ? 'ssoLinked' : undefined)
    const [returnError, setReturnError] = useState(securityReturn === 'link-failed' ? 'ssoFailed'
      : securityReturn === 'link-conflict' ? 'ssoLinkConflict' : undefined)
    const read = useAction(onExpired)
    const action = useAction(onExpired)
    const source = useRef()
    const formId = useId()
    const passkeyHeadingId = useId()
    const providerHeadingId = useId()
    const { Trash2, Unlink2 } = icons
    const formatDate = time => time && new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(time)
    const connections = new Set(data?.connections.map(connection => connection.providerId))
    const load = () => read.run(signal => personal.security({ signal }), setData)
    useAutoReload(load, !editor && !action.pending)

    function begin(event, next) {
      source.current = event.currentTarget
      action.clear()
      setValue({})
      setNotice(undefined)
      setReturnError(undefined)
      setEditor(next)
    }

    function close() {
      setValue({})
      setEditor(undefined)
      action.clear()
    }

    const addPasskey = editor === true
    const editorFields = {
      ...(addPasskey && { name: textField(t('name'), { maxLength: 80, autoComplete: 'off' }) }),
      currentPassword: textField(t('currentPassword'), { format: 'password', autoComplete: 'current-password' }),
    }
    const dialog = h(Dialog, { open: Boolean(editor), onOpenChange: open => { if (!open && !action.pending) close() } },
      h(DialogPanel, { title: t(addPasskey ? 'addPasskey' : 'link'),
        icon: panelIcon(addPasskey ? 'Fingerprint' : 'Link2'), closeLabel: t('close'),
        closeDisabled: action.pending, closeOnBackdrop: true,
        onOpenAutoFocus: focusFirstField,
        onCloseAutoFocus(event) { event.preventDefault(); source.current?.focus() },
        footer: h(Button, { type: 'submit', form: formId, disabled: action.pending }, t('continue')),
      },
        editor && h(SchemaForm, {
          id: formId, hideDefaultActions: true,
          schema: objectSchema(editorFields, Object.keys(editorFields)), value,
          onChange: next => { setValue(next); action.clear() },
          pending: action.pending, error: action.error,
          onSubmit: input => action.run(async signal => {
            if (!addPasskey) return personal.authentication('me/sso/link', { ...input, providerId: editor }, signal)
            if (!passkeyAvailable()) throw new DOMException('Passkey unavailable for this origin', 'NotAllowedError')
            const { ceremonyId, options } = await personal.authentication('me/passkeys/options', input, signal)
            const response = await performPasskey('register', options, signal)
            await personal.authentication('me/passkeys/finish', { ceremonyId, response }, signal)
            return personal.security({ signal })
          }, result => {
            if (!addPasskey) return redirectForSso(result.url)
            setData(result)
            setNotice('passkeyAdded')
            close()
          }),
        }),
      ),
    )

    function remove(path, input, message) {
      setNotice(undefined)
      setReturnError(undefined)
      return action.run(async signal => {
        await personal.authentication(path, input, signal)
        return personal.security({ signal })
      }, result => { setData(result); setNotice(message) })
    }

    return h('div', { className: 'cordiss-identity__security' },
      h(Feedback, { text: notice && t(notice) }),
      h(Feedback, { error: true, text: returnError && t(returnError) }),
      !data && (read.error
        ? h(Fragment, null, h(Feedback, { text: read.error, error: true }), h(ButtonWithIcon, { variant: 'outline', onClick: load }, t('retry')))
        : h(Feedback, { text: t('loading') })),
      data && (data.passkeysSupported || data.passkeys.length > 0) && h('section', {
        className: 'cordiss-identity__security-section', 'aria-labelledby': passkeyHeadingId,
      },
        h(SecurityHeading, { id: passkeyHeadingId, icon: 'Fingerprint', title: t('passkeys'), description: t('passkeyDescription'),
          action: data.passkeysSupported && passkeyAvailable() && h(ButtonWithIcon, { icon: 'Plus', variant: 'outline', size: icons.Plus ? 'icon' : undefined,
            title: t('addPasskey'), 'aria-label': t('addPasskey'), disabled: action.pending,
            'aria-haspopup': 'dialog', 'aria-expanded': addPasskey,
            onClick: event => { if (passkeyAvailable()) begin(event, true) } }, icons.Plus ? null : t('addPasskey')),
        }),
        data.passkeys.length === 0 && h('p', { className: 'cordiss-identity__hint' }, t('noPasskeys')),
        data.passkeys.length > 0 && h('ul', { className: 'cordiss-identity__security-list' }, ...data.passkeys.map(key =>
          h('li', { key: key.id, className: 'cordiss-identity__security-row' },
            h(SecurityEntry, { icon: 'Fingerprint', name: key.name, description: key.lastUsedAt
              ? t('passkeyLastUsed', { date: formatDate(key.lastUsedAt) }) : t('passkeyCreated', { date: formatDate(key.createdAt) }),
            }),
            h(ConfirmAction, { label: t('removePasskey'), confirmLabel: t('confirmRemovePasskey'), cancelLabel: t('cancel'),
              triggerIconOnly: true, triggerIcon: Trash2 && h(Trash2, { 'aria-hidden': true, size: 18, strokeWidth: 1.8 }),
              triggerVariant: 'outline', confirmVariant: 'destructive', detail: key.name, pending: action.pending,
              error: action.error, onConfirm: () => remove('me/passkeys/remove', { id: key.id }, 'passkeyRemoved') }),
          ),
        )),
      ),
      data?.providers.length > 0 && h('section', { className: 'cordiss-identity__security-section', 'aria-labelledby': providerHeadingId },
        h(SecurityHeading, { id: providerHeadingId, icon: 'Link2', title: t('singleSignOn'), description: t('ssoDescription') }),
        h('ul', { className: 'cordiss-identity__security-list' }, ...data.providers.map(provider =>
          h('li', { key: provider.id }, h('div', { className: 'cordiss-identity__security-row' },
            h(SecurityEntry, { icon: 'Link2', name: providerLabel(provider, locale),
              description: t(connections.has(provider.id) ? 'linked' : 'unlinked') }),
            connections.has(provider.id) ? h(ConfirmAction, { label: t('unlink'), confirmLabel: t('confirmUnlink'),
              triggerIcon: Unlink2 && h(Unlink2, { 'aria-hidden': true, size: 18, strokeWidth: 1.8 }),
              cancelLabel: t('cancel'), triggerVariant: 'outline', confirmVariant: 'destructive',
              detail: providerLabel(provider, locale), pending: action.pending, error: action.error,
              onConfirm: () => remove('me/sso/unlink', { providerId: provider.id }, 'ssoUnlinked'),
            }) : h(ButtonWithIcon, { icon: 'Link2', variant: 'outline', disabled: action.pending, onClick: event => begin(event, provider.id),
              'aria-haspopup': 'dialog', 'aria-expanded': editor === provider.id }, t('link')),
          )),
        )),
      ),
      h(PasswordEditor, { onExpired }),
      dialog,
    )
  }

  function ProfileSharing({ onExpired, subjectId }) {
    const { t } = useTranslation()
    const [visibility, setVisibility] = useState()
    const [pendingVisibility, setPendingVisibility] = useState()
    const id = useId()
    const read = useAction(onExpired)
    const update = useAction(onExpired, { finishOnUnmount: true })

    function load() {
      return read.run(signal => personal.profileVisibility({ signal }), setVisibility)
    }

    useAutoReload(load, !update.pending)

    async function setPublished(published) {
      setPendingVisibility(published)
      await update.run(signal => personal.updateProfileVisibility(published, { signal }), setVisibility)
      setPendingVisibility(undefined)
    }

    return h('div', { className: 'cordiss-identity__profile-sharing', 'aria-busy': update.pending },
      visibility && h(Fragment, null,
        h('label', { className: 'cordiss-identity__profile-publish' },
          h('input', { type: 'checkbox', checked: pendingVisibility ?? visibility.published, disabled: update.pending,
            'aria-describedby': id,
            onChange: event => void setPublished(event.target.checked) }),
          t('publishProfile'),
        ),
        h('p', { className: 'cordiss-identity__hint', id }, t('publishProfileDescription')),
        h('a', { className: 'cordiss-identity__account-link', href: `/profile/${subjectId}`, target: '_blank', rel: 'noopener' }, t('viewPublicProfile')),
      ),
      (read.error || update.error) && h(Feedback, { error: true, text: read.error ?? update.error }),
      !visibility && read.error && h(ButtonWithIcon, { variant: 'outline', onClick: load }, t('retry')),
      !visibility && !read.error && h(Feedback, { text: t('loading') }),
    )
  }

  function Profile({ onExpired, principal }) {
    const { t } = useTranslation()
    const [editor, setEditor] = useState(null)
    const [saved, setSaved] = useState()
    const [displayName, setDisplayName] = useState('')
    const [avatar, setAvatar] = useState(null)
    const [cover, setCover] = useState(null)
    const [bio, setBio] = useState('')
    const [composingBio, setComposingBio] = useState(false)
    const [imageError, setImageError] = useState(false)
    const [readingImage, setReadingImage] = useState(false)
    const [changed, setChanged] = useState(false)
    const field = useId()
    const bioField = useId()
    const avatarInput = useRef()
    const coverInput = useRef()
    const alive = useRef(false)
    const read = useAction(onExpired)
    const action = useAction(onExpired, { finishOnUnmount: true })
    const busy = action.pending || readingImage

    function load() {
      return read.run(signal => personal.profile({ signal }), profile => {
        accept(profile)
        setDisplayName(profile.displayName ?? '')
        setAvatar(profile.avatar)
        setCover(profile.cover ?? null)
        setBio(profile.bio ?? '')
      })
    }

    function accept(profile) {
      const { username, displayName: name, avatar: image } = profile
      session.setProfile?.(principal.id, { username, displayName: name, avatar: image })
      if (!alive.current) return
      setSaved(profile)
      setImageError(false)
    }

    useEffect(() => {
      alive.current = true
      void load()
      return () => { alive.current = false }
    }, [])

    const normalizedName = displayName.trim() || null
    const normalizedBio = bio.normalize('NFC').trim() || null
    const nameChanged = Boolean(saved && normalizedName !== saved.displayName)
    const avatarChanged = Boolean(saved && avatar !== saved.avatar)
    const coverChanged = Boolean(saved && cover !== (saved.cover ?? null))
    const bioChanged = Boolean(saved && normalizedBio !== (saved.bio ?? null))
    const hasChanges = nameChanged || avatarChanged || coverChanged || bioChanged
    useAutoReload(load, !editor && !busy && !hasChanges, false)

    function save() {
      if (busy || !hasChanges || composingBio) return
      const patch = {
        ...(nameChanged && { displayName: normalizedName }),
        ...(avatarChanged && { avatar }),
        ...(coverChanged && { cover }),
        ...(bioChanged && { bio: normalizedBio }),
      }
      return action.run(signal => personal.updateProfile(patch, { signal }), profile => {
        accept(profile)
        if (alive.current) setChanged(true)
      })
    }

    useEffect(() => {
      if (busy || action.error || !hasChanges || composingBio) return
      const timeout = setTimeout(save, avatarChanged || coverChanged ? 0 : 450)
      return () => clearTimeout(timeout)
    }, [busy, action.error, composingBio, nameChanged, avatarChanged, coverChanged, bioChanged, normalizedName, normalizedBio, avatar, cover])

    async function changeEditor(next, open) {
      if (open) {
        setEditor(next)
        setChanged(false)
        return
      }
      if (busy) return
      if (action.error) {
        setDisplayName(saved.displayName ?? '')
        setAvatar(saved.avatar)
        setCover(saved.cover ?? null)
        setBio(saved.bio ?? '')
        action.clear()
      } else if (hasChanges) {
        if (!await save() || !alive.current) return
      }
      setImageError(false)
      setEditor(null)
    }

    async function selectImage(event, prepareImage, setImage) {
      const file = event.currentTarget.files[0]
      event.currentTarget.value = ''
      if (!file) return
      setImageError(false)
      action.clear()
      setReadingImage(true)
      try {
        const image = await prepareImage(file)
        if (alive.current) setImage(image)
      } catch {
        if (alive.current) setImageError(true)
      } finally {
        if (alive.current) setReadingImage(false)
      }
    }

    function changeBio(value, composing) {
      action.clear()
      setBio(composing ? value : Array.from(value.normalize('NFC')).slice(0, maxBioLength).join(''))
    }

    if (!saved) return read.error
      ? h(Fragment, null, h(Feedback, { text: read.error, error: true }), h(ButtonWithIcon, { onClick: load }, t('retry')))
      : h(Feedback, { text: t('loading') })
    const heading = saved.displayName || saved.username
    const Pencil = icons.Pencil

    function renderAvatar(decorative) {
      const label = decorative ? '' : t('avatar')
      return avatar
        ? h('img', { className: 'cordiss-identity__avatar', src: avatar, alt: label, draggable: false })
        : h('span', { className: 'cordiss-identity__avatar', ...(decorative ? { 'aria-hidden': true } : { role: 'img', 'aria-label': label }) },
          Array.from(heading)[0]?.toUpperCase())
    }

    function profileDialog(id, title, icon, trigger, fields) {
      return h(Dialog, { open: editor === id, onOpenChange: open => void changeEditor(id, open) },
        h(DialogTrigger, { asChild: true }, trigger),
        h(DialogPanel, { title, icon: panelIcon(icon), closeLabel: t('close'),
          closeDisabled: busy, closeOnBackdrop: true,
          onOpenAutoFocus: id === 'details' ? focusFirstField : undefined },
          h('div', { className: 'cordiss-identity__editor' },
            fields,
            imageError && h(Feedback, { error: true, text: t('invalidInput') }),
            action.error && h('div', { className: 'cordiss-ui-actions' },
              h(Feedback, { error: true, text: action.error }),
              h(ButtonWithIcon, { variant: 'outline', onClick: save }, t('retry')),
            ),
            !action.error && (busy || changed && !hasChanges) &&
              h('p', { className: 'cordiss-identity__hint cordiss-identity__save-status', role: 'status' },
                t(busy ? 'profileSaving' : 'profileSaved')),
          ),
        ),
      )
    }

    function imageEditor(preview, fileInput, prepareImage, setImage, currentImage, changeKey, removeKey) {
      return h('div', { className: 'cordiss-identity__image-editor' },
        preview,
        h('input', { ref: fileInput, type: 'file', accept: profileImageMimeTypes, hidden: true,
          onChange: event => void selectImage(event, prepareImage, setImage) }),
        h('div', { className: 'cordiss-ui-actions' },
          h(ButtonWithIcon, { icon: 'Upload', variant: 'outline', disabled: busy, onClick: () => fileInput.current?.click() }, t(changeKey)),
          currentImage && h(ButtonWithIcon, { icon: 'Trash2', variant: 'ghost', disabled: busy, onClick: () => {
            setImageError(false)
            action.clear()
            setImage(null)
          } }, t(removeKey)),
        ),
      )
    }

    const coverSource = cover ?? defaultCover
    const coverImage = props => h('img', { src: coverSource, alt: '', decoding: 'async', draggable: false, ...props })
    const profileDetails = profileDialog('details', t('basicInformation'), 'Pencil',
      h(ButtonWithIcon, { icon: 'Pencil', variant: 'ghost', size: 'icon-sm', className: 'cordiss-identity__profile-edit',
        title: t('editProfile'), 'aria-label': t('editProfile') }),
      h(Fragment, null,
        h('label', { className: 'cordiss-ui-field', htmlFor: field }, t('displayName'),
          h('input', { id: field, type: 'text', value: displayName, placeholder: saved.username,
            autoComplete: 'nickname', maxLength: 96,
            onChange: event => { action.clear(); setDisplayName(event.target.value) },
            onKeyDown: event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing && !action.error) void save() },
          }),
        ),
        h('div', { className: 'cordiss-ui-field' },
          h('label', { htmlFor: bioField }, t('bio')),
          h('textarea', { id: bioField, className: 'cordiss-identity__bio-input', rows: 3, value: bio,
            onChange: event => changeBio(event.currentTarget.value, event.nativeEvent.isComposing),
            onCompositionStart: () => setComposingBio(true),
            onCompositionEnd: event => { setComposingBio(false); changeBio(event.currentTarget.value, false) },
          }),
        ),
        h(ProfileSharing, { onExpired, subjectId: principal.id }),
      ),
    )

    return h('div', { className: 'cordiss-identity__profile' },
      profileDialog('cover', t('cover'), icons.FileImage ? 'FileImage' : 'Pencil',
        h(Button, { type: 'button', variant: 'ghost', className: 'cordiss-identity__cover-trigger', 'aria-label': t('editCover') },
          coverImage({ className: 'cordiss-identity__profile-cover' }),
          Pencil && h('span', { className: 'cordiss-identity__cover-edit-icon', 'aria-hidden': true }, h(Pencil, { size: 16 })),
        ),
        imageEditor(coverImage({ className: 'cordiss-identity__cover-preview' }), coverInput, readCover, setCover, cover, 'changeCover', 'resetCover'),
      ),
      h('div', { className: 'cordiss-identity__profile-row' },
        profileDialog('avatar', t('avatar'), 'UserRound',
          h(Button, { type: 'button', variant: 'ghost', className: 'cordiss-identity__avatar-trigger', 'aria-label': t('editAvatar') },
            renderAvatar(false),
            Pencil && h('span', { className: 'cordiss-identity__avatar-edit-icon', 'aria-hidden': true }, h(Pencil, { size: 14 })),
          ),
          imageEditor(renderAvatar(true), avatarInput, readAvatar, setAvatar, avatar, 'changeAvatar', 'removeAvatar'),
        ),
        h('div', { className: 'cordiss-identity__profile-content' },
          h('div', { className: 'cordiss-identity__profile-name' }, h('strong', { title: heading }, heading), profileDetails),
          heading !== saved.username && h('span', { className: 'cordiss-identity__hint', title: saved.username }, saved.username),
          h('p', { className: 'cordiss-identity__profile-bio' + (saved.bio ? '' : ' cordiss-identity__hint') }, saved.bio ?? t('noBio')),
        ),
      ),
    )
  }

  function Account({ principal, onSignedOut, refresh, isPersonal }) {
    const { t } = useTranslation()
    const navigation = useWorkspaceNavigation()
    const hasHostNavigation = Boolean(navigation)
    function locationHash() {
      if (typeof window === 'undefined') return ''
      const { hash, pathname, search } = window.location
      return hash || (isPersonal && pathname.startsWith(personalPageHash.slice(1)) ? '#' + pathname + search : '')
    }
    const [fallbackHash, setFallbackHash] = useState(locationHash)
    const openedFromList = useRef(false)
    const groupOpenedFromList = useRef(false)
    const inaccessibleHeading = useRef(null)
    const [routeHash, hashSearch] = (navigation?.hash ?? fallbackHash).split('?', 2)
    const search = navigation?.search ?? hashSearch ?? ''
    const credentialTab = isPersonal && new URLSearchParams(search).get('tab') === 'credentials'
    const legacyKeyDetail = isPersonal ? personalKeyDetailId(routeHash) : undefined
    const credentialDetail = isPersonal ? personalCredentialDetail(routeHash) ??
      (legacyKeyDetail ? { type: 'platform-api', id: legacyKeyDetail } : undefined) : undefined
    const groupDetail = isPersonal ? undefined : groupDetailId(navigation?.hash ?? fallbackHash)
    const [managementDetail, setManagementDetail] = useState(false)
    const [securityReturn, clearSecurityReturn] = useState(() => {
      const result = isPersonal && ['linked', 'link-failed', 'link-conflict'].includes(authOutcome) ? authOutcome : undefined
      if (result) authOutcome = undefined
      return result
    })
    const [section, setSection] = useState(securityReturn ? 'security' : undefined)
    useEffect(() => {
      if (hasHostNavigation) return
      function syncHash() { setFallbackHash(locationHash()) }
      window.addEventListener('popstate', syncHash)
      window.addEventListener('hashchange', syncHash)
      return () => {
        window.removeEventListener('popstate', syncHash)
        window.removeEventListener('hashchange', syncHash)
      }
    }, [isPersonal, hasHostNavigation])
    function navigate(hash) {
      if (navigation) navigation.navigate(hash)
      else window.location.hash = hash
    }
    function openCredentialDetail(event, type, id) {
      const hash = personalCredentialDetailHash(type, id)
      if (!hash || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey ||
          event.shiftKey || event.altKey || event.currentTarget.hasAttribute('download') ||
          (event.currentTarget.target && event.currentTarget.target !== '_self')) return
      event.preventDefault()
      openedFromList.current = true
      navigate(hash)
    }
    function backKeyDetail() {
      if (openedFromList.current && (!navigation || navigation.canGoBack)) {
        if (navigation) navigation.back()
        else window.history.back()
      } else navigate(personalCredentialListHash)
    }
    function selectSection(value) {
      clearSecurityReturn(undefined)
      if (!isPersonal || value !== 'credentials') setSection(value)
      if (!isPersonal || credentialTab === (value === 'credentials')) return
      if (!navigation) {
        navigate(value === 'credentials' ? personalCredentialListHash : personalPageHash)
        return
      }
      const parameters = new URLSearchParams(search)
      if (value === 'credentials') parameters.set('tab', 'credentials')
      else parameters.delete('tab')
      navigate(personalPageHash.slice(1) + (parameters.size ? '?' + parameters : ''))
    }
    function openGroupDetail(event, id) {
      const hash = groupDetailHash(id)
      if (!hash || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey ||
          event.shiftKey || event.altKey || event.currentTarget.hasAttribute('download') ||
          (event.currentTarget.target && event.currentTarget.target !== '_self')) return
      event.preventDefault()
      groupOpenedFromList.current = true
      navigate(hash)
    }
    function backGroupDetail() {
      if (groupOpenedFromList.current && (!navigation || navigation.canGoBack)) {
        if (navigation) navigation.back()
        else window.history.back()
      } else { setSection('groups'); navigate(identityManageHash) }
    }
    const has = ability => principal.permissions.includes(ability)
    const available = isPersonal
      ? ['security', 'sessions', 'credentials']
      : ['subjects', 'groups'].filter(key => has(capabilities[key]))
    const inaccessibleGroup = Boolean(groupDetail && !available.includes('groups'))
    useEffect(() => { if (inaccessibleGroup) inaccessibleHeading.current?.focus() }, [inaccessibleGroup])
    const active = credentialDetail || credentialTab ? 'credentials'
      : groupDetail && available.includes('groups') ? 'groups' : available.includes(section) ? section : available[0]
    const activeCredentialDetail = active === 'credentials' ? credentialDetail : undefined
    if (!active) return h(Feedback, { text: t('noManageAccess') })
    if (inaccessibleGroup) return h('section', { className: 'cordiss-identity__key-detail' },
      h('div', { className: 'cordiss-identity__detail-heading' },
        h(ButtonWithIcon, { icon: 'ArrowLeft', variant: 'ghost', onClick: backGroupDetail }, t('back')),
        h('h2', { ref: inaccessibleHeading, tabIndex: -1 }, t('groups'))),
      h(Feedback, { text: t('forbidden'), error: true }),
    )
    const panels = available.map(key => {
      const Page = key === 'security' ? Security : key === 'sessions' ? Sessions : key === 'credentials' ? CredentialsSection : ManagementSection
      return h(TabsContent, { key, value: key },
        active === key && h(Page, { section: key, principal, onExpired: onSignedOut, refreshPrincipal: refresh, securityReturn,
          detail: activeCredentialDetail, openDetail: openCredentialDetail, backDetail: backKeyDetail,
          groupDetail: active === 'groups' ? groupDetail : undefined, openGroupDetail, backGroupDetail,
          onDetailChange: setManagementDetail }))
    })
    return h(Fragment, null,
      isPersonal && !activeCredentialDetail && !managementDetail && h(Profile, { onExpired: onSignedOut, principal }),
      h(Tabs, { className: 'cordiss-identity__tabs', value: active, onValueChange: selectSection },
        !activeCredentialDetail && !groupDetail && !managementDetail && h('div', { className: `cordiss-identity__toolbar${isPersonal ? ' cordiss-identity__toolbar--personal' : ''}` },
          h(TabsList, { variant: 'line', 'aria-label': t(isPersonal ? 'personal' : labelKey) },
            ...available.map(key => {
              const Icon = icons[sections[key]?.icon ?? 'UserRound']
              return h(TabsTrigger, { key, value: key, icon: Icon }, t(sections[key]?.label ?? key))
            }),
          ),
        ),
        ...panels,
      ),
    )
  }

  function SessionPage({ isPersonal }) {
    const { t } = useTranslation()
    const [observableSession] = useState(() => {
      if (typeof session.subscribe !== 'function' || typeof session.getSnapshot !== 'function') return false
      try {
        const snapshot = session.getSnapshot()
        return typeof snapshot?.checked === 'boolean' && typeof snapshot.unavailable === 'boolean' && Object.hasOwn(snapshot, 'principal')
      } catch { return false }
    })
    function sessionSnapshot() {
      const snapshot = session.getSnapshot()
      if (!snapshot.checked) return undefined
      if (snapshot.principal) return { principal: snapshot.principal, ...(snapshot.unavailable && { errorKey: 'offline' }) }
      return snapshot.unavailable ? { errorKey: 'offline' } : { principal: null }
    }
    const [account, setAccount] = useState(() => observableSession ? sessionSnapshot() : undefined)
    const [expired, setExpired] = useState(false)
    const [reload, setReload] = useState(0)
    const sessionRequest = useRef()
    const signedOut = useRef(isExpired => {
      sessionRequest.current?.abort()
      setExpired(isExpired !== false)
      setAccount({ principal: null })
      setReload(count => count + 1)
    }).current
    const refresh = useRef(() => setReload(count => count + 1)).current
    useEffect(() => {
      if (!observableSession) return
      const sync = () => setAccount(sessionSnapshot())
      const unsubscribe = session.subscribe(sync)
      sync()
      return unsubscribe
    }, [])
    useEffect(() => {
      if (observableSession) return
      const notificationKey = 'cordiss.session.changed.v1'
      function changed() {
        sessionRequest.current?.abort()
        setAccount({ principal: null })
        refresh()
      }
      if (typeof BroadcastChannel === 'function') {
        const channel = new BroadcastChannel(notificationKey)
        channel.onmessage = event => { if (event.data?.changed === true) changed() }
        return () => channel.close()
      }
      function storage(event) { if (event.key === notificationKey && event.newValue !== null) changed() }
      window.addEventListener('storage', storage)
      return () => window.removeEventListener('storage', storage)
    }, [])
    useEffect(() => {
      const timer = setInterval(() => { if (!document.hidden && navigator.onLine !== false) refresh() }, 30_000)
      window.addEventListener('focus', refresh)
      window.addEventListener('online', refresh)
      return () => { clearInterval(timer); window.removeEventListener('focus', refresh); window.removeEventListener('online', refresh) }
    }, [refresh])
    useEffect(() => {
      const controller = new AbortController()
      sessionRequest.current = controller
      session.me({ signal: controller.signal }).then(payload => {
        if (!validSessionResponse(payload)) {
          const error = new IdentityResponseError(200, 'unavailable')
          error.responsePrincipal = payload?.principal
          throw error
        }
        if (!controller.signal.aborted && !observableSession) setAccount(payload)
      }).catch(error => {
        if (controller.signal.aborted || observableSession) return
        setAccount(previous => {
          if (error?.status === 401 || error?.status === 403) return { principal: null }
          if (explicitlyChangedSession({ principal: error?.responsePrincipal }, previous?.principal)) return { errorKey: 'offline' }
          if (transientSessionFailure(error) && previous?.principal?.credential?.kind === 'session') {
            return { ...previous, errorKey: 'offline' }
          }
          return { errorKey: 'offline' }
        })
      })
      return () => controller.abort()
    }, [reload])

    let content
    if (!account) content = h(Feedback, { text: t('loading') })
    else if (account.principal?.credential?.kind === 'session') content = h(Fragment, null,
      !observableSession && account.errorKey && h(Feedback, { text: t(account.errorKey), error: true }),
      h(Account, { key: account.principal.id, principal: account.principal, onSignedOut: signedOut, refresh, isPersonal }))
    else if (account.errorKey) content = h(Fragment, null, h(Feedback, { text: t(account.errorKey), error: true }),
      h(ButtonWithIcon, { variant: 'outline', onClick: refresh }, t('retry')))
    else content = h(Fragment, null,
      expired && h(Feedback, { text: t('expired'), error: true }),
      h(Login, { onSignedIn: payload => {
        sessionRequest.current?.abort()
        setExpired(false)
        if (!observableSession) setAccount(payload)
        refresh()
      } }),
    )
    return h('section', { className: 'cordiss-identity' + (isPersonal ? ' cordiss-identity--personal' : ''),
      'aria-label': t(isPersonal ? 'personal' : labelKey) }, content)
  }

  function IdentityPage() {
    return h(SessionPage, { isPersonal: false })
  }

  function PersonalPage() {
    if (![Dialog, DialogTrigger, DialogPanel, Popover, PopoverTrigger, PopoverContent].every(Boolean)) {
      throw new TypeError('The personal page requires host dialogs and popovers')
    }
    return h(SessionPage, { isPersonal: true })
  }

  function PublicProfilePage({ subjectId }) {
    const { t } = useTranslation()
    const [result, setResult] = useState()
    useEffect(() => {
      const controller = new AbortController()
      const options = { signal: controller.signal }
      Promise.all([personal.publicProfile(subjectId, options), session.me(options).catch(() => null)]).then(async ([profile, account]) => {
        const principal = account?.principal
        const own = principal?.credential?.kind === 'session' && principal.id === subjectId
          ? await personal.profile(options).catch(() => null) : null
        if (!options.signal.aborted) setResult({ subjectId, profile, own })
      }).catch(error => {
        if (!options.signal.aborted) setResult({ subjectId, error: errorMessageKey(error) })
      })
      return () => controller.abort()
    }, [subjectId])

    const view = result?.subjectId === subjectId && result
    const profile = view?.profile
    const own = view?.own
    const nameIsPrivate = Boolean(own && ((!own.displayName && own.username) ||
      (own.displayName && own.displayName !== profile?.displayName)))
    const Icon = icons.UserRound
    return h('main', { className: 'cordiss-identity cordiss-identity__public-profile' },
      !view && h(Feedback, { text: t('loading') }),
      view?.error && h(Feedback, { error: true, text: t(view.error) }),
      profile && h(Fragment, null,
        profile.avatar
          ? h('img', { className: 'cordiss-identity__avatar', src: profile.avatar, alt: t('avatar') })
          : h('span', { className: 'cordiss-identity__avatar', 'aria-hidden': true }, Icon && h(Icon, { size: 28 })),
        h('h1', null, own?.displayName ?? own?.username ?? profile.displayName ?? t('publicProfile'),
          nameIsPrivate && h('span', { className: 'cordiss-identity__private-label' }, t('onlyVisibleToYou'))),
        own?.bio && h('p', { className: 'cordiss-identity__private-bio' }, own.bio,
          h('span', { className: 'cordiss-identity__private-label' }, t('onlyVisibleToYou'))),
        !profile.published && h('p', { className: 'cordiss-identity__hint' }, t('privateProfilePreview')),
      ),
    )
  }

  return { IdentityPage, PersonalPage, PublicProfilePage, SignIn, CertificateAction, HttpWorkspaceWarning }
}

export function createIdentityPage(options) {
  return createIdentityViews(options).IdentityPage
}

export function createIdentityBrowserPlugin(options) {
  if (typeof options?.onOpen !== 'function') throw new TypeError('Identity browser plugin requires host navigation')
  const Component = createIdentityPage(options)
  const label = { key: labelKey, fallback: defaultCatalog[labelKey] }
  return {
    messages: identityMessages,
    name: 'identity-browser',
    inject: ['platformDashboard', 'platformActivity'],
    apply(ctx) {
      ctx.platformDashboard.register({ label, sidebar: false, component: Component })
      ctx.platformActivity.registerFooterEntry({ id: 'identity', label, icon: options.icons?.UserRound, onActivate: options.onOpen })
    },
  }
}

export default createIdentityBrowserPlugin
