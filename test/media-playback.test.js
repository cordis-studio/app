import assert from 'node:assert/strict'
import test from 'node:test'
import {
  decodePlayback, playbackMatches, playbackSnapshot, resumeTime, savePlayback, subscribePlayback, updatePlayback,
} from '../plugins/media/playback-state.js'

const first = { id: '00000000-0000-0000-0000-000000000001', size: 32_768, updatedAt: '2026-11-19T12:00:00.000Z' }
const second = { ...first, id: '00000000-0000-0000-0000-000000000002' }

test('playback resumes only for the same version and useful position', () => {
  let positions = updatePlayback([], { ...first, name: 'a private file' }, 42.88, 120)
  assert.equal(resumeTime(positions, first, 120), 42.8)
  assert.equal(resumeTime(positions, { ...first, updatedAt: '2026-11-19T12:01:00.000Z' }, 120), null)
  assert.equal(resumeTime(positions, first, 40), null)
  assert.equal(resumeTime(positions, second, 120), null)
  assert.doesNotMatch(JSON.stringify(positions), /private file/)
  positions = updatePlayback(positions, second, 19, 80)
  assert.deepEqual(positions.map(item => item.id), [second.id, first.id])
  assert.equal(updatePlayback(positions, second, 19, 80), positions)
  assert.equal(updatePlayback(positions, second, NaN, 80), positions)
  assert.deepEqual(updatePlayback(positions, second, 0, 80).map(item => item.id), [first.id])
  assert.deepEqual(updatePlayback(positions, first, 120, 120).map(item => item.id), [second.id])
  assert.equal(playbackMatches(undefined, undefined), false)
})

test('decode validates a bounded list and ignores duplicates and unwanted persisted fields', () => {
  const [position] = updatePlayback([], first, 42, 120)
  const shape = JSON.stringify([null, { ...position, filename: 'private' }, position, { ...position, id: 'bad' }])
  assert.deepEqual(decodePlayback(shape), [position])
  assert.deepEqual(decodePlayback('invalid JSON'), [])
  assert.deepEqual(decodePlayback(' '.repeat(16_385)), [])
  assert.deepEqual(decodePlayback(JSON.stringify([{}, { ...position, seconds: 120 }])), [])
})

test('browser playback stores only this owner’s positions and tolerates blocked storage', t => {
  const browser = new EventTarget()
  const entries = new Map()
  browser.localStorage = {
    getItem: key => entries.get(key) ?? null,
    setItem: (key, value) => entries.set(key, value),
    removeItem: key => entries.delete(key),
  }
  const previous = globalThis.window
  globalThis.window = browser
  t.after(() => {
    if (previous === undefined) delete globalThis.window
    else globalThis.window = previous
  })
  let ownerChanges = 0
  let otherChanges = 0
  const unsubscribeOwner = subscribePlayback('owner', () => { ownerChanges++ })
  const unsubscribeOther = subscribePlayback('other', () => { otherChanges++ })
  savePlayback('owner', first, 19, 120)
  assert.equal(ownerChanges, 1)
  assert.equal(otherChanges, 0)
  assert.equal(resumeTime(decodePlayback(playbackSnapshot('owner')), first, 120), 19)
  assert.deepEqual(decodePlayback(playbackSnapshot('other')), [])
  unsubscribeOwner()
  unsubscribeOther()
  savePlayback('owner', first, 120, 120)
  assert.equal(entries.size, 0)
  assert.equal(ownerChanges, 1)
  Object.defineProperty(browser, 'localStorage', { get() { throw new Error('Storage blocked') } })
  assert.doesNotThrow(() => savePlayback('owner', first, 40, 120))
  assert.equal(playbackSnapshot('owner'), '')
})
