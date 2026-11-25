# CordisS 本地存储与任务服务

Node.js 22.12+ ESM 独立工作包。存储与任务使用 Node 标准库和操作系统文件锁，Cordis 集成锁定上游 4.0.0-rc.13。Linux 需要 `/usr/bin/flock`（util-linux）；macOS 需要可执行的 `/usr/bin/python3` 和其标准库 `fcntl`。缺少依赖时拒绝启动。

```sh
npm ci --ignore-scripts
npm test
```

测试使用临时目录、合成身份和合成数据。本包的生产入口适配主项目的授权动作和 HTTP 路由。交付包括共享文件选择器及任务进度组件可使用的表单/列表接口，无新增页面、组件、导航或可见文案。

## 宿主组合

`@personal-platform/storage` 提供宿主使用的 `createStorageRuntime({ dataDirectory, quotas?, shutdownTimeoutMs? })`。该实例持有 `storage`、`tasks` 与 `close()`。下例中的 `host`、`httpResponse` 与身份实例由主项目组合。

可信宿主配置的数据根目录可使用符号链接。`prepareStorageDataDirectory(dataDirectory)` 创建缺失的根，解析真实路径，并检查解析前后指向同一私有目录；宿主应在打开其他数据服务前调用一次，并将返回路径用于整套服务。根目录的实际路径及父目录必须由可信宿主保护；根内的 `storage`、`tasks` 和文件仍遵循原有链接校验。

```js
import { createStorageRuntime } from '@personal-platform/storage'
import { storagePlugin } from '@personal-platform/storage/cordis'
import { createStorageRoutesPlugin, createTaskRoutesPlugin } from '@personal-platform/storage/routes'

const runtime = await createStorageRuntime({ dataDirectory, quotas })
const verifyPrincipal = receipt => identityStore.refreshPrincipal(receipt)
await host.context.use(storagePlugin, { runtime, verifyPrincipal, getPluginScope })

await host.mountPlugin('storage', createStorageRoutesPlugin({
  respond: httpResponse, storage: runtime.storage, verifyPrincipal,
}))
await host.mountPlugin('tasks', createTaskRoutesPlugin({
  respond: httpResponse, tasks: runtime.tasks,
}))
```

宿主关闭时先停用存储及任务路由，从而取消进行中的传输，再等待 HTTP 排空和 `runtime.close()`。宿主持有的实例由宿主释放。若通过 `context.use(storagePlugin, { dataDirectory, quotas, verifyPrincipal, getPluginScope })` 直接打开实例，Cordis 停用时释放它。

- `verifyPrincipal(receipt) → Principal | null | Promise<Principal | null>` 需检验宿主签发身份的来源、时效和撤销状态，并返回当前有效权限。它应使用身份服务签发记录或等价校验。传入的票据保持原引用，便于身份服务按来源复查。
- `getPluginScope(useSiteCtx, verifiedPrincipal) → { id, permissions } | null | Promise<…>` 由宿主根据真实使用点查询挂载记录和授予能力，例如维护由挂载纤程索引的记录。系统根上下文与缺少真实记录的插件调用会被拒绝。挂载时的声明仅用于申请权限。
- Cordis 服务以调用时的身份权限与宿主投影的插件权限求交集。票据自带的 `plugin` 字段不参与投影。宿主可把显式允许的自身账户能力投影为 `tasks:start:user:<当前用户ID>` 等精确授权。
- Cookie 会话的认证及 CSRF 信号由宿主 HTTP／身份层校验。长任务需要在执行前复核外部动作授权并协作取消。存储在流结束、blob 已落盘、索引提交前复核当前凭据和写权限。复验回调运行于短事务的串行提交区，须调用独立的身份/授权服务，避免对同一存储实例重入。
- 插件依赖 `platformStorage`、`platformTasks` 或 `platformVaultStorage`，并从本身的 Cordis 上下文取得服务。底层对象、绝对路径与文件描述符由宿主掌管。文件读接口只提供包装流与公开条目元数据。Node 同进程插件仍处于可信代码边界。

## 文件和配额

身份形如 `{ id, kind: 'user' | 'service', permissions }`。权限是字符串数组或 Set。普通文件命名空间是 `user:<id>`、`service:<id>`、`plugin:<id>`。自己的用户/服务空间可使用通用能力，跨身份或插件命名空间需要完整精确能力，例如 `storage:read:plugin:media`。调用方只持有目录/对象 ID。

| 能力 | 方法 |
| --- | --- |
| `storage:read` | `list(principal, namespace, { parentId? })`、`read(principal, namespace, id)` |
| `storage:write` | `mkdir`、`write`、`replace`、`move`、`writeTree` |
| `storage:delete` | `remove` |
| `storage:quota` | `quota` |

`writeTree(principal, namespace, { parentId?, name, items, signal?, onProgress? })` 在当前用户空间新建完整目录树。每项用路径段数组 `path`、`kind` 及文件的 `Uint8Array` 数据 `bytes` 表达，可附 `updatedAt`。单次最多 1500 个条目、64 层和 64 MiB。覆盖已有同名条目会被拒绝。存储先核对配额并暂存字节，再复验当前授权并一次提交索引。失败或取消时清理未提交字节。暂存时的进度回调不可重入同一存储实例。

`parentId: null` 指向命名空间根目录，同目录名字使用 NFC 后全等判重。移动保留 ID，目标保持在原命名空间。删除要求目录为空。流式上传须提前声明精确字节数，支持 Node Readable、异步可迭代字节流和 AbortSignal。替换保留已有 ID，提交前对本次全部字节预留容量，既有读取可继续消费原版本。应用以 `await read(...)` 的 `{ entry, stream }` 为传输入口，并消费或销毁流。

```js
const quotas = {
  users: { alice: 64_000_000 },
  groups: { guests: 8_000_000, family: 32_000_000 },
  memberships: { alice: ['family'], bob: ['family', 'guests'] },
  namespaces: { 'plugin:private-vault': 128_000_000, 'service:cache': 16_000_000 },
  defaultBytes: 4_000_000,
}
```

个人限额覆盖所属组限额。多个组采用最小有效限额，未命中时使用默认限额，未配置默认值时 `limitBytes` 为 null。成员映射由宿主从受信来源配置，随后按该实例的快照执行。配置更新由宿主安全关闭和重开。加密对象同时计入所属用户与插件空间总量，普通文件与加密对象共享预留。容量回包包含 `usedBytes`、`reservedBytes`、`limitBytes`。这些是逻辑载荷字节。磁盘元数据、已解除引用但有旧读取流的文件和等待清理的孤儿占用由操作系统另外结算。

## 共享 UI 的路由输入

存储路由挂在 `/v1/plugins/storage/<kind>/<namespaceId>` 下，需要宿主入口 `storage:access` 及上表对应的对象操作权限。路径参数只传逻辑 ID。省略 `parentId` 时使用根目录。二进制写入使用 `Content-Type: application/octet-stream`，长度由 `Content-Length` 或分块上传的 `X-Upload-Size` 确定。两个值同时存在时需要相等。目录/移动表单由宿主 JSON 解析并限制 16 KiB。

| 方法与相对路径 | 输入和返回值 |
| --- | --- |
| `GET entries` | 可选 query `parentId`，返回条目数组 |
| `POST entries` | JSON `{ parentId?, name }`，返回新目录，201 |
| `POST files` | query `name` 和可选 `parentId`，二进制流，返回新文件，201 |
| `GET entries/:id/content` | 文件字节流和 Unicode 附件名 |
| `PUT entries/:id/content` | 新文件字节流，返回原 ID 的更新条目 |
| `PATCH entries/:id` | JSON `{ parentId?, name? }`，返回更新条目 |
| `DELETE entries/:id` | 成功返回 204 |
| `GET quota` | 返回配额和当前预留 |

任务路由挂在 `/v1/plugins/tasks`。自身空间使用 `GET status?id=<taskId>`，入口权限 `tasks:read`。共享列表使用 `GET <kind>/<namespaceId>/items`、`GET <kind>/<namespaceId>/items/:id`、`POST <kind>/<namespaceId>/items/:id/cancel`，取消表单 JSON 为 `{}`，入口权限 `tasks:access`，同时检查实际的 read 或 cancel 能力及任务所有权。HTTP 响应、JSON 解析及连接生命周期沿用主宿主协议。上传只使用宿主投影的请求头、字节迭代器和 `request.signal`。状态模块从现有共享组件消费响应，无页面级文案变更。

### 个人文件的彻底删除

个人文件空间提供 `/v1/plugins/storage/user/<owner>/permanent-delete`：只接受文件属主的同源浏览器会话，要求 `storage:access`、`storage:read` 和 `storage:delete`。它不将内容移入回收站。

1. `POST prepare` 传 `{ ids }`，最多 100 个不同的文件或文件夹；返回 `{ snapshot, entries }`，其中 `snapshot` 是只保存在内存的临时不透明令牌。目录包含整个子树；重叠选择或相关写入尚未完成时拒绝。
2. 用户确认后，`POST commit` 传 `{ snapshot }`。源内容、名称、层级或祖先位置发生变化时令牌失效；提交在存储串行区与身份锁内重新校验权限，并以一次索引提交移除所有选中子树，返回 `{ deleted }`。不会逐项提交，也不会创建回收站记录。
3. 用户取消时，`POST cancel` 传 `{ snapshot }` 释放未使用的令牌。令牌在服务重启后失效，最长保留一小时。重复提交已消费的令牌返回冲突，客户端不能据此推断之前的结果。

提交索引后，服务严格尝试删除数据块并同步目录；正在读取的流可用已打开的文件句柄继续读完。回收站的 `DELETE trash/:id` 也使用同样的严格清理。若索引提交后数据块清理或响应失败，结果可能已生效，客户端应提示无法确认并刷新列表；未引用的数据块由下次启动恢复清理。该操作不是覆盖式安全擦除，也无法删除文件系统快照中的副本。

回收站 `DELETE trash/:id` 要求属主的同源浏览器会话和 `storage:access`、`storage:delete`，在索引发布点持身份锁重新校验，不额外要求 `storage:read`。底层受信任进程内 `purgeTrash` 不传认证回调的旧调用仍由调用方自行保证身份有效；传入 `refreshPrincipal` 或身份锁回调时，发布必须使用身份锁，缺少锁会拒绝提交。

### 清空回收站

`/v1/plugins/storage/user/<owner>/trash/empty` 的全部方法只接受属主同源浏览器会话，要求 `storage:access`、`storage:read` 和 `storage:delete`；提交时在身份锁内再次校验。快照覆盖该用户的完整未筛选回收站，不受页面筛选或 100 项多选限制。

1. `POST prepare` 传 `{}`，返回 `{ snapshot, count, entries, nextOffset }`。快照存于内存、最长一小时；`entries` 是首 100 条，字段与回收站列表相同。
2. `POST page` 传 `{ snapshot, offset }` 返回 `{ count, entries, nextOffset }`，每页最多 100 条，允许 0 至 `count` 的任意整数偏移。任何本用户回收站内容的新增、恢复、彻底删除或替换都会使快照失效，后续读取或提交返回 `409 conflict`；其他用户的变动不影响快照。
3. 用户确认后，`POST commit` 传 `{ snapshot }`，在一次索引提交中移除快照的全部条目并严格清理数据块，返回 `{ deleted }`。`POST cancel` 传 `{ snapshot }` 释放未使用的快照。空站可准备并安全提交，返回 `deleted: 0`。

快照在内存中保存所选回收站记录的引用数组，不复制文件数据；每份内存开销随条目数线性增长，页面最多投影 100 条。每用户最多保留四份未完成快照，新的准备会淘汰该用户最旧的一份；全局最多 256 份，达到上限时准备返回 `413 transfer_limit_exceeded`。快照在过期时自动释放；令牌只在请求体中使用，不是文件权限凭据。服务重启、过期或被淘汰后返回冲突，需重新准备。索引发布后清理或响应失败时结果不确定，客户端应刷新状态而不是重放令牌认定成功。

## 长任务

自身命名空间的精简入口为 `tasks.start(principal, { kind, run, signal? }) → taskId` 和 `tasks.get(principal, taskId)`，Docker 可直接复用。显式空间提供 `start(principal, namespace, {type}, run, {signal}?)`、`get(principal, namespace, id)`、`list`、`cancel`。需要 `tasks:start`、`tasks:read` 或 `tasks:cancel`，以及真实任务所有者。即使拥有共享命名空间能力，也只读取本人在该空间启动的记录。

工作函数接受 `{ signal, reportProgress }`。进度可为 `{ phase }` 或 `{ completed, total? }`，两种字段可并存。结果支持最多 64 KiB 的 JSON。运行错误保存通用状态码，结果由工作函数投影为调用方可见的业务数据。Docker 工作函数应传入插件自身的生命周期信号、检查执行时的动作授权，并在实际副作用前检查取消信号。

取消先发送信号。已确认完成的副作用可以报告成功。任务工作函数可使用固定异常代码 `task_insufficient_space`、`task_timed_out`、`task_configuration_invalid`、`task_limits_unavailable` 和 `task_dependency_unavailable` 报告可公开的失败原因，任务只保留代码。Docker 请求发出后若无法确认外部效果，使用 `task_outcome_uncertain`，任务将保留 `failed` 终态和该错误代码，即使取消信号已触发。运行中任务因进程中断而重开时标记 `interrupted`。任务不会自动重放，后续由调用方结合设备状态决策。关闭宽限期默认 5 秒，通过 `shutdownTimeoutMs` 配置。超时的 worker 与持久化脱离，任务落盘为 `interrupted`，之后的进度与结果无法改写记录。该期限约束可让出事件循环的 worker 等待时间，任意进程内同步代码、阻塞磁盘和已发出的外部副作用仍由运行环境决定。

## 私密空间对象提交

`platformVaultStorage.version` 为数字 1。通过 `open({ ownerId, principal })` 获得 `get/begin/stage/commit/abort`。宿主兼容旧的 `open({ ownerId })` 时，可在 `storagePlugin` 的 `vault.getPrincipal` 传入无参数请求上下文钩子。受控句柄每次调用都重取配置的请求凭据、验证当前身份和插件能力，并要求用户 ID 与 ownerId 一致。默认命名空间 `plugin:private-vault`。每位用户在同一插件空间中拥有独立分区。普通文件树省略这些对象。

- `begin()` 返回 64 位小写十六进制事务句柄。对象 ID 是 64 位小写十六进制，`root` 仅用于 `get` 和 `commit`。每个对象 1 字节至 2 MiB。
- `stage({ transaction, id, data })` 暂存新对象并保留容量。暂存内容在发布前不可读。原有对象 ID 与重复暂存 ID 会冲突。
- `commit({ transaction, id, expected, data, remove? })` 以当前头版本 CAS，`expected: null` 表示首次创建，发布暂存块、写入新头、移除指定旧块用同一目录索引提交。移除还需 delete 能力。替换索引前再次检查当前身份及插件能力。缺配额映射为 `capacity`，版本冲突为 `conflict`。
- 客户端遇到 CAS 冲突后可 `abort(transaction)`、重读头并选择下一步。退出或中途异常应 abort，闲置超过 30 分钟的暂存由下次访问回收。每用户最多 8 个待提交事务，全局最多 128 个，每事务最多暂存 8192 个对象。服务关闭或重启会回收未提交数据。
- 传入的密文与加/解密策略由私密空间插件处理。生产 HTTP 在真实身份已认证后调用此能力，并按允许列表将 provider 的 `conflict`、`capacity`、`unavailable` 转为自身传输协议的错误。

## 磁盘与迁移

- `protocol.js` 与 `protocol.d.ts` 定义本模块版本和公共接口。其运行时可独立于 Cordis 与持久化加载。
- `cordis.js` 是按宿主票据和 use-site 交集授权的服务入口。`runtime.js` 供宿主编排本机实例。`routes.js` 向宿主注册 HTTP 入口。`test/fixtures/standalone-http.js` 用于独立传输行为验证。
- `storage.js`、`objects.js`、`tasks.js` 处理命名空间、权限、配额和状态转换。`local-storage-driver.js`、`disk.js` 管理目录、租约、原子文件替换、同步和清理。`vault-storage.js` 把私密空间 1 版接口映射到同一个对象目录。
- 数据目录由服务用户私有，权限为 0700。遵守此协议的宿主在打开身份、插件状态和收件箱前持有数据根及 `storage`、`tasks` 的独占锁。内核锁随持有进程退出释放，不依赖容器 PID 或 PID 命名空间。各目录中的 `.cordiss-writer.lock` 是固定锁文件，必须保留；运行期间不得删除、重建或替换，也不得移除 writer 标记。锁目录及其父目录只能由可信主体修改。此锁不约束未接入协议的旧宿主、独立身份初始化／密码重设工具或直接访问数据库的程序；迁移期间须全部停止。
- 旧版 `writer-<pid>-<uuid>.lease` 不包含 PID 命名空间身份，出现时新版默认拒绝启动，不用当前 PID 判断它已失效。旧版不理解内核锁，新旧版不能安全地同时使用同一数据目录，包括在不同容器或 PID 命名空间中。升级或回滚前须停止全部旧版写入者及自动重启器并核验它们确实停下，先保存一致的完整数据快照。若还留有旧租约，在服务离线时对数据根、`storage` 和 `tasks` 中存在旧租约的每个目录分别执行：

  ```sh
  node packages/storage/scripts/migrate-legacy-leases.mjs \
    --all-old-writers-and-restarters-stopped /absolute/store/directory
  ```

  该选项是操作者对停机状态的明确声明，程序不能自动验证所有旧写入者已停止。工具持有新版内核锁后将有效的旧空租约及锁文件设备号／inode 不匹配的有效新版租约归档到 `.cordiss-legacy-writer-leases/`；未知或异常文件会保留并导致失败。异常退出后复制到另一文件系统、重挂载或重启可能改变设备号／inode；若遗留新版租约，须在确认所有写入者已停后归档。宿主清理失败时保留根锁至进程退出；任务关闭超时可以分离不配合的 worker，因此 `close()` 返回本身不证明旧进程或外部副作用已结束。切换前还须确认旧进程退出，并检查可能已发出的远程任务。
- 普通文件与私密空间对象默认保存到 v2 目录。v1 文件目录可读取，首次成功修改即升级为 v2。未知、缺失但已有载荷、或不一致的目录会拒绝启动并保留载荷。任务使用独立的 v1 快照文件。
- blob 同盘暂存，文件数据与目录条目同步后再原子换索引。读取索引可见的是提交前或提交后的版本。可见但未确认目录同步时服务拒绝继续访问，保留恢复需要的前后 blob。重启验证引用后回收未提交的暂存和无引用 blob。一次提交可包含多对象。跨独立数据目录没有原子提交协议。
- 需要提供正确的本机文件锁、原子替换和同步语义；网络／共享盘以及小米 NAS CFS/FUSE 不应假定满足这些条件。备份可在服务关闭后复制完整数据目录，恢复时保留一致的数据库、密钥、对象和已安装状态。
