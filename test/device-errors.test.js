import assert from 'node:assert/strict'
import { setTimeout } from 'node:timers/promises'
import test from 'node:test'
import { createDeviceErrorFixture } from './fixtures/device-errors.js'

async function authenticatedRequest(fixture) {
  const session = await fixture.login()
  return (path, { method = 'GET', input } = {}) => fetch(fixture.origin + path, {
    method,
    headers: {
      Cookie: session,
      Origin: fixture.origin,
      ...(input !== undefined && { 'Content-Type': 'application/json' }),
    },
    ...(input !== undefined && { body: JSON.stringify(input) }),
    signal: AbortSignal.timeout(5000),
  })
}

async function assertAction(request, action, expectedStatus, code, input = {}) {
  const result = await request(`/v1/actions/device.${action}`, { method: 'POST', input: { input } })
  assert.equal(result.status, expectedStatus)
  assert.deepEqual(await result.json(), { error: code })
}

test('device actions distinguish missing drivers and configuration over authenticated HTTP', { timeout: 15_000 }, async t => {
  const missing = await createDeviceErrorFixture(t, { nas: false, docker: false })
  const request = await authenticatedRequest(missing)
  assert.deepEqual(await (await request('/v1/plugins/device/connections')).json(), { nas: false, docker: false })
  await assertAction(request, 'status', 503, 'nas_not_configured')
  await assertAction(request, 'docker-status', 503, 'docker_not_configured')
  await assertAction(request, 'images', 503, 'docker_not_configured')
  await assertAction(request, 'pull', 503, 'docker_not_configured', { image: missing.image })

  const noBudget = await createDeviceErrorFixture(t, { nas: false, budget: false })
  const noBudgetRequest = await authenticatedRequest(noBudget)
  await assertAction(noBudgetRequest, 'pull', 503, 'docker_host_not_configured', { image: noBudget.image })

  const noVendor = await createDeviceErrorFixture(t, { nas: false, vendor: false })
  const noVendorRequest = await authenticatedRequest(noVendor)
  await assertAction(noVendorRequest, 'pull', 503, 'docker_vendor_identity_unconfigured', { image: noVendor.image })
  assert.equal(noBudget.calls.length + noVendor.calls.length, 0)
})

test('device read timeouts and low disk remain distinguishable through tasks HTTP', { timeout: 15_000 }, async t => {
  const fixture = await createDeviceErrorFixture(t)
  const request = await authenticatedRequest(fixture)
  fixture.state.nasTimeout = true
  await assertAction(request, 'status', 504, 'device_timeout')
  fixture.state.nasTimeout = false

  fixture.state.engineTimeout = true
  await assertAction(request, 'docker-status', 503, 'engine_timeout')
  fixture.state.engineTimeout = false

  async function pullFailure(expectedCode) {
    const submitted = await request('/v1/actions/device.pull', {
      method: 'POST', input: { input: { image: fixture.image } },
    })
    assert.equal(submitted.status, 200)
    const { result: { taskId } } = await submitted.json()
    let task
    const deadline = performance.now() + 5000
    while (performance.now() < deadline) {
      const response = await request('/v1/plugins/tasks/status?' + new URLSearchParams({ id: taskId }))
      assert.equal(response.status, 200)
      task = await response.json()
      if (task.status === 'failed') break
      await setTimeout(20)
    }
    assert.equal(task?.status, 'failed')
    assert.deepEqual(task.error, { code: expectedCode })
  }

  fixture.state.freeBlocks = 0n
  await pullFailure('task_insufficient_space')
  fixture.state.freeBlocks = 1000n
  fixture.state.engineTimeout = true
  await pullFailure('task_timed_out')
  assert.equal(fixture.calls.some(call => call.startsWith('POST ')), false)

  fixture.state.engineTimeout = false
  fixture.state.pullSpaceError = true
  await pullFailure('task_insufficient_space')
  assert.equal(fixture.calls.filter(call => call.startsWith('POST ')).length, 1)
})
