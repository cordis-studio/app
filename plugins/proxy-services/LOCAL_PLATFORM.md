# 本机系统代理与登录启动

这两项能力仅在宿主操作者配置 macOS 驱动后开放。系统代理针对宿主机中明确指定的一项网络服务，登录启动针对运行 CordisS 的 macOS 用户。网页中的请求不能指定系统命令、文件路径、网络服务或目标端口。

## 驱动部署

在带 Xcode Command Line Tools 的 macOS 宿主上，从 CordisS 项目根目录构建辅助程序。将它安装到稳定的绝对路径，并限制可写权限。通过 sudo 使用时，辅助程序及其真实路径上的各级目录均须归 root 所有，且不得由组或其他用户写入。

```sh
xcrun swiftc -O plugins/proxy-services/macos-local-proxy.swift -o /absolute/staging/cordiss-proxy-helper
```

两个功能均须在启动 CordisS 的环境中设置 `CORDISS_PROXY_MACOS_HELPER`，指向上述已安装的辅助程序。仅使用登录启动时可将其安装在当前用户拥有的受保护目录。

## 系统代理

- 配置 `CORDISS_PROXY_SYSTEM_SERVICE_ID` 为宿主选定的 macOS 网络服务 UUID，用与系统报告一致的大小写。可在 `/usr/sbin/scutil` 中执行只读的 `show State:/Network/Global/IPv4`，从 `PrimaryService` 找到当前主要 IPv4 服务的 ID。网络位置变化后，操作依旧只限原先选择的服务。
- 为 CordisS 自管内核配置固定 `CORDISS_PROXY_MANAGED_PORT`。开启时需要有效的回环监听和已选择的可转发路由，指定网络服务也须在当前网络位置中可用。服务的 HTTP、HTTPS、SOCKS、自动配置等已有代理处于启用状态时，操作会报告冲突。
- 普通账户需要宿主管理员预先授权该程序。设置 `CORDISS_PROXY_SYSTEM_SUDO=1` 时驱动只用非交互 sudo 执行辅助程序的 `system-read UUID` 和 `system-exchange UUID` 两个固定操作。必须将管理员授予的权限限定在该辅助程序的绝对路径、明确子命令和相同 UUID。下面是匹配范围示例，`cordissuser`、程序路径和 UUID 应替换为本机对应值。

```sudoers
cordissuser ALL=(root) NOPASSWD: /Library/PrivilegedHelperTools/cordiss-proxy-helper system-read 00000000-0000-0000-0000-000000000000, /Library/PrivilegedHelperTools/cordiss-proxy-helper system-exchange 00000000-0000-0000-0000-000000000000
```

驱动仅设置该服务的 HTTP 与 HTTPS 代理，追加本机绕过项，并保留其他字段。恢复快照写入 CordisS 数据目录的私有文件 `proxy-services-local/system-proxy.json`。关闭系统代理时，需要当前字段仍与 CordisS 写入的值一致才能恢复。遇到后续外部修改，界面会显示冲突，且保留快照以便宿主操作者核对。启动参数、服务 UUID 和相关授权应在恢复完成前保留。每个 CordisS 数据目录应由一个运行中的实例使用。

进程被强制结束时可能来不及恢复。重新启动同一实例后，可在代理设置中关闭系统代理以使用现有快照恢复。状态读取使用只读查询。

[Apple SystemConfiguration API](https://developer.apple.com/documentation/systemconfiguration) · [Apple 代理配置键](https://developer.apple.com/documentation/systemconfiguration/proxies-entity-keys)

## 登录时启动 CordisS

在 macOS 13 或更高版本上，把 `CORDISS_PROXY_LOGIN_EXECUTABLE` 指向当前登录账户可执行的绝对路径脚本。路径和其真实目录不能由其他普通用户写入。脚本从 launchd 启动时没有交互式 shell 的初始化环境，需自行设置项目所需的环境，并以前台 `exec` 启动 CordisS。例如在已构建的部署中使用以下结构。

```sh
#!/bin/sh
set -eu
cd /absolute/install/cordiss
export CORDISS_SERVER_CONFIG=/absolute/private/cordiss.json
export CORDISS_PROXY_MANAGED_ENGINE=/absolute/install/mihomo
export CORDISS_PROXY_MACOS_HELPER=/absolute/install/cordiss-proxy-helper
export CORDISS_PROXY_LOGIN_EXECUTABLE=/absolute/install/start-cordiss
exec /absolute/install/node /absolute/install/cordiss/src/main.js
```

开启后写入该用户的 `~/Library/LaunchAgents/com.cordiss.proxy.<实例标识>.plist`。开关安排后续图形登录时启动，当前进程的生命周期独立。系统可要求在“系统设置 → 通用 → 登录项与扩展”中批准后台运行。界面显示系统报告的状态，磁盘已写入且等待注册时显示待生效。

[Apple LaunchAgent 加载机制](https://developer.apple.com/library/archive/documentation/MacOSX/Conceptual/BPSystemStartup/Chapters/CreatingLaunchdJobs.html) · [Apple 旧式 LaunchAgent 授权状态](https://developer.apple.com/documentation/servicemanagement/updating-helper-executables-from-earlier-versions-of-macos)

## 隔离复验

```sh
node --test test/proxy-local-platform.test.js
```

测试通过模拟系统驱动和临时目录验证授权、冲突、恢复、登录项文件及权限状态。macOS 上同时用系统的 `plutil -lint` 校验临时 plist。原生辅助程序可单独编译。测试无需改动本机网络服务或安装实际登录项。
