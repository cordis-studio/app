// New plugin destinations start in More unless the user pins them.
const defaultPinned = new Set([
  '#overview', '#/app/plugins/storage', '#/app/plugins/device', '#/app/plugins/tasks', '#/app/plugins/downloads',
  '#/app/plugins/shared-gallery',
])

export function navigationIsPinned(href, preferences = {}) {
  if (preferences.hiddenNavigation?.includes(href)) return false
  return preferences.pinnedNavigation?.includes(href) || defaultPinned.has(href)
}

export function navigationPinChange(preferences, href, pinned) {
  const hidden = new Set(preferences.hiddenNavigation ?? [])
  const explicit = new Set(preferences.pinnedNavigation ?? [])
  if (pinned) { hidden.delete(href); explicit.add(href) }
  else { hidden.add(href); explicit.delete(href) }
  return { hiddenNavigation: [...hidden], pinnedNavigation: [...explicit] }
}
