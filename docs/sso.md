# 配置单点登录

CordisS 使用 OpenID Connect 授权码流程。登录只请求 `openid` 范围。每个本机账号由用户主动验证当前密码后关联，CordisS 用提供者的发行方、客户端 ID 和签名后的主体标识识别账号。本地用户组和权限继续生效。 [OpenID Connect Core](https://openid.net/specs/openid-connect-core-1_0.html)

## 配置提供者

1. 在身份提供者中创建 Web 应用。启用授权码流程、PKCE S256 和签名 ID Token。
2. 登记 CordisS 的回调 URL。以浏览器打开 CordisS 的固定来源作为前缀，后接 `/v1/plugins/identity/sso/callback`。本机默认来源为 `http://localhost:3000`。
3. 在 `CORDISS_SERVER_CONFIG` 指定的 JSON 文件中配置 `oidcProviders`。将客户端密钥注入 CordisS 进程环境，再重启本机服务。

```json
{
  "oidcProviders": [
    {
      "id": "team",
      "label": { "zh-CN": "团队账号", "en": "Team account" },
      "issuer": "https://login.example.com",
      "clientId": "cordiss",
      "clientSecretEnv": "CORDISS_OIDC_CLIENT_SECRET",
      "clientAuth": "client_secret_basic"
    }
  ]
}
```

`issuer` 填写提供者公布的发行方地址，CordisS 从该发行方发现授权、换取令牌和签名公钥的端点。提供者的发现文档需要声明支持 `S256`。`clientAuth` 可按提供者设置选择 `client_secret_basic`、`client_secret_post` 或用于公共客户端的 `none`。设置 `clientSecretEnv` 时默认使用 `client_secret_basic`。公共客户端依靠 PKCE，省略密钥环境变量。

提供者端点使用 HTTPS。本机集成测试可显式为某个提供者设置 `allowLoopbackHttp: true`，此时 CordisS 的公开来源和允许的 HTTP 端点须使用回环主机。

## 关联和使用

1. 先用本机账号登录，打开「我的 → 登录与安全」。
2. 选择提供者，使用当前密码确认，然后在提供者页面授权。返回 CordisS 后可以查看或解除关联。
3. 退出后，登录页可用该提供者登录同一本机账号。插件发起受保护操作时，也可使用已关联的提供者重新验证身份。

## 本机验证

`node --test plugins/identity/test/oidc.test.js` 使用回环身份提供者和临时 SQLite 验证授权码、签名、账号关联及重新验证。运行 `npm run build` 后可用 `node --test scripts/verify-sso-browser.mjs` 在 Chromium 中验证跨站回调及产品流程。
