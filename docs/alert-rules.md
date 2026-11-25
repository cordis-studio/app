# 告警规则

在“设置 → 通知 → 告警规则”管理规则。预制的 CPU、内存和数据卷规则与自定义规则使用同一脚本执行器；预制规则通过阈值、持续时间和冷却时间配置。原来的内存告警会迁移为内存规则，并保留启用状态、阈值、持续时间、冷却时间与上次告警时间。CPU 和数据卷规则默认关闭；数据卷是 CordisS 数据目录所在的文件系统。

自定义规则使用 JavaScript，可在脚本中读取 `metrics`、`parameters` 并调用 `notify`：

```js
if (metrics.cpuPercent !== null && metrics.cpuPercent >= 90) {
  notify({ title: 'CPU 告警', body: 'CPU 使用率持续过高', priority: 'critical' })
}
```

`metrics` 包含 `sampledAt`、`cpuPercent`、`memoryPercent`、`memoryIncludesCache`、`storagePercent`、`downloadBytesPerSecond` 和 `uploadBytesPerSecond`。不可用的数值为 `null`。`parameters.threshold` 是规则阈值。`notify` 的 `title`、`body` 必填，`priority` 可为 `info`、`warning` 或 `critical`；默认 `warning`。系统按规则的持续时间和冷却时间发送告警给拥有 `device:read` 的用户，紧急通知继续使用已有的邮件设置。

规则仅允许拥有 `identity:subjects:manage` 和 `plugins:develop` 的登录用户管理。脚本以运行 CordisS 的操作系统账户在独立进程中执行，可以使用该账户可访问的文件和网络；进程不继承服务的环境变量，运行时间最多 5 秒，脚本输出不写入服务日志。测试会实际执行脚本，但不会发送平台通知；脚本自身的其他操作仍会执行。最多保存 40 条规则，同一规则在一次检测中最多接收 4 次 `notify`，每次检测至多发送一条通知。

宿主每隔约 5 秒使用最近的采样执行已启用的规则。检测失败或超时不会发送告警，并在规则列表显示执行失败；规则更改或停用后，进行中的旧检测结果不会发送。服务重启后冷却时间继续生效，持续时间从新的采样开始计算。
