# 查询任务结果

任务提交响应中包含 `taskId` 时，使用拥有该任务的主体对应的平台 API Key，并带上 `Authorization: Bearer <平台 API Key>`。

已知自己的任务 ID 时，请求 `GET /v1/plugins/tasks/status?id={taskId}`，所需权限为 `tasks:read`。需要列出自己的任务时，用 `GET /v1/plugins/tasks/user/{ownerId}/items`；该入口还需要 `tasks:access` 和所在命名空间的读取授权。

任务详情包含 `id` 和 `status`。`queued`、`running` 或 `cancelling` 表示尚未结束，可以稍后再查。`succeeded` 时读取返回的 `result`（如有），`failed` 或 `interrupted` 时读取 `error.code`，`cancelled` 表示任务已取消。提交请求超时后，先查已有任务，再决定下一步。
