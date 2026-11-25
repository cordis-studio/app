import { isIP } from 'node:net'

export const DEFAULT_MANAGED_LABEL_KEY = 'io.cordiss.managed'

const defaultProtectedName = 'miot_central'
const defaultManagedLabelValue = 'device'
const containerId = /^[0-9a-f]{64}$/
const imageId = /^sha256:[0-9a-f]{64}$/
const protectedId = /^(?:sha256:)?([0-9a-f]{4,64})$/
const containerName = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/
const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const repositoryComponent = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/
const imageTag = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/
const identityLabels = [
  'com.docker.compose.service',
  'com.docker.swarm.service.name',
  'com.docker.swarm.task.name',
]
const containerStates = new Set([
  'created', 'running', 'paused', 'restarting', 'removing', 'exited', 'dead',
])
const statusByCode = new Map([
  ['invalid_input', 400],
  ['image_not_allowed', 403],
  ['image_volume_not_allowed', 403],
  ['protected_container', 403],
  ['unmanaged_container', 403],
  ['container_name_in_use', 409],
  ['image_reference_mismatch', 409],
  ['invalid_engine_response', 502],
  ['docker_vendor_identity_unconfigured', 503],
])

export class DockerPolicyError extends Error {
  constructor(code) {
    super(code)
    this.name = 'DockerPolicyError'
    this.code = code
    this.status = statusByCode.get(code)
  }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function exactInput(input, keys) {
  if (!isRecord(input) || Object.keys(input).length !== keys.length ||
      !keys.every(key => Object.hasOwn(input, key))) {
    throw new DockerPolicyError('invalid_input')
  }
}

function imageReference(input) {
  if (typeof input !== 'string' || input.length > 400 || imageId.test(input)) return undefined
  const digestStart = input.indexOf('@')
  const tagStart = input.lastIndexOf(':')
  const line = digestStart === -1 ? tagStart : digestStart
  if (line <= input.lastIndexOf('/') || line <= 0) return undefined

  const repository = input.slice(0, line)
  const reference = input.slice(line + 1)
  if (repository.length > 255 || (digestStart === -1
    ? !imageTag.test(reference)
    : !imageId.test(reference))) return undefined

  const parts = repository.split('/')
  const first = parts[0]
  const hasRegistry = parts.length > 1 &&
    (first.includes('.') || first.includes(':') || first === 'localhost')
  let registry
  if (hasRegistry) {
    registry = parts.shift()
    const match = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::([0-9]{1,5}))?$/.exec(registry)
    if (!match) return undefined
    const [, host, port] = match
    const validHost = host.startsWith('[')
      ? isIP(host.slice(1, -1)) === 6
      : host.split('.').every(label => dnsLabel.test(label))
    if (!validHost || (port !== undefined && (Number(port) < 1 || Number(port) > 65535))) {
      return undefined
    }
  }
  if (parts.length === 0 || !parts.every(part => repositoryComponent.test(part))) return undefined
  const isDockerHub = registry === undefined || registry === 'docker.io' || registry === 'index.docker.io'
  const imagePath = isDockerHub && parts.length === 1 ? `library/${parts[0]}` : parts.join('/')
  const canonical = `${isDockerHub ? 'docker.io' : registry}/${imagePath}${digestStart === -1 ? ':' : '@'}${reference}`
  return { image: input, repository, reference, canonical, digest: digestStart !== -1 }
}

export function validateDockerConfig(config = {}) {
  if (!isRecord(config) || Object.keys(config).some(key => ![
    'allowedImages', 'managedLabelValue', 'protectedIdentities', 'vendorContainerId',
  ].includes(key))) throw new TypeError('Invalid Docker policy configuration')

  const {
    allowedImages = [],
    managedLabelValue = defaultManagedLabelValue,
    protectedIdentities = [],
  } = config
  const vendorContainerId = Object.hasOwn(config, 'vendorContainerId') ? config.vendorContainerId : undefined
  if (vendorContainerId !== undefined && !isContainerId(vendorContainerId)) {
    throw new TypeError('Docker vendorContainerId requires a full lowercase container ID')
  }
  if (!Array.isArray(allowedImages) || ![...allowedImages].every(imageReference)) {
    throw new TypeError('Docker allowedImages must specify exact image tags or sha256 digests')
  }
  if (typeof managedLabelValue !== 'string' || !containerName.test(managedLabelValue)) {
    throw new TypeError('Invalid Docker owner label')
  }
  if (!Array.isArray(protectedIdentities) || ![...protectedIdentities].every(identity =>
    typeof identity === 'string' && (containerName.test(canonicalIdentity(identity)) ||
    protectedId.test(canonicalIdentity(identity))))) {
    throw new TypeError('Invalid protected Docker identity')
  }
  return Object.freeze({
    allowedImages: Object.freeze([...new Set(allowedImages)]),
    managedLabelValue,
    protectedIdentities: Object.freeze([...new Set([
      defaultProtectedName, ...protectedIdentities.map(canonicalIdentity),
    ])]),
    vendorContainerId,
  })
}

function isContainerId(value) {
  return typeof value === 'string' && containerId.test(value)
}

export function assertVendorIdentityConfigured(config) {
  if (!isContainerId(config?.vendorContainerId)) {
    throw new DockerPolicyError('docker_vendor_identity_unconfigured')
  }
}

function allowedReference(image, config) {
  const parsed = imageReference(image)
  if (!parsed) throw new DockerPolicyError('invalid_input')
  if (!config.allowedImages.includes(parsed.image)) throw new DockerPolicyError('image_not_allowed')
  return parsed
}

export function normalizePull(input, config) {
  exactInput(input, ['image'])
  const { image, repository, reference } = allowedReference(input.image, config)
  return { image, repository, reference }
}

export function normalizeCreate(input, config) {
  exactInput(input, ['image', 'name'])
  const { image } = allowedReference(input.image, config)
  const { name } = input
  validateCreateName(name, config)
  return { name, image }
}

export function normalizeContainerOperation(input) {
  exactInput(input, ['id'])
  if (!isContainerId(input.id)) throw new DockerPolicyError('invalid_input')
  return { id: input.id }
}

export function normalizeImageOperation(input) {
  exactInput(input, ['id'])
  if (typeof input.id !== 'string' || !imageId.test(input.id)) throw new DockerPolicyError('invalid_input')
  return { id: input.id }
}

function canonicalIdentity(identity) {
  return identity.toLowerCase().replace(/^\//, '').replace(/\.$/, '')
}

function isProtectedIdentity(identity, config) {
  const exact = canonicalIdentity(identity)
  const leaf = exact.split('/').at(-1)
  const shortName = leaf.split('.', 1)[0]
  if (shortName === config.vendorContainerId) return true
  return config.protectedIdentities.includes(exact) ||
    config.protectedIdentities.includes(leaf) ||
    config.protectedIdentities.includes(shortName)
}

function isProtectedId(id, config) {
  if (id === config.vendorContainerId) return true
  return config.protectedIdentities.some(identity => {
    const prefix = protectedId.exec(identity)?.[1]
    return prefix !== undefined && id.startsWith(prefix)
  })
}

function validateCreateName(name, config) {
  if (typeof name !== 'string' || name.length < 2 || !containerName.test(name) ||
      containerId.test(name.toLowerCase())) {
    throw new DockerPolicyError('invalid_input')
  }
  if (isProtectedIdentity(name, config)) throw new DockerPolicyError('protected_container')
}

function assertEngine(condition) {
  if (!condition) throw new DockerPolicyError('invalid_engine_response')
}

function isStringArray(value) {
  return Array.isArray(value) && [...value].every(item => typeof item === 'string')
}

function networkIdentities(networkSettings, { required = false } = {}) {
  if (networkSettings === undefined && !required) return []
  assertEngine(isRecord(networkSettings))
  const { Networks } = networkSettings
  if (Networks === null || (Networks === undefined && !required)) return []
  assertEngine(isRecord(Networks))

  return Object.values(Networks).flatMap(endpoint => {
    assertEngine(isRecord(endpoint))
    return [endpoint.Aliases, endpoint.DNSNames].flatMap(values => {
      if (values === undefined || values === null) return []
      assertEngine(isStringArray(values))
      return values
    })
  })
}

function containerLabels(input) {
  if (input === null || input === undefined) return {}
  assertEngine(isRecord(input) && Object.values(input).every(value => typeof value === 'string'))
  return input
}

function labelIdentities(labels) {
  return identityLabels.filter(key => Object.hasOwn(labels, key)).map(key => labels[key])
}

function hasOwnerLabel(labels, config) {
  return Object.hasOwn(labels, DEFAULT_MANAGED_LABEL_KEY) &&
    labels[DEFAULT_MANAGED_LABEL_KEY] === config.managedLabelValue
}

function isDockerName(name) {
  return typeof name === 'string' && name.startsWith('/') && containerName.test(name.slice(1))
}

function isListedName(name) {
  return typeof name === 'string' && name.startsWith('/') &&
    name.slice(1).split('/').every(part => containerName.test(part))
}

function listedIdentity(item) {
  assertEngine(isRecord(item) && isContainerId(item.Id) &&
    Array.isArray(item.Names) && item.Names.length > 0 &&
    [...item.Names].every(isListedName) && item.Names.some(isDockerName))
  const labels = containerLabels(item.Labels)
  return {
    id: item.Id,
    names: item.Names.map(name => name.slice(1)),
    aliases: [...networkIdentities(item.NetworkSettings), ...labelIdentities(labels)],
    labels,
  }
}

export function assertCreateName(name, listedContainers, config) {
  validateCreateName(name, config)
  assertEngine(Array.isArray(listedContainers))
  const wanted = canonicalIdentity(name)
  for (const item of listedContainers) {
    const { id, names, aliases } = listedIdentity(item)
    const identities = names.concat(aliases)
    if (!identities.some(identity => canonicalIdentity(identity) === wanted)) continue
    if (isProtectedId(id, config) || identities.some(identity => isProtectedIdentity(identity, config))) {
      throw new DockerPolicyError('protected_container')
    }
    throw new DockerPolicyError('container_name_in_use')
  }
}

export function assertMutableContainer(inspection, id, config) {
  if (!isContainerId(id)) throw new DockerPolicyError('invalid_input')
  if (isProtectedId(id, config)) throw new DockerPolicyError('protected_container')
  assertEngine(isRecord(inspection) && inspection.Id === id && isDockerName(inspection.Name) &&
    isRecord(inspection.Config) && typeof inspection.Config.Hostname === 'string')
  const labels = containerLabels(inspection.Config.Labels)
  const identities = [
    inspection.Name,
    inspection.Config.Hostname,
    ...networkIdentities(inspection.NetworkSettings, { required: true }),
    ...labelIdentities(labels),
  ]
  if (identities.some(identity => isProtectedIdentity(identity, config))) {
    throw new DockerPolicyError('protected_container')
  }
  if (!hasOwnerLabel(labels, config)) throw new DockerPolicyError('unmanaged_container')
}

export function validateImageInspection(inspection, image, { forCreate = true } = {}) {
  const requested = imageReference(image)
  if (!requested) throw new DockerPolicyError('invalid_input')
  assertEngine(isRecord(inspection) && typeof inspection.Id === 'string' &&
    imageId.test(inspection.Id))
  const candidates = requested.digest ? inspection.RepoDigests : inspection.RepoTags
  assertEngine(candidates === null || isStringArray(candidates))
  if (!candidates?.some(candidate => imageReference(candidate)?.canonical === requested.canonical)) {
    throw new DockerPolicyError('image_reference_mismatch')
  }
  if (!forCreate) return inspection.Id
  assertEngine(isRecord(inspection.Config))
  const { Volumes } = inspection.Config
  if (Volumes !== undefined && Volumes !== null) {
    assertEngine(isRecord(Volumes))
    if (Object.keys(Volumes).length > 0) throw new DockerPolicyError('image_volume_not_allowed')
  }
  return inspection.Id
}

export function createContainerBody(id, config) {
  assertEngine(typeof id === 'string' && imageId.test(id))
  const memoryBytes = 256 * 1024 * 1024
  return {
    Image: id,
    Labels: { [DEFAULT_MANAGED_LABEL_KEY]: config.managedLabelValue },
    User: '65534:65534',
    Healthcheck: { Test: ['NONE'] },
    HostConfig: {
      NetworkMode: 'none',
      IpcMode: 'private',
      Privileged: false,
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges=true'],
      ReadonlyRootfs: true,
      PublishAllPorts: false,
      Memory: memoryBytes,
      MemorySwap: memoryBytes,
      NanoCpus: 500_000_000,
      PidsLimit: 64,
      RestartPolicy: { Name: 'no' },
      LogConfig: { Type: 'json-file', Config: { 'max-size': '10m', 'max-file': '2' } },
    },
  }
}

function isCount(value) {
  return Number.isSafeInteger(value) && value >= 0
}

function isDisplayToken(value) {
  return typeof value === 'string' && value.length <= 400 && /^[a-zA-Z0-9@:[\]/._-]+$/.test(value)
}

export function projectDockerInfo(info) {
  assertEngine(isRecord(info) && [info.ServerVersion, info.OSType, info.Architecture].every(isDisplayToken) &&
    [info.Containers, info.ContainersRunning, info.Images].every(isCount) &&
    info.ContainersRunning <= info.Containers)
  return {
    status: 'ok',
    engineVersion: info.ServerVersion,
    osType: info.OSType,
    architecture: info.Architecture,
    containers: info.Containers,
    runningContainers: info.ContainersRunning,
    images: info.Images,
  }
}

function imageReferences(items, digest) {
  if (items === null || items === undefined) return []
  assertEngine(isStringArray(items))
  return items.filter(item => imageReference(item)?.digest === digest)
}

export function projectImages(items) {
  assertEngine(Array.isArray(items))
  return items.map(item => {
    assertEngine(isRecord(item) && typeof item.Id === 'string' && imageId.test(item.Id) &&
      isCount(item.Size) && isCount(item.Created))
    return {
      id: item.Id,
      tags: imageReferences(item.RepoTags, false),
      digests: imageReferences(item.RepoDigests, true),
      sizeBytes: item.Size,
      createdAt: item.Created,
    }
  })
}

export function projectImageDetail(inspected, summary, containers, config, cleanupEnabled) {
  assertEngine(isRecord(inspected) && inspected.Id === summary.id && Array.isArray(containers))
  const [image] = projectImages([{ ...inspected, Size: summary.sizeBytes, Created: summary.createdAt }])
  const matching = projectContainers(containers.filter(container => container?.ImageID === image.id), config)
  const consumers = matching.map(({ id, names, state }) => ({ id, name: names[0], state }))
  const [tag] = image.tags
  const canonicalTag = imageReference(tag)?.canonical
  const approved = Boolean(canonicalTag) && config.allowedImages.some(reference => imageReference(reference)?.canonical === canonicalTag)
  const usageComplete = containers.every(container => typeof container?.ImageID === 'string' && imageId.test(container.ImageID))
  let removeBlocked = null
  if (!cleanupEnabled) removeBlocked = 'image_cleanup_disabled'
  else if ((inspected.RepoTags?.length ?? 0) > 1) removeBlocked = 'image_multiple_tags'
  else if (!approved || image.tags.length !== 1) removeBlocked = 'image_not_approved'
  else if (consumers.length) removeBlocked = 'image_in_use'
  else if (!usageComplete) removeBlocked = 'image_usage_unavailable'
  return {
    ...image,
    os: isDisplayToken(inspected.Os) ? inspected.Os : null,
    architecture: isDisplayToken(inspected.Architecture) ? inspected.Architecture : null,
    containers: consumers,
    usageComplete,
    canRemove: removeBlocked === null,
    removeBlocked,
  }
}

export function projectContainers(items, config) {
  assertEngine(Array.isArray(items))
  return items.map(item => {
    const { id, names, aliases, labels } = listedIdentity(item)
    assertEngine(isDisplayToken(item.Image) && containerStates.has(item.State))
    return {
      id,
      names,
      image: item.Image,
      state: item.State,
      ...(Number.isSafeInteger(item.Created) && item.Created >= 0 ? { createdAt: item.Created } : {}),
      ...(Array.isArray(item.Ports) ? { ports: item.Ports.flatMap(port => {
        const { PrivatePort, PublicPort, Type } = port ?? {}
        if (!Number.isSafeInteger(PrivatePort) || PrivatePort < 1 || PrivatePort > 65535 ||
            !['tcp', 'udp', 'sctp'].includes(Type)) return []
        const hostPort = Number.isSafeInteger(PublicPort) && PublicPort > 0 && PublicPort <= 65535 ? PublicPort : null
        return [{ containerPort: PrivatePort, hostPort, protocol: Type }]
      }) } : {}),
      managed: hasOwnerLabel(labels, config),
      protected: isProtectedId(id, config) ||
        names.concat(aliases).some(identity => isProtectedIdentity(identity, config)),
    }
  })
}
