// Clipboard API requires a secure context. On plain HTTP, attempt a synchronous
// user-gesture copy and report failure when the browser declines it.
export async function copyText(value) {
  if (typeof globalThis.navigator?.clipboard?.writeText === 'function') {
    await globalThis.navigator.clipboard.writeText(value)
    return
  }
  const doc = globalThis.document
  if (!doc?.body || typeof doc.execCommand !== 'function') throw new Error('clipboard_unavailable')
  const selection = doc.getSelection?.()
  const ranges = selection ? Array.from({ length: selection.rangeCount }, (_, index) => selection.getRangeAt(index).cloneRange()) : []
  const previous = doc.activeElement
  const previousInput = previous && typeof previous.selectionStart === 'number' && typeof previous.selectionEnd === 'number'
    ? [previous.selectionStart, previous.selectionEnd, previous.selectionDirection] : null
  const input = doc.createElement('textarea')
  input.value = value
  input.readOnly = true
  input.tabIndex = -1
  Object.assign(input.style, { position: 'fixed', inset: '0 auto auto 0', width: '1px', height: '1px',
    padding: '0', border: '0', opacity: '0', pointerEvents: 'none' })
  const container = previous?.closest?.('[role="dialog"]') ?? doc.body
  container.appendChild(input)
  let copied = false
  try {
    input.focus({ preventScroll: true })
    input.select()
    input.setSelectionRange(0, input.value.length)
    if (doc.activeElement !== input || input.selectionStart !== 0 || input.selectionEnd !== input.value.length) {
      throw new Error('clipboard_unavailable')
    }
    copied = doc.execCommand('copy') === true
  } finally {
    input.remove()
    try { if (selection) {
      selection.removeAllRanges()
      for (const range of ranges) selection.addRange(range)
    } } catch { /* The previous selection may have been removed. */ }
    try { if (previous?.isConnected && typeof previous.focus === 'function') {
      previous.focus({ preventScroll: true })
      if (previousInput && typeof previous.setSelectionRange === 'function') previous.setSelectionRange(...previousInput)
    } } catch { /* Focus restoration is best effort. */ }
  }
  if (!copied) throw new Error('clipboard_unavailable')
}
