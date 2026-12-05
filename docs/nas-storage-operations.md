# NAS 存储与恢复

普通 Linux 和 NAS 部署先参照 [Linux 部署说明](linux-deployment.md)。数据迁移参照 [数据迁移说明](nas-data-migration.md)。请根据自己的设备、挂载、账号和文件权限配置路径；不要把个人网络地址、照片目录、密钥或实际配置提交到仓库。

`scripts/cordiss-release/storage` 包含针对既有加密卷、Docker 数据根和相册桥接的恢复辅助程序。这些程序不会创建加密卷，需要部署者先完成设备配置并验证挂载、所有权、服务与备份。恢复涉及真实数据，先在隔离环境验证，不能假设某台设备的参数适用于其他设备。有关配置见 [恢复辅助程序说明](../scripts/cordiss-release/storage/README.md)。
