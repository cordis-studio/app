# 从完整源码发布到 NAS

工具从选定的 **Git 提交完整导出仓库**，使用 `Dockerfile.nas` 构建镜像；不生成或应用源码补丁。`.dockerignore` 排除数据、依赖缓存、测试和演示宿主等不应进入运行镜像的内容。构建使用提交内容，不会覆盖或自动包含工作区未提交的改动；结果会标明工作区是否有未提交的跟踪文件。

```sh
# 本机完整构建，随后在 NAS 载入并验证候选；不切换服务。
python3 scripts/cordiss-release/release.py --target nas --prepare-target

# 真实发布：审核数据迁移及旧镜像兼容性后，执行备份和受控切换。
python3 scripts/cordiss-release/release.py --target nas --execute --rollback-compatible

# 检查一次运行的本机记录。
python3 scripts/cordiss-release/release.py --target nas --status /path/to/runDirectory
```

默认构建 `HEAD`；`--ref <提交>` 可指定其他提交。正常发布前请确认所需改动已提交，且数据迁移后旧镜像仍能读取现有数据。工具检查当前镜像、挂载、活动任务、SFTP 策略和健康状态；切换前再次检查任务，创建冷备份及独立副本，使用受控检查点和旧镜像恢复。状态未知时不盲目重试。冷备份不包含 NAS 照片原件。

本机私有配置默认位于 `~/.config/cordiss-release/profile.json`，保存最近成功的版本记录、NAS 私有上下文和构建缓存位置；它们不进入 Git 或镜像。完整切换及发布后检查成功后才原子更新最近版本；仅构建或失败不会替换成功记录。`--profile` 可指定另一份私有配置。目标机的控制逻辑是仓库中的固定脚本，设备路径和身份由私有参数提供，不读取旧发布目录中的脚本。

依赖优先使用按锁文件摘要核验的本机 npm 缓存，缺少时可从锁文件中的 HTTPS 来源补充；不会读取 npm 用户凭据配置。旧静态哈希资源仅是可选浏览器兼容缓存，不作为源码：不存在时仍可从 Git 构建。运行时基础镜像缓存不存在时，Dockerfile 使用固定的官方 Node 基础镜像并通过签名校验安装系统依赖。缓存只用于提速，不要求保留某次演练目录。

已安装且与上次受信内置包 revision 一致的仓库插件，会在启动时使用新镜像中的对应构建；插件记录、配置、启用状态和旧安装包不变。仓库外插件或独立更新过的不同 revision 不会被覆盖。维护阶段会核对可见的受管理插件 revision；失败时停止切换并按安全检查点恢复。涉及插件权限、配置 schema 或持久数据迁移的变更仍需先审核。

仅需本机构建时可用 `--build-only`；没有本机目标配置时需提供 `--certificate-sha <网关证书 SHA-256>`，并可用 `--docker-context`、`--runtime-base` 指定构建环境。旧静态缓存缺失时，已打开的旧页面可能需要刷新。已知演示账号和 SFTP 映射标记会被拒绝，但普通源码中所有可能的凭据仍需代码审核。
