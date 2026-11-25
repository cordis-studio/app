import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  DEFAULT_MANAGED_LABEL_KEY,
  DockerPolicyError,
  assertCreateName,
  assertMutableContainer,
  assertVendorIdentityConfigured,
  createContainerBody,
  normalizeContainerOperation,
  normalizeCreate,
  normalizePull,
  projectContainers,
  projectDockerInfo,
  projectImages,
  validateDockerConfig,
  validateImageInspection,
} from '../src/docker-policy.js'

const vendorId = 'a'.repeat(64)
const workerId = 'b'.repeat(64)
const workerImage = `sha256:${'c'.repeat(64)}`
const alpineDigest = `sha256:${'d'.repeat(64)}`
const digestRef = `registry.example:5000/cordiss/alpine@${alpineDigest}`
const config = validateDockerConfig({
  allowedImages: ['alpine:3.20', 'localhost:5000/group/agent:v1', digestRef, '[::1]:5000/test:v1'],
  managedLabelValue: 'test-cordiss',
  protectedIdentities: [vendorId.slice(0, 12), 'protected-alias'],
})
const managedLabels = { [DEFAULT_MANAGED_LABEL_KEY]: config.managedLabelValue }

function policyError(code, status) {
  return error => error instanceof DockerPolicyError && error.code === code && error.status === status
}

function inspectedWorker(overrides = {}) {
  return {
    Id: workerId,
    Name: '/worker',
    Config: { Hostname: 'worker', Labels: managedLabels },
    NetworkSettings: { Networks: { bridge: { Aliases: null } } },
    ...overrides,
  }
}

function listedWorker(overrides = {}) {
  return {
    Id: workerId,
    Names: ['/worker'],
    Image: 'alpine:3.20',
    State: 'exited',
    Labels: managedLabels,
    ...overrides,
  }
}

test('the pull allowlist is exact and requires a valid explicit reference', () => {
  assert.deepEqual(normalizePull({ image: digestRef }, config), {
    image: digestRef,
    repository: 'registry.example:5000/cordiss/alpine',
    reference: alpineDigest,
  })
  assert.deepEqual(normalizePull({ image: 'localhost:5000/group/agent:v1' }, config), {
    image: 'localhost:5000/group/agent:v1', repository: 'localhost:5000/group/agent', reference: 'v1',
  })
  assert.equal(normalizePull({ image: '[::1]:5000/test:v1' }, config).repository, '[::1]:5000/test')
  for (const image of ['alpine', 'https://registry.example/alpine:3.20', 'reg:-10/a:x', workerImage]) {
    assert.throws(() => normalizePull({ image }, config), policyError('invalid_input', 400))
    assert.throws(() => validateDockerConfig({ allowedImages: [image] }), TypeError)
  }
  assert.throws(() => normalizePull({ image: 'docker.io/library/alpine:3.20' }, config),
    policyError('image_not_allowed', 403))
  assert.throws(() => normalizePull({ image: 'alpine:3.20', RegistryAuth: 'secret' }, config),
    policyError('invalid_input', 400))
  assert.throws(() => normalizePull({ image: 'alpine:3.20' }, validateDockerConfig()),
    policyError('image_not_allowed', 403))
})

test('creation accepts a name and allowlisted image with fixed Engine configuration', () => {
  const input = { image: 'alpine:3.20', name: 'runner-1' }
  assert.deepEqual(normalizeCreate(input, config), input)
  assert.throws(() => normalizeCreate({ ...input, HostConfig: {} }, config), policyError('invalid_input', 400))
  assert.throws(() => normalizeCreate({ ...input, name: 'MIOT_CENTRAL' }, config),
    policyError('protected_container', 403))
  assert.throws(() => normalizeCreate({ ...input, name: 'protected-alias.lan' }, config),
    policyError('protected_container', 403))
  assert.throws(() => normalizeCreate({ ...input, name: '../root' }, config), policyError('invalid_input', 400))
  assert.throws(() => normalizeCreate({ ...input, name: workerId }, config), policyError('invalid_input', 400))
  const body = createContainerBody(workerImage, config)
  assert.deepEqual(Object.keys(body), ['Image', 'Labels', 'User', 'Healthcheck', 'HostConfig'])
  assert.deepEqual(body.Labels, managedLabels)
  assert.equal(body.Image, workerImage)
  assert.equal(body.User, '65534:65534')
  assert.deepEqual(body.Healthcheck, { Test: ['NONE'] })
  assert.deepEqual(body.HostConfig, {
    NetworkMode: 'none',
    IpcMode: 'private',
    Privileged: false,
    CapDrop: ['ALL'],
    SecurityOpt: ['no-new-privileges=true'],
    ReadonlyRootfs: true,
    PublishAllPorts: false,
    Memory: 268435456,
    MemorySwap: 268435456,
    NanoCpus: 500_000_000,
    PidsLimit: 64,
    RestartPolicy: { Name: 'no' },
    LogConfig: { Type: 'json-file', Config: { 'max-size': '10m', 'max-file': '2' } },
  })
})

test('preflight resolves Engine repo aliases and pins creation to the inspected image ID', () => {
  const inspection = { Id: workerImage, RepoTags: ['alpine:3.20'], Config: { Volumes: null } }
  assert.equal(validateImageInspection(inspection, 'docker.io/library/alpine:3.20'), workerImage)
  assert.equal(validateImageInspection({ ...inspection, RepoDigests: [digestRef] }, digestRef), workerImage)
  assert.throws(() => validateImageInspection(inspection, 'alpine:latest'),
    policyError('image_reference_mismatch', 409))
  assert.throws(() => validateImageInspection({ ...inspection, Id: 'alpine:3.20' }, 'alpine:3.20'),
    policyError('invalid_engine_response', 502))
  const withVolume = { ...inspection, Config: { Volumes: { '/engine-allocated-data': {} } } }
  assert.throws(() => validateImageInspection(withVolume, 'alpine:3.20'),
    policyError('image_volume_not_allowed', 403))
  assert.equal(validateImageInspection(withVolume, 'alpine:3.20', { forCreate: false }), workerImage)
})

test('mutable targets require full IDs, an owner label, and a clean current inspect', () => {
  assert.deepEqual(normalizeContainerOperation({ id: workerId }), { id: workerId })
  for (const id of ['worker', '/worker', workerId.slice(0, 12), workerId.toUpperCase()]) {
    assert.throws(() => normalizeContainerOperation({ id }), policyError('invalid_input', 400))
  }
  assert.doesNotThrow(() => assertMutableContainer(inspectedWorker(), workerId, config))
  assert.throws(() => assertMutableContainer(inspectedWorker({ Id: vendorId }), workerId, config),
    policyError('invalid_engine_response', 502))
  assert.throws(() => assertMutableContainer(inspectedWorker({
    Config: { Hostname: 'worker', Labels: {} },
  }), workerId, config), policyError('unmanaged_container', 403))
  assert.throws(() => assertMutableContainer(inspectedWorker({ NetworkSettings: {} }), workerId, config),
    policyError('invalid_engine_response', 502))
})

test('vendor protection dominates ownership across current name, ID, hostname, and network aliases', () => {
  for (const overrides of [
    { Name: '/MIOT_CENTRAL' },
    { Name: '/MIOT_CENTRAL.local' },
    { Config: { Hostname: 'miot_central', Labels: managedLabels } },
    { Config: { Hostname: 'worker', Labels: { ...managedLabels, 'com.docker.compose.service': 'Miot_Central' } } },
    { NetworkSettings: { Networks: { a: { Aliases: ['/MIOT_CENTRAL'] } } } },
    { NetworkSettings: { Networks: { b: { DNSNames: ['protected-alias.lan.'] } } } },
  ]) {
    assert.throws(() => assertMutableContainer(inspectedWorker(overrides), workerId, config),
      policyError('protected_container', 403))
  }
  assert.throws(() => assertMutableContainer(inspectedWorker({ Id: vendorId }), vendorId, config),
    policyError('protected_container', 403))
})

test('only an explicit full vendor ID enables the write policy and protects the renamed vendor', () => {
  const defaults = validateDockerConfig()
  const extraProtection = validateDockerConfig({ protectedIdentities: [vendorId] })
  for (const incomplete of [defaults, extraProtection]) {
    assert.throws(() => assertVendorIdentityConfigured(incomplete),
      policyError('docker_vendor_identity_unconfigured', 503))
  }
  for (const vendorContainerId of [vendorId.slice(0, 12), vendorId.toUpperCase(), `sha256:${vendorId}`, 'miot_central', null]) {
    assert.throws(() => validateDockerConfig({ vendorContainerId }), TypeError)
  }
  const provisioned = validateDockerConfig({ vendorContainerId: vendorId })
  assert.doesNotThrow(() => assertVendorIdentityConfigured(provisioned))
  const renamed = { Id: vendorId, Name: '/vendor-external-name' }
  assert.throws(() => assertMutableContainer(inspectedWorker(renamed), vendorId, provisioned),
    policyError('protected_container', 403))
  assert.equal(projectContainers([listedWorker({
    Id: vendorId,
    Names: ['/vendor-external-name'],
  })], provisioned)[0].protected, true)
})

test('creation rechecks current names, network aliases, and protected IDs from the list', () => {
  assertCreateName('new-worker', [listedWorker()], config)
  assert.throws(() => assertCreateName('Worker', [listedWorker()], config),
    policyError('container_name_in_use', 409))
  assert.throws(() => assertCreateName('new-worker', [listedWorker({
    Id: vendorId,
    NetworkSettings: { Networks: { bridge: { Aliases: ['new-worker'] } } },
  })], config), policyError('protected_container', 403))
  assert.throws(() => assertCreateName('new-worker', [listedWorker({ Names: [] })], config),
    policyError('invalid_engine_response', 502))
})

test('read DTOs project only validated summaries and omit Engine paths and labels', () => {
  assert.deepEqual(projectDockerInfo({
    Architecture: 'aarch64',
    OSType: 'linux',
    ServerVersion: '20.10.17',
    Containers: 2,
    ContainersRunning: 1,
    Images: 3,
    DockerRootDir: '/host/docker',
  }), {
    status: 'ok', engineVersion: '20.10.17', osType: 'linux', architecture: 'aarch64',
    containers: 2, runningContainers: 1, images: 3,
  })
  assert.deepEqual(projectImages([{
    Id: workerImage,
    RepoTags: ['alpine:3.20', '<none>:<none>'],
    RepoDigests: [digestRef],
    Size: 1024,
    Created: 1,
    Labels: { secret: '/host' },
  }]), [{
    id: workerImage, tags: ['alpine:3.20'], digests: [digestRef], sizeBytes: 1024, createdAt: 1,
  }])
  assert.deepEqual(projectContainers([listedWorker({
    Names: ['/worker', '/some-network/MIOT_CENTRAL'],
    Mounts: [{ Source: '/host/home' }],
    Command: 'private engine command',
    NetworkSettings: { Networks: { bridge: { Aliases: ['hidden'] } } },
  })], config), [{
    id: workerId, names: ['worker', 'some-network/MIOT_CENTRAL'], image: 'alpine:3.20',
    state: 'exited', managed: true, protected: true,
  }])
})
