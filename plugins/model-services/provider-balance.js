import { providerBalanceKind } from './provider-brand.js'
import { readFishApiCredit } from './provider-discovery.js'
import { openFishClient } from './fish-mcp-jobs.js'

const decimal = value => typeof value === 'string' && /^-?\d{1,24}(?:\.\d{1,16})?$/.test(value)
const amount = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1e12
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)

async function getJson(fetcher, url, credential, signal, fail) {
  let response
  try {
    response = await fetcher(url, { headers: { Authorization: 'Bearer ' + credential, Accept: 'application/json' }, redirect: 'error', signal })
  } catch { fail(502, 'provider_unavailable') }
  if (!response.ok) {
    await response.body?.cancel()
    fail(response.status === 401 || response.status === 403 ? 403 : 502,
      response.status === 401 || response.status === 403 ? 'provider_unauthorized' : 'provider_unavailable')
  }
  if (Number(response.headers.get('content-length')) > 262144) { await response.body?.cancel(); fail(502, 'provider_response_too_large') }
  const chunks = []
  let size = 0
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength
    if (size > 262144) fail(502, 'provider_response_too_large')
    chunks.push(chunk)
  }
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))) }
  catch { fail(502, 'provider_invalid_response') }
}

// Every credential goes only to the corresponding fixed official endpoint.
export async function readProviderBalance(source, { fetcher, signal, fail, fishMcpAuth }) {
  const kind = providerBalanceKind(source)
  if (!kind) return { status: 'unsupported' }
  if (kind === 'fish-mcp') {
    if (!source.fishMcpConnectionId || !fishMcpAuth) return { status: 'credential_missing', kind }
    let client
    try {
      const token = await fishMcpAuth.token(source.fishMcpConnectionId, signal)
      client = await openFishClient(token, fetcher, signal)
      const list = await client.listTools(undefined, { signal, timeout: 10000 })
      const tool = list.tools?.find(item => item.name === 'get_credit_balance')
      if (!tool || (tool.inputSchema?.required ?? []).length) fail(502, 'provider_invalid_response')
      const response = await client.callTool({ name: 'get_credit_balance', arguments: {} }, { signal, timeout: 10000 })
      if (!record(response) || response.isError) fail(502, 'provider_unavailable')
      let payload = response.structuredContent
      if (!record(payload)) {
        const content = Array.isArray(response.content) ? response.content.filter(item => item?.type === 'text' && typeof item.text === 'string') : []
        if (content.length !== 1 || content[0].text.length > 262144) fail(502, 'provider_invalid_response')
        try { payload = JSON.parse(content[0].text) } catch { fail(502, 'provider_invalid_response') }
      }
      if (!record(payload) || !amount(payload.package_balance) || !amount(payload.package_extra_balance) ||
          !(payload.package_cycle_ends_at == null || typeof payload.package_cycle_ends_at === 'string' && Number.isFinite(Date.parse(payload.package_cycle_ends_at))))
        fail(502, 'provider_invalid_response')
      return { status: 'available', kind, packageBalance: payload.package_balance, extraBalance: payload.package_extra_balance,
        cycleEndsAt: payload.package_cycle_ends_at ? new Date(payload.package_cycle_ends_at).toISOString() : null }
    } finally { await client?.close().catch(() => {}) }
  }
  if (!source.credential) return { status: 'credential_missing', kind }
  if (kind === 'fish-audio') {
    const credit = await readFishApiCredit(source, { fetcher, signal, fail })
    return { status: 'available', kind, credit }
  }
  if (kind === 'deepseek') {
    const payload = await getJson(fetcher, 'https://api.deepseek.com/user/balance', source.credential, signal, fail)
    if (!record(payload) || typeof payload.is_available !== 'boolean' || !Array.isArray(payload.balance_infos) || payload.balance_infos.length > 4)
      fail(502, 'provider_invalid_response')
    const balances = payload.balance_infos.map(item => {
      if (!record(item) || !['CNY', 'USD'].includes(item.currency) || !decimal(item.total_balance) ||
          !decimal(item.granted_balance) || !decimal(item.topped_up_balance) ||
          [item.total_balance, item.granted_balance, item.topped_up_balance].some(value => value.includes(source.credential))) fail(502, 'provider_invalid_response')
      return { currency: item.currency, total: item.total_balance, granted: item.granted_balance, toppedUp: item.topped_up_balance }
    })
    return { status: 'available', kind, isAvailable: payload.is_available, balances }
  }
  if (kind === 'opencode-go') {
    let payload
    const legacy = new URL(source.baseUrl).pathname.startsWith('/zen/go/')
    try {
      payload = await getJson(fetcher, legacy ? 'https://opencode.ai/zen/go/v1/usage' : 'https://opencode.ai/inference/go/v1/usage', source.credential, signal, fail)
    } catch (error) {
      if (signal?.aborted) throw error
      payload = await getJson(fetcher, legacy ? 'https://opencode.ai/inference/go/v1/usage' : 'https://opencode.ai/zen/go/v1/usage', source.credential, signal, fail)
    }
    const windows = {}
    for (const name of ['rolling', 'weekly', 'monthly']) {
      const item = payload?.usage?.[name]
      if (!record(item) || !['ok', 'rate-limited'].includes(item.status) || typeof item.percent !== 'number' ||
          !Number.isFinite(item.percent) || item.percent < 0 || item.percent > 100 || typeof item.resetsAt !== 'string' ||
          !Number.isFinite(Date.parse(item.resetsAt))) fail(502, 'provider_invalid_response')
      windows[name] = { usedPercent: item.percent, resetsAt: new Date(item.resetsAt).toISOString(), status: item.status }
    }
    return { status: 'available', kind, windows }
  }
  const payload = await getJson(fetcher, 'https://openrouter.ai/api/v1/key', source.credential, signal, fail)
  const data = payload?.data
  if (!record(data) || !(data.limit_remaining === null || amount(data.limit_remaining)) ||
      !(data.limit === null || amount(data.limit)) || !amount(data.usage)) fail(502, 'provider_invalid_response')
  const result = { status: 'available', kind, keyLimit: data.limit, keyRemaining: data.limit_remaining, keyUsage: data.usage,
    walletStatus: source.balanceCredential ? 'unavailable' : 'management_key_required' }
  if (source.balanceCredential) {
    try {
      const wallet = await getJson(fetcher, 'https://openrouter.ai/api/v1/credits', source.balanceCredential, signal, fail)
      if (!amount(wallet?.data?.total_credits) || !amount(wallet?.data?.total_usage)) fail(502, 'provider_invalid_response')
      result.wallet = { totalCredits: wallet.data.total_credits, totalUsage: wallet.data.total_usage }
      result.walletStatus = 'available'
    } catch (error) {
      if (signal?.aborted) throw error
      result.walletStatus = error?.code === 'provider_unauthorized' ? 'management_key_invalid' : 'unavailable'
    }
  }
  return result
}
