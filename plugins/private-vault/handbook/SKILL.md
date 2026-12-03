---
name: cordiss-private-vault-upload
description: 在已安装 CordisS 私密空间上传助手的 Mac 上，从其他会话向用户密码选中的空间和目录新增本地文件，由所有者在独立弹窗批准限时授权。
---

# 上传本地文件到私密空间

使用文件所在 Mac 上的 `$HOME/.local/bin/cordiss-vault-upload`。助手使用本机登录的图形会话。向用户确认本地文件和空间内的目标目录。省略 `--folder` 表示所选空间的根目录，指定的子目录须已存在。

## 执行

1. 运行以下命令确认助手可用。返回的 `origin` 应与用户要使用的 CordisS 站点一致。`ready` 表示助手可用，上传授权在下一步检查。

   ```sh
   "$HOME/.local/bin/cordiss-vault-upload" health
   ```

2. 首次上传时，由用户在 Mac 弹窗输入目标空间自己的密码。一个密码选中一个空间，同名目录分别属于各自的空间。后续默认复用本会话的有效授权。用户说「换个空间」「这次让我选空间」或明确要使用另一个空间时，在本次 `put` 加 `--choose-space`。它会重新弹窗，原空间正在上传的文件继续传到原处。密码和空间编号都不作为命令参数。

   用户没有指定有效期时省略 `--ttl`。按文件实际大小和速度估算，建议至少 30 分钟。下面以已经存在的「收件箱」为例。

   ```sh
   "$HOME/.local/bin/cordiss-vault-upload" put "/绝对路径/文件.pdf" --folder "/收件箱"
   ```

   用户明确要求两小时时，在同一命令加 `--ttl 2h`。支持正整数 `s`、`m`、`h`、`d`，例如 `90s`、`45m`。最终以所有者在弹窗确认的值为准。重用授权不会滚动续期。显式改为更短的剩余时长可以立即收窄；要求延长已有授权时需本人重新确认。

3. CLI 默认从 `CODEX_THREAD_ID` 区分请求会话。其他客户端缺少该变量时，用 `--session <本次任务的稳定标签>`，后续同一任务沿用这个标签。令牌由 CLI 自动取用。收到 stderr 事件 `{"event":"approval_required"}` 时，提醒用户去 Mac 上的 CordisS 授权窗操作，**继续等待原命令**。账号登录和私密空间解锁由本人完成。密码和恢复码只在可信客户端中处理；工具参数、聊天和终端输出都不接收这些秘密。

4. 等待进程完成。成功 JSON 含 `uploaded: true`、`bytes`、`name`、`folder` 及 `expires`（Unix 秒），核对大小再报告。授权仅限本实例、该账号、会话和所选空间的指定目录内新增文件。到期时已受理的那一份文件仍可加密、收完并提交；到期后新增文件会触发重新授权。多个文件逐个调用即可。

可信客户端的 JavaScript SDK 在已登录的 CordisS 账号下调用 `createVaultClient({ request }).unlockSpace(password, { signal })`，返回密码所对应的文件空间。通过 Agent 上传使用上述 CLI 和本机密码窗。

## 遇到问题

- `cancelled` 或 `credentials`：用户取消或解锁失败。停止本次任务，让用户决定是否重试。
- 旧版第二个空间在更新后的网页里按原入口成功打开一次后，就能单独凭该空间密码上传。首个空间和新版新建的空间可直接使用。
- `authorization_changed` 表示排队中的上传遇到了另一次空间选择。请用户确认该文件的目的地，然后用 `--choose-space` 再发起。
- `ambiguous_password` 表示旧数据中有空间使用了相同密码。请所有者在网页用对应的恢复码改为独立密码，再上传。
- `folder_missing`：请核对目标目录或由用户在私密空间创建后再试。`duplicate`：目标重名，请用户选择新文件名。
- `account_denied`：请核对 CordisS 账号和私密空间权限。`helper_unavailable`：检查这台 Mac 的上传助手是否已安装并在当前登录用户下注册。
- 连接中断、`conflict` 或提交结果不确定时，请用户在私密空间核对目标文件，再决定是否重试。上传助手不提供浏览、下载、覆盖和删除接口。

要撤销该会话在指定目录的授权：

```sh
"$HOME/.local/bin/cordiss-vault-upload" revoke --folder "/收件箱"
```

如果使用了 `--session`，撤销时指定相同标签。所有者也可以在 Mac 菜单栏的上传助手中撤销全部授权。在另一台设备上工作时，需要该设备有受信任的本地助手和可用的图形会话。
