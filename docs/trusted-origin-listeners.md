# 请求来源与受控监听器

> 本页记录尚未合入当前 NAS 版本的双 Unix socket 候选方案。当前版本使用单一 Host 入口和受信 HTTPS 代理证明，不支持本页的 `trustedListeners`、`loopbackOrigins`、`passkeyOrigins` 或 `oidcOrigins` 配置；不要照此示例配置线上服务。

一个 Host 使用同一个数据根和两套权限隔离的 Unix socket。以下只是合成示例，实际 IP、端口、网关 UID/GID、授权域名与部署目录由运维在隔离验证后明确配置：

```json
{
  "trustedListeners": [
    { "protocol": "http", "socketPath": "/run/cordiss-ipc/http/app.sock", "gid": 61082,
      "origins": ["http://192.0.2.10:3000", "http://nas.local:3000"] },
    { "protocol": "https", "socketPath": "/run/cordiss-ipc/https/https.sock", "gid": 101,
      "origins": ["https://192.0.2.10:8443", "https://nas.local:8443"] }
  ],
  "passkeyOrigins": ["https://nas.local:8443"],
  "oidcOrigins": ["https://nas.local:8443"],
  "googleCallbackOrigin": "https://nas.local:8443"
}
```

每个来源必须是规范、准确的 HTTP(S) origin，并且只出现在协议匹配的 listener。`passkeyOrigins` 是显式开关，须为受信 HTTPS listener 中有效的 WebAuthn RP 域名，不能是 IP 或公共后缀；证书及 DNS 仍须由 TLS 网关和客户端实际验证。`oidcOrigins` 是显式已注册回调来源；Google 授权的 `googleCallbackOrigin` 若配置，也必须属于相应可信来源，生产模式必须 HTTPS。未配置不应推导为当前浏览器 Host。

由受信部署者预建两个不同的目录，属主为 Host UID、组为各自专用网关组，权限 `02710`；两个组必须不同。Host 持有数据根生命周期锁后使用私有 umask 创建 socket，验证 owner、继承的组、类型及 inode，再设为 `0660`。网关只能遍历和连接自己的目录，不可写目录、不可使用 Host UID、对侧网关组或 DAC 绕过能力；同 UID 或有 socket 访问权的进程属于信任边界。父目录不可被不可信主体替换。残留 socket 只有在安全目录、预期属主/组/模式、无活跃 listener 和 inode 未变化时回收；仍须部署流程保证旧版不遵守数据根锁的写者已经停止。

网关固定上游 socket、验证对应的 Host authority，并将 `X-Cordiss-Client-IP` 无条件替换为该请求的真实 `$remote_addr`，不能保留或追加客户端同名头。Host 对每个请求验证该内部头恰好一项、为无 scope 的 IPv4/IPv6 地址，然后绑定进请求视图；缺失、重复、畸形拒绝。Host 不依赖 `Forwarded` 或 `X-Forwarded-*`，插件视图也不暴露它们。直接 TCP 模式只使用连接的实际对端地址，不信内部头。

双 socket 全部绑定并完成权限验证后 Host 才进入 ready，关闭开始即进入 drain。分别向两个 socket 的 `/v1/status` 以该入口允许的 Host 和单个有效 `X-Cordiss-Client-IP` 发送无凭据 GET，两个均返回 200 才能说明 Host 双入口就绪。它不证明网关、TLS、证书、Google 或其他外部服务可用。

旧单 HTTP 模式可明确绑定 `0.0.0.0` 或 `::`；只能提供已配置的 HTTP origin，信任传输始终为 HTTP。仅靠 HTTP 反代或 `X-Forwarded-Proto` 无法建立 HTTPS 信任，旧 HTTPS 反代须迁移到受控 socket 或另行实现有证据的实际 TLS 入口。

本机开发可单独配置 `allowLoopbackSecureContext: true`，并以 `loopbackOrigins` 列出同端口的 `http://localhost:<port>` 与 `http://127.0.0.1:<port>`，用于实际绑定 127.0.0.1 的 listener；绑定 ::1 则可配置 localhost 和 `[::1]`。这两个 origin 有独立会话。只有插件动作或路由也明确设置 `requireHttps: true, allowLoopbackHttp: true` 时才允许开发例外；普通 HTTP 的要求 HTTPS 操作仍拒绝。TCP 本身不能阻止其他本机进程转发端口，部署者须确保该开发入口不被不可信进程或网络代理暴露；本机可连接者及其转发者属于信任边界。生产双 socket 模式禁止该例外。
