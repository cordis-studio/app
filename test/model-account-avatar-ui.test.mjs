import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fixture, card, until, openAccounts, triggerFocus, ids, avatar } from './model-account-avatar-fixture.mjs'

for (const config of [
  { name: 'desktop Chinese', locale: 'zh-CN', mobile: false, active: '已启用', inactive: '已停用' },
  { name: 'mobile English', locale: 'en', mobile: true, active: 'Enabled', inactive: 'Disabled' },
]) {
  test(`user quota avatars, fallbacks and status dots on ${config.name}`, { timeout: 45000 }, async t => {
    const { page, origin, state } = await fixture(t, config)
    await openAccounts(page, origin)
    const photo = card(page, 'photo-user'), blank = card(page, 'blank-user'), blocked = card(page, 'blocked-user'),
      hostile = card(page, 'hostile-user'), service = card(page, 'service-bot'),
      malformed = card(page, 'malformed-user'), svg = card(page, 'svg-user'), unknown = card(page, ids.unknown)
    for (const item of [photo, blank, blocked, hostile, service, malformed, svg, unknown]) {
      await item.scrollIntoViewIfNeeded()
      await item.locator('.gateway-account-avatar').waitFor()
    }
    await photo.scrollIntoViewIfNeeded()
    await photo.locator('.gateway-account-avatar img').waitFor()
    if (process.env.CORDISS_AVATAR_EXPECT_SHARED === '1') assert.equal(await photo.locator('.gateway-account-avatar.cordiss-ui-avatar').count(), 1)
    if (process.env.CORDISS_AVATAR_EXPECT_FALLBACK === '1') assert.equal(await photo.locator('.gateway-account-avatar.gateway-avatar-fallback').count(), 1)
    assert.equal(await photo.locator('.gateway-account-avatar img').getAttribute('src'), avatar)
    assert.equal(await photo.locator('.gateway-account-avatar img').getAttribute('alt'), '')
    if (process.env.CORDISS_AVATAR_CAPTURE === '1') {
      const target = process.env.CORDISS_AVATAR_SCREENSHOT_DIR ?? join(tmpdir(), 'cordiss-avatar-screenshots')
      await mkdir(target, { recursive: true })
      await page.screenshot({ path: join(target, config.mobile ? 'mobile.png' : 'desktop.png') })
    }
    for (const item of [blank, blocked, hostile, service, malformed, svg, unknown]) assert.equal(await item.locator('.gateway-account-avatar img').count(), 0)
    assert.equal(await photo.locator('.gateway-account-avatar').getAttribute('data-kind'), 'user')
    assert.equal(await service.locator('.gateway-account-avatar').getAttribute('data-kind'), 'service')
    assert(['unknown', 'user'].includes(await unknown.locator('.gateway-account-avatar').getAttribute('data-kind')))
    assert.equal(await photo.locator('.gateway-account-avatar').getAttribute('data-enabled'), 'true')
    assert.equal(await blank.locator('.gateway-account-avatar').getAttribute('data-enabled'), 'false')
    assert((await photo.locator('a.gateway-upstream-link').getAttribute('aria-label')).includes(config.active))
    assert((await blank.locator('a.gateway-upstream-link').getAttribute('aria-label')).includes(config.inactive))
    for (const item of [photo, blank, blocked, hostile, service, malformed, svg, unknown]) {
      const avatarBounds = await item.locator('.gateway-account-avatar').boundingBox()
      const dotBounds = await item.locator('.cordiss-ui-avatar__status, .gateway-avatar-fallback-status').boundingBox()
      assert(avatarBounds && dotBounds, 'avatar and status dot must be visible')
      assert(dotBounds.x + dotBounds.width / 2 > avatarBounds.x + avatarBounds.width / 2, 'status dot should be on the right')
      assert(dotBounds.y + dotBounds.height / 2 > avatarBounds.y + avatarBounds.height / 2, 'status dot should be at the bottom')
      assert.equal(await item.locator('.gateway-badge').count(), 0, 'card should not repeat the old text status badge')
    }
    assert.equal(state.profileRequests.includes(ids.service), false, 'service identities must not trigger profile requests')
    assert.equal(state.profileRequests.includes(ids.unknown), false, 'unknown identities must not trigger profile requests')
    assert.deepEqual(state.externalRequests, [])
    assert.deepEqual(state.errors, [])
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true)
  })
}

for (const denied of [403, 404]) {
  test(`a previously visible avatar clears when the profile endpoint returns ${denied}`, { timeout: 45000 }, async t => {
    const { page, origin, state } = await fixture(t)
    await openAccounts(page, origin)
    const photo = card(page, 'photo-user')
    await photo.locator('.gateway-account-avatar img').waitFor()
    const before = state.profileRequests.filter(id => id === ids.photo).length
    state.profileResponses[ids.photo] = { status: denied }
    await triggerFocus(page)
    await until(() => state.profileRequests.filter(id => id === ids.photo).length > before, 'profile revalidation')
    await photo.locator('.gateway-account-avatar img').waitFor({ state: 'detached' })
    assert.equal(await photo.locator('.gateway-account-avatar img').count(), 0)
    assert.deepEqual(state.externalRequests, [])
    assert.deepEqual(state.errors, [])
  })
}

test('revoking model management removes visible avatars and stops profile loading', { timeout: 45000 }, async t => {
  const { page, origin, state } = await fixture(t)
  await openAccounts(page, origin)
  const photo = card(page, 'photo-user')
  await photo.locator('.gateway-account-avatar img').waitFor()
  state.managementAllowed = false
  const denial = page.waitForResponse(response => response.url().endsWith('/gateway/overview') && response.status() === 403)
  await triggerFocus(page)
  await denial
  await page.locator('.gateway-account-cards').waitFor({ state: 'detached' })
  assert.equal(await page.locator('.gateway-account-avatar img').count(), 0)
  await new Promise(resolve => setTimeout(resolve, 150))
  const count = state.profileRequests.length
  await triggerFocus(page)
  await new Promise(resolve => setTimeout(resolve, 250))
  assert.equal(state.profileRequests.length, count)
  assert.deepEqual(state.externalRequests, [])
  assert.deepEqual(state.errors, [])
})

test('leaving the account list aborts a pending profile request and does not restore its avatar', { timeout: 45000 }, async t => {
  const { page, origin, state } = await fixture(t)
  state.heldProfile = ids.photo
  await openAccounts(page, origin)
  await until(() => state.profileRequests.includes(ids.photo) && typeof state.releaseProfile === 'function', 'held profile request')
  await page.getByRole('link', { name: '用户组额度', exact: true }).click()
  await page.waitForURL(/\/app\/plugins\/model-services\/group-quotas$/)
  await page.waitForFunction(id => window.__profileAborts.some(url => url.includes(id)), ids.photo)
  state.heldProfile = null
  state.profileResponses[ids.photo] = { status: 404 }
  state.releaseProfile()
  await page.getByRole('link', { name: '用户额度', exact: true }).click()
  await page.waitForURL(/\/app\/plugins\/model-services\/accounts$/)
  const photo = card(page, 'photo-user')
  await photo.waitFor()
  await until(() => state.profileRequests.filter(id => id === ids.photo).length >= 2, 'new profile request')
  assert.equal(await photo.locator('.gateway-account-avatar img').count(), 0)
  assert.deepEqual(state.externalRequests, [])
  assert.deepEqual(state.errors, [])
})

test('avatar fallback loads visible cards without IntersectionObserver', { timeout: 45000 }, async t => {
  const { page, origin, state } = await fixture(t, { mobile: true, noObserver: true })
  await openAccounts(page, origin)
  const photo = card(page, 'photo-user'), service = card(page, 'service-bot')
  await photo.scrollIntoViewIfNeeded()
  await photo.locator('.gateway-account-avatar img').waitFor()
  assert.equal(await photo.locator('.gateway-account-avatar img').getAttribute('src'), avatar)
  await service.scrollIntoViewIfNeeded()
  await service.locator('.gateway-account-avatar').waitFor()
  assert.equal(await service.locator('.gateway-account-avatar img').count(), 0)
  assert.equal(state.profileRequests.includes(ids.service), false)
  assert.deepEqual(state.externalRequests, [])
  assert.deepEqual(state.errors, [])
})

test('losing subject-list access removes previously displayed avatars', { timeout: 45000 }, async t => {
  const { page, origin, state } = await fixture(t)
  await openAccounts(page, origin)
  const photo = card(page, 'photo-user')
  await photo.locator('.gateway-account-avatar img').waitFor()
  state.subjectsAllowed = false
  await triggerFocus(page)
  await photo.locator('.gateway-account-avatar img').waitFor({ state: 'detached' })
  assert.equal(await page.locator('.gateway-account-avatar img').count(), 0)
  assert.deepEqual(state.externalRequests, [])
  assert.deepEqual(state.errors, [])
})

test('profile requests are bounded to four concurrent visible users', { timeout: 45000 }, async t => {
  const { page, origin, state } = await fixture(t)
  await page.setViewportSize({ width: 1600, height: 1200 })
  state.heldAll = new Promise(resolve => { state.releaseAllProfiles = resolve })
  try {
    await openAccounts(page, origin)
    await until(() => state.profileRequests.length >= 4, 'four pending profiles')
    await new Promise(resolve => setTimeout(resolve, 250))
    assert.equal(state.activeProfiles, 4)
    assert.equal(state.profileRequests.length, 4)
    assert.equal(state.maxActiveProfiles, 4)
    assert.equal(state.profileRequests.includes(ids.service), false)
  } finally { state.releaseAllProfiles?.(); state.heldAll = null }
  await until(() => state.profileRequests.length >= 6, 'remaining profiles')
  assert(state.maxActiveProfiles <= 4)
  assert.deepEqual(state.externalRequests, [])
  assert.deepEqual(state.errors, [])
})
