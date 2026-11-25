// One catalog owns both icon metadata and identity matching. A compatible
// protocol or a user-entered display name alone does not identify a provider.
const endpoint = (provider, hosts, paths) => ({ provider, hosts, paths })
const compatible = (hosts, paths) => endpoint('openai-compatible', hosts, paths)

export const providerBrands = Object.freeze({
  openai: { label: 'OpenAI', icon: 'openai.svg', endpoints: [compatible(['api.openai.com'], ['/v1'])] },
  anthropic: { label: 'Anthropic', icon: 'anthropic.png', endpoints: [endpoint('anthropic', ['api.anthropic.com'], ['/v1'])] },
  gemini: { label: 'Google Gemini', icon: 'gemini.png', endpoints: [
    endpoint('gemini', ['generativelanguage.googleapis.com'], ['/v1', '/v1beta']),
    compatible(['generativelanguage.googleapis.com'], ['/v1beta/openai']),
  ] },
  'fish-audio': { label: 'Fish Audio', icon: 'fish-audio.png', endpoints: [
    endpoint('fish-audio', ['api.fish.audio'], ['/v1']), endpoint('fish-mcp', ['api.fish.audio'], ['/mcp']),
  ] },
  pixai: { label: 'PixAI', icon: 'pixai.svg', endpoints: [endpoint('pixai', ['api.pixai.art'], ['/v2'])] },
  deepseek: { label: 'DeepSeek', icon: 'deepseek.svg', endpoints: [compatible(['api.deepseek.com'], ['/', '/v1'])] },
  opencode: { label: 'OpenCode', icon: 'opencode.svg', endpoints: [compatible(['opencode.ai'],
    ['/zen/go/v1', '/zen/v1', '/inference/go/openai/v1', '/inference/v1'])] },
  openrouter: { label: 'OpenRouter', icon: 'openrouter.svg', endpoints: [compatible(
    ['openrouter.ai', 'us.openrouter.ai', 'eu.openrouter.ai'], ['/api/v1'])] },
  groq: { label: 'Groq', icon: 'groq.svg', endpoints: [compatible(['api.groq.com'], ['/openai/v1'])] },
  mistral: { label: 'Mistral AI', icon: 'mistral.svg', endpoints: [compatible(['api.mistral.ai'], ['/v1'])] },
  xai: { label: 'xAI', icon: 'xai.svg', endpoints: [compatible(['api.x.ai', 'us.api.x.ai'], ['/v1'])] },
  alibabacloud: { label: 'Alibaba Cloud', icon: 'alibabacloud.svg', endpoints: [compatible(
    ['dashscope.aliyuncs.com', 'dashscope-intl.aliyuncs.com', 'dashscope-us.aliyuncs.com'], ['/compatible-mode/v1'])] },
  siliconcloud: { label: 'SiliconFlow', icon: 'siliconcloud.svg', endpoints: [compatible(
    ['api.siliconflow.cn', 'api.siliconflow.com'], ['/v1'])] },
  kimi: { label: 'Kimi', icon: 'kimi.svg', endpoints: [compatible(['api.moonshot.cn', 'api.moonshot.ai'], ['/v1'])] },
  zhipu: { label: '智谱 AI', icon: 'zhipu.svg', endpoints: [compatible(['open.bigmodel.cn'], ['/api/paas/v4'])] },
  zai: { label: 'Z.ai', icon: 'zai.svg', endpoints: [compatible(['api.z.ai'], ['/api/paas/v4', '/api/coding/paas/v4'])] },
  minimax: { label: 'MiniMax', icon: 'minimax.svg', endpoints: [compatible(
    ['api.minimaxi.com', 'api.minimax.io', 'api.minimax.chat'], ['/v1'])] },
  volcengine: { label: '火山引擎', icon: 'volcengine.svg', endpoints: [compatible(['ark.cn-beijing.volces.com'], ['/api/v3'])] },
  nvidia: { label: 'NVIDIA', icon: 'nvidia.svg', endpoints: [compatible(['integrate.api.nvidia.com'], ['/v1'])] },
  together: { label: 'Together AI', icon: 'together.svg', endpoints: [compatible(['api.together.xyz'], ['/v1'])] },
  fireworks: { label: 'Fireworks AI', icon: 'fireworks.svg', endpoints: [compatible(['api.fireworks.ai'], ['/inference/v1'])] },
  perplexity: { label: 'Perplexity', icon: 'perplexity.svg', endpoints: [compatible(['api.perplexity.ai'], ['/'])] },
  deepinfra: { label: 'DeepInfra', icon: 'deepinfra.svg', endpoints: [compatible(['api.deepinfra.com'], ['/v1/openai'])] },
  huggingface: { label: 'Hugging Face', icon: 'huggingface.svg', endpoints: [compatible(['router.huggingface.co'], ['/v1'])] },
  // Local Ollama is identified by inventory type, not by its arbitrary host.
  ollama: { label: 'Ollama', icon: 'ollama.svg', endpoints: [] },
})

const brandByEndpoint = new Map()
for (const [id, brand] of Object.entries(providerBrands)) for (const endpoint of brand.endpoints) {
  for (const host of endpoint.hosts) for (const path of endpoint.paths) brandByEndpoint.set(`${endpoint.provider}|${host}|${path}`, id)
}
const brandCache = new WeakMap()

export function providerBrand(source) {
  if (!source || typeof source !== 'object' || typeof source.baseUrl !== 'string') return null
  const cached = brandCache.get(source)
  if (cached && cached.baseUrl === source.baseUrl && cached.provider === source.provider) return cached.brand
  const remember = brand => { brandCache.set(source, { baseUrl: source.baseUrl, provider: source.provider, brand }); return brand }
  let url
  try { url = new URL(source.baseUrl) } catch { return remember(null) }
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.search || url.hash) return remember(null)
  const path = url.pathname.replace(/\/+$/, '') || '/'
  const provider = source.provider ?? 'openai-compatible'
  return remember(brandByEndpoint.get(`${provider}|${url.hostname}|${path}`) ?? null)
}

export function providerBalanceKind(source) {
  const brand = providerBrand(source)
  if (brand === 'fish-audio' && source.provider === 'fish-audio') return 'fish-audio'
  if (brand === 'fish-audio' && source.provider === 'fish-mcp') return 'fish-mcp'
  if (brand === 'deepseek' || brand === 'openrouter') return brand
  if (brand === 'opencode') {
    const path = new URL(source.baseUrl).pathname.replace(/\/+$/, '')
    if (['/zen/go/v1', '/inference/go/openai/v1'].includes(path)) return 'opencode-go'
  }
  return null
}

// Links are tied to verified provider identities, never inferred from a
// user-supplied compatible endpoint or a display name.
const officialLinks = Object.freeze({
  openai: { home: 'https://openai.com/', docs: 'https://platform.openai.com/docs/overview', console: 'https://platform.openai.com/',
    keys: 'https://platform.openai.com/api-keys', billing: 'https://platform.openai.com/settings/organization/billing/overview' },
  anthropic: { home: 'https://www.anthropic.com/', docs: 'https://docs.anthropic.com/', console: 'https://console.anthropic.com/',
    keys: 'https://console.anthropic.com/settings/keys', billing: 'https://console.anthropic.com/settings/billing' },
  gemini: { home: 'https://ai.google.dev/', docs: 'https://ai.google.dev/gemini-api/docs/', console: 'https://aistudio.google.com/',
    keys: 'https://aistudio.google.com/apikey', billing: 'https://aistudio.google.com/' },
  'fish-audio': { home: 'https://fish.audio/', docs: 'https://docs.fish.audio/', console: 'https://fish.audio/',
    keys: 'https://fish.audio/app/api-keys/', billing: 'https://fish.audio/' },
  pixai: { home: 'https://pixai.art/', docs: 'https://platform.pixai.art/en/docs', console: 'https://pixai.art/',
    keys: 'https://pixai.art/profile/edit/api', billing: 'https://pixai.art/' },
  deepseek: { home: 'https://www.deepseek.com/', docs: 'https://api-docs.deepseek.com/', console: 'https://platform.deepseek.com/',
    keys: 'https://platform.deepseek.com/api_keys', billing: 'https://platform.deepseek.com/' },
  opencode: { home: 'https://opencode.ai/', docs: 'https://opencode.ai/docs/console/api/', console: 'https://opencode.ai/console',
    keys: 'https://opencode.ai/console', billing: 'https://opencode.ai/console' },
  openrouter: { home: 'https://openrouter.ai/', docs: 'https://openrouter.ai/docs/', console: 'https://openrouter.ai/',
    keys: 'https://openrouter.ai/settings/keys', billing: 'https://openrouter.ai/settings/credits' },
  groq: { home: 'https://groq.com/', docs: 'https://console.groq.com/docs/', console: 'https://console.groq.com/' },
  mistral: { home: 'https://mistral.ai/', docs: 'https://docs.mistral.ai/', console: 'https://console.mistral.ai/' },
  xai: { home: 'https://x.ai/', docs: 'https://docs.x.ai/', console: 'https://console.x.ai/' },
  alibabacloud: { home: 'https://www.alibabacloud.com/', docs: 'https://www.alibabacloud.com/help/en/model-studio/' },
  siliconcloud: { home: 'https://siliconflow.com/', docs: 'https://docs.siliconflow.com/', console: 'https://cloud.siliconflow.com/' },
  kimi: { home: 'https://www.moonshot.ai/', docs: 'https://platform.moonshot.ai/docs/' },
  zhipu: { home: 'https://www.bigmodel.cn/', docs: 'https://docs.bigmodel.cn/' },
  zai: { home: 'https://z.ai/', docs: 'https://docs.z.ai/', console: 'https://z.ai/',
    keys: 'https://z.ai/manage-apikey/apikey-list', billing: 'https://z.ai/manage-apikey/billing' },
  minimax: { home: 'https://www.minimaxi.com/', docs: 'https://platform.minimax.io/docs/' },
  volcengine: { home: 'https://www.volcengine.com/', docs: 'https://www.volcengine.com/docs/82379/', console: 'https://console.volcengine.com/ark/' },
  nvidia: { home: 'https://www.nvidia.com/', docs: 'https://docs.api.nvidia.com/', console: 'https://build.nvidia.com/' },
  together: { home: 'https://www.together.ai/', docs: 'https://docs.together.ai/', console: 'https://api.together.ai/' },
  fireworks: { home: 'https://fireworks.ai/', docs: 'https://docs.fireworks.ai/', console: 'https://fireworks.ai/' },
  perplexity: { home: 'https://www.perplexity.ai/', docs: 'https://docs.perplexity.ai/' },
  deepinfra: { home: 'https://deepinfra.com/', docs: 'https://deepinfra.com/docs/' },
  huggingface: { home: 'https://huggingface.co/', docs: 'https://huggingface.co/docs/inference-providers/', console: 'https://huggingface.co/settings/tokens' },
})

export function providerLinks(source) {
  const brand = providerBrand(source)
  const links = brand ? officialLinks[brand] : null
  if (!links) return null
  if (brand === 'fish-audio' && source.provider === 'fish-mcp') {
    const { keys, ...web } = links
    return { ...web, docs: 'https://docs.fish.audio/overview/mcp/' }
  }
  return links
}
