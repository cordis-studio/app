# CordisS 私密空间上传助手（macOS）

面向使用者的命令见[私密空间上传 Skill](../../plugins/private-vault/handbook/SKILL.md)。在本机 GUI 登录用户下安装一次。部署者从可信源码使用 macOS 13.3 或更高版本、Command Line Tools 和项目已安装的 Node 构建依赖执行：

```sh
python3 clients/vault-upload/install.py --origin https://你的站点:端口 --ca /可信位置/局域网根证书.pem
```

使用受系统信任的 HTTPS 站点时可省略 `--ca`。安装器先验证目标的 TLS 身份及健康响应，编译并本机签名 App，把站点和可选的公有 CA 固定在二进制中。助手位于 `~/Applications/CordisS Vault Upload 2.app`，CLI 链接位于 `~/.local/bin/cordiss-vault-upload`，当前用户的 LaunchAgent 由 launchd 按请求启动。`--build-only /路径/新名称.app` 只构建。首次访问局域网时，请在 macOS 的「本地网络」提示中允许 CordisS Vault Upload 连接站点。如果系统正在等待确认，安装仍然保留，确认后可重试 `health`。已有 v1 助手时给安装命令加 `--upgrade`。安装器先验证新版助手，再原子切换 CLI；旧进程可完成在途上传。

## 运行边界

- Mac 客户端和助手均检验对端签名哈希，并使用当前用户的本地 XPC 通道。命令交付的是已打开的只读普通文件描述符。助手不按客户端指定的路径替它读取文件，也不开放 TCP 监听。
- 助手通过其固定 HTTPS 站点自行登录，只在内存中保有账号会话。账号登录与私密空间解锁使用独立的 AppKit 安全输入窗。私密空间密码进入助手专有的离线 WebKit 内容世界，由随二进制签名的既有 Vault 客户端解锁；真实密码与解密材料不经过 CLI、对话、公开网页或服务端。私密空间的原密文端点继续要求真实用户会话并逐次验证主体。
- 授权绑定账号会话、请求标签和目标目录。CLI 在其用户私有票据目录缓存可撤销的随机上传令牌；主密钥只驻留于助手。相同 OS 用户下的进程不是互相隔离的安全主体。应信任本机系统和安装来源，勿将票据或本机账户交给不可信用户。
- SDK 用弹窗输入的密码验证对应空间的规范封套，助手在授权时固定该空间的加密索引和目标目录。使用 `--choose-space` 可显式更换空间。同名拒绝。时间到即拒绝新文件和空闲授权，仅保留在途文件的描述符、精确长度及完成该次事务所需的解锁状态。单实例按文件串行，等待中的文件在真正开始前再验时限。手动撤销、断线、账号撤权或源文件在读取期间改变时不会把普通失败当作成功；已经交给服务端的提交在通信中断后需要由用户核对。
- 未指定时长时取 30 分钟和估算值中的较大值。估算按实际字节数除以上传速度，再乘 1.25，加两分钟，向上取整到分钟。首次使用每秒 1 MiB 作估计，后续把至少 1 MiB 的成功上传计入本次进程的速度估计。用户指定的有效期直接预填，弹窗可调整。时限从解锁成功时起算。
- CLI 只报告自己的上传回执和有限的错误码。清单、已有文件内容、账号会话和解密密钥不返回至 CLI。助手退出后所有上传授权失效。

定向集成检查使用临时 CordisS、合成密码、独立签名和独立 launchd 服务。它通过实际的 AppKit 安全输入控件、XPC、Web Crypto 和 NAS 同款密文接口验证授权、到期收尾和回读。测试专用输入驱动不编入正式 App：

```sh
node --test test/vault-upload-integration.test.mjs
```

原生组件参考 [Apple 安全输入框](https://developer.apple.com/documentation/appkit/nssecuretextfield)、[WebKit 隔离内容世界](https://developer.apple.com/documentation/webkit/wkcontentworld) 和 [本地 XPC 连接](https://developer.apple.com/documentation/foundation/nsxpcconnection)。
