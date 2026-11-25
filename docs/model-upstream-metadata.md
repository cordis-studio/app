# 上游模型信息与调用记录

上游卡片和详情共用服务商简介：仅在服务协议、官方 HTTPS 地址和路径精确匹配时显示机构或平台介绍；兼容接口、自定义地址和订阅接入使用中性说明，不推断公司身份。简介依据 [OpenAI](https://openai.com/about/)、[Anthropic](https://www.anthropic.com/company)、[Google](https://about.google/intl/en_us/company-info/)、[Fish Audio](https://fish.audio/blog/fish-audio-52m-seed-funding/) 和 [PixAI](https://docs.pixai.art/docs/introduction) 的官方介绍。

DeepSeek、OpenCode Go 和 OpenRouter 的说明依据各自的[模型和价格](https://api-docs.deepseek.com/quick_start/pricing/)、[Go 套餐](https://opencode.ai/docs/console/go/)和[模型目录](https://openrouter.ai/docs/api/api-reference/models/get-models)整理。OpenCode Go 的简短模型介绍由项目根据官方目录编写；OpenRouter 显示按官方公开元数据整理的输入、输出与上下文。未在 2026-11-22 公开快照中找到的已配置标识明确标记，不自动删除，也不推断其不可调用。

上游详情中的模型分类优先使用每个模型单独配置的能力；没有单独配置时，只有与官方上游及已核实模型标识精确匹配，才使用官方类型。上游整体启用了某种能力并不代表其每个模型都支持该能力，无法确定的模型归入“未分类”。同一个模型可属于多个类型，列表数量按各类型去重，不能相加当作不同模型总数。

模型介绍和价格只用于已识别的官方地址和精确模型标识，不套用到自建接口或兼容代理。价格快照核对日期为 2026-11-21，并在界面提供官方来源：

- OpenAI：各行对应的 [OpenAI 模型页面](https://developers.openai.com/api/docs/models)及[定价页面](https://developers.openai.com/api/docs/pricing)。文本模型列出标准文本输入与输出；图像模型列出的文本输入、图像输入和图像输出仅涵盖所标明的计费项，缓存、其他输入、工具和使用方式可能另有费用。转写的每分钟数值标记为估算。具体用量、地区、请求方式与服务商账单可能影响最终价格。
- Fish Audio 开发者 API：参考 [API 定价和限速](https://docs.fish.audio/developer-guide/models-pricing/pricing-and-rate-limits)，金额按输入 UTF-8 字节计算。[免费模型公告](https://fish.audio/blog/s2-1-pro-free-api/)只写免费至 2026-11-30，没有标明时区；界面在 UTC+14 的 11 月 30 日开始时保守转为待确认。Drama 3 促销按定价页明确的 2026-12-01 08:00 UTC 截止并转为当时列出的标准价。实际政策以服务商最新公告为准。
- Fish Audio 网页套餐 MCP：参考 [MCP 积分规则](https://docs.fish.audio/overview/mcp)，语音按输入 UTF-8 字节计积分，其他团队的专业克隆音色可能翻倍；网页套餐和开发者 API 余额分开。
- PixAI：参考 [积分费用说明](https://docs.pixai.art/docs/pricing/credits-cost)，价格受模型和生成参数影响，不为模型版本虚构固定价格。
- DeepSeek：2026-11-22 核对的官方价格区分高峰、非高峰和输入缓存命中；日期、法定假期和工作日规则以[官方价格页](https://api-docs.deepseek.com/quick_start/pricing/)为准。
- OpenCode Go：展示官方公布的套餐额度计量单价，不能当成每次额外扣费；高峰、长上下文和超额后充值余额可能影响实际使用。免费和促销政策可能变化。
- OpenRouter：按公开目录的每 Token 输入／输出标价换算至每百万 Token；其他模态、缓存和上游路由可能另有价格，实际以所选上游和账单为准。快照于 2026-11-22 整理。

启用的官方 PixAI 上游会按其账户可见的模型市场结果增量同步可用的图片基础模型版本及网关支持的视频模型；同步不生成内容，也不改变用户或密钥的模型白名单。模型市场接口的偏移量最多为 10000；若仍有更多结果，状态标记为部分同步，按关键词搜索时会自动加入匹配到的可用版本。LoRA 作为图片请求参数，不冒充基础模型。

数值快照在 2027-01-21 后不再展示为已确认价格；用户仍可访问官方链接核实。未知模型、自定义来源和无法核实的价格显示待确认。该快照不是账单或费用上限。

模型发布时间采用官方确认的型号或系列首次公开发布日；别名可能随后指向更新的快照，这个日期不表示当前快照的创建日期。只对精确匹配的官方上游与型号展示日期，未核实的型号显示“—”，并排在有日期的型号之后。日期本身链接至对应公告：

- GPT-4o 和 GPT-4o mini：分别为 [2024-05-13](https://openai.com/index/hello-gpt-4o/) 和 [2024-07-18](https://openai.com/index/gpt-4o-mini-advancing-cost-efficient-intelligence/)。
- GPT-4.1 和 GPT-4.1 mini：[2025-04-14](https://openai.com/index/gpt-4-1/)；GPT-5 mini 和 GPT-5 nano：[2025-08-07](https://openai.com/index/introducing-gpt-5-for-developers/)。
- GPT Image 1 mini：[2025-10-06](https://developers.openai.com/api/docs/changelog)；GPT Image 1.5：[2025-12-16](https://openai.com/index/new-chatgpt-images-is-here/)；GPT Image 2：[2026-04-21](https://developers.openai.com/api/docs/changelog)。其中两个日期来自官方 API 更新日志的对应发布条目，并非从快照名称推断。
- text-embedding-3-small 和 text-embedding-3-large：[2024-01-25](https://openai.com/index/new-embedding-models-and-api-updates/)。
- tts-1 和 tts-1-hd：[2023-11-06](https://openai.com/index/new-models-and-developer-products-announced-at-devday/)；gpt-4o-mini-tts、gpt-4o-transcribe 和 gpt-4o-mini-transcribe：[2025-03-20](https://openai.com/index/introducing-our-next-generation-audio-models/)。
- Fish Audio Drama 3：[2026-10-13](https://fish.audio/blog/fish-audio-drama-3/)。S2.1 Pro 等没有确认精确发布日的型号保持未知。

从此版本起，网关在创建调用记录时保存实际选中的上游 ID。上游详情仅显示有该 ID 的记录，以及能通过旧任务的记录 ID 明确关联到该上游的历史记录；不会根据模型名猜测旧记录所属上游。无法关联的历史记录仍保留在原有总使用记录中。调用记录按游标分页，每页最多 80 条；记录接口只向有管理权限的会话开放，不返回上游密钥、授权令牌、请求内容或音频地址。
