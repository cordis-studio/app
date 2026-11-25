import assert from 'node:assert/strict'
import test from 'node:test'
import { startVaultIdleLock } from '../idle-lock.js'

const minute = 60_000

function clock() {
  let time = 0
  let handle = 0
  const timers = new Map()
  const controls = {
    now: () => time,
    schedule(callback, delay) {
      const id = ++handle
      timers.set(id, { at: time + delay, callback })
      return id
    },
    cancel: id => timers.delete(id),
  }
  function advance(delta) {
    const until = time + delta
    for (;;) {
      const next = [...timers].sort((left, right) => left[1].at - right[1].at)[0]
      if (!next || next[1].at > until) break
      time = next[1].at
      timers.delete(next[0])
      next[1].callback()
    }
    time = until
  }
  return { controls, advance, postpone: delta => { time += delta }, timers }
}

function events() {
  const listeners = new Map()
  return {
    addEventListener(type, callback) { listeners.set(type, callback) },
    removeEventListener(type, callback) {
      if (listeners.get(type) === callback) listeners.delete(type)
    },
    emit(type, extra) { listeners.get(type)?.({ type, isTrusted: true, ...extra }) },
    listeners,
  }
}

test('trusted activity extends the inactivity deadline without scheduling extra timers', () => {
  const { controls, advance, timers } = clock()
  const view = events()
  const document = Object.assign(events(), { defaultView: view, hidden: false })
  let locks = 0
  const stop = startVaultIdleLock(document, 5, () => { locks++ }, controls)
  advance(3 * minute)
  view.emit('pointermove')
  for (let event = 0; event < 20; event++) view.emit('pointermove')
  assert.equal(timers.size, 1)
  advance(2 * minute)
  assert.equal(locks, 0)
  advance(3 * minute)
  assert.equal(locks, 1)
  assert.equal(view.listeners.size + document.listeners.size + timers.size, 0)
  stop()
  advance(minute)
  assert.equal(locks, 1)
})

test('disabled auto-lock keeps no listeners and waking after a delayed deadline locks immediately', () => {
  const { controls, advance, postpone, timers } = clock()
  const view = events()
  const document = Object.assign(events(), { defaultView: view, hidden: false })
  let locks = 0
  startVaultIdleLock(document, 0, () => { locks++ }, controls)()
  assert.equal(view.listeners.size + document.listeners.size + timers.size, 0)
  const stop = startVaultIdleLock(document, 15, () => { locks++ }, controls)
  advance(10 * minute)
  view.emit('keydown', { isTrusted: false })
  document.hidden = true
  view.emit('keydown')
  postpone(5 * minute + 1)
  document.hidden = false
  document.emit('visibilitychange')
  assert.equal(locks, 1)
  assert.equal(timers.size, 0)
  stop()
})
