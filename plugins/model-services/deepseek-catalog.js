// These are gateway tool identifiers, not DeepSeek model identifiers.
export const deepseekTools = Object.freeze([
  { id: 'deepseek-tool-search', path: 'search', capability: 'web_search', label: 'deepseekSearch', description: 'deepseekSearchDetail', price: 'deepseekSearchPrice', documentation: 'https://api-docs.deepseek.com/guides/search/' },
  { id: 'deepseek-tool-fetch', path: 'fetch', capability: 'web_fetch', label: 'deepseekFetch', description: 'deepseekFetchDetail', price: 'deepseekSearchPrice', documentation: 'https://api-docs.deepseek.com/guides/search/' },
  { id: 'deepseek-tool-ocr', path: 'ocr', capability: 'text_recognition', label: 'deepseekOcr', description: 'deepseekOcrDetail', price: 'deepseekOcrPrice', documentation: 'https://api-docs.deepseek.com/guides/ocr/' },
  { id: 'deepseek-tool-asr', path: 'asr', capability: 'speech_to_text', label: 'deepseekAsr', description: 'deepseekAsrDetail', price: 'deepseekAsrPrice', documentation: 'https://api-docs.deepseek.com/guides/asr/' },
  { id: 'deepseek-tool-tts', path: 'tts', capability: 'text_to_speech', label: 'deepseekTts', description: 'deepseekTtsDetail', price: 'deepseekTtsPrice', documentation: 'https://api-docs.deepseek.com/guides/tts/' },
])
export const deepseekToolIds = new Set(deepseekTools.map(item => item.id))
