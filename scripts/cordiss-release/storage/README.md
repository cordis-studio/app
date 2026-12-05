# NAS 恢复辅助程序

这里的恢复程序针对已经配置完成的环境，不能初始化磁盘、加密卷、Docker 或相册桥接。先阅读 [NAS 存储与恢复](../../../docs/nas-storage-operations.md) 与各设备的文档，在隔离环境验证。设备型号、文件系统、挂载时序和权限各不相同；旧的归档迁移及卷初始化辅助脚本仍是特定设备的历史工具，不能假设它们适合其他 NAS。

## 使用自己的参数

以 [nas-recovery.example.json](nas-recovery.example.json) 为字段示例，在设备上创建自己的私有配置。替换示例卷 ID、挂载位置、Docker 数据目录、服务名、相册目录、用户及组 ID，并填入实际镜像 ID 和文件 SHA-256；示例中的全零值不可直接用于生产。配置文件须为 root 所有的普通文件、权限 `0600`，且不能是符号链接。不要提交真实配置。

将 `nas_recovery_config.py` 与使用它的脚本放在同一目录，确保脚本和配置只有管理员能修改。每个程序都必须显式接收配置文件的绝对路径：

```sh
python3 nas_boot_recovery.py /etc/cordiss/nas-recovery.json
python3 nas_local_photo_reconcile.py /etc/cordiss/nas-recovery.json
python3 nas_photo_boot_guard.py /etc/cordiss/nas-recovery.json
```

相册桥接的 `roots` 按顺序映射到容器中的 `/roots/0`、`/roots/1` 等。单独提供给桥接服务的 `bridge.json` 的 `locations` 必须使用同一顺序及对应 ID，例如：

```json
{"version":1,"locations":[{"id":"album","root":"/roots/0"},{"id":"backup","root":"/roots/1"}]}
```

`photo` 中的镜像使用经核对的 `sha256:` 镜像 ID；`guard` 记录 timer、service、恢复脚本和配置读取模块的实际 SHA-256。更新受保护文件后，应重新核对并更新私有配置中的哈希。恢复脚本保持挂载、属主、容器标签和网络隔离检查；无法验证时不继续。是否适配目标 NAS，必须在目标系统另行验证。
