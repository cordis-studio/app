export const vaultIdleLockMinutes = Object.freeze([0, 5, 15, 30])
export const vaultIdleLockKey = 'cordiss.vault.idle-lock-minutes'
const activityEvents = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'input']
const activityIntervalMs = 250

export function readVaultIdleLock() {
  try {
    const minutes = Number(globalThis.localStorage.getItem(vaultIdleLockKey))
    if (vaultIdleLockMinutes.includes(minutes)) return minutes
  } catch {
    // Browser storage can be unavailable in private contexts.
  }
  return 0
}

export function saveVaultIdleLock(minutes) {
  if (vaultIdleLockMinutes.includes(minutes)) {
    try { globalThis.localStorage.setItem(vaultIdleLockKey, String(minutes)) } catch {}
  }
}

export function startVaultIdleLock(document, minutes, onIdle, {
  now = Date.now, schedule = setTimeout, cancel = clearTimeout,
} = {}) {
  if (!minutes || !vaultIdleLockMinutes.includes(minutes)) return () => {}

  const view = document.defaultView
  const duration = minutes * 60_000
  let lastActivity = now()
  let timer
  let running = true

  function stop() {
    if (!running) return
    running = false
    cancel(timer)
    for (const type of activityEvents) view.removeEventListener(type, noteActivity, true)
    document.removeEventListener('visibilitychange', check)
    view.removeEventListener('focus', check)
  }

  function check() {
    if (!running) return
    const remaining = duration - (now() - lastActivity)
    if (remaining <= 0) {
      stop()
      onIdle()
      return
    }
    cancel(timer)
    timer = schedule(check, Math.min(duration, remaining))
  }

  function noteActivity(event) {
    if (!running || document.hidden || !event.isTrusted) return
    const receivedAt = now()
    const elapsed = receivedAt - lastActivity
    if (elapsed >= duration) {
      check()
    } else if (event.type !== 'pointermove' || elapsed >= activityIntervalMs || elapsed < 0) {
      lastActivity = receivedAt
    }
  }

  for (const type of activityEvents) view.addEventListener(type, noteActivity, { capture: true, passive: true })
  document.addEventListener('visibilitychange', check)
  view.addEventListener('focus', check)
  check()
  return stop
}
