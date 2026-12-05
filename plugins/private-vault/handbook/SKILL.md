---
name: cordiss-private-vault-upload
description: 用标准 HTTPS 和限时只写 token，把 Agent 所在设备上的文件上传到用户用密码选定的 CordisS 私密空间。适用于任意能连接 NAS 的设备。
---

# 通过 HTTPS 上传到私密空间

## 可转发的任务

> 把「本机文件的绝对路径」上传到我的 CordisS 私密空间。需要授权时，请打开官方授权页，把核对码告诉我，等我自己输入密码和选择有效期。上传成功后告诉我文件名和字节数。

使用此文档所在站点的 HTTPS 源站。所有调用都是普通 HTTP 请求，上传正文是原文件字节。调用端只需能访问 NAS。接口的机器可读说明见同目录的 [OpenAPI 原文](openapi.json)。

## Agent 应怎样执行

1. 确认用户指定的源文件和目标目录。目录默认为所选空间的根目录 `/`。同一任务、同一站点和同一目录可复用已有 token。用户说「换个空间」时重新申请。旧空间已开始的传输仍归旧空间。不同用户或不同会话应各自授权。
2. 没有 token，或上传返回 `401 authorization_required`，向响应里的 `authorization_endpoint` 创建请求。填实际文件名、字节数、可辨认的会话标签和目录。用户指定时长时传 `ttl_seconds`。否则省略，网页会建议至少 30 分钟，并按大小及估计速度留 25% 加两分钟余量。
3. 把 `verification_uri` 和 `user_code` 给本人。可用桌面浏览器时，主动用系统默认浏览器打开该地址，把页面交给用户。远程或无桌面的会话直接给可点击链接，用户可在同一局域网的另一台设备授权。核对 HTTPS 源站与文档相同。**请用户自己在网页核对请求方和核对码，输入目标空间自己的密码，并确认有效期。不要在对话里询问密码或恢复码，不要代填、截图、读取输入框或提取登录 Cookie。**
4. 等待原请求，按 `interval` 秒轮询。用户允许后，只有发起请求的一方能用 `device_code` 领取 `access_token`。网页这时可以关闭。授权和上传接口均不接收私密空间密码。真实 token 和设备码放在当前会话专用的私有文件或凭据存储里，避免回显到对话、URL 或共享日志。
5. 每个文件分配一个新的 32 位小写十六进制请求 ID。用 token 和 `curl --upload-file` 提交文件。收到 `uploaded:true`，核对 `bytes` 后再报告成功。收到确认前始终保留本地原件。

## 可直接执行的示例

下例使用 curl 和 Python 3 标准库。也可以用任何支持 HTTPS 的客户端。先将 `CORDISS_SITE` 设为自己的 CordisS HTTPS 地址，并把文件路径换成用户实际指定的路径。可按需设置 `VAULT_FOLDER`、`AGENT_LABEL` 和 `TTL_SECONDS`。

```sh
SITE="${CORDISS_SITE:?Set CORDISS_SITE to your CordisS HTTPS address}"
API="$SITE/v1/plugins/private-vault/agent"
FILE='/本机/要上传的文件.pdf'
VAULT_FOLDER=${VAULT_FOLDER:-/}
AGENT_LABEL=${AGENT_LABEL:-文件上传会话}
umask 077
RUN=$(mktemp -d)
python3 - "$FILE" "$VAULT_FOLDER" "$AGENT_LABEL" "${TTL_SECONDS:-}" > "$RUN/request.json" <<'PY'
import json, os, sys
file, folder, label, ttl = sys.argv[1:]
body = dict(client=label, folder=folder, name=os.path.basename(file), size=os.path.getsize(file))
if ttl:
    body['ttl_seconds'] = int(ttl)
print(json.dumps(body))
PY
curl --noproxy '*' -fsS -H 'Content-Type: application/json' --data-binary @"$RUN/request.json" \
  "$API/requests" -o "$RUN/challenge.json"
python3 - "$RUN" "$SITE" <<'PY'
import json, pathlib, re, sys, urllib.parse
run = pathlib.Path(sys.argv[1])
reply = json.loads((run/'challenge.json').read_text())
url = urllib.parse.urlsplit(reply['verification_uri'])
assert (url.scheme, url.netloc) == ('https', urllib.parse.urlsplit(sys.argv[2]).netloc)
assert re.fullmatch(r'/app/plugins/private-vault/authorize/[0-9a-f]{64}', url.path) and not url.query and not url.fragment
(run/'device.header').write_text('Authorization: Bearer '+reply['device_code']+'\n')
print('本会话工作目录', str(run))
print(reply['verification_uri'], reply['user_code'])
PY
```

打开刚才打印的授权链接并告知核对码。若工具每次启动独立 shell，请在后续调用恢复同一个 `RUN` 绝对路径、`API` 和 `FILE`。在可继续等待的进程中轮询这份申请，等本人操作完毕。

```sh
umask 077
while :; do
  STATUS=$(curl --noproxy '*' -sS -o "$RUN/token.json" -w '%{http_code}' -X POST \
    -H @"$RUN/device.header" "$API/token") || break
  case "$STATUS" in
    200) break ;;
    202) sleep 2 ;;
    *) break ;;
  esac
done
```

仅在 `STATUS=200` 时继续。以下脚本把 token 和请求头写入私有文件，只输出上传回执。

```sh
umask 077
python3 - "$RUN" "$FILE" <<'PY'
import json, pathlib, sys, urllib.parse, uuid
run, file = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])
token = json.loads((run/'token.json').read_text())['access_token']
(run/'access.header').write_text('Authorization: Bearer '+token+'\n')
(run/'name.header').write_text('X-Upload-Name: '+urllib.parse.quote(file.name, safe='')+'\n')
(run/'upload-id').write_text(uuid.uuid4().hex)
PY
curl --noproxy '*' --fail-with-body -sS -H @"$RUN/access.header" -H @"$RUN/name.header" \
  --upload-file "$FILE" "$API/files/$(cat "$RUN/upload-id")"
```

同一 token 传下一份文件时换文件名头和请求 ID。**重试同一次传输时沿用同一个 token、文件、文件名头和请求 ID**，不要重新执行生成 ID 的步骤。成功返回 201，确认先前已完成的重试返回 200 和 `replayed:true`。文件名头使用 UTF-8 百分号编码，普通磁盘文件的长度由 curl 提供。对已知长度的分块请求可另传 `X-Upload-Size`。

## 生命周期与失败处理

- token 只对授权的账号、空间和目录新增文件。到期后新的上传返回 401。到期前服务端已受理的那一份仍可传完。NAS 重启、账号退出、停用或权限收回后应重新授权。明确撤销会停止在途传输。
- 用户拒绝时停止，领取结果为 `403 access_denied`。待批准请求有效 10 分钟，过期返回 410。文件上传前若需选择另一个空间，请新建请求，让用户重新输入对应密码。
- `409 upload_in_progress` 表示同一请求还在传，稍后用原 ID 重试。`409 upload_id_conflict` 表示该 ID 已用于不同的文件信息。提交结果不明且原 token 已过期时，先请所有者核对文件，再决定是否重传。`507 capacity` 需要处理实际存储容量或配额。
- NAS 在内存里接收 HTTPS 原始字节，逐块加密后才写入持久存储。回执表示密文已提交。打开目标空间时自动登记到文件列表，无须再次传输文件。重名保留两份，例如 `照片 (2).jpg`。若已授权的文件夹被删除，接收时会恢复原路径。若路径被同名文件占用，移走该文件后重新打开空间即可。
- 旧版创建的第二个空间需先在新版私密空间网页按原入口成功打开一次，登记后即可只用该空间自己的密码授权。账号登录和空间密码属于不同步骤。
- 用户可重新打开原授权链接撤销，也可由发起方执行 `curl --noproxy '*' -fsS -X POST -H @"$RUN/access.header" "$API/revoke"`。取消尚未批准的请求时换成 `device.header`。撤销后删除本会话不再使用的私有凭据文件。
- LAN 设备需能验证站点 HTTPS 证书。使用私有 CA 时，可给 curl 传 `--cacert /可信来源/局域网根证书.pem`。上传凭据仅发往原 HTTPS 源站。
