import assert from 'node:assert/strict'
import test from 'node:test'
import { fixture, card, until, openAccounts, triggerFocus, ids, avatar, releaseProfiles } from './model-account-avatar-fixture.mjs'

test('a stalled background revalidation times out and clears the previously authorized avatar', { timeout: 45000 }, async t => {
  const { page, origin, state } = await fixture(t)
  try {
    await openAccounts(page, origin)
    const image = card(page, 'photo-user').locator('.gateway-account-avatar img')
    await image.waitFor()
    await page.waitForTimeout(50)
    const before = state.profileRequests.filter(id => id === ids.photo).length
    state.heldProfile = ids.photo
    await triggerFocus(page)
    await until(() => state.profileRequests.filter(id => id === ids.photo).length > before && state.pendingProfileReleases?.length, 'held revalidation')
    assert.equal(await image.getAttribute('src'), avatar, 'old image remains during authorized revalidation')
    await page.waitForFunction(id => window.__profileAborts.some(url => url.includes(id)), ids.photo, { timeout: 8000 })
    await image.waitFor({ state: 'detached', timeout: 4000 })
    releaseProfiles(state)
    await page.waitForTimeout(250)
    assert.equal(await image.count(), 0, 'a late response after timeout must not restore the avatar')
  } finally { releaseProfiles(state) }
  assert.deepEqual(state.errors, []); assert.deepEqual(state.externalRequests, [])
})

test('blur cancels a pending revalidation and a late response cannot restore the avatar', { timeout: 45000 }, async t => {
  const { page, origin, state } = await fixture(t)
  try {
    await openAccounts(page, origin)
    const image = card(page, 'photo-user').locator('.gateway-account-avatar img')
    await image.waitFor()
    await page.waitForTimeout(50)
    const before = state.profileRequests.filter(id => id === ids.photo).length
    state.heldProfile = ids.photo
    await triggerFocus(page)
    await until(() => state.profileRequests.filter(id => id === ids.photo).length > before && state.pendingProfileReleases?.length, 'held revalidation')
    assert.equal(await image.getAttribute('src'), avatar)
    await page.evaluate(() => window.dispatchEvent(new Event('blur')))
    await image.waitFor({ state: 'detached' })
    await page.waitForFunction(id => window.__profileAborts.some(url => url.includes(id)), ids.photo)
    releaseProfiles(state)
    await page.waitForTimeout(250)
    assert.equal(await image.count(), 0)
  } finally { releaseProfiles(state) }
  assert.deepEqual(state.errors, []); assert.deepEqual(state.externalRequests, [])
})

test('a successful 30-second revalidation keeps the same avatar visible throughout', { timeout: 45000 }, async t => {
  const { page, origin, state } = await fixture(t)
  await page.clock.install()
  try {
    await openAccounts(page, origin)
    const image = card(page, 'photo-user').locator('.gateway-account-avatar img')
    await image.waitFor()
    await image.evaluate(node => { window.__retainedAvatar = node })
    const before = state.profileRequests.filter(id => id === ids.photo).length
    state.heldProfile = ids.photo
    await page.clock.fastForward(30_000)
    await until(() => state.profileRequests.filter(id => id === ids.photo).length > before && state.pendingProfileReleases?.length, 'held successful revalidation')
    assert.equal(await image.count(), 1)
    assert.equal(await image.evaluate(node => node === window.__retainedAvatar), true)
    const response = page.waitForResponse(value => value.url().endsWith('/profiles/' + ids.photo) && value.status() === 200)
    releaseProfiles(state)
    await response
    assert.equal(await image.getAttribute('src'), avatar)
    assert.equal(await image.evaluate(node => node === window.__retainedAvatar), true)
  } finally { releaseProfiles(state) }
  assert.deepEqual(state.errors, []); assert.deepEqual(state.externalRequests, [])
})
