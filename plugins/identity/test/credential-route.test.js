import assert from 'node:assert/strict'
import test from 'node:test'
import { personalCredentialDetail } from '../browser.js'
import { personalCredentialDetailHash } from '../credential-browser.js'

test('typed personal credential routes round-trip only visible, host-routable IDs', () => {
  for (const [type, id] of [
    ['platform-api', '12345678-1234-1234-1234-123456789abc'],
    ['model-api', 'abcdef01-1234-1234-1234-123456789abc'],
    ['proxy-subscription', 'g-1234567890abcdef12345678'],
  ]) assert.deepEqual(personalCredentialDetail(personalCredentialDetailHash(type, id)), { type, id })
  for (const hash of [
    '#/app/plugins/identity/me/credentials/proxy-connect/123',
    '#/app/plugins/identity/me/credentials/model-api/one%2Ftwo',
    '#/app/plugins/identity/me/credentials/model-api/x%0A',
    '#/app/plugins/identity/me/credentials/model-api/%ZZ',
    '#/app/plugins/identity/me/credentials/model-api/one/two',
    '#/app/plugins/identity/me/credentials/model-api/one_two',
  ]) assert.equal(personalCredentialDetail(hash), undefined)
})
