# Docker 策略契约

该模块由受信任的 Docker 管理插件调用。入口需先使用宿主认证和权限机制检查当前调用者。镜像拉取、容器创建与启停应由管理员权限保护。普通业务插件通过宿主管控的动作使用能力。宿主应独占 Engine 连接及配置。

## 请求校验

| 动作 | JSON 参数 | 策略 |
| --- | --- | --- |
| 拉取镜像 | `{ image }` | 必须精确匹配受信任启动配置 `allowedImages` 中的一项，含显式标签或 `@sha256:<digest>` |
| 创建容器 | `{ image, name }` | 同一镜像许可表，名称为 2–128 个 ASCII 字符且符合 Docker 命名规则 |
| 启动、停止或重启 | `{ id }` | 使用完整容器 ID 并在执行前重新检查受管身份。仅运行中的容器可重启 |
| 移除 | `{ id }` | 只移除已停止的受管容器。调用引擎时禁用强制移除和卷删除 |
| 删除镜像 | `{ id }` | 仅由管理员在独立引擎中删除许可表内的单标签镜像。已停止和运行中的容器引用都必须为空。使用完整镜像 ID，关闭强制删除及父镜像清理 |

默认许可表为空。许可表使用原样字符串逐项比较。仅在验证 Engine 所报告的镜像引用时归一 Docker Hub 的简写，例如 `alpine:3.20` 和 `docker.io/library/alpine:3.20`。创建使用已检查的完整本地镜像 ID，防止检查后标签被重新绑定。创建策略要求镜像没有声明 Docker `VOLUME`，并固定非 root 用户、禁用网络、只读根文件系统、移除 capabilities 以及限制 CPU、内存、进程数和日志文件。

`miot_central` 永远保留。启用 NAS 的 Docker 写动作前，受信任的宿主配置必须显式提供 `vendorContainerId`，即厂商容器由 64 个小写十六进制字符组成的完整 ID。该 ID 在厂商容器改名后仍参与保护。省略 ID 时仍可读取设备和 Docker 状态。若厂商更新替换了容器，宿主配置需要更新为新容器的完整 ID。

没有配置 NAS 适配器时，可在宿主配置文件中把 `device.docker.standalone` 设为 `true`，连接独立的本机 Colima 实例。该模式要求 `device.docker.socketPath` 对应当前系统账户的 `~/.colima/<profile>/docker.sock`，并在 `rootBudget` 中指定 `colimaProfile`、Docker 的 `rootPath` 及两项可用容量下限。写入前校验 Docker 报告的数据目录，并在指定虚拟机内检查该目录的文件系统容量。镜像许可表和受管容器的约束同样适用。

`protectedIdentities` 可额外保护名称、别名、完整 ID 或由 4–64 个十六进制字符组成的 ID 前缀。名称检查忽略大小写，并识别 DNS 短名称。检查覆盖 Engine 列表中的名称与可用别名，以及最新 inspect 中的容器名、主机名、网络别名、DNS 名称和已知 Compose / Swarm 身份标签。启停动作还要求容器拥有 `io.cordiss.managed` 标签，且标签值与 `managedLabelValue` 相符，默认值为 `device`。

同进程 Cordis 插件依赖契约依赖宿主信任。身份重查与不可变 ID 缩短动作检查窗口。拥有 Engine 权限的外部客户端仍能同时修改容器别名或标签。Docker 20.10 不提供可从插件原子提交的条件启停。

## 响应投影

| Engine 数据 | 返回字段 |
| --- | --- |
| 状态 | `status`、`engineVersion`、`osType`、`architecture`、`containers`、`runningContainers`、`images` |
| 镜像 | `id`、`tags`、`digests`、`sizeBytes`、`createdAt`（Unix 秒） |
| 容器 | `id`、`names`、`image`、`state`、`managed`、`protected` |
| 数据卷、网络 | `id`、`name`、`driver`、`scope`、`createdAt`、关联容器和引用数量。网络另显示 `internal`、`ipv6` |

详情返回经校验的状态、时间、健康和网络模式等元数据。日志需要管理权限，且仅可读取未受保护的受管容器，单次最多读取最后 500 行，输出限制为 256 KiB。

数据卷和网络为仅浏览器可用的 `docker:read` 动作，使用 Docker Engine 1.41 的只读接口。数据卷按卷名匹配容器的命名卷引用，网络按完整网络 ID 匹配容器配置。关联结果也包括已停止的容器。引擎缺少关联字段或容器查询失败时会标记关联数据不完整。列表最多展示 250 个资源，详情最多展示 8 个已确认的关联容器，引用数量仍包含全部已确认的关联。宿主机路径、驱动参数、IPAM 和引擎标签均不进入响应。

镜像详情通过完整镜像 ID 匹配容器引用。若引擎没有为每个容器报告完整的镜像 ID，返回已确认的关联并标注关系可能不完整，拒绝删除。申请删除时先检查，分派任务前再检查并重新授权。Docker 允许通过其他客户端并发改标签，因此独立引擎应由受信任宿主管理。

资源标签页读取运行中容器的 CPU、内存、进程数、网络流量和磁盘 I/O。每次请求返回一份引擎采样，缺失的读数为 `null`，网络和磁盘数值是累计字节量。界面仅在资源标签可见且浏览器页面处于前台时定时读取。

Docker 状态的 `managementAvailable` 表示引擎配置允许拉取、创建、启动和重启，`stopAvailable` 表示配置允许停止和移除。若容器同时为 `managed` 和 `protected`，界面应禁用其所有管理操作。服务端按调用者权限和引擎实时状态重新检查每次请求。

| 错误码 | HTTP 状态 |
| --- | --- |
| `invalid_input` | 400 |
| `image_not_allowed`、`image_volume_not_allowed`、`protected_container`、`unmanaged_container` | 403 |
| `container_name_in_use`、`image_reference_mismatch` | 409 |
| `nas_not_configured`、`docker_not_configured` | 503 |
| `docker_vendor_identity_unconfigured`、`docker_host_not_configured` | 503 |
| `invalid_engine_response`、`engine_timeout` | 503 |
| `device_timeout`、`docker_preflight_timeout` | 504 |
| `docker_insufficient_space` | 507 |

表中状态是动作接口的响应。写操作提交任务后，预检中的磁盘空间不足、读取超时和配置问题分别记录为任务失败代码 `task_insufficient_space`、`task_timed_out`、`task_configuration_invalid`、`task_limits_unavailable` 或 `task_dependency_unavailable`。任务查询接口成功响应并返回任务的失败状态与代码，异常原文不会进入任务结果。已派发的写请求结果不明时记录 `task_outcome_uncertain`，后续只读取状态。

写入策略使用合成 Engine 数据测试。数据卷和网络也可用实际 Engine 做只读验证。验证容器配置在 ARM64 与目标 NAS 的 cgroup、内核和 Engine 上均能生效属于真机验收。
