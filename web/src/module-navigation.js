// Only an explicitly registered, currently accessible child may become a
// module's default. Other module roots keep their own content and heading.
export function defaultChildFor(path, menus) {
  if (!path || !menus.some(menu => menu.href === path && !menu.parentHref)) return undefined
  return menus.find(menu => menu.parentHref === path && menu.isDefault)?.href
}

export function groupModuleEntries(entries) {
  const sections = []
  const byLabel = new Map()
  for (const entry of entries) {
    if (!entry.group) { sections.push({ entries: [entry] }); continue }
    let group = byLabel.get(entry.group)
    if (!group) {
      group = { label: entry.group, entries: [] }
      byLabel.set(entry.group, group)
      sections.push(group)
    }
    group.entries.push(entry)
  }
  return sections
}
