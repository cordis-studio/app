import { createContext, useContext, useEffect, useRef } from 'react'
import { useLocation, useNavigate, useNavigationType } from 'react-router-dom'
import { isWorkspacePath, legacyRoutePath, workspaceHref, workspaceLegacyHash } from './workspace-routes.js'

export const WorkspaceNavigationContext = createContext(null)
export const useWorkspaceRouteNavigation = () => useContext(WorkspaceNavigationContext)

export function useWorkspaceNavigation() {
  const location = useLocation()
  const navigateRoute = useNavigate()
  const kind = useNavigationType()
  const index = Number.isInteger(window.history.state?.idx) ? window.history.state.idx : 0
  const trail = useRef({ start: index, end: index, key: location.key })
  if (trail.current.key !== location.key) {
    trail.current.key = location.key
    if (kind === 'PUSH') trail.current.end = index
    else trail.current.end = Math.max(trail.current.end, index)
  }

  function navigate(target, options) {
    const resolved = workspaceHref(target)
    if (typeof resolved !== 'string') return
    let url
    try { url = new URL(resolved, window.location.href) } catch { return }
    if (url.origin !== window.location.origin || !isWorkspacePath(url.pathname)) return
    const next = url.pathname + url.search + url.hash
    if (next === window.location.pathname + window.location.search + window.location.hash) return
    navigateRoute(next, options)
  }

  function follow(event) {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    const link = event.currentTarget
    if ((link.target && link.target !== '_self') || link.hasAttribute('download')) return
    let url
    try { url = new URL(workspaceHref(link.getAttribute('href')), window.location.href) } catch { return }
    if (url.origin !== window.location.origin || !isWorkspacePath(url.pathname)) return
    event.preventDefault()
    navigate(url.pathname + url.search + url.hash)
  }

  useEffect(() => {
    function followLegacyLink(event) {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
      const anchor = event.target?.closest?.('a[href]')
      if (!anchor || anchor.target && anchor.target !== '_self' || anchor.hasAttribute('download')) return
      const href = anchor.getAttribute('href')
      if (!legacyRoutePath(href)) return
      event.preventDefault()
      navigateRoute(workspaceHref(href))
    }
    function followLegacyHash() {
      const path = legacyRoutePath(window.location.hash)
      if (path) navigateRoute(path, { replace: true })
    }
    document.addEventListener('click', followLegacyLink)
    window.addEventListener('hashchange', followLegacyHash)
    return () => {
      document.removeEventListener('click', followLegacyLink)
      window.removeEventListener('hashchange', followLegacyHash)
    }
  }, [navigateRoute])

  return {
    pathname: location.pathname,
    search: location.search,
    hash: workspaceLegacyHash(location.pathname),
    canGoBack: index > trail.current.start,
    canGoForward: index < trail.current.end,
    back: () => { if (index > trail.current.start) navigateRoute(-1) },
    forward: () => { if (index < trail.current.end) navigateRoute(1) },
    follow,
    navigate,
    replace: target => navigate(target, { replace: true }),
  }
}
