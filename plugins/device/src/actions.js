import { maxInfrastructureConsumers, maxInfrastructureRows } from './infrastructure-limits.js'

const state = values => ({ enum: values })
const object = (properties, required = Object.keys(properties)) => ({
  type: 'object', properties, required, additionalProperties: false,
})
const array = items => ({ type: 'array', items })
const nullable = schema => ({ anyOf: [schema, { type: 'null' }] })
const text = { type: 'string' }
const count = { type: 'integer', minimum: 0 }
const bool = { type: 'boolean' }
const containerId = { type: 'string', pattern: '^[a-f0-9]{64}$' }
const imageId = { type: 'string', pattern: '^sha256:[a-f0-9]{64}$' }
const imageReference = { type: 'string', minLength: 1, maxLength: 400 }
const networkPort = { type: 'integer', minimum: 1, maximum: 65535 }
const empty = object({})
const accepted = object({ taskId: { type: 'string', minLength: 1 } })
const containerState = state(['created', 'running', 'paused', 'restarting', 'removing', 'exited', 'dead'])
const infrastructure = {
  id: text, name: text, driver: nullable(text), scope: nullable(text), createdAt: nullable(text),
  containerCount: count,
  containers: { type: 'array', maxItems: maxInfrastructureConsumers, items: object({ id: containerId, name: text, state: containerState }) },
}
const infrastructureResult = (key, properties) => object({
  [key]: { type: 'array', items: object(properties), maxItems: maxInfrastructureRows }, usageComplete: bool, partial: bool,
})
const containerDetail = object({
  id: containerId, name: text, image: text, state: containerState,
  createdAt: nullable(text), startedAt: nullable(text), finishedAt: nullable(text), exitCode: nullable(count),
  health: nullable(state(['starting', 'healthy', 'unhealthy'])), restartCount: nullable(count), networkMode: nullable(text),
  managed: bool, protected: bool,
})
const containerStats = object({
  id: containerId, sampledAt: nullable(text), cpuPercent: nullable({ type: 'number', minimum: 0 }),
  memoryBytes: nullable(count), memoryLimitBytes: nullable(count), networkRxBytes: nullable(count), networkTxBytes: nullable(count),
  blockReadBytes: nullable(count), blockWriteBytes: nullable(count), pids: nullable(count),
})
const pool = object({
  id: text,
  health: state(['ready', 'unmounted', 'unexpected_filesystem', 'unavailable']),
  filesystem: nullable(text),
  capacity: nullable(object({ totalBytes: count, freeBytes: count, availableBytes: count })),
})
const engine = object({
  status: { const: 'ok' },
  engineVersion: text,
  osType: text,
  architecture: text,
  containers: count,
  runningContainers: count,
  images: count,
})

function action(title, description, permission, inputSchema, outputSchema, readOnly, exposeToAi = readOnly) {
  return { title, description, permission, inputSchema, outputSchema, readOnly, exposeToAi }
}

export const deviceActionDescriptors = deepFreeze({
  status: action('设备状态', '查看设备、内存和存储池状态。', 'device:read', empty, object({
    model: text,
    family: text,
    observedAt: text,
    health: state(['ready', 'degraded']),
    architecture: nullable(text),
    cpuCores: nullable(count),
    uptimeSeconds: nullable({ type: 'number', minimum: 0 }),
    memory: nullable(object({ totalBytes: count, availableBytes: count })),
    storagePools: array(pool),
  }), true),
  'docker-status': action('Docker 状态', '查看 Docker 引擎、资源统计和允许的镜像。', 'docker:read',
    empty, object({
      engine, allowedImages: array(imageReference), managementAvailable: bool, stopAvailable: bool,
    }, ['engine', 'allowedImages']), true),
  images: action('镜像', '列出 Docker 镜像及标签。', 'docker:read', empty, object({
    images: array(object({ id: imageId, tags: array(text), digests: array(text), sizeBytes: count, createdAt: count })),
  }), true),
  'image-detail': action('镜像详情', '查看镜像平台、引用和使用它的容器。', 'docker:read', object({ id: imageId }),
    object({ image: object({
      id: imageId, tags: array(text), digests: array(text), sizeBytes: count, createdAt: count,
      os: nullable(text), architecture: nullable(text),
      containers: array(object({ id: containerId, name: text, state: containerState })), usageComplete: bool, canRemove: bool,
      removeBlocked: nullable(state(['image_cleanup_disabled', 'image_not_approved', 'image_multiple_tags', 'image_in_use', 'image_usage_unavailable'])),
    }) }), true, false),
  containers: action('容器', '列出 Docker 容器、运行状态和管理限制。', 'docker:read', empty, object({
    containers: array(object({ id: containerId, names: array(text), image: text,
      state: containerState, managed: bool, protected: bool,
      createdAt: count, ports: array(object({ containerPort: networkPort, hostPort: nullable(networkPort), protocol: state(['tcp', 'udp', 'sctp']) })),
    }, ['id', 'names', 'image', 'state', 'managed', 'protected'])),
  }), true),
  volumes: action('数据卷', '查看 Docker 数据卷与引用它们的容器。', 'docker:read',
    empty, infrastructureResult('volumes', infrastructure), true, false),
  networks: action('网络', '查看 Docker 网络和关联的容器。', 'docker:read',
    empty, infrastructureResult('networks', { ...infrastructure, internal: nullable(bool), ipv6: nullable(bool) }), true, false),
  'container-detail': action('容器详情', '查看容器状态、时间和网络模式。', 'docker:read',
    object({ id: containerId }), object({ container: containerDetail }), true),
  'container-stats': action('容器资源', '查看运行中容器的 CPU、内存、网络、磁盘与进程用量。', 'docker:read',
    object({ id: containerId }), object({ stats: containerStats }), true, false),
  'container-logs': action('容器日志', '读取受管容器最近的标准输出和错误输出。', 'docker:manage',
    object({ id: containerId, tail: { type: 'integer', minimum: 1, maximum: 500 } }, ['id']),
    object({ text: { type: 'string', maxLength: 262144 }, truncated: bool }), true, false),
  pull: action('受控镜像拉取', '按管理员配置的精确镜像引用提交拉取任务。', 'docker:manage',
    object({ image: imageReference }), accepted, false),
  create: action('创建容器', '从已拉取的允许镜像提交容器创建任务。', 'docker:manage', object({
    image: imageReference,
    name: { type: 'string', pattern: '^[a-zA-Z0-9][a-zA-Z0-9_.-]{1,127}$', not: { pattern: '^[a-fA-F0-9]{64}$' } },
  }), accepted, false),
  start: action('启动容器', '用完整 ID 提交启动受平台管理的容器任务。', 'docker:manage',
    object({ id: containerId }), accepted, false),
  stop: action('停止容器', '用完整 ID 提交停止受平台管理的容器任务。', 'docker:manage',
    object({ id: containerId }), accepted, false),
  restart: action('重启容器', '重启运行中的受管容器。', 'docker:manage',
    object({ id: containerId }), accepted, false),
  remove: action('移除容器', '移除已停止的受管容器，保留镜像和卷。', 'docker:manage',
    object({ id: containerId }), accepted, false),
  'remove-image': action('删除镜像', '从独立引擎移除未被使用且获准清理的镜像。', 'docker:manage',
    object({ id: imageId }), accepted, false),
})

function deepFreeze(value) {
  for (const child of Object.values(value)) {
    if (child && typeof child === 'object' && !Object.isFrozen(child)) deepFreeze(child)
  }
  return Object.freeze(value)
}
