/**
 * dsh-plugin-balance — server half.
 *
 * Reads the signed-in account's balance through the host's own `deepseekAccount`
 * service (the same one the Account settings page uses) and exposes it, together
 * with the account's spend and token usage, as a read-only JSON route for
 * `client.js`. No token, no API key, no Platform call made from the browser:
 * the host already holds the credential and does the work.
 *
 * Route: GET /dsh-plugin-balance/state
 *   {
 *     ok: true, wallets: [{ currency, balance }], bonusWallets: [...],
 *     usage: {
 *       ok: true, currency, model,
 *       today: { cost, tokens, requests }, month: { cost, tokens, requests },
 *       totalCost, unitPrice: { cacheHit, cacheMiss, output },
 *       breakdown: { today, month },
 *     },
 *   }
 *   { ok: false, error: "...", usage: { ok: false, error: "..." } }
 *
 * `wallets` are the recharge ("余额") wallets and `bonusWallets` the granted
 * ("赠金") wallets, exactly as the host's AccountDetails['balance'] projects
 * them. Balances stay decimal strings so no precision is lost in transit.
 */

import { collectUsage } from './usage.mjs'

export const name = 'dsh-plugin-balance'
export const inject = ['webServer']

const ROUTE = '/dsh-plugin-balance/state'
const PLUGIN_VERSION = '0.3.0'
/** How long one route response waits for the platform usage call before answering with balance only. */
const USAGE_WAIT_MS = 4000

/**
 * Wait for `promise` at most `ms`. A slower promise keeps running in the
 * background (and fills the usage cache), so the next poll shows its data
 * while the first response is not held up by a stuck platform endpoint.
 */
function settleWithin(promise, ms) {
  return new Promise((resolve) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      resolve({ ok: false, pending: true, error: 'usage is still loading' })
    }, ms)
    promise.then(
      (value) => { if (!settled) { settled = true; clearTimeout(timer); resolve(value) } },
      (error) => { if (!settled) { settled = true; clearTimeout(timer); resolve({ ok: false, error: errorText(error) }) } },
    )
  })
}

/** Build the current time zone offset in seconds (east of UTC is positive). */
function timezoneOffsetSeconds() {
  try {
    return -new Date().getTimezoneOffset() * 60
  } catch {
    return 0
  }
}

/**
 * The account metadata every account call carries. The shape is the host's own
 * `AccountClientMetadata`: version, locale, timezoneOffsetSeconds.
 * The locale is the requesting browser's preferred language when it is usable.
 */
function clientMetadata(req) {
  const accept = req && req.headers && typeof req.headers['accept-language'] === 'string'
    ? req.headers['accept-language'] : ''
  const preferred = accept.split(',')[0].trim().split('-')[0].toLowerCase()
  const locale = /^[a-z]{2,3}$/.test(preferred) ? preferred : 'zh'
  return {
    version: PLUGIN_VERSION,
    locale,
    timezoneOffsetSeconds: timezoneOffsetSeconds(),
  }
}

/** Project the host's AccountWallet[] into plain { currency, balance } objects. */
function readWallets(list) {
  if (!Array.isArray(list)) return []
  const out = []
  for (const wallet of list) {
    if (wallet === null || typeof wallet !== 'object') continue
    const currency = typeof wallet.currency === 'string' && wallet.currency.trim()
      ? wallet.currency.trim().toUpperCase()
      : 'CNY'
    const raw = wallet.balance
    const balance = typeof raw === 'number'
      ? String(raw)
      : typeof raw === 'string' ? raw.trim() : ''
    if (!balance) continue
    out.push({ currency, balance })
  }
  return out
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

function errorText(error) {
  return error && error.message ? error.message : String(error)
}

export function apply(ctx) {
  if (!ctx || !ctx.webServer || typeof ctx.webServer.register !== 'function') return

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTE,
    handler: async (req, res) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendJson(res, 405, { ok: false, error: 'GET only' })
        return
      }
      try {
        const account = ctx.get('deepseekAccount')
        if (!account || typeof account.getBalance !== 'function') {
          sendJson(res, 200, {
            ok: false,
            error: 'deepseekAccount.getBalance is unavailable',
            usage: { ok: false, error: 'deepseekAccount is unavailable' },
          })
          return
        }
        const [balanceOutcome, usage] = await Promise.all([
          account.getBalance(clientMetadata(req)).then(
            (result) => ({ ok: true, result }),
            (error) => ({ ok: false, error }),
          ),
          settleWithin(collectUsage(ctx, account), USAGE_WAIT_MS),
        ])

        const payload = { ok: false }
        let signedOut = false
        if (!balanceOutcome.ok) {
          payload.error = errorText(balanceOutcome.error)
        } else {
          const result = balanceOutcome.result
          if (result === null || result === undefined) {
            signedOut = true
            payload.error = 'not signed in'
          } else if (result.status === 'failed') {
            payload.error = 'balance query failed'
          } else if (result.status !== 'ready') {
            payload.error = 'unexpected balance result'
          } else {
            payload.ok = true
            payload.wallets = readWallets(result.value)
            payload.bonusWallets = readWallets(result.bonusWallets)
          }
        }
        if (usage.signedOut === true && !payload.ok) signedOut = true
        if (signedOut) payload.signedOut = true
        payload.usage = usage
        sendJson(res, 200, payload)
      } catch (error) {
        const message = errorText(error)
        sendJson(res, 200, { ok: false, error: message, usage: { ok: false, error: message } })
      }
    },
  }))
}
