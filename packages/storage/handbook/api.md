# 列出和读取个人文件

使用平台 API Key 发送 `Authorization: Bearer <平台 API Key>`。以当前用户已知的账号 ID 替换 `{ownerId}`。调用需要 `storage:access` 以及对应个人命名空间的读取权限。

- 列根目录：`GET /v1/plugins/storage/user/{ownerId}/entries`。
- 列子目录：在同一请求加上 `?parentId={directoryId}`，值取自上一层列表中 `kind` 为 `directory` 的条目。
- 读取文件：`GET /v1/plugins/storage/user/{ownerId}/entries/{fileId}/content`，成功响应为二进制流，带有 `Content-Length`。

列表响应是条目数组，包含 `id`、`parentId`、`name`、`kind` 和 `size`。使用服务返回的 ID 访问内容。401 时核对凭证，403 时核对主体、命名空间和读取权限，404 时重新列出父目录。
