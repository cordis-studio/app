import React, { useCallback, useEffect, useRef, useState } from 'react'
import { ExternalLink, Fingerprint, ShieldCheck } from 'lucide-react'
import { VerifiedActionContext } from '@cordiss/plugin-sdk/host/react'
import { passkeyAvailable, performPasskey, providerLabel } from '@personal-platform/identity-plugin/auth-browser'
import { Button, Dialog, DialogPanel, StatusMessage } from './shared-ui.jsx'
import { useTranslation } from './i18n.js'
import { invokeAction, prepareActionVerification, requestPlugin } from './platform-client.js'
import './verified-actions.css'

const verify = (path, input, signal) => requestPlugin('identity', 'verification/' + path, { method: 'POST', input, signal })

function nextCheck(signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason)
    const stop = () => { clearTimeout(timer); reject(signal.reason) }
    const timer = setTimeout(() => { signal.removeEventListener('abort', stop); resolve() }, 450)
    signal.addEventListener('abort', stop, { once: true })
  })
}

async function confirmWithProvider(id, providerId, popup, signal) {
  const { url } = await verify('sso/start', { id, providerId }, signal)
  popup.location.replace(url)
  while (!signal.aborted) {
    const { verified, providerFailed } = await verify('status', { id }, signal)
    if (verified) return
    if (providerFailed) throw new DOMException('The provider declined verification', 'NotAllowedError')
    await nextCheck(signal)
  }
  signal.throwIfAborted()
}

export default function VerifiedActions({ children }) {
  const { t, locale } = useTranslation()
  const active = useRef(null)
  const restoreFocus = useRef(null)
  const [flow, setFlow] = useState(null)

  const finish = useCallback((current, result) => {
    if (active.current !== current) return
    active.current = null
    current.abort.abort()
    current.popup?.close()
    if (current.ticket && !current.executed) void verify('cancel', { id: current.ticket.id }).catch(() => {})
    restoreFocus.current = current.element
    current.done(result)
    setFlow(null)
  }, [])

  useEffect(() => () => { if (active.current) finish(active.current) }, [finish])

  const request = useCallback((action, input = {}, available = () => true) => {
    if (active.current) return Promise.resolve(undefined)
    return new Promise(resolve => {
      const current = { abort: new AbortController(), done: resolve, element: document.activeElement, available }
      active.current = current
      setFlow({ current, phase: 'loading' })
      const { signal } = current.abort
      void (async () => {
        const immutable = structuredClone(input)
        const ticket = await prepareActionVerification(action, immutable, { signal })
        if (signal.aborted) {
          void verify('cancel', { id: ticket.id }).catch(() => {})
          return
        }
        current.ticket = ticket
        const methods = await verify('options', { id: ticket.id }, signal)
        if (!signal.aborted) setFlow({ current, ticket, input: immutable, methods, phase: 'ready' })
      })().catch(() => { if (!signal.aborted) setFlow({ current, phase: 'failed', error: 'failure' }) })
    })
  }, [])

  async function approve(method) {
    const { current, ticket, input } = flow
    if (current.working || method === 'passkey' && !passkeyAvailable()) return
    const { signal } = current.abort
    try {
      if (!current.available()) return finish(current)
      current.working = true
      let popup
      if (method !== 'passkey') {
        popup = window.open('', '_blank', 'popup,width=570,height=720')
        if (!popup) { setFlow({ ...flow, error: 'popupBlocked' }); return }
        popup.opener = null
        current.popup = popup
      }
      setFlow({ ...flow, phase: 'confirming', error: undefined })
      if (popup) await confirmWithProvider(ticket.id, method.providerId, popup, signal)
      else {
        const { ceremonyId, options } = await verify('passkey/options', { id: ticket.id }, signal)
        const response = await performPasskey('authenticate', options, signal)
        await verify('passkey/finish', { id: ticket.id, ceremonyId, response }, signal)
      }
      signal.throwIfAborted()
      if (!current.available()) return finish(current)
      current.executed = true
      setFlow({ ...flow, phase: 'committing', error: undefined })
      const result = await invokeAction(ticket.action, input, { signal, verification: ticket.id })
      finish(current, result)
    } catch (error) {
      if (signal.aborted) return
      const expired = error?.code === 'verification_expired'
      const cancelled = error?.name === 'NotAllowedError' || error?.cause?.name === 'NotAllowedError'
      setFlow({ ...flow, phase: expired || current.executed ? 'failed' : 'ready',
        error: expired ? 'expired' : cancelled ? 'cancelled' : 'failure' })
    } finally {
      current.popup?.close()
      current.popup = undefined
      current.working = false
    }
  }

  const canPasskey = flow?.methods?.passkey && passkeyAvailable()
  const providers = flow?.methods?.providers ?? []
  const ready = flow?.phase === 'ready'
  const committing = flow?.phase === 'committing'
  return (
    <VerifiedActionContext.Provider value={request}>
      {children}
      <Dialog open={!!flow} onOpenChange={open => { if (!open && !committing && flow) finish(flow.current) }}>
        <DialogPanel
          title={t('verification.title')}
          icon={<ShieldCheck aria-hidden="true" />}
          description={flow?.ticket ? `${flow.ticket.title} · ${flow.ticket.action}` : t('verification.description')}
          closeLabel={t('management.close')}
          closeOnBackdrop={false}
          closeDisabled={committing}
          onCloseAutoFocus={event => {
            event.preventDefault()
            if (restoreFocus.current?.isConnected) restoreFocus.current.focus()
            restoreFocus.current = null
          }}
          footer={<Button type="button" variant="outline" disabled={committing}
            onClick={() => finish(flow.current)}>{t('management.cancel')}</Button>}
        >
          <div className="verified-action-content">
            {flow?.error && <StatusMessage kind="error">{t(`verification.${flow.error}`)}</StatusMessage>}
            {(committing || flow?.phase === 'loading' || flow?.phase === 'confirming') && (
              <StatusMessage kind="info">{t(flow.phase === 'confirming' ? 'verification.waiting' : 'verification.working')}</StatusMessage>
            )}
            {ready && <div className="verified-action-methods">
              {canPasskey && <Button type="button" onClick={() => approve('passkey')}>
                <Fingerprint aria-hidden="true" />{t('verification.passkey')}
              </Button>}
              {providers.map(provider => <Button key={provider.providerId} type="button" variant="outline" onClick={() => approve(provider)}>
                <ExternalLink aria-hidden="true" />{t('verification.provider', { name: providerLabel(provider, locale) })}
              </Button>)}
              {!canPasskey && providers.length === 0 && <p className="verified-action-description">{t('verification.setup')}</p>}
            </div>}
          </div>
        </DialogPanel>
      </Dialog>
    </VerifiedActionContext.Provider>
  )
}
