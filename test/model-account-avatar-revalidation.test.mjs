import assert from 'node:assert/strict'
import test from 'node:test'
import { fixture, card, until, openAccounts, triggerFocus, ids, avatar, releaseProfiles } from './model-account-avatar-fixture.mjs'

test('overlapping visibility, focus and online events do not duplicate an in-flight profile request', { timeout: 45000 }, async t => {
  const { page, origin, state } = await fixture(t)
  state.heldProfile = ids.photo
  try {
    await openAccounts(page, origin)
    await until(() => state.profileRequests.includes(ids.photo) && state.pendingProfileReleases?.length, 'initial in-flight profile')
    const before = state.profileRequests.filter(id => id === ids.photo).length
    await page.evaluate(() => {
      document.dispatchEvent(new Event('visibilitychange'))
      window.dispatchEvent(new Event('focus'))
      window.dispatchEvent(new Event('online'))
    })
    await new Promise(resolve => setTimeout(resolve, 300))
    const after = state.profileRequests.filter(id => id === ids.photo).length
    assert.equal(after, before, `expected one in-flight request, got ${after} requests`)
    const aborted = await page.evaluate(id => window.__profileAborts.filter(url => url.includes(id)), ids.photo)
    assert.equal(aborted.length, 0, 'visible/online events must not abort a still-valid in-flight request')
  } finally { releaseProfiles(state) }
  assert.deepEqual(state.externalRequests, [])
  assert.deepEqual(state.errors, [])
})

for (const denied of [403, 404]) {
  test(`30-second revalidation retains the existing avatar while pending and clears it on ${denied}`, { timeout: 45000 }, async t => {
    const { page, origin, state } = await fixture(t)
    await page.clock.install()
    try {
      await openAccounts(page, origin)
      const photo = card(page, 'photo-user'), image = photo.locator('.gateway-account-avatar img')
      await image.waitFor()
      assert.equal(await image.getAttribute('src'), avatar)
      const before = state.profileRequests.filter(id => id === ids.photo).length
      state.heldProfile = ids.photo
      state.profileResponses[ids.photo] = { status: denied }
      await page.clock.fastForward(30_000)
      await until(() => state.profileRequests.filter(id => id === ids.photo).length > before && state.pendingProfileReleases?.length, '30-second profile revalidation')
      assert.equal(await image.count(), 1, 'the prior avatar must remain while revalidation is pending')
      assert.equal(await image.getAttribute('src'), avatar)
      releaseProfiles(state)
      await image.waitFor({ state: 'detached' })
      assert.equal(await image.count(), 0, 'an authorization denial must clear the old avatar')
    } finally { releaseProfiles(state) }
    assert.deepEqual(state.externalRequests, [])
    assert.deepEqual(state.errors, [])
  })
}

test('hiding the page clears the avatar, aborts in-flight work and does not fetch until visible', { timeout: 45000 }, async t => {
  const { page, origin, state } = await fixture(t)
  try {
    await openAccounts(page, origin)
    const photo = card(page, 'photo-user'), image = photo.locator('.gateway-account-avatar img')
    await image.waitFor()
    const before = state.profileRequests.filter(id => id === ids.photo).length
    state.heldProfile = ids.photo
    await triggerFocus(page)
    await until(() => state.profileRequests.filter(id => id === ids.photo).length > before && state.pendingProfileReleases?.length, 'held revalidation')
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, value: true })
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await image.waitFor({ state: 'detached' })
    await page.waitForFunction(id => window.__profileAborts.some(url => url.includes(id)), ids.photo)
    const hiddenCount = state.profileRequests.filter(id => id === ids.photo).length
    await page.evaluate(() => { window.dispatchEvent(new Event('focus')); window.dispatchEvent(new Event('online')) })
    await new Promise(resolve => setTimeout(resolve, 200))
    assert.equal(state.profileRequests.filter(id => id === ids.photo).length, hiddenCount)
    releaseProfiles(state)
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, value: false })
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await image.waitFor()
    assert.equal(await image.getAttribute('src'), avatar)
  } finally { releaseProfiles(state) }
  assert.deepEqual(state.externalRequests, [])
  assert.deepEqual(state.errors, [])
})
