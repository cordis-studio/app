// Async Clipboard is unavailable on ordinary LAN HTTP. Use the browser's
// user-activated copy command only when the async API itself is unavailable.
export async function copyText(value) {
  if (typeof value !== 'string') return false
  let clipboard
  try { clipboard = globalThis.navigator?.clipboard } catch { return false }
  if (typeof clipboard?.writeText === 'function') {
    try { await clipboard.writeText(value); return true } catch { return false }
  }
  const doc = globalThis.document
  if (!doc?.body || typeof doc.execCommand !== 'function') return false
  const active = doc.activeElement, ranges = []
  let selection, inputSelection, input
  try { selection = doc.getSelection?.() } catch { /* selection may be unavailable */ }
  try { if (selection) for (let i = 0; i < selection.rangeCount; i++) ranges.push(selection.getRangeAt(i).cloneRange()) } catch { /* selection may be unavailable */ }
  try {
    if (active && typeof active.selectionStart === 'number' && typeof active.selectionEnd === 'number') {
      inputSelection = [active.selectionStart, active.selectionEnd, active.selectionDirection]
    }
  } catch { /* non-text controls do not expose a selection */ }
  try {
    input = doc.createElement('textarea')
    input.value = value; input.readOnly = true; input.tabIndex = -1; input.setAttribute('aria-hidden', 'true')
    Object.assign(input.style, { position: 'fixed', left: '0', top: '0', width: '1px', height: '1px', opacity: '0', pointerEvents: 'none' })
    // Keep the temporary control inside a modal's focus trap when one is open.
    const parent = active?.closest?.('[role="dialog"], [role="alertdialog"]') ?? doc.body
    parent.appendChild(input)
    input.focus({ preventScroll: true }); input.select()
    if (doc.activeElement !== input || input.selectionStart !== 0 || input.selectionEnd !== value.length) return false
    return doc.execCommand('copy') === true
  } catch { return false }
  finally {
    if (input) { input.value = ''; input.remove() }
    try {
      if (selection && ranges.length) { selection.removeAllRanges(); for (const range of ranges) selection.addRange(range) }
    } catch { /* the prior selection may no longer exist */ }
    try { active?.focus?.({ preventScroll: true }) } catch { /* do not interrupt cleanup */ }
    try { if (inputSelection) active.setSelectionRange(...inputSelection) } catch { /* the previous control may be gone */ }
  }
}
