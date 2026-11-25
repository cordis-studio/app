import { createElement as h, useLayoutEffect, useRef, useState } from 'react'
import { createVaultClient } from './client.js'
import { vaultCryptoIssue } from './crypto.js'
import { moveIntoVault, transferSupported } from './file-transfer.js'

export function registerVaultFileActions(browser, { ui, icon, useTranslation, permissions, requestForPrincipal }) {
  const { Button, Dialog, DialogPanel, Feedback } = ui

  function TransferPanel({ context, onClose, onComplete }) {
    const { t } = useTranslation()
    const active = useRef(null)
    const committing = useRef(false)
    const refreshSource = useRef(false)
    const [phase, setPhase] = useState('ready')
    const [error, setError] = useState(null)
    const [cryptoIssue, setCryptoIssue] = useState(vaultCryptoIssue)
    const currentCryptoIssue = cryptoIssue ?? vaultCryptoIssue()
    const supported = transferSupported(context)

    useLayoutEffect(() => {
      const revoke = () => active.current?.abort()
      const leavePage = () => {
        revoke()
        onClose()
      }
      globalThis.addEventListener('pagehide', leavePage)
      return () => {
        globalThis.removeEventListener('pagehide', leavePage)
      }
    }, [onClose])
    useLayoutEffect(() => () => active.current?.abort(), [])

    function close() {
      if (committing.current) return
      active.current?.abort()
      if (refreshSource.current) onComplete()
      else onClose()
    }

    async function submit(event) {
      event.preventDefault()
      if (!supported || active.current || phase !== 'ready') return
      const issue = vaultCryptoIssue()
      if (issue) {
        setCryptoIssue(issue)
        return
      }
      const passwordInput = event.currentTarget.elements.namedItem('password')
      let password = passwordInput.value
      if (!password) return
      passwordInput.value = ''
      const controller = new AbortController()
      const { signal } = controller
      active.current = controller
      setPhase('busy')
      setError(null)
      const request = (plugin, path, options) => requestForPrincipal(context.principalId, plugin, path, options)
      const client = createVaultClient({ request: (input, options) => request('private-vault', 'objects', {
        method: 'POST', input: { ...input, expectedPrincipalId: context.principalId }, signal: options?.signal,
      }) })
      const source = `user/${encodeURIComponent(context.principalId)}/entries`
      let layer
      try {
        const unlock = client.unlockOuter(password, { signal })
        password = ''
        layer = await unlock
        await moveIntoVault({
          context, layer, signal, largeFileDownloadAvailable: typeof globalThis.showSaveFilePicker === 'function',
          list: (parentId, signal) => request('storage', source, { parameters: { parentId: parentId ?? undefined }, signal }),
          async download(id, signal) {
            const response = await request('storage', `${source}/${encodeURIComponent(id)}/content`, { raw: true, signal })
            return response.body
          },
          createSnapshot: (id, signal) => request('storage', `${source}/${encodeURIComponent(id)}/transfer-snapshot`, {
            method: 'POST', input: { requiredPermissions: permissions }, signal,
          }),
          trashSnapshot: (id, snapshot, signal) => request('storage', `${source}/${encodeURIComponent(id)}/transfer-trash`, {
            method: 'POST', input: { snapshot }, signal,
          }),
          async checkAuthorization(signal) {
            const { principal } = await request('identity', 'me', { signal })
            if (principal?.kind !== 'user' || principal.id !== context.principalId ||
                principal.credential?.kind !== 'session' || !Array.isArray(principal.permissions) ||
                !permissions.every(permission => principal.permissions.includes(permission))) {
              throw Object.assign(new Error('File action authorization changed'), { code: 'forbidden' })
            }
            return JSON.stringify([...new Set(principal.permissions)].sort())
          },
          onCommit() {
            committing.current = true
            refreshSource.current = true
            setPhase('committing')
          },
        })
        if (!signal.aborted) setPhase('saved')
      } catch (failure) {
        if (!signal.aborted) {
          const code = failure?.code
          if (['insecure_context', 'crypto_unavailable'].includes(code) || failure?.name === 'NotSupportedError') {
            setCryptoIssue(failure?.name === 'NotSupportedError' ? 'crypto_unavailable' : code)
            setPhase('ready')
            return
          }
          setPhase(['unverified', 'changed', 'retained', 'unknown'].includes(code) ? 'terminal' : 'ready')
          setError(['limit', 'downloadLimit', 'changed', 'unverified', 'unsupported', 'retained', 'unknown', 'duplicate'].includes(code)
            ? `vault.transfer.${code}` : layer ? 'vault.transfer.failed' : 'vault.error.unlock')
        }
      } finally {
        layer?.lock()
        committing.current = false
        active.current = null
      }
    }

    return h(Dialog, { open: true, onOpenChange(open) { if (!open) close() } },
      h(DialogPanel, {
        title: t('vault.transfer.title'), icon: h(icon), closeLabel: t('vault.action.close'),
        closeDisabled: phase === 'committing',
        description: currentCryptoIssue ? t(currentCryptoIssue === 'insecure_context' ? 'vault.error.secureContext' : 'vault.error.cryptoUnavailable') :
          supported ? t(context.entry.kind === 'directory' ? 'vault.transfer.directory' : 'vault.transfer.file') :
            t('vault.transfer.unsupported'),
        'data-vault-private': '',
      },
      phase === 'saved' && h(Feedback, { kind: 'info' }, t('vault.transfer.saved')),
      error && h(Feedback, { kind: 'error' }, t(error)),
      supported && !currentCryptoIssue && (phase === 'ready' || phase === 'busy' || phase === 'committing') && h('form', {
        onSubmit: submit,
        className: 'cordiss-ui-stack',
        onInput(event) {
          const issue = vaultCryptoIssue()
          if (issue) {
            event.currentTarget.reset()
            setCryptoIssue(issue)
          }
        },
      },
        h('label', { className: 'cordiss-ui-field' }, t('vault.field.password'),
          h('input', { type: 'password', name: 'password', autoComplete: 'off', required: true, disabled: phase !== 'ready' })),
        h(Button, { type: 'submit', disabled: phase !== 'ready' }, t(phase !== 'ready' ? 'vault.transfer.busy' : 'vault.transfer.save'))),
      ))
  }

  return browser.panel({
    id: 'move-to-vault', container: 'host:file-actions', scope: 'files.actions',
    label: { key: 'vault.transfer.title', fallback: '移动到私密空间' }, menuGroup: 'move', icon, component: TransferPanel, permissions,
  })
}
