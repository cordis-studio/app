# Agent 查看代理状态

使用当前用户的平台 API Key，至少配置 `actions:discover` 和 `device:read`。本机受管理代理还要求 `plugins:develop`；服务只会出现在已授权的用户范围内。先请求 `GET /v1/actions`，以当前响应为准，Key 不要写入对话或公开日志。

向 `POST /v1/actions/proxy-services.services` 发送 `{"input":{}}`，从结果中选择 `services[].id`。然后可向以下动作提交 `{"input":{"service":"服务ID"}}`：

- `proxy-services.status`：状态、版本和可见分组。
- `proxy-services.nodes`：节点及提供者状态。
- `proxy-services.runtime`：运行模式和监听设置。
- `proxy-services.node-view`：当前用户的节点显示偏好。

这些接口只读，不返回控制器密码或订阅凭据。Agent Key 不能通过这些动作切换节点、更改路由或关闭连接；需要这些操作时由用户在网页完成。403 表示权限或服务范围不符；服务不可用时，状态接口在 `state` 中报告，其他查询可能返回 503。请求期间授权被撤销时，不会返回已读取的状态。
