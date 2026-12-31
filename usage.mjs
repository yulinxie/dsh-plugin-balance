/**
 * dsh-plugin-balance — platform usage reader (host half).
 *
 * Reads the signed-in account's spend and token usage from the DeepSeek
 * platform endpoints the Account "usage" page itself uses:
 *
 *   GET {origin}/api/v0/usage/cost?month=M&year=Y    spend per day / model / type
 *   GET {origin}/api/v0/usage/amount?month=M&year=Y  tokens per day / model / type
 *   GET {origin}/api/v0/users/get_user_summary       cumulative spend (total_costs)
 *
 * They are authenticated with the account grant the host already holds
 * (`deepseekAccount.getPlatformSession()`), sent only to the account's own
 * origin in the `x-dsh-auth-token` header. The token never leaves the host.
 * These are the platform's private web endpoints, not a public API: a change
 * on their side only makes the usage part unavailable, the balance stays.
 *
 * Everything stays local: responses are folded here into small numbers; the
 * browser receives totals, never credentials or raw account payloads.
 */

import { createHash } from 'node:crypto'

const USAGE_TTL_MS = 5 * 60 * 1000
const REQUEST_TIMEOUT_MS = 15000

const TOKEN_TYPES = [
  'PROMPT_TOKEN',
  'PROMPT_CACHE_HIT_TOKEN',
  'PROMPT_CACHE_MISS_TOKEN',
  'RESPONSE_TOKEN',
]

const cache = {
  key: null,
  at: 0,
  value: null,
  inflight: null,
  inflightKey: null,
}

/** Beijing-time calendar parts; the platform buckets its usage days there. */
function beijingNow() {
  const d = new Date(Date.now() + 8 * 3600000)
  const pad = (n) => (n < 10 ? '0' + n : String(n))
  const year = d.getUTCFullYear()
  const month = d.getUTCMonth() + 1
  const day = d.getUTCDate()
  return { year, month, today: `${year}-${pad(month)}-${pad(day)}` }
}

/** Unwrap the platform's {code, data:{biz_code, biz_data}} envelope. */
function unwrap(body) {
  if (body === null || typeof body !== 'object') throw new Error('invalid usage response')
  if (typeof body.code === 'number' && body.code !== 0) {
    const error = new Error(typeof body.msg === 'string' && body.msg ? body.msg : `platform code ${body.code}`)
    error.code = body.code
    throw error
  }
  const data = body.data
  if (data === null || typeof data !== 'object') throw new Error('empty usage response')
  if (typeof data.biz_code === 'number' && data.biz_code !== 0) {
    const error = new Error(typeof data.biz_msg === 'string' && data.biz_msg ? data.biz_msg : `platform biz code ${data.biz_code}`)
    error.code = data.biz_code
    throw error
  }
  return data.biz_data
}

function emptyModelUsage() {
  return { costByType: {}, tokensByType: {}, requests: 0 }
}

/** Accumulate one model list ([{model, usage:[{type, amount}]}]) into a bucket. */
function addModels(bucket, models, isCost) {
  for (const item of Array.isArray(models) ? models : []) {
    if (item === null || typeof item !== 'object') continue
    const model = typeof item.model === 'string' && item.model ? item.model : 'unknown'
    let entry = bucket.models.get(model)
    if (entry === undefined) {
      entry = emptyModelUsage()
      bucket.models.set(model, entry)
    }
    let nonRequestCost = 0
    let requestCost = 0
    for (const item2 of Array.isArray(item.usage) ? item.usage : []) {
      if (item2 === null || typeof item2 !== 'object') continue
      const type = typeof item2.type === 'string' ? item2.type : ''
      const amount = Number(item2.amount)
      if (!Number.isFinite(amount)) continue
      if (type === 'REQUEST') {
        if (isCost) requestCost += amount
        else entry.requests += amount
        continue
      }
      if (isCost) {
        entry.costByType[type] = (entry.costByType[type] || 0) + amount
        nonRequestCost += amount
      } else if (TOKEN_TYPES.includes(type)) {
        entry.tokensByType[type] = (entry.tokensByType[type] || 0) + amount
      }
    }
    // Some platform variants report the whole spend on REQUEST, others on the
    // individual token types; prefer the itemized form and fall back to REQUEST.
    if (isCost && nonRequestCost === 0 && requestCost !== 0) {
      entry.costByType.REQUEST = (entry.costByType.REQUEST || 0) + requestCost
    }
  }
}

/** Fold one cost/amount biz_data into per-day and per-model totals. */
function foldUsage(biz, isCost) {
  const entries = Array.isArray(biz) ? biz : biz && typeof biz === 'object' ? [biz] : []
  const days = new Map()
  const total = new Map()
  for (const block of entries) {
    if (block === null || typeof block !== 'object') continue
    const totalBucket = { models: total }
    addModels(totalBucket, block.total, isCost)
    for (const day of Array.isArray(block.days) ? block.days : []) {
      if (day === null || typeof day !== 'object' || typeof day.date !== 'string') continue
      let entry = days.get(day.date)
      if (entry === undefined) {
        entry = { models: new Map() }
        days.set(day.date, entry)
      }
      addModels(entry, day.data, isCost)
    }
  }
  return { days, total }
}

function sumByType(map, keys) {
  let sum = 0
  for (const key of keys) sum += map[key] || 0
  return sum
}

/** Totals for one folded usage side (cost or tokens) in a bucket. */
function bucketTotals(models, isCost) {
  let cost = 0
  let tokens = 0
  let requests = 0
  const costByType = {}
  const tokensByType = {}
  for (const entry of models.values()) {
    for (const [type, amount] of Object.entries(entry.costByType)) costByType[type] = (costByType[type] || 0) + amount
    for (const [type, amount] of Object.entries(entry.tokensByType)) tokensByType[type] = (tokensByType[type] || 0) + amount
    requests += entry.requests
    if (isCost) {
      for (const amount of Object.values(entry.costByType)) cost += amount
    } else {
      tokens += sumByType(entry.tokensByType, TOKEN_TYPES)
    }
  }
  return { cost, tokens, requests, costByType, tokensByType }
}

function dayTotals(day, isCost) {
  if (day === undefined) return { cost: 0, tokens: 0, requests: 0, costByType: {}, tokensByType: {} }
  return bucketTotals(day.models, isCost)
}

/** The model the user is on: the most recently active main session, else the default selection. */
export function currentModel(ctx) {
  try {
    const sessions = ctx.get('sessions')
    if (sessions && typeof sessions.list === 'function') {
      let best = null
      for (const session of sessions.list()) {
        try {
          const origin = session.header && session.header.origin
          if (origin === 'subagent' || origin === 'side' || origin === 'rewind') continue
          const context = typeof session.requestContext === 'function' ? session.requestContext() : null
          if (!context || typeof context.model !== 'string' || !context.model) continue
          let last = 0
          if (typeof session.eventAt === 'function') {
            const event = session.eventAt(session.seq)
            if (event && typeof event.time === 'number') last = event.time
          }
          if (last === 0 && typeof session.ownEvents === 'function') {
            const events = session.ownEvents()
            const tail = events.length > 0 ? events[events.length - 1] : null
            if (tail && typeof tail.time === 'number') last = tail.time
          }
          if (best === null || last > best.last) best = { last, model: context.model }
        } catch { /* skip one unreadable session */ }
      }
      if (best !== null) return best.model
    }
  } catch { /* optional service */ }
  try {
    const selection = ctx.get('agentDefaultModel')
    const picked = selection && typeof selection.currentSelection === 'function' ? selection.currentSelection() : null
    if (picked && typeof picked.model === 'string' && picked.model) return picked.model
  } catch { /* optional service */ }
  return null
}

/** Effective unit prices (currency per 1M tokens) from cost / token ratios. */
function unitPrices(models, model) {
  const entry = models.get(model)
  const out = { cacheHit: null, cacheMiss: null, output: null }
  if (entry === undefined) return out
  const price = (costType, tokenType) => {
    const tokens = entry.tokensByType[tokenType] || 0
    const cost = entry.costByType[costType] || 0
    return tokens > 0 ? cost / tokens * 1e6 : null
  }
  out.cacheHit = price('PROMPT_CACHE_HIT_TOKEN', 'PROMPT_CACHE_HIT_TOKEN')
  out.cacheMiss = price('PROMPT_CACHE_MISS_TOKEN', 'PROMPT_CACHE_MISS_TOKEN')
  if (out.cacheMiss === null) out.cacheMiss = price('PROMPT_TOKEN', 'PROMPT_TOKEN')
  out.output = price('RESPONSE_TOKEN', 'RESPONSE_TOKEN')
  return out
}

function round(value, digits) {
  const f = 10 ** digits
  return Math.round(value * f) / f
}

async function fetchUsage(ctx, session) {
  const { year, month, today } = beijingNow()
  const headers = {
    ...(session.requestHeaders || {}),
    'x-dsh-auth-token': session.token,
    accept: 'application/json',
  }
  const getBiz = async (path) => {
    const response = await fetch(`${session.origin}${path}`, {
      headers,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    const text = await response.text()
    if (!response.ok) throw new Error(`platform HTTP ${response.status}`)
    let body
    try { body = JSON.parse(text) } catch { throw new Error('invalid usage response') }
    return unwrap(body)
  }
  const query = `?month=${month}&year=${year}`
  const [summary, costBiz, amountBiz] = await Promise.all([
    getBiz('/api/v0/users/get_user_summary'),
    getBiz(`/api/v0/usage/cost${query}`),
    getBiz(`/api/v0/usage/amount${query}`),
  ])

  const cost = foldUsage(costBiz, true)
  const amount = foldUsage(amountBiz, false)

  // Month totals and per-model buckets, combining cost + token sides.
  let monthCost = 0
  let monthTokens = 0
  let monthRequests = 0
  const monthByType = { tokensByType: {}, costByType: {} }
  const monthModels = new Map()
  for (const [date, day] of cost.days) {
    const t = dayTotals(day, true)
    monthCost += t.cost
    for (const [type, amountValue] of Object.entries(t.costByType)) monthByType.costByType[type] = (monthByType.costByType[type] || 0) + amountValue
    void date
  }
  for (const [date, day] of amount.days) {
    const t = dayTotals(day, false)
    monthTokens += t.tokens
    monthRequests += t.requests
    for (const [type, amountValue] of Object.entries(t.tokensByType)) monthByType.tokensByType[type] = (monthByType.tokensByType[type] || 0) + amountValue
    void date
  }
  for (const [model, entry] of cost.total) monthModels.set(model, { costByType: entry.costByType, tokensByType: {} })
  for (const [model, entry] of amount.total) {
    const current = monthModels.get(model) || { costByType: {}, tokensByType: {} }
    current.tokensByType = entry.tokensByType
    monthModels.set(model, current)
  }
  if (monthModels.size === 0) {
    // Older/variant payloads may omit the `total` list: fold the days instead.
    for (const day of cost.days.values()) {
      for (const [model, entry] of day.models) {
        const current = monthModels.get(model) || { costByType: {}, tokensByType: {} }
        for (const [type, amountValue] of Object.entries(entry.costByType)) current.costByType[type] = (current.costByType[type] || 0) + amountValue
        monthModels.set(model, current)
      }
    }
    for (const day of amount.days.values()) {
      for (const [model, entry] of day.models) {
        const current = monthModels.get(model) || { costByType: {}, tokensByType: {} }
        for (const [type, amountValue] of Object.entries(entry.tokensByType)) current.tokensByType[type] = (current.tokensByType[type] || 0) + amountValue
        monthModels.set(model, current)
      }
    }
  }

  const todayCostDay = cost.days.get(today)
  const todayAmountDay = amount.days.get(today)
  const todayCost = dayTotals(todayCostDay, true)
  const todayTokens = dayTotals(todayAmountDay, false)

  let totalCost = null
  let currency = null
  if (summary && Array.isArray(summary.total_costs)) {
    let sum = 0
    let any = false
    for (const item of summary.total_costs) {
      if (item === null || typeof item !== 'object') continue
      const amount = Number(item.amount)
      if (Number.isFinite(amount)) { sum += amount; any = true }
      if (currency === null && typeof item.currency === 'string' && item.currency) currency = item.currency
    }
    if (any) totalCost = sum
  }
  if (currency === null) {
    const wallet = Array.isArray(summary && summary.normal_wallets) ? summary.normal_wallets[0] : null
    if (wallet && typeof wallet.currency === 'string') currency = wallet.currency
  }

  const model = currentModel(ctx) || mostUsedModel(monthModels)
  return {
    ok: true,
    updatedAt: Date.now(),
    currency: currency || 'CNY',
    month: { cost: round(monthCost, 6), tokens: Math.round(monthTokens), requests: Math.round(monthRequests) },
    today: { cost: round(todayCost.cost, 6), tokens: Math.round(todayTokens.tokens), requests: Math.round(todayTokens.requests) },
    totalCost: totalCost === null ? null : round(totalCost, 6),
    model,
    unitPrice: model === null ? undefined : unitPrices(monthModels, model),
    breakdown: {
      today: {
        tokensByType: todayTokens.tokensByType,
        costByType: todayCost.costByType,
      },
      month: monthByType,
    },
  }
}

function mostUsedModel(models) {
  let best = null
  let bestTokens = -1
  for (const [model, entry] of models) {
    const tokens = sumByType(entry.tokensByType || {}, TOKEN_TYPES)
    const cost = Object.values(entry.costByType || {}).reduce((a, b) => a + b, 0)
    const weight = tokens > 0 ? tokens : cost
    if (weight > bestTokens) { bestTokens = weight; best = model }
  }
  return best
}

/**
 * Collect the signed-in account's usage. Returns a small JSON-safe object:
 *   { ok:true, updatedAt, currency, today:{cost,tokens,requests}, month:{...},
 *     totalCost, model, unitPrice:{cacheHit,cacheMiss,output},
 *     breakdown:{today,month} }
 *   { ok:false, signedOut?:true, error }
 * Results are cached for USAGE_TTL_MS; a failed refresh keeps the last good
 * value with `stale:true` (and its original updatedAt) so the bottom bar does
 * not flicker and the tooltip can say the numbers are old.
 */
export async function collectUsage(ctx, account) {
  if (!account || typeof account.getPlatformSession !== 'function') {
    return { ok: false, error: 'deepseekAccount.getPlatformSession is unavailable' }
  }
  let session
  try {
    session = await account.getPlatformSession()
  } catch (error) {
    return { ok: false, error: error && error.message ? error.message : String(error) }
  }
  if (session === null || session === undefined) {
    return { ok: false, signedOut: true, error: 'not signed in' }
  }
  // A per-credential fingerprint keeps two accounts apart even when a grant
  // carries no user id: a switched login never reads the previous cache.
  const fingerprint = createHash('sha256').update(String(session.token || '')).digest('hex').slice(0, 16)
  const key = `${session.origin}|${session.userId || ''}|${fingerprint}`
  const now = Date.now()
  if (cache.key === key && cache.value !== null && now - cache.at < USAGE_TTL_MS) return cache.value
  if (cache.inflight !== null && cache.inflightKey === key) return cache.inflight
  const run = (async () => {
    try {
      const value = await fetchUsage(ctx, session)
      cache.key = key
      cache.at = Date.now()
      cache.value = value
      return value
    } catch (error) {
      if (cache.key === key && cache.value !== null) return { ...cache.value, stale: true }
      return { ok: false, error: error && error.message ? error.message : String(error) }
    }
  })()
  cache.inflight = run
  cache.inflightKey = key
  try {
    return await run
  } finally {
    if (cache.inflight === run) { cache.inflight = null; cache.inflightKey = null }
  }
}
