# Agent 查看代理状态与切换节点

使用当前用户的平台 API Key，至少配置 `actions:discover` 和 `device:read`。本机受管理代理还要求 `plugins:develop`；服务只会出现在已授权的用户范围内。先请求 `GET /v1/actions`，以当前响应为准，Key 不要写入对话或公开日志。

向 `POST /v1/actions/proxy-services.services` 发送 `{"input":{}}`，从结果中选择 `services[].id`。然后可向以下动作提交 `{"input":{"service":"服务ID"}}`：

- `proxy-services.status`：状态、版本和可见分组。
- `proxy-services.nodes`：节点及提供者状态。
- `proxy-services.runtime`：运行模式和监听设置。
- `proxy-services.node-view`：当前用户的节点显示偏好。

上述查询不返回控制器密码或订阅凭据。代理设置中的「允许授权 Agent 切换节点」默认关闭。管理员主动开启后，带 `plugins:develop` 和 `device:read` 的平台 Key 才能发现并调用 `proxy-services.select`。保存设置会重新加载代理插件，可能暂时中断代理连接。仅按用户明确要求提交 `{"input":{"service":"服务ID","group":"分组","node":"目标节点","expectedCurrent":"当前节点"}}`；当前节点为 null 时传 `null`。先从状态读取当前值，收到 409 表示选择已变化，应重新核对，不能盲目覆盖。

Agent Key 不能通过这些动作更改路由设置或关闭连接。403 表示权限或服务范围不符；服务不可用时，状态接口在 `state` 中报告，其他查询可能返回 503。请求期间授权被撤销时，不会返回已读取的状态。
