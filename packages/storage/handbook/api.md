# 个人文件接口

使用平台 API Key 发送 `Authorization: Bearer <平台 API Key>`；不要把 Key 放进对话、URL 或公开日志。先请求 `GET /v1/plugins/identity/me`，用响应中的 `principal.id` 替换 `{ownerId}`。调用需要 `storage:access` 以及对应操作的权限。

- 列根目录：`GET /v1/plugins/storage/user/{ownerId}/entries`。
- 列子目录：在同一请求加上 `?parentId={directoryId}`，值取自上一层列表中 `kind` 为 `directory` 的条目。
- 读取文件：`GET /v1/plugins/storage/user/{ownerId}/entries/{fileId}/content`，成功响应为二进制流，带有 `Content-Length`。

列表响应是条目数组，包含 `id`、`parentId`、`name`、`kind` 和 `size`。使用服务返回的 ID 访问内容。401 时核对凭证，403 时核对主体、命名空间和读取权限，404 时重新列出父目录。

## 上传与整理

以下操作需要 `storage:write`，以及用户对具体操作的委托：

- 创建目录：`POST /v1/plugins/storage/user/{ownerId}/entries`，JSON 为 `{"name":"目录名","parentId":null}`；在子目录中创建时传对应目录 ID。
- 上传文件：`POST /v1/plugins/storage/user/{ownerId}/files?name={编码后的文件名}&parentId={目录ID}`，根目录省略 `parentId`；`Content-Type: application/octet-stream`，请求体直接发送文件字节。curl 可用 `--upload-file`。成功返回 201 和新条目。
- 重命名或移动：`PATCH /v1/plugins/storage/user/{ownerId}/entries/{id}`，JSON 可包含 `name` 和 `parentId`；传 `parentId:null` 移到根目录。省略字段表示保持原值。

## 回收站

- 列出回收站：`GET /v1/plugins/storage/user/{ownerId}/trash`，需要 `storage:read`。
- 移入回收站：`POST /v1/plugins/storage/user/{ownerId}/trash`，JSON 为 `{"id":"条目ID"}` 或 `{"ids":["条目ID"]}`；需要 `storage:read` 和 `storage:delete`。
- 恢复条目：`POST /v1/plugins/storage/user/{ownerId}/trash/{id}/restore`，JSON 为 `{}`；需要 `storage:read` 和 `storage:write`。也可以向 `/trash/restore` 提交 `{"ids":["条目ID"]}` 批量恢复。

上述权限还须包含 `storage:access`。平台 Key 撤销或授权变化后，未提交的回收站操作不会继续。永久删除和清空回收站仍需要本人登录网页操作。

这些操作只针对该账号的个人文件区。移动到私密空间需要本人在授权页输入目标空间密码，步骤见[私密空间 Agent Skill](/docs/raw/private-vault/SKILL.md)。普通文件接口中的底层 DELETE 与界面回收站不是同一操作，不应把它当作可恢复删除。写入结果不明时先重新列目录核对，再决定是否重试。
