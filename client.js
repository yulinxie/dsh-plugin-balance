/**
 * dsh-plugin-balance — client half.
 *
 * A slim full-width bar in the `shell.bottom` seat showing the signed-in
 * DeepSeek account balance, today's and this month's spend, token usage and
 * the current model's effective unit price. Data comes from
 * GET /dsh-plugin-balance/state (see index.mjs / usage.mjs), polled once a
 * minute. Secondary details (bonus balance, model, total spent, per-type
 * breakdown, update time) live in the tooltip so the bar stays one short line.
 *
 * The bar inherits the host theme tokens and renders nothing until data is
 * available: a missing balance must never clutter the bottom of the window.
 * `shell.bottom` is a single-occupant seat where the lowest `priority` wins, so
 * this entry uses `-10` (the same convention as other bottom status bars).
 */
window.__ModuleLoader__.load({
  id: 'dsh-plugin-balance',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports

    const react = require('react')
    const h = react.createElement
    const { useEffect, useState } = react

    const ROUTE = '/dsh-plugin-balance/state'
    const POLL_MS = 60 * 1000
    const NS = 'dsh-plugin-balance'

    const EN = {
      balance: 'Balance',
      bonus: 'Bonus',
      title: 'DeepSeek account and usage',
      unavailable: 'Unavailable',
      usage: 'Usage',
      todaySpend: 'Spent today',
      monthSpend: 'Spent this month',
      todayTokens: 'Tokens today',
      monthTokens: 'Tokens this month',
      model: 'Model',
      unitPrice: 'Month avg /1M',
      cacheHit: 'cache hit',
      cacheMiss: 'cache miss',
      prompt: 'input',
      output: 'output',
      totalSpend: 'Total spent',
      tooltipToday: 'Today',
      tooltipMonth: 'This month',
      tooltipPrice: 'effective this month (cost ÷ tokens)',
      tooltipUpdated: 'Updated',
      tooltipStale: 'showing last result (refresh failed)',
      tooltipSource: 'Source: DeepSeek platform usage',
    }
    const ZH = {
      balance: '余额',
      bonus: '赠金',
      title: 'DeepSeek 账户与用量',
      unavailable: '暂不可用',
      usage: '用量',
      todaySpend: '今日消费',
      monthSpend: '本月消费',
      todayTokens: '今日 Token',
      monthTokens: '本月 Token',
      model: '模型',
      unitPrice: '本月均价/百万',
      cacheHit: '缓存命中',
      cacheMiss: '缓存未命中',
      prompt: '输入',
      output: '输出',
      totalSpend: '累计消费',
      tooltipToday: '今日',
      tooltipMonth: '本月',
      tooltipPrice: '本月有效均价（成本 ÷ Token）',
      tooltipUpdated: '更新于',
      tooltipStale: '显示的是上次结果（刷新失败）',
      tooltipSource: '数据来源: DeepSeek 平台用量',
    }

    const styles = {
      bar: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        flexWrap: 'wrap',
        rowGap: 2,
        boxSizing: 'border-box',
        minHeight: 26,
        padding: '3px 12px',
        background: 'var(--dsw-alias-bg-base)',
        borderTop: '1px solid var(--dsw-alias-border-l1)',
        color: 'var(--dsw-alias-label-secondary)',
        fontSize: 12,
        lineHeight: '16px',
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
        userSelect: 'text',
      },
      pill: {
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        flexWrap: 'wrap',
        columnGap: 8,
        rowGap: 2,
        maxWidth: '100%',
      },
      group: {
        display: 'inline-flex',
        alignItems: 'center',
        gap: 5,
        whiteSpace: 'nowrap',
      },
      separator: {
        color: 'var(--dsw-alias-border-l2)',
      },
      label: {
        color: 'var(--dsw-alias-label-secondary)',
        fontSize: 11,
      },
      value: {
        color: 'var(--dsw-alias-label-primary)',
        fontWeight: 600,
      },
      bonus: {
        color: 'var(--dsw-alias-label-secondary)',
        fontWeight: 600,
      },
      muted: {
        color: 'var(--dsw-alias-label-secondary)',
      },
      unavailable: {
        color: 'var(--dsw-alias-state-warn-primary)',
        fontSize: 11,
      },
    }

    function withCommas(intPart) {
      return intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
    }

    function symbolOf(currency) {
      return currency === 'USD' ? '$' : '¥'
    }

    /**
     * Format a decimal balance the way the Account settings page does: two
     * decimals rounded down, sub-cent positive amounts shown as "<0.01", and
     * grouped thousands. Returns null for a non-decimal value.
     */
    function formatMoney(amount, currency) {
      const symbol = symbolOf(currency)
      const text = typeof amount === 'number'
        ? String(amount)
        : String(amount === null || amount === undefined ? '' : amount).trim()
      if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text)) return null
      const negative = text.startsWith('-')
      const body = text.replace(/^[+-]/, '')
      let intPart
      let frac
      let tiny = false
      if (/e/i.test(body)) {
        const n = Math.abs(Number(text))
        if (!Number.isFinite(n)) return null
        tiny = n > 0 && n < 0.01
        const fixed = n.toFixed(2)
        intPart = fixed.slice(0, fixed.length - 3)
        frac = fixed.slice(-2)
      } else {
        const dot = body.indexOf('.')
        const whole = dot === -1 ? body : body.slice(0, dot)
        const fraction = dot === -1 ? '' : body.slice(dot + 1)
        intPart = whole.replace(/^0+(?=\d)/, '') || '0'
        frac = (fraction + '00').slice(0, 2)
        tiny = intPart === '0' && frac === '00' && /[1-9]/.test(fraction)
      }
      const zero = intPart === '0' && frac === '00' && !tiny
      if (negative) {
        if (zero) return `${symbol}0.00`
        if (tiny) return `-${symbol}0.01`
        return `-${symbol}${withCommas(intPart)}.${frac}`
      }
      if (zero) return `${symbol}0.00`
      if (tiny) return `${symbol}<0.01`
      return `${symbol}${withCommas(intPart)}.${frac}`
    }

    /** Format a spend amount: tiny amounts keep precision instead of showing ¥0.00. */
    function formatCost(value, currency) {
      const n = Number(value)
      if (!Number.isFinite(n)) return null
      const symbol = symbolOf(currency)
      const negative = n < 0
      const abs = Math.abs(n)
      const sign = negative ? '-' : ''
      const trimFraction = (text, digits, minDigits = 2) => {
        const fixed = text.toFixed(digits)
        const dot = fixed.indexOf('.')
        let fraction = fixed.slice(dot + 1).replace(/0+$/, '')
        while (fraction.length < minDigits) fraction += '0'
        return `${fixed.slice(0, dot)}.${fraction}`
      }
      if (abs === 0) return `${symbol}0.00`
      if (abs < 1e-6) return `${sign}${symbol}<0.000001`
      if (abs < 0.01) return `${sign}${symbol}${trimFraction(abs, 6)}`
      if (abs < 1) return `${sign}${symbol}${trimFraction(abs, 4)}`
      const fixed = abs.toFixed(2)
      const dot = fixed.indexOf('.')
      const intPart = fixed.slice(0, dot).replace(/^0+(?=\d)/, '') || '0'
      return `${sign}${symbol}${withCommas(intPart)}${fixed.slice(dot)}`
    }

    /** Compact token count: 万/亿 for Chinese, K/M/B elsewhere. */
    function formatTokens(value, lang) {
      const n = Number(value)
      if (!Number.isFinite(n)) return null
      const abs = Math.abs(n)
      const trim = (text) => text.replace(/\.0+$/, '').replace(/(\.\d*?)0+$/, '$1')
      if (String(lang || '').toLowerCase().startsWith('zh')) {
        if (abs >= 1e8) return `${trim((n / 1e8).toFixed(1))}亿`
        if (abs >= 1e4) return `${trim((n / 1e4).toFixed(1))}万`
        return String(Math.round(n))
      }
      if (abs >= 1e9) return `${trim((n / 1e9).toFixed(2))}B`
      if (abs >= 1e6) return `${trim((n / 1e6).toFixed(1))}M`
      if (abs >= 1e3) return `${trim((n / 1e3).toFixed(1))}K`
      return String(Math.round(n))
    }

    /** Three significant digits for a per-million price. */
    function formatPrice(value) {
      const n = Number(value)
      if (!Number.isFinite(n)) return null
      return String(Number(n.toPrecision(3)))
    }

    function formatClock(timestamp) {
      if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) return null
      const date = new Date(timestamp)
      const pad = (n) => (n < 10 ? '0' + n : String(n))
      return `${pad(date.getHours())}:${pad(date.getMinutes())}`
    }

    /** One tooltip line with the token breakdown of a day/month side, or null when empty. */
    function usageBreakdownLine(title, side, t, lang) {
      const tokens = side && side.tokensByType ? side.tokensByType : {}
      const parts = []
      const push = (label, type) => {
        const n = tokens[type]
        if (Number.isFinite(n) && n > 0) parts.push(`${label} ${formatTokens(n, lang)}`)
      }
      push(t('cacheHit'), 'PROMPT_CACHE_HIT_TOKEN')
      push(t('cacheMiss'), 'PROMPT_CACHE_MISS_TOKEN')
      push(t('prompt'), 'PROMPT_TOKEN')
      push(t('output'), 'RESPONSE_TOKEN')
      if (parts.length === 0) return null
      return `${title}: ${parts.join(' · ')}`
    }

    /** Detailed hover text: balance/bonus, model, total, token breakdown, prices, update time. */
    function buildTooltip(state, t, lang) {
      const lines = []
      if (state.ok) {
        const wallets = Array.isArray(state.wallets) ? state.wallets : []
        const values = []
        for (const wallet of wallets) {
          const text = wallet ? formatMoney(wallet.balance, wallet.currency) : null
          if (text) values.push(text)
        }
        const bonusWallets = Array.isArray(state.bonusWallets) ? state.bonusWallets : []
        const bonusValues = []
        for (const wallet of bonusWallets) {
          if (!wallet) continue
          const n = Number(wallet.balance)
          if (!(Number.isFinite(n) && n > 0)) continue
          const text = formatMoney(wallet.balance, wallet.currency)
          if (text) bonusValues.push(text)
        }
        if (values.length > 0 || bonusValues.length > 0) {
          let line = values.length > 0 ? `${t('balance')}: ${values.join(' ')}` : ''
          if (bonusValues.length > 0) {
            const bonus = `${t('bonus')}: ${bonusValues.join(' ')}`
            line = line ? `${line} · ${bonus}` : bonus
          }
          lines.push(line)
        }
      }
      const usage = state.usage && state.usage.ok ? state.usage : null
      if (usage) {
        const currency = usage.currency || 'CNY'
        if (usage.model) lines.push(`${t('model')}: ${usage.model}`)
        if (usage.totalCost !== null && usage.totalCost !== undefined) {
          lines.push(`${t('totalSpend')}: ${formatCost(usage.totalCost, currency)}`)
        }
        if (usage.breakdown && usage.breakdown.today) {
          lines.push(usageBreakdownLine(t('tooltipToday'), usage.breakdown.today, t, lang))
        }
        if (usage.breakdown && usage.breakdown.month) {
          lines.push(usageBreakdownLine(t('tooltipMonth'), usage.breakdown.month, t, lang))
        }
        const price = usage.unitPrice
        if (price && usage.model) {
          const symbol = symbolOf(currency)
          const parts = []
          for (const key of ['cacheHit', 'cacheMiss', 'output']) {
            const value = price[key]
            if (value !== null && value !== undefined) parts.push(`${t(key)} ${symbol}${formatPrice(value)}`)
          }
          if (parts.length > 0) lines.push(`${t('unitPrice')}: ${parts.join(' · ')} /1M (${t('tooltipPrice')})`)
        }
        const clock = formatClock(usage.updatedAt)
        if (clock !== null) {
          lines.push(`${t('tooltipUpdated')} ${clock}${usage.stale ? ' · ' + t('tooltipStale') : ''}`)
        }
      }
      lines.push(t('tooltipSource'))
      return lines.filter(Boolean).join('\n')
    }

    exports.name = 'dsh-plugin-balance'
    exports.inject = ['slots', 'locale']
    exports.apply = (ctx) => {
      if (!ctx || !ctx.slots || typeof ctx.slots.register !== 'function') return

      const locale = ctx.locale && typeof ctx.locale.register === 'function' ? ctx.locale : null
      if (locale) {
        ctx.effect(() => locale.register(NS, 'en', EN))
        ctx.effect(() => locale.register(NS, 'zh', ZH))
      }
      const t = locale && typeof locale.bind === 'function'
        ? locale.bind(NS)
        : (key) => ZH[key] || key

      function BalanceBar() {
        const [, setRevision] = useState(0)
        const [state, setState] = useState(null)

        // Re-render the labels when the active locale changes.
        useEffect(() => {
          if (!locale || typeof locale.subscribe !== 'function') return undefined
          return locale.subscribe(() => setRevision((revision) => revision + 1))
        }, [])

        useEffect(() => {
          let alive = true
          let timer = 0
          const tick = async () => {
            try {
              const res = await fetch(ROUTE, { cache: 'no-store' })
              if (res.status === 401 || res.status === 403) {
                // The route requires a signed-in page; treat it as signed out.
                if (alive) setState({ ok: false, signedOut: true })
              } else {
                if (!res.ok) throw new Error(`HTTP ${res.status}`)
                const body = await res.json()
                if (alive) setState(body)
              }
            } catch {
              if (alive) setState({ ok: false, unreachable: true })
            }
            if (alive) timer = window.setTimeout(tick, POLL_MS)
          }
          tick()
          return () => {
            alive = false
            window.clearTimeout(timer)
          }
        }, [])

        if (!state) return null
        if (state.signedOut === true || state.error === 'not signed in') return null

        const lang = locale && typeof locale.getLocale === 'function' ? (locale.getLocale().active || 'zh') : 'zh'
        const groups = []
        const push = (key, label, values, tone, title) => {
          const clean = (values || []).filter((v) => v !== null && v !== undefined && v !== '')
          if (clean.length === 0) return
          groups.push({ key, label, values: clean, tone: tone || 'primary', title: title || undefined })
        }

        if (state.ok) {
          const wallets = Array.isArray(state.wallets) ? state.wallets : []
          const values = []
          for (const wallet of wallets) {
            const text = wallet ? formatMoney(wallet.balance, wallet.currency) : null
            if (text) values.push(text)
          }
          push('balance', t('balance'), values, 'primary')
        } else {
          push('balance', t('balance'), [t('unavailable')], 'warn')
        }

        const usage = state.usage && state.usage.ok ? state.usage : null
        if (usage) {
          const currency = usage.currency || 'CNY'
          push('today-spend', t('todaySpend'), [formatCost(usage.today && usage.today.cost, currency)], 'primary')
          push('month-spend', t('monthSpend'), [formatCost(usage.month && usage.month.cost, currency)], 'primary')
          push('today-tokens', t('todayTokens'), [formatTokens(usage.today && usage.today.tokens, lang)], 'muted')
          push('month-tokens', t('monthTokens'), [formatTokens(usage.month && usage.month.tokens, lang)], 'muted')
          const price = usage.unitPrice
          if (price) {
            const symbol = symbolOf(currency)
            const parts = []
            if (price.cacheHit !== null && price.cacheHit !== undefined) parts.push(`${t('cacheHit')} ${symbol}${formatPrice(price.cacheHit)}`)
            if (price.cacheMiss !== null && price.cacheMiss !== undefined) parts.push(`${t('cacheMiss')} ${symbol}${formatPrice(price.cacheMiss)}`)
            if (price.output !== null && price.output !== undefined) parts.push(`${t('output')} ${symbol}${formatPrice(price.output)}`)
            if (parts.length > 0) push('unit-price', t('unitPrice'), [parts.join(' · ')], 'primary')
          }
        } else if (state.usage && state.ok && state.usage.signedOut !== true && state.usage.pending !== true) {
          push('usage', t('usage'), [t('unavailable')], 'warn')
        }

        if (groups.length === 0) return null
        const tooltip = buildTooltip(state, t, lang)

        const valueStyle = (tone) => {
          if (tone === 'warn') return styles.unavailable
          if (tone === 'muted') return styles.muted
          if (tone === 'bonus') return styles.bonus
          return styles.value
        }

        const children = []
        groups.forEach((group, index) => {
          if (index > 0) {
            children.push(h('span', { key: `sep-${group.key}`, style: styles.separator, 'aria-hidden': true }, '·'))
          }
          children.push(h(
            'span',
            { key: group.key, style: styles.group, title: group.title },
            h('span', { style: styles.label }, group.label),
            group.values.map((text, i) => h(
              'span',
              { key: `${group.key}-${i}`, style: valueStyle(group.tone) },
              text,
            )),
          ))
        })

        return h(
          'div',
          { style: styles.bar, 'data-dsh-balance': state.ok ? '' : 'unavailable', title: tooltip },
          h(
            'div',
            { style: styles.pill, role: 'status', 'aria-label': t('title') },
            children,
          ),
        )
      }

      const mount = () => ctx.slots.register(
        { name: 'shell.bottom', id: 'balance-pill', priority: -10 },
        BalanceBar,
      )
      if (typeof ctx.slots.inject === 'function') ctx.slots.inject('shell.bottom', mount)
      else mount()
    }

    return module.exports
  },
})
