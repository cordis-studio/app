import { copyText } from '../../plugins/model-services/copy-text.js'
window.fixtureCopy = { result: null, calls: [], native: [], fallback: true }
document.execCommand = command => {
  if (command !== 'copy') return false
  window.fixtureCopy.calls.push({ value: document.activeElement?.value, tag: document.activeElement?.tagName })
  return window.fixtureCopy.fallback
}
document.querySelector('#copy').addEventListener('click', async () => {
  window.fixtureCopy.result = await copyText('synthetic-copy-secret')
})
