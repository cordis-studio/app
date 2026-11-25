import React, { useEffect, useRef, useState } from 'react'
import { Button } from './ui/button.jsx'
import { Dialog, DialogPanel } from './ui/dialog.jsx'
import { useWorkspaceRouteNavigation } from '../use-workspace-navigation.js'
import { isWorkspacePath } from '../workspace-routes.js'
import { useTranslation } from '../i18n.js'

// Register before BrowserRouter mounts: a later popstate listener can be
// removed by the router's synchronous render before it ever sees Back.
const historyGuards = new Set()
function guardHistory(event) {
  for (const guard of [...historyGuards].reverse()) if (guard(event) === true) break
}
if (typeof window !== 'undefined') {
  window.addEventListener('popstate', guardHistory, true)
  if (import.meta.hot) import.meta.hot.dispose(() => window.removeEventListener('popstate', guardHistory, true))
}

export function usePageFormGuard({ dirty, pending, onSave }) {
  const navigation = useWorkspaceRouteNavigation()
  const { t } = useTranslation()
  const [intent, setIntent] = useState(null)
  const current = useRef({ href: window.location.href, state: window.history.state })
  const latest = useRef(null)
  const bypass = useRef(false)
  const restoring = useRef(null)
  latest.current = { dirty, pending, onSave, navigation }
  if (!dirty && !intent) current.current = { href: window.location.href, state: window.history.state }

  function attempt(action) {
    if (pending) return
    if (dirty) setIntent(() => action)
    else action()
  }

  useEffect(() => {
    function beforeUnload(event) {
      if (!bypass.current && (latest.current.dirty || latest.current.pending)) { event.preventDefault(); event.returnValue = '' }
    }
    function click(event) {
      if (bypass.current || !(latest.current.dirty || latest.current.pending) || event.defaultPrevented || event.button !== 0 ||
          event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
      const anchor = event.target?.closest?.('a[href]')
      if (!anchor || anchor.target && anchor.target !== '_self' || anchor.hasAttribute('download') || anchor.href === window.location.href) return
      event.preventDefault(); event.stopPropagation()
      if (latest.current.pending) return
      const destination = new URL(anchor.href)
      setIntent(() => () => {
        if (destination.origin === window.location.origin && isWorkspacePath(destination.pathname) && latest.current.navigation)
          latest.current.navigation.navigate(destination.pathname + destination.search + destination.hash)
        else window.location.assign(destination.href)
      })
    }
    function pop(event) {
      if (restoring.current) {
        const delta = restoring.current.delta
        restoring.current = null
        bypass.current = false
        setIntent(() => () => window.history.go(delta))
        return
      }
      if (bypass.current) { bypass.current = false; return }
      if (!(latest.current.dirty || latest.current.pending) || window.location.href === current.current.href) return
      event.stopImmediatePropagation()
      const target = { href: window.location.href, state: event.state }
      const from = current.current.state?.idx, to = target.state?.idx
      if (Number.isInteger(from) && Number.isInteger(to) && from !== to) {
        restoring.current = { delta: to - from }
        bypass.current = true
        window.history.go(from - to)
      } else {
        window.history.pushState(current.current.state, '', current.current.href)
        if (!latest.current.pending) setIntent(() => () => {
          window.history.replaceState(target.state, '', target.href)
          window.dispatchEvent(new PopStateEvent('popstate', { state: target.state }))
        })
      }
      return true
    }
    document.addEventListener('click', click, true)
    historyGuards.add(pop)
    window.addEventListener('beforeunload', beforeUnload)
    return () => {
      document.removeEventListener('click', click, true)
      historyGuards.delete(pop)
      window.removeEventListener('beforeunload', beforeUnload)
    }
  }, [])

  async function leave(save) {
    if (!intent || latest.current.pending) return
    if (save && !await latest.current.onSave?.()) return
    const action = intent
    setIntent(null)
    bypass.current = true
    action()
    setTimeout(() => { bypass.current = false }, 1000)
  }

  function keepEditing() {
    latest.current.navigation?.cancelPendingHistory?.()
    setIntent(null)
  }

  const dialog = <Dialog open={Boolean(intent)} onOpenChange={open => { if (!open && !pending) keepEditing() }}>
    <DialogPanel title={t('form.leaveTitle')} description={t('form.leaveDetail')} closeLabel={t('management.close')}
      closeDisabled={pending} footer={<>
        <Button type="button" variant="outline" disabled={pending} onClick={keepEditing}>{t('form.keepEditing')}</Button>
        <Button type="button" variant="outline" disabled={pending} onClick={() => void leave(false)}>{t('form.discard')}</Button>
        <Button type="button" disabled={pending} onClick={() => void leave(true)}>{t('form.saveAndLeave')}</Button>
      </>} />
  </Dialog>
  return { attempt, dialog }
}
