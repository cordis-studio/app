const standaloneQuery = '(display-mode: standalone)'

export function isStandalone() {
  return window.matchMedia(standaloneQuery).matches || navigator.standalone === true
}

export function subscribeStandalone(listener) {
  const query = window.matchMedia(standaloneQuery)
  query.addEventListener('change', listener)
  return () => query.removeEventListener('change', listener)
}

export function watchInstallation() {
  const subscribers = new Set()
  let deferredPrompt

  function update(prompt) {
    deferredPrompt = prompt
    for (const subscriber of subscribers) subscriber()
  }

  function savePrompt(event) {
    event.preventDefault()
    update(event)
  }

  function clearPrompt() {
    update(undefined)
  }

  window.addEventListener('beforeinstallprompt', savePrompt)
  window.addEventListener('appinstalled', clearPrompt)

  return {
    getSnapshot: () => Boolean(deferredPrompt),
    subscribe(subscriber) {
      subscribers.add(subscriber)
      return () => subscribers.delete(subscriber)
    },
    async install() {
      const event = deferredPrompt
      if (!event) return
      clearPrompt()
      try {
        await event.prompt()
      } catch (error) {
        console.warn('CordisS installation prompt failed', error)
      }
    },
    dispose() {
      window.removeEventListener('beforeinstallprompt', savePrompt)
      window.removeEventListener('appinstalled', clearPrompt)
    },
  }
}
