# CordisS 统一凭证契约 v1

身份 SQLite 是平台、模型和代理凭证的签发及验证权威。业务插件继续持有模型分配、额度账本和代理资源绑定。外部服务授权由各连接适配器管理。

| 类型 | 签发方 | 使用入口 | 可回取 |
| --- | --- | --- | --- |
| `platform-api` | `identity` | 宿主受保护 API 和已授权动作，沿用 `ckey_` | 仅签发、轮换响应 |
| `model-api` | `model-services` | 模型网关已声明的头格式，沿用 `cgk_` | 仅签发、轮换响应 |
| `proxy-subscription` | `proxy-services` | 原订阅下载路径中的 `p-` 值 | 本人通过受权会话主动查看 |
| `proxy-connect` | `proxy-services` | 已授权节点和代理 HTTP/CONNECT Basic 连接 | 仅代理订阅生成端取配对材料 |
| `<plugin-id>.<type>` | 明确获准的独立插件 | 由插件声明的受众和资源入口，使用 `ccv1_` | 仅签发、轮换响应 |

宿主授予 `credentials: 1`，SDK 针对当前插件和中心实例绑定 `ctx.credentials`。SDK 暴露同步 `subject`、`group`、`list`、`get`、`issue`、`issueBatch`、`resolve`、`rotate`、`rotateBatch`、`rename`、`setDisabled`、`revoke`、`revokeBatch`、`reveal`、`adoptLegacy`、`recordUsage` 和 `usage`。`resolve` 必须根据已匹配的协议入口选类型；插件可另约束 ID 或资源 ID。失败及不可用直接阻断调用。`subject` 是使用当时的活跃身份和有效组。管理会话与凭证所属主体各有一套检查，只有旧无主模型凭证在导入时允许 `subjectId: null`。

额外插件在 manifest 声明 `credentials:provider` 并获得宿主安装授权后，可使用 `ctx.credentials.registerType(localName, {label, personal})`。权威保留完全限定类型、发行者和显示元数据，仅活动插件能使用其作用域。保留类型和其他插件的 ID 不接受注册或操作。个人页从服务端类型清单发现已获准的类型，通用插件无需修改身份 UI。

摘要 DTO 使用稳定 `id`、`type`、`issuer`、`subjectId`、`resourceId`、`name`、权限上界、毫秒时间、停用、撤销及 `generation`。个人管理以认证会话和归属为准，插件通过 `registerPersonal` 提供 `canIssue`、`issue`、`manage`、`usage`。管理回调由插件执行相应业务授权；宿主复核回调激活和记录归属。个人用量读取归属 ID 下的安全字段，按游标分页；审计和实际 Token 用量分别维护。普通列表、详情和审计不返回秘密。个人签发成功但会话随后失效或贡献卸载时，宿主只补偿撤销本次实际签发的那一条。轮换提交后旧密钥即失效。如响应中断，重新登录后可按同一 ID 再次轮换，旧密钥不复活。模型网关、代理订阅的 HTTP 审计由宿主记录已识别凭证的响应结束和中断。解析请求体时就拒绝的请求还未识别凭证。代理数据面使用对应类型记录通过连接授权的事件。

模型授权合并用户与有效组正向授予。业务侧对调用使用当前模型范围及凭证上界，未获授权的新用户默认无可用资源。用户显式额度覆盖同指标的组默认值，选择优先级最高的适用组，同优先级取更严格的有限上限，额度不叠加。每位用户的多把 Key 共用用户账本，密钥可以有额外上限。额度预留及结算由模型插件负责。`pluginState.revision()` 轻量查询同事务提交的状态版本，`readWithRevision()` 获取同一行的版本与解密快照。模型流式响应使用版本匹配的业务缓存，每块仍重新解析凭证和活动主体，版本查询或实时鉴权失败时关闭。外部计费集成可作为将来独立的授权来源。

## 切换与恢复

1. 同一发布版本准备包含凭证 v1 的宿主、身份、模型、代理及浏览器包。模型与代理的 manifest 版本必须高于已有包且保留可更新的安装授权。先使用合成状态走完整验证，确认两插件进入 `ACTIVE` 后才对外切换。这项迁移要求同一数据目录只有一个服务实例。
2. 在保留原身份 ID、插件状态和已安装设置的前提下准备一致的切换前备份，包括身份 SQLite、插件状态及对应加密材料和配置。身份 schema v11 在一个事务中保留原 `ckey_` 摘要、可见 ID 和历史审计关系。用于旧接口投影的表只承担组上界、兼容轮换信息和旧审计外键，原有摘要会从该表替换为无用途的随机值。
3. 旧持久安装包可能仍需升级。新版宿主拒绝缺 v1 标记的模型和代理后端。使用同一发布包的插件管理更新功能，保留已安装配置，再启用新版。升级期间保持流量隔离，直至两插件完成迁移和验证。应用 UI 和服务端使用同一构建。
4. 模型和代理各自先向中央提交幂等导入，再写本模块迁移标记和清除旧验证材料。导入后重试只匹配最初摘要及归属，既有 `generation`、停用和撤销由中央维持。失败时保留原域账本与绑定数据并拒绝需要凭证的调用，修复后重试。相同旧 ID 不得被新签发替换。
5. `identity/identity.sqlite.credential-key` 与 `identity/identity.sqlite` 及其 SQLite 附属文件一起停机备份。密钥文件为 `0600`。中心验证数据库与密钥的配对，缺失或错配会停止使用，不会生成代替文件或混写不同密钥的材料。恢复同代副本后再恢复服务。Google Drive 仍随完整数据目录保留，其加密状态依赖原 `plugin-state/master.key`。凭据日常撤销不通过恢复全量旧盘快照实现。初次业务迁移及流量切换之前，可撤回未启用的候选包；切换后采用同契约版本向前恢复，保留最新的凭证状态。已撤销凭据需要新的签发记录才可再获得授权。恢复旧业务快照也只能通过原归属导入校验，由当前中央凭证状态决定后续调用。

对外保留旧网关、订阅地址、头格式和路由。切换前后验证旧合法请求、错误受众、并发轮换/撤销、反代日志脱敏和业务用量归档。真实部署须用 HTTPS。日志记模板和稳定 ID，代理 URL、认证头和用户内容应在宿主及外部反代上排除。

## 离线操作命令

使用已经构建的可信候选目录，保留上一发布目录的代码与依赖。以原服务系统账号执行，预留完整数据副本所需空间。`PREVIOUS`、`RELEASE`、`DATA`、`STAGE` 是实际绝对路径，其中 `STAGE` 尚不存在且在源数据和两个发布目录之外。下面是部署指引，隔离验收使用合成目录。

```sh
node "$RELEASE/scripts/credential-cutover.mjs" prepare --offline \
  --data "$DATA" --previous-release "$PREVIOUS" --release "$RELEASE" --stage "$STAGE"
node "$RELEASE/scripts/credential-cutover.mjs" selection --stage "$STAGE"
```

停止旧服务和任务写入后执行 `prepare`。脚本把源数据目录及 SQLite 附属文件、加密密钥、已安装设置和旧修订保存在一致的副本中，并在副本内暂存两份已验证的 v1 插件修订。原发布目录与原数据仍保留。保持现有受保护配置和环境，在流量隔离且外部任务暂停的条件下，使用选择记录中的候选发布目录和数据目录启动并完成迁移，验收后停止候选进程。

首次公开使用前如果验证失败，停止候选进程后可执行 `restore --offline --stage "$STAGE"`，从选择记录中的原发布和原数据恢复。遇到缺失或错配的加密密钥，先取得同次停机快照的原配套文件。公共切换使用以下命令。

```sh
node "$RELEASE/scripts/credential-cutover.mjs" publish --offline --stage "$STAGE"
node "$RELEASE/scripts/credential-cutover.mjs" selection --stage "$STAGE"
```

`publish` 要求候选身份库已经迁移为该版本身份插件的当前 schema（此版本为 v12）。它持久切换原数据路径和候选发布默认 `data` 路径到同一份新权威数据，并私有归档旧数据。发布途中出现进程中断时，离线按日志重试 `publish`。未封存的发布也可以用 `restore` 还原原路径。日志未完成时 `selection` 会拒绝给出启动路径。之后服务配置固定使用候选发布目录，`CORDISS_DATA_DIR` 若已配置可继续使用现在转向同一份数据的原路径，未配置时使用候选默认 `data`。保留其它环境变量、登录配置、端口和源地址。备份或 NAS 迁移时先解析数据目录的实际路径，复制整个权威目录及配套密钥文件。发布封存后恢复应继续使用当前身份数据库，避免把归档旧库作为线上数据源。

### 当前项目目录作为候选发布

若候选发布是当前项目根目录，可设 `RELEASE` 为该根、`DATA` 为 `$RELEASE/data`，将前一发布的旧代码、锁定依赖和构建产物保留于独立的 `PREVIOUS`。在停机窗口内准备两份构建，并把 `STAGE` 放在三者之外。最新文件工作区的变更需要保留，身份详情只需要导航补丁中的窄修复。

保留服务管理器注入的受保护环境。在隔离迁移阶段，工作目录设为候选根，数据覆盖设为暂存目录。这里的命令用于离线迁移，已有环境和端口由实际部署入口继续管理。

```sh
cd "$RELEASE"
CORDISS_DATA_DIR="$STAGE/data" node src/main.js
```

停止候选进程后执行 `publish`。当 `DATA` 就是 `$RELEASE/data` 时，只需落地同一个永久入口。发布成功后，常规启动从 `$RELEASE` 运行 `node src/main.js`，沿用现有环境。默认路径和曾显式配置的原 `DATA` 都指向新库，不依赖临时覆盖。

首次启用之前故障时，停止候选进程并执行 `restore`。用 `PREVIOUS` 自己的依赖启动旧代码，显式指向已恢复的原数据目录。

```sh
node "$RELEASE/scripts/credential-cutover.mjs" restore --offline --stage "$STAGE"
cd "$PREVIOUS"
CORDISS_DATA_DIR="$DATA" node src/main.js
```

发布封存后继续使用现有权威数据和兼容代码。模仿 NAS 迁移时复制解析后的真实数据树，不将旧数据归档用作正常启动目录。
