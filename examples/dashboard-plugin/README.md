# 系统负载看板示例

这是一个独立的 CordisS SDK 插件，通过 `platformBrowser.panel` 向主页注册「系统负载」。后端每次请求读取宿主的实际 1、5、15 分钟系统负载平均值；浏览器每 15 秒刷新，卸载或隐藏时取消请求与计时器。Windows 的 Node.js 不提供实际负载平均值，因此显示不支持。服务端路由和看板都要求当前账号拥有 `device:read`，看板还要求宿主显式授予 `dashboard.widgets`。

审阅本目录后，可以将它作为本地可信商店条目加入宿主 JSON 配置。将目录换成实际的绝对路径：

```json
{
  "directory": "/path/to/personal-platform/examples/dashboard-plugin",
  "trusted": true,
  "label": { "zh-CN": "系统负载看板示例", "en": "System load widget example" },
  "permissions": ["device:read"],
  "scopes": ["dashboard.widgets"]
}
```

将条目放入 `pluginStore` 数组，通过 `CORDISS_SERVER_CONFIG` 提供配置；该数组会替换默认商店来源，已有自定义来源需一并保留。启动宿主后，在「设置 → 插件管理 → 插件商店」安装。停用会卸载运行中的看板和接口，保留已安装记录；重新启用后仍使用用户保存的布局。当前管理页面不提供彻底删除已安装包的操作。也可放入 `plugins` 数组作为启动时加载的可信插件，此方式由配置控制，不能通过插件管理页面停用。

本示例不修改现有插件的清单、授权或更新路径。布局保存在当前浏览器的账号专属本地存储，不会同步到其他浏览器。
