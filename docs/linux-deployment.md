# Linux 与 NAS 部署

CordisS 的宿主和插件可在 Linux 上以普通用户运行，支持 Node.js 22.13–22.x。部署前应在目标 NAS 上确认 CPU 架构、存储挂载和网络条件；不要将本机 `data`、密钥或配置打进镜像。

## 容器

在源码目录构建镜像，并指定浏览器实际使用的完整来源地址：

```sh
docker build -t cordiss:local .
docker volume create cordiss-data
docker run -d --name cordiss --restart unless-stopped \
  -p 127.0.0.1:3000:3000 \
  -e CORDISS_ORIGIN=https://cordiss.example.test \
  -v cordiss-data:/data cordiss:local
```

示例把容器端口绑定到 NAS 回环地址，供同机反向代理转发。`CORDISS_ORIGIN` 必须替换成浏览器实际访问的协议、主机和端口；当它是 HTTPS 地址时，应由反向代理提供 HTTPS。数据卷使用容器内普通用户（UID 1000）；如果挂载已存在的宿主目录，该目录须由对应用户拥有且权限为 `0700`，并具有读写权限。容器内路径只代表明确挂载的目录，不会自动获得 NAS 文件系统或 Docker 管理权限。

原生运行时默认只监听 `127.0.0.1`。部署者可用受信任的启动配置 `bindHost` 或环境变量 `CORDISS_BIND_HOST` 显式选择 `0.0.0.0`、`::` 或对应的回环地址，并设置 `CORDISS_ORIGIN`。容器镜像内部默认监听 `0.0.0.0`，是否暴露由端口映射和反向代理决定。

浏览器持久加密缓存只在宿主能确认安全传输时获得密钥；普通 HTTP 仍能在线浏览，但不启用持久缓存。对于使用本机 HTTPS 网关且应用进程本身绑定回环地址的部署，可配置私有网关证明：应用数据目录中的 `.trusted-https-proxy` 必须是应用 UID 拥有、权限为 `0400` 或 `0600` 的普通文件，内容为 32 个随机字节的无填充 base64url；HTTPS 网关必须覆盖 `X-Cordiss-Proxy-Proof` 请求头为相同的证明，且不能让外部客户端直接连接后端。配置文件和证明不得公开或写入日志。当前 NAS 的受控配置步骤见[发布工具说明](../scripts/cordiss-release/README.md)。单纯从容器内 `0.0.0.0` 映射端口到宿主回环地址，不能证明容器内部请求来自可信网关。

仅在直接绑定回环地址的本地开发环境，可在服务配置中显式设置 `allowLoopbackSecureContext: true`，或设置 `CORDISS_ALLOW_LOOPBACK_SECURE_CONTEXT=1`，允许 `http://localhost`、`http://127.0.0.1` 或 `http://[::1]` 使用加密缓存。不要在面向局域网的反向代理后启用此例外。

## 代理与平台能力

容器镜像内置固定版本的 Linux Mihomo；安装并启用代理服务插件后，CordisS 会按需启动托管服务。原生运行时需要提供与 Linux 架构匹配、由部署者信任的 Mihomo 可执行文件，并通过 `CORDISS_PROXY_MANAGED_ENGINE` 配置其绝对路径。服务以普通用户运行；默认不启用 TUN 或局域网监听。如果系统 DNS 返回 fake-IP，可由宿主操作者通过 `proxyDnsSocket` 启动配置或 `CORDISS_PROXY_DNS_SOCKET` 指向可信的本机 Mihomo Unix 控制器套接字；CordisS 会查询真实地址，仍只使用公网解析结果。没有该配置时继续使用系统 DNS，不依赖 macOS 或 Clash Verge。

### 可选：进程使用已授权的回环网关

**此方案仍是隔离候选，尚未在 NAS 部署或验收。** 部署前须先将新版代理插件升级到实际安装的插件快照，不能仅替换镜像中的内置源码。

此模式只配置 CordisS 进程，不更改 NAS 系统代理或 DNS。先以普通方式启动并启用代理插件，由管理员为专用用户和最小节点组创建分配；专用用户取得该分配的 Basic 用户名和连接密码。节点、组、规则、授权及撤销仍由代理插件管理；原有规则中的直连或拒绝保持生效。需要 Node.js 22.21 或更新的 22.x 版本。

将用户名和密码写入进程用户拥有的私有 JSON 文件，格式为 `{"username":"…","password":"…"}`；文件必须是普通文件且权限不高于 `0600`，不能是符号链接。对容器 UID 1000，宿主上的文件也须由该 UID 拥有。不要把真实内容放入镜像、Compose 文件、命令行或日志。入口每次启动生成独立的回环 TLS 身份，并在绑定临时认证守卫后启动 CordisS；守卫只在同一条 TLS 连接上验证证书及网关能力成功后才发送真实 Basic。应用及其子进程的代理环境使用该次启动专用的临时守卫凭据，不包含真实 Basic。能读取同 UID 私有文件或进程内存的进程及宿主管理员仍处于信任边界内。入口拒绝 HTTP 调试和 Node 预加载选项，避免记录代理认证头。

已使用宿主网络的部署可按需叠加如下配置。`CORDISS_EGRESS_FILE` 指向宿主的私有文件，`CORDISS_PUBLIC_ORIGIN` 是已配置的浏览器实际 HTTPS 来源；两者只设置路径和公开来源，不包含密码。回环端口应选择未占用的值。该示例只提供内部代理地址，不能作为其他设备的外部分享地址。

```yaml
services:
  cordiss:
    command: ["node", "scripts/start-private-egress.mjs"]
    environment:
      CORDISS_BIND_HOST: "127.0.0.1"
      CORDISS_PROXY_ENGINE: "/usr/local/bin/mihomo"
      CORDISS_PROXY_SUBSCRIPTION_ORIGIN: "${CORDISS_PUBLIC_ORIGIN:?Set the public HTTPS origin}"
      CORDISS_PROXY_GATEWAY_URL: "https://127.0.0.1:18443"
      CORDISS_PROXY_BIND_HOST: "127.0.0.1"
      CORDISS_PROXY_BIND_PORT: "18443"
      CORDISS_INTERNAL_EGRESS_FILE: "/run/cordiss-egress/credentials.json"
      CORDISS_EGRESS_NO_PROXY: "${CORDISS_EGRESS_NO_PROXY:-}"
    volumes:
      - type: bind
        source: "${CORDISS_EGRESS_FILE:?Set the private credential file path}"
        target: /run/cordiss-egress/credentials.json
        read_only: true
```

入口显式设置 Node 的进程代理，并保留回环地址及操作者明确配置的 `NO_PROXY` 例外。订阅 URL 更新和 Google 缩略图请求经授权网关复验目标地址及原域名规则；失效或不可达时不自动直连。缩略图的 DNS 回退还要求本机能解析并验证 DNS 服务的公网地址。订阅刷新失败会保留上次成功的节点。网关启动和节点准备需要时间，应用健康状态不等同于出站就绪。宿主网络下的回环端口可被其他本机进程访问，守卫的临时凭据限制其使用；还需在启用前核对自有内核保存的局域网监听设置。

回滚时先按组织的变更流程撤销专用分配，确认该凭据无法再转发；撤回入口覆盖并使用原启动方式需要重新创建应用进程。不要用旧身份库覆盖较新的撤销记录。若仅撤回进程代理，订阅更新恢复原先的直连方式，应先确认网络和规则允许。

从现有实例迁移账号、文件和授权时，先参照 [NAS 数据迁移](nas-data-migration.md)保留完整数据目录、身份数据库及插件状态密钥，并留意模型服务托管代理的跨平台限制。

macOS 的系统代理和登录启动驱动仅用于 macOS。Linux/NAS 应由其服务管理器、反向代理和网络环境管理启动与系统网络，不会自动套用 macOS 的网络设置。真实 NAS 的文件权限、磁盘、架构、网络和代理连通性仍需在目标设备上验收。
