# 设备与 Docker 的只读动作

使用平台 API Key 和[平台动作协议](/docs/raw/platform/actions.md)。先 `GET /v1/actions`，从发现结果中选择与所需观测相符的动作。

| 若目录中存在该 ID | 输入 | 输出中的数据 |
| --- | --- | --- |
| `device.status` | `{}` | `result.health`、`result.storagePools` 和当前设备指标 |
| `device.docker-status` | `{}` | `result.engine` 中的引擎状态及容器数量 |
| `device.containers` | `{}` | `result.containers[]` 中的名称、镜像和运行状态 |
| `device.images` | `{}` | `result.images[]` 中的镜像 ID、标签和大小 |

通过 `POST /v1/actions/{id}` 提交 `{"input":{}}`。设备读取需要 `device:read`，Docker 读取需要 `docker:read`。驱动不可用时可能返回 503；把错误码一起报告。
