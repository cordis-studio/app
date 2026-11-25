// This catalog describes the built-in capabilities granted by the CordisS
// administrator bootstrap. The authorization rules remain with the services
// that own each capability.
const permissions = new Map([
  // docs/protocols/ai-v1.md and plugins/example/index.js
  ['actions:discover', {
    'zh-CN': ['发现可调用动作', '查询该密钥可调用的 AI 动作。'],
    en: ['Discover available actions', 'List the AI actions this key can call.'],
  }],
  ['example:read', {
    'zh-CN': ['读取示例问候语', '读取示例插件配置的问候语。'],
    en: ['Read the example greeting', 'Read the example plugin’s configured greeting.'],
  }],
  // src/platform-health-routes.js and plugins/device/src/actions.js
  ['device:read', {
    'zh-CN': ['查看设备状态', '查看已获授权的设备状态。'],
    en: ['View device status', 'View the status of devices you have access to.'],
  }],
  ['docker:read', {
    'zh-CN': ['查看 Docker 资源', '查看 Docker 引擎、镜像和容器状态。'],
    en: ['View Docker resources', 'View Docker engine status, images and containers.'],
  }],
  ['docker:manage', {
    'zh-CN': ['管理 Docker 资源', '此平台密钥不能调用 Docker 管理操作。'],
    en: ['Manage Docker resources', 'This platform key cannot call Docker management actions.'],
  }],
  // packages/storage/README.md and packages/storage/src/routes.js
  ['storage:access', {
    'zh-CN': ['访问存储接口', '进入存储接口，读写等操作另需对应权限。'],
    en: ['Access storage endpoints', 'Access storage endpoints, where each operation also requires its own permission.'],
  }],
  ['storage:read', {
    'zh-CN': ['读取存储内容', '列出并读取已获授权的存储条目。'],
    en: ['Read storage contents', 'List and read authorized storage entries.'],
  }],
  ['storage:write', {
    'zh-CN': ['写入存储内容', '在已获授权的存储空间中创建、替换和移动条目。'],
    en: ['Write storage contents', 'Create, replace and move entries in authorized storage.'],
  }],
  ['storage:delete', {
    'zh-CN': ['删除存储条目', '删除已获授权的存储条目。'],
    en: ['Delete storage entries', 'Delete authorized storage entries.'],
  }],
  ['storage:quota', {
    'zh-CN': ['查看存储额度', '查看已获授权的存储空间用量和上限。'],
    en: ['View storage quota', 'View usage and limits for authorized storage.'],
  }],
  ['storage:read:plugin:private-vault', {
    'zh-CN': ['读取私密空间密文', '读取私密空间加密对象需要用户登录会话。'],
    en: ['Read encrypted vault objects', 'Reading encrypted private vault objects requires a signed-in user session.'],
  }],
  ['storage:write:plugin:private-vault', {
    'zh-CN': ['写入私密空间密文', '写入私密空间加密对象需要用户登录会话。'],
    en: ['Write encrypted vault objects', 'Writing encrypted private vault objects requires a signed-in user session.'],
  }],
  ['storage:delete:plugin:private-vault', {
    'zh-CN': ['删除私密空间密文', '删除私密空间加密对象需要用户登录会话。'],
    en: ['Delete encrypted vault objects', 'Deleting encrypted private vault objects requires a signed-in user session.'],
  }],
  ['tasks:access', {
    'zh-CN': ['访问任务接口', '进入共享任务接口，查看或取消任务时仍需对应权限。'],
    en: ['Access task endpoints', 'Access shared task endpoints, with separate permissions for viewing and canceling tasks.'],
  }],
  ['tasks:start', {
    'zh-CN': ['启动后台任务', '启动后台任务时会检查此权限，是否可调用取决于具体入口。'],
    en: ['Start background tasks', 'This permission is checked when starting background tasks; availability depends on the endpoint.'],
  }],
  ['tasks:read', {
    'zh-CN': ['查看任务状态', '查看本人启动的任务及其状态。'],
    en: ['View task status', 'View tasks you started and their status.'],
  }],
  ['tasks:cancel', {
    'zh-CN': ['取消任务', '取消本人启动且可取消的任务。'],
    en: ['Cancel tasks', 'Cancel eligible tasks you started.'],
  }],
  // The vault entry is session-only. Storage capabilities above govern ciphertext.
  ['private-vault:use', {
    'zh-CN': ['使用私密空间', '私密空间操作需要用户登录会话。'],
    en: ['Use the private vault', 'Private vault operations require a signed-in user session.'],
  }],
  // src/plugin-management.js and src/platform-dashboard.js
  ['plugins:develop', {
    'zh-CN': ['管理和开发插件', '插件管理和开发操作需要用户登录会话。'],
    en: ['Manage and develop plugins', 'Plugin management and development operations require a signed-in user session.'],
  }],
  ['dashboard:manage', {
    'zh-CN': ['编辑看板', '编辑看板需要用户登录会话。'],
    en: ['Edit dashboard', 'Editing the dashboard requires a signed-in user session.'],
  }],
])

const messageKey = (permission, part) => `credentialPermission.${permission}.${part}`
export const credentialPermissionMessages = Object.fromEntries(['zh-CN', 'en'].map(locale => [locale,
  Object.fromEntries([...permissions].flatMap(([permission, copy]) => [
    [messageKey(permission, 'label'), copy[locale][0]],
    [messageKey(permission, 'description'), copy[locale][1]],
  ])),
]))

export function describeCredentialPermission(key, t) {
  if (!permissions.has(key)) return { label: key, key }
  return { label: t(messageKey(key, 'label')), key, description: t(messageKey(key, 'description')) }
}
