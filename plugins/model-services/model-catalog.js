import { providerBalanceKind, providerBrand } from './provider-brand.js'
import snapshot from './model-info-snapshot.json' with { type: 'json' }
import { goDescriptions, pixaiDescriptions } from './curated-model-descriptions.js'

// Reference prices are explicitly scoped to the official endpoint and reviewed
// on this date. Never apply them to a compatible third-party proxy.
export const pricingReviewedAt = '2026-11-21'
const pricingExpiresAt = Date.parse('2027-01-21T00:00:00Z')
// The free announcement gives a date but no time zone. Stop displaying the
// free claim before that date begins anywhere (UTC+14), pending confirmation.
const fishFreeExpiresAt = Date.parse('2026-11-29T10:00:00Z')
const fishPromoExpiresAt = Date.parse('2026-12-01T08:00:00Z')
export function nextPricingChange(now = Date.now()) {
  return [fishFreeExpiresAt, fishPromoExpiresAt, pricingExpiresAt].find(value => value > now) ?? null
}
// First public release of the exact model or model family, not a snapshot or
// API object creation timestamp. Dates are backed by the linked announcements.
const openaiReleases = {
  'gpt-4o': ['2024-05-13', 'https://openai.com/index/hello-gpt-4o/'],
  'gpt-4o-mini': ['2024-07-18', 'https://openai.com/index/gpt-4o-mini-advancing-cost-efficient-intelligence/'],
  'gpt-4.1': ['2025-04-14', 'https://openai.com/index/gpt-4-1/'],
  'gpt-4.1-mini': ['2025-04-14', 'https://openai.com/index/gpt-4-1/'],
  'gpt-5-mini': ['2025-08-07', 'https://openai.com/index/introducing-gpt-5-for-developers/'],
  'gpt-5-nano': ['2025-08-07', 'https://openai.com/index/introducing-gpt-5-for-developers/'],
  'gpt-image-1-mini': ['2025-10-06', 'https://developers.openai.com/api/docs/changelog'],
  'gpt-image-1.5': ['2025-12-16', 'https://openai.com/index/new-chatgpt-images-is-here/'],
  'gpt-image-2': ['2026-04-21', 'https://developers.openai.com/api/docs/changelog'],
  'text-embedding-3-small': ['2024-01-25', 'https://openai.com/index/new-embedding-models-and-api-updates/'],
  'text-embedding-3-large': ['2024-01-25', 'https://openai.com/index/new-embedding-models-and-api-updates/'],
  'tts-1': ['2023-11-06', 'https://openai.com/index/new-models-and-developer-products-announced-at-devday/'],
  'tts-1-hd': ['2023-11-06', 'https://openai.com/index/new-models-and-developer-products-announced-at-devday/'],
  'gpt-4o-mini-tts': ['2025-03-20', 'https://openai.com/index/introducing-our-next-generation-audio-models/'],
  'gpt-4o-transcribe': ['2025-03-20', 'https://openai.com/index/introducing-our-next-generation-audio-models/'],
  'gpt-4o-mini-transcribe': ['2025-03-20', 'https://openai.com/index/introducing-our-next-generation-audio-models/'],
}
const fishReleases = { 'drama-3': ['2026-10-13', 'https://fish.audio/blog/fish-audio-drama-3/'] }
const releaseMetadata = entry => entry ? { releaseDate: entry[0], releaseUrl: entry[1] } : {}
const openaiModels = {
  'gpt-4o-mini': { category: 'text', description: 'modelFeature4oMini', price: { kind: 'text', input: '0.15', output: '0.60' } },
  'gpt-4.1-mini': { category: 'text', description: 'modelFeature41Mini', price: { kind: 'text', input: '0.40', output: '1.60' } },
  'gpt-5-mini': { category: 'text', description: 'modelFeature5Mini', price: { kind: 'text', input: '0.25', output: '2.00' } },
  'gpt-5-nano': { category: 'text', description: 'modelFeature5Nano', price: { kind: 'text', input: '0.05', output: '0.40' } },
  'gpt-4o': { category: 'text', description: 'modelFeature4o', price: { kind: 'text', input: '2.50', output: '10.00' } },
  'gpt-4.1': { category: 'text', description: 'modelFeature41', price: { kind: 'text', input: '2.00', output: '8.00' } },
  'gpt-image-1-mini': { category: 'image', description: 'modelFeatureImageMini', price: { kind: 'image', text: '2.00', input: '2.50', output: '8.00' } },
  'gpt-image-1.5': { category: 'image', description: 'modelFeatureImage15', price: { kind: 'image', text: '5.00', input: '8.00', output: '32.00' } },
  'gpt-image-2': { category: 'image', description: 'modelFeatureImage2', price: { kind: 'imageVariable' } },
  'text-embedding-3-small': { category: 'embedding', description: 'modelFeatureEmbeddingSmall', price: { kind: 'input', input: '0.02' } },
  'text-embedding-3-large': { category: 'embedding', description: 'modelFeatureEmbeddingLarge', price: { kind: 'input', input: '0.13' } },
  'tts-1': { category: 'speech', description: 'modelFeatureTtsSpeed', price: { kind: 'characters', value: '15.00' } },
  'tts-1-hd': { category: 'speech', description: 'modelFeatureTtsQuality', price: { kind: 'characters', value: '30.00' } },
  'gpt-4o-mini-tts': { category: 'speech', description: 'modelFeatureTtsMini', price: { kind: 'audioTokens', input: '0.60', output: '12.00' } },
  'whisper-1': { category: 'transcription', description: 'modelFeatureWhisper', price: { kind: 'minutes', value: '0.006' } },
  'gpt-4o-transcribe': { category: 'transcription', description: 'modelFeatureTranscribe', price: { kind: 'estimatedMinutes', value: '0.006' } },
  'gpt-4o-mini-transcribe': { category: 'transcription', description: 'modelFeatureTranscribe', price: { kind: 'estimatedMinutes', value: '0.003' } },
}
// Feature descriptions are limited to exact IDs and the official model pages.
// Fish model descriptions: https://fish.audio/blog/s2-1-pro-free-api/
// and https://fish.audio/blog/fish-audio-drama-3/
const fishDescriptions = { 's2.1-pro': 'modelFeatureFish21', 's2.1-pro-free': 'modelFeatureFish21',
  'drama-3': 'modelFeatureFishDrama' }
const fishPrices = { 's2.1-pro': '15.00', 's2-pro': '15.00', s1: '15.00', 'drama-3': '50.00' }
const allowedCategories = new Set(['text', 'image', 'video', 'speech', 'transcription', 'audio', 'embedding'])
const capabilityCategory = { chat: 'text', responses: 'text', messages: 'text', gemini: 'text',
  images: 'image', videos: 'video', audio: 'audio', embeddings: 'embedding' }
export const categoryOrder = Object.freeze(['text', 'image', 'video', 'speech', 'transcription', 'audio', 'embedding', 'unclassified'])
function snapshotCategories(item) {
  const map = { text: 'text', image: 'image', video: 'video', audio: 'audio', embeddings: 'embedding', embedding: 'embedding' }
  const categories = new Set((Array.isArray(item.output) ? item.output : []).map(value => map[String(value).split('/')[0]]).filter(Boolean))
  return categoryOrder.filter(category => categories.has(category))
}

export function providerDescriptionKey(source) {
  const brand = providerBrand(source)
  if (brand === 'openai') return 'providerDescriptionOpenAI'
  if (brand === 'anthropic') return 'providerDescriptionAnthropic'
  if (brand === 'gemini') return 'providerDescriptionGemini'
  if (brand === 'fish-audio') return source.provider === 'fish-mcp' ? 'providerDescriptionFishWeb' : 'providerDescriptionFishApi'
  if (brand === 'pixai') return 'providerDescriptionPixai'
  if (brand === 'deepseek') return 'providerDescriptionDeepSeek'
  if (brand === 'opencode') return 'providerDescriptionOpenCode'
  if (brand === 'openrouter') return 'providerDescriptionOpenRouter'
  if (brand && (source.provider ?? 'openai-compatible') === 'openai-compatible') return 'gatewayCompatible'
  return source.provider === 'cli-proxy' ? 'providerDescriptionProxy' : 'providerDescriptionCustom'
}

export function modelMetadata(source, id, now = Date.now()) {
  const brand = providerBrand(source), current = now < pricingExpiresAt
  if (brand === 'deepseek' && ['deepseek-flash', 'deepseek-v4-pro'].includes(id)) {
    const flash = id === 'deepseek-flash'
    return { name: flash ? 'DeepSeek V4.1 Flash' : 'DeepSeek V4 Pro', category: 'text',
      descriptionText: flash ? ['支持文本和图片输入，面向编码、推理和智能体任务。', 'Accepts text and images for coding, reasoning, and agent tasks.'] :
        ['面向复杂编码、推理和智能体任务的文本模型。', 'A text model for complex coding, reasoning, and agent tasks.'],
      price: current ? { kind: 'deepseek', offInput: flash ? '0.15' : '0.66', offOutput: flash ? '0.60' : '1.98',
        peakInput: flash ? '0.30' : '1.32', peakOutput: flash ? '1.20' : '3.96',
        offCache: flash ? '0.003' : '0.022', peakCache: flash ? '0.006' : '0.044' } : { kind: 'unknown' },
      reviewedAt: snapshot.reviewedAt, url: 'https://api-docs.deepseek.com/quick_start/pricing/' }
  }
  if (brand === 'opencode' && providerBalanceKind(source) === 'opencode-go') {
    const item = snapshot.opencode[id]
    if (!item) return { price: { kind: 'unknown' }, reviewedAt: snapshot.reviewedAt,
      url: 'https://opencode.ai/docs/console/go/' }
    const validPrice = Number.isFinite(item.inputPrice) && item.inputPrice >= 0 && Number.isFinite(item.outputPrice) && item.outputPrice >= 0
    return { name: item.name, category: 'text', descriptionText: goDescriptions[id], snapshot: item,
      price: current && validPrice ? { kind: 'go', input: String(item.inputPrice), output: String(item.outputPrice), variable: item.variable } : { kind: 'unknown' },
      ...(item.release && { releaseDate: item.release, releaseUrl: 'https://opencode.ai/docs/console/api/models/' }),
      reviewedAt: snapshot.reviewedAt, url: 'https://opencode.ai/docs/console/go/#usage-limits' }
  }
  if (brand === 'openrouter') {
    const item = snapshot.openrouter[id]
    if (!item) return { price: { kind: 'unknown' }, reviewedAt: snapshot.reviewedAt,
      url: 'https://openrouter.ai/models' }
    return { name: item.name, snapshot: item, categories: snapshotCategories(item),
      price: current && item.inputPrice !== null && item.outputPrice !== null ? { kind: 'router', input: item.inputPrice, output: item.outputPrice } : { kind: 'unknown' },
      reviewedAt: snapshot.reviewedAt, url: 'https://openrouter.ai/models' }
  }
  if (brand === 'openai' && Object.hasOwn(openaiModels, id)) {
    const item = openaiModels[id]
    return { category: item.category, description: item.description, ...releaseMetadata(openaiReleases[id]),
      price: current ? item.price : { kind: 'unknown' },
      url: id === 'gpt-image-2' ? 'https://developers.openai.com/api/docs/pricing' :
        'https://developers.openai.com/api/docs/models/' + encodeURIComponent(id) }
  }
  if (brand === 'fish-audio' && source.provider === 'fish-mcp' && (id === 'fish-mcp-tts' || source.fishTtsModels?.includes(id))) {
    return { category: 'speech', description: fishDescriptions[id], ...releaseMetadata(fishReleases[id]),
      price: current ? { kind: 'fishWeb' } : { kind: 'unknown' }, url: 'https://docs.fish.audio/overview/mcp' }
  }
  if (brand === 'fish-audio' && source.provider === 'fish-mcp' && source.fishAsrModels?.some(item => item.id === id)) {
    return { category: 'transcription', price: { kind: 'unknown' }, url: 'https://docs.fish.audio/overview/mcp/tools' }
  }
  if (brand === 'fish-audio' && source.provider === 'fish-mcp') {
    const media = source.fishMediaModels?.find(item => item.id === id)
    if (media) {
      const values = [...new Set(Object.values(media.defaultCredits ?? {}).filter(Number.isSafeInteger))]
      return { category: media.kind, price: values.length === 1 ? { kind: 'fishMediaDefault', value: values[0] } : { kind: 'unknown' },
        url: 'https://docs.fish.audio/overview/mcp/tools' }
    }
  }
  if (brand === 'fish-audio' && source.provider === 'fish-audio' &&
      (id === 's2.1-pro-free' || Object.hasOwn(fishPrices, id))) {
    let price = { kind: 'unknown' }
    if (current && id === 's2.1-pro-free' && now < fishFreeExpiresAt) price = { kind: 'fishFree' }
    else if (current && Object.hasOwn(fishPrices, id)) price = id === 'drama-3' && now < fishPromoExpiresAt
      ? { kind: 'fishPromo', value: '10.00', standard: '50.00' } : { kind: 'fishApi', value: fishPrices[id] }
    return { category: 'speech', description: fishDescriptions[id], price, ...releaseMetadata(fishReleases[id]),
      url: id === 's2.1-pro-free' ? 'https://fish.audio/blog/s2-1-pro-free-api/' :
        'https://docs.fish.audio/developer-guide/models-pricing/pricing-and-rate-limits' }
  }
  if (brand === 'pixai') {
    const item = pixaiDescriptions[id]
    return { ...(item && { name: item[0], descriptionText: item.slice(1), category: id.startsWith('tbk') ? 'video' : 'image' }),
      price: { kind: 'pixai' }, url: 'https://docs.pixai.art/docs/pricing/credits-cost' }
  }
  return { price: source.provider === 'cli-proxy' ? { kind: 'proxy' } : { kind: 'unknown' } }
}

// Only a model-specific configured capability or an exact official catalog
// match can classify a model. A provider-wide capability is not proof.
export function modelCategories(source, id) {
  const metadata = modelMetadata(source, id)
  const explicit = source.modelCapabilities && Object.hasOwn(source.modelCapabilities, id)
    ? source.modelCapabilities[id] : null
  if (!Array.isArray(explicit)) return metadata.categories?.length ? metadata.categories : metadata.category ? [metadata.category] : ['unclassified']
  const categories = new Set()
  for (const value of explicit) {
    let category = capabilityCategory[value]
    if (category === 'audio' && ['speech', 'transcription'].includes(metadata.category)) category = metadata.category
    if (allowedCategories.has(category)) categories.add(category)
  }
  return categories.size ? categoryOrder.filter(item => categories.has(item)) : ['unclassified']
}

export function modelGroups(source) {
  const groups = new Map(categoryOrder.map(category => [category, []]))
  for (const id of [...new Set(source.models ?? [])]) {
    if (source.provider === 'fish-mcp' && source.fishTtsModels?.length && id === 'fish-mcp-tts') continue
    for (const category of modelCategories(source, id)) groups.get(category).push(id)
  }
  return categoryOrder.map(category => ({ category, ids: groups.get(category) })).filter(group => group.ids.length)
}
