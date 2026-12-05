# Agent 下载到个人文件

使用当前用户的平台 API Key，授权至少包含 `actions:discover`、`tasks:start`、`tasks:read`、`storage:access` 和 `storage:write`。先通过 `GET /v1/actions` 确认当前 Key 能发现 `downloads.start`；来源限制可通过 `downloads.settings` 查询。不要在对话或日志中输出 Key，带签名的下载链接也应按凭据保护。

向 `POST /v1/actions/downloads.start` 发送 `Authorization: Bearer <平台 API Key>` 和 JSON `{"input":{"url":"https://example.org/file","name":"file.bin"}}`。可加入个人文件目标目录的 `parentId` 和期望的 64 位十六进制 `expectedSha256`。响应 `result.taskId` 可用于查询进度；只有已完成且校验通过的内容才会提交到当前用户的个人文件区。

本机服务只接受允许的公网 HTTP(S) 直链；部署者可配置来源白名单。链接不允许携带用户名或密码。查询 `GET /v1/plugins/tasks/status?id={taskId}` 并检查 `status`，详情见[任务接口](/docs/raw/tasks/api.md)。授权在传输期间被撤销时，尚未提交的文件不会写入目标目录。若提交结果不明，先核对任务和目录，再决定是否重试。
