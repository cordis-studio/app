---
name: platform-plugin-development
description: 开发、更新或验证 CordisS 平台插件，包括 Cordis 后端生命周期、插件 HTTP 路由、供 CLI 和 MCP 使用的授权动作及浏览器贡献。适用于 CordisS 插件任务。
---

# CordisS 插件开发

先读项目 `AGENTS.md` 与[插件协议 v1](../../../docs/protocols/plugin-v1.md)。添加或修改 AI 动作时读 [AI 动作协议 v1](../../../docs/protocols/ai-v1.md)，用[独立插件示例](../../../examples/readonly-plugin/)作为可运行的参考。核对目标宿主版本和实际导出的服务，依照匹配的公开契约实现。

涉及模型网关的用户调用方式时，参照[模型网关 Skill](../cordiss-model-gateway/SKILL.md)，区分网关访问密钥和平台动作 API Key。

- 以 Node.js ESM 导出 Cordis 组件，在 `inject` 声明需要的服务，用 Standard Schema `Config` 检查插件配置。把注册放进 `apply`。由宿主服务注册路由与动作，由 `ctx.effect` 接管插件自己的计时器、监听器等外部资源。停用和加载失败都应回收注册。
- 在宿主分配的命名空间内使用相对路由。按请求使用认证后的调用者身份，通过平台能力检查用户组、API Key scope、插件能力和资源访问。同进程插件以宿主权限运行，业务实现应走平台能力与受控资源标识。
- 通过 `platformActions` 注册需要统一授权的业务动作，逐项声明 `exposeToAi`。仅浏览器使用的动作设为 `false`。为每个动作提供最小权限、清晰的描述、封闭的输入与输出对象 Schema，以及准确的 `readOnly` 值。处理函数从当次调用接收 `principal`，资源权限按调用者检查。排队工作应在执行前调用宿主传入的 `reauthorize()`。网页、CLI 和 MCP 经宿主 HTTP API 调用同一业务路径。
- 浏览器侧使用独立 Cordis 上下文和宿主提供的共享 React 运行时。以已公开的浏览器贡献接口为准。涉及界面时先看项目的界面协作约定。
- 浏览器词条集中放在插件定义的 `messages`。用 `platformI18n` 和 SDK React hook 跟随宿主语言。贡献标签可声明 `{ key, fallback }`，以便宿主投影即时更新。
- 根据改动验证实际入口。AI 动作至少验证授权与越权调用、无效输入和卸载后不可用。新增独立包时用打包后的 ESM 导出验证宿主加载。协议发生变化时，更新对应版本文档、示例和测试。
