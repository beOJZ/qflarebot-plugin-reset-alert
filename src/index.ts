import { definePlugin } from '@qqbot/sdk'
import type { PluginContext } from '@qqbot/sdk'

export interface Config {
  enableCodex: boolean
  enableAntigravity: boolean
}

type ProviderKey = 'codex' | 'antigravity'
type AlertStage = 'preview' | 'confirmed'

export interface ResetAlertItem {
  provider: ProviderKey
  providerLabel: string
  id: string
  stage: AlertStage
  /** Dedupe key: `${provider}:${id}:${stage}` */
  key: string
  summary: string
  announcedAt: string
  url: string
  windowLabel?: string
  credit: string
}

interface SubscriptionTarget {
  scene: 'group' | 'c2c'
  id: string
  addedAt: number
}

interface StoredState {
  seenKeys: string[]
  initialized: boolean
  lastCheckAt?: number
}

const SUBS_KEY = 'subs_v1'
const STATE_KEY = 'state_v1'
const MAX_SEEN_KEYS = 200
const RECENT_WINDOW_MS = 48 * 3600 * 1000
const USER_AGENT = 'qflarebot-reset-alert/0.1.2 (+https://github.com/beOJZ/qflarebot-plugin-reset-alert)'
const CODEX_FEED_URL = 'https://codex-reset.com/api/feed'
const ANTIGRAVITY_URL = 'https://antigravityreset.com/'

function formatBeijingTime(iso: string | undefined | null): string {
  if (!iso) return '未知时间'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(d) + ' (北京时间)'
  } catch {
    return d.toISOString()
  }
}

function cleanText(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim().slice(0, 400)
}

function isRecent(iso: string): boolean {
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return false
  return Date.now() - t <= RECENT_WINDOW_MS
}

export async function fetchCodexAlerts(): Promise<ResetAlertItem[]> {
  async function read(url: string) {
    const res = await fetch(url, {
      headers: { 'user-agent': USER_AGENT, accept: 'application/json' },
      signal: AbortSignal.timeout(15_000),
    })
    if (!res.ok) throw new Error(`codex-reset.com HTTP ${res.status}`)
    return res.json()
  }

  // Only forecast determines state. The feed enriches text and permalinks, never timing.
  const [forecast, feed] = await Promise.all([
    read('https://codex-reset.com/api/forecast') as Promise<{
      last_reset_at?: string
      official_signal?: {
        tweet_id?: string
        at?: string
        summary?: string
        url?: string
        active?: boolean
        window?: { end_at?: string }
      } | null
    }>,
    read(CODEX_FEED_URL).catch(() => null) as Promise<{
      tweets?: Array<{ id: string; text?: string; url?: string }>
      events?: Array<{ id: string; group?: string; announced_at?: string; summary?: string; url?: string }>
    } | null>,
  ])
  const last = forecast.last_reset_at
  if (!last || !Number.isFinite(Date.parse(last))) throw new Error('缺少最近一次已确认重置时间')
  const tweets = Array.isArray(feed?.tweets) ? feed.tweets : []
  const events = Array.isArray(feed?.events) ? feed.events : []
  const event = events.find(e => e.group === 'reset' && Date.parse(e.announced_at || '') === Date.parse(last))
  const post = event && tweets.find(t => t.id === event.id)
  const common = {
    provider: 'codex' as const, providerLabel: 'OpenAI Codex',
    credit: 'Data: codex-reset.com (https://codex-reset.com/)',
  }
  const id = event?.id || last
  const items: ResetAlertItem[] = [{
    ...common, id, stage: 'confirmed', key: `codex:${id}:confirmed`,
    announcedAt: last, url: event?.url || post?.url || 'https://codex-reset.com/',
    summary: cleanText(post?.text || event?.summary || '追踪站已确认全局额度重置。'),
  }]
  const sig = forecast.official_signal
  const end = sig?.window?.end_at
  const deadline = Date.parse(end || '')
  if (sig?.tweet_id && sig.at && sig.active !== false && sig.tweet_id !== id &&
      Date.parse(sig.at) > Date.parse(last) && !(deadline <= Date.now())) {
    const tweet = tweets.find(t => t.id === sig.tweet_id)
    const text = (tweet?.text || sig.summary || '').replace(/\s+/g, ' ').trim()
    // A long post may only describe the upcoming reset in its closing sentences.
    const summary = text.length > 260 ? text.slice(0, 55) + ' … ' + text.slice(-190) : text
    items.unshift({
      ...common, id: sig.tweet_id, stage: 'preview', key: `codex:${sig.tweet_id}:preview`,
      announcedAt: sig.at, url: sig.url || tweet?.url || 'https://codex-reset.com/',
      summary: summary || '出现新的额度重置信号，尚未确认生效。',
      windowLabel: Number.isFinite(deadline) ? '截至 ' + formatBeijingTime(end) + '，非确定生效时间' : undefined,
    })
  }
  return items
}

async function readCodex(ctx: PluginContext<Config>) {
  const key = 'codex_forecast_v1'
  const now = Date.now()
  const cached = await ctx.kv.getJSON<{ until: number; items: ResetAlertItem[] }>(key).catch(() => null)
  if (cached && cached.until > now) return cached.items
  const items = await fetchCodexAlerts()
  await ctx.kv.put(key, JSON.stringify({ until: Date.now() + 60_000, items }), { ttl: 120 })
    .catch(() => ctx.logger.warn('Codex 缓存写入失败'))
  return items
}


/** Extract JSON array following `"initialEvents":` from antigravityreset.com SSR HTML */
function extractAntigravityEvents(html: string): Array<{
  id?: string
  announcedAt?: string
  sourceUrl?: string
  text?: string
  verified?: boolean
}> {
  // Handle both unescaped and JS-string-escaped RSC payload
  for (const marker of ['\\"initialEvents\\":', '"initialEvents":']) {
    const idx = html.indexOf(marker)
    if (idx < 0) continue
    const start = html.indexOf('[', idx + marker.length)
    if (start < 0) continue

    const isEscaped = marker.startsWith('\\"')
    // Walk to matching closing bracket
    let depth = 0
    let inStr = false
    let escape = false
    let end = -1
    const limit = Math.min(html.length, start + 60_000)

    if (!isEscaped) {
      for (let i = start; i < limit; i++) {
        const ch = html[i]
        if (escape) {
          escape = false
          continue
        }
        if (ch === '\\') {
          escape = true
          continue
        }
        if (ch === '"') {
          inStr = !inStr
          continue
        }
        if (inStr) continue
        if (ch === '[') depth++
        else if (ch === ']') {
          depth--
          if (depth === 0) {
            end = i + 1
            break
          }
        }
      }
      if (end > start) {
        try {
          const parsed = JSON.parse(html.slice(start, end))
          if (Array.isArray(parsed)) return parsed
        } catch {
          // continue fallback
        }
      }
    } else {
      // RSC payload is a JS string literal: \" -> ", \\\\n -> \\n (keep valid JSON escape)
      const rawSlice = html.slice(start, limit)
      const unescaped = rawSlice
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, '\\')
      for (let i = 0; i < unescaped.length; i++) {
        const ch = unescaped[i]
        if (escape) {
          escape = false
          continue
        }
        if (ch === '\\') {
          escape = true
          continue
        }
        if (ch === '"') {
          inStr = !inStr
          continue
        }
        if (inStr) continue
        if (ch === '[') depth++
        else if (ch === ']') {
          depth--
          if (depth === 0) {
            end = i + 1
            break
          }
        }
      }
      if (end > 0) {
        try {
          const parsed = JSON.parse(unescaped.slice(0, end))
          if (Array.isArray(parsed)) return parsed
        } catch {
          // continue
        }
      }
    }
  }
  return []
}

export async function fetchAntigravityAlerts(): Promise<ResetAlertItem[]> {
  const res = await fetch(ANTIGRAVITY_URL, {
    headers: { 'user-agent': USER_AGENT, accept: 'text/html' },
    signal: AbortSignal.timeout(15_000),
  })
  if (!res.ok) {
    const retry = res.headers.get('retry-after')
    const until = retry && /^\d+$/.test(retry) ? Date.now() + Number(retry) * 1000 : Date.parse(retry || '')
    throw Object.assign(new Error(`antigravityreset.com HTTP ${res.status}`), { status: res.status, until })
  }
  const html = await res.text()
  const rawEvents = extractAntigravityEvents(html)

  const items: ResetAlertItem[] = []
  for (const ev of rawEvents.slice(0, 8)) {
    if (!ev?.id || typeof ev.text !== 'string' || !ev.text.trim() ||
        !ev.announcedAt || !Number.isFinite(Date.parse(ev.announcedAt))) continue
    const id = String(ev.id)
    const text = cleanText(ev.text)
    const looksPreview =
      ev.verified === false ||
      /\b(will reset|tomorrow|upcoming|soon|planned|preview)\b/i.test(text)
    const stage: AlertStage = looksPreview ? 'preview' : 'confirmed'
    items.push({
      provider: 'antigravity',
      providerLabel: 'Google Antigravity (反重力)',
      id,
      stage,
      key: `antigravity:${id}:${stage}`,
      summary: text,
      announcedAt: ev.announcedAt ?? '',
      url: ev.sourceUrl ?? 'https://antigravityreset.com/',
      credit: 'Data: antigravityreset.com (https://antigravityreset.com/)',
    })
  }
  if (!items.length) throw new Error('未解析到有效公告')
  return items.sort((a, b) => Date.parse(b.announcedAt) - Date.parse(a.announcedAt))
}

const AG_CACHE = 'ag_cache_v1'
const MINUTE = 60_000
const MAX_AGE = 7 * 24 * 60 * MINUTE
interface Snapshot {
  items: ResetAlertItem[]
  fetchedAt: number
  next: number
  failures: number
  error?: string
}

async function readAg(ctx: PluginContext<Config>, errors: string[], display: boolean) {
  const now = Date.now()
  let data = await ctx.kv.getJSON<Snapshot>(AG_CACHE).catch(() => null)
  if (!data || now >= data.next) {
    try {
      const items = await fetchAntigravityAlerts()
      data = { items, fetchedAt: now, next: now + 9 * MINUTE, failures: 0 }
    } catch (err) {
      const failures = (data?.failures ?? 0) + 1
      const { status, until } = err as { status?: number; until?: number }
      const base = status === 403 || status === 429 ? 60 : 10
      const delay = Math.min(360, base * 2 ** Math.min(failures - 1, 6)) * MINUTE
      const next = Math.max(now + delay, until && Number.isFinite(until) ? until : 0)
      data = {
        items: data?.items ?? [], fetchedAt: data?.fetchedAt ?? 0,
        next, failures, error: err instanceof Error ? err.message : '请求失败',
      }
    }
    try {
      await ctx.kv.put(AG_CACHE, JSON.stringify(data), { ttl: Math.ceil(Math.max(MAX_AGE, data.next - now) / 1000) })
    } catch {
      ctx.logger.warn('Antigravity 缓存写入失败')
    }
  }
  if (!data.error) return data.items
  // Stale records are for status display only, never delivery or subscription seeding.
  const cached = display && data.items.length && now - data.fetchedAt <= MAX_AGE
  const note = cached ? '显示缓存（' + formatBeijingTime(new Date(data.fetchedAt).toISOString()) + '），' : ''
  errors.push(`Antigravity：${data.error}，${note}${Math.ceil((data.next - now) / MINUTE)} 分钟后可刷新`)
  return cached ? data.items : []
}

async function fetchAllAlerts(ctx: PluginContext<Config>, display = false): Promise<{ items: ResetAlertItem[]; errors: string[] }> {
  const config = ctx.config
  const errors: string[] = []
  const items: ResetAlertItem[] = []
  const tasks: Array<Promise<void>> = []

  if (config.enableCodex !== false) {
    tasks.push(
      readCodex(ctx)
        .then((list) => {
          items.push(...list)
        })
        .catch((err: unknown) => {
          errors.push(`Codex 获取失败: ${err instanceof Error ? err.message : String(err)}`)
        }),
    )
  }
  if (config.enableAntigravity !== false) {
    tasks.push(
      readAg(ctx, errors, display)
        .then((list) => {
          items.push(...list)
        })
        .catch((err: unknown) => {
          errors.push(`Antigravity 获取失败: ${err instanceof Error ? err.message : String(err)}`)
        }),
    )
  }

  await Promise.all(tasks)
  return { items, errors }
}

function formatAlertMessage(item: ResetAlertItem, isTest = false): string {
  const badge = item.stage === 'preview' ? '🔔 额度重置预告' : '🎉 额度重置生效 / 公告'
  const testTag = isTest ? '（测试预览）' : ''
  const lines = [
    `${badge}${testTag}｜${item.providerLabel}`,
    `时间：${formatBeijingTime(item.announcedAt)}`,
  ]
  if (item.windowLabel) {
    lines.push(`预计窗口：${item.windowLabel}`)
  }
  lines.push(`内容：${item.summary}`)
  lines.push(`原帖：${item.url}`)
  lines.push(item.credit)
  return lines.join('\n')
}

function formatStatusSummary(items: ResetAlertItem[], errors: string[], subscribed: boolean): string {
  const lines: string[] = ['📊 AI 额度重置最新动态']

  const codexPreview = items.find((i) => i.provider === 'codex' && i.stage === 'preview')
  const codexConfirmed = items.find((i) => i.provider === 'codex' && i.stage === 'confirmed')
  const agyLatest = items.find((i) => i.provider === 'antigravity')

  lines.push('')
  lines.push('【OpenAI Codex】')
  if (codexPreview) {
    lines.push(`• 最新预告：${formatBeijingTime(codexPreview.announcedAt)}`)
    lines.push(`  ${codexPreview.summary}`)
    if (codexPreview.windowLabel) lines.push(`  预计窗口：${codexPreview.windowLabel}`)
  }
  if (codexConfirmed) {
    lines.push(`• 最近重置：${formatBeijingTime(codexConfirmed.announcedAt)}`)
    lines.push(`  ${codexConfirmed.summary}`)
  }
  if (!codexPreview && !codexConfirmed) {
    lines.push('• 暂无数据')
  }

  lines.push('')
  lines.push('【Google Antigravity (反重力)】')
  if (agyLatest) {
    const label = agyLatest.stage === 'preview' ? '最新预告' : '最近重置'
    lines.push(`• ${label}：${formatBeijingTime(agyLatest.announcedAt)}`)
    lines.push(`  ${agyLatest.summary}`)
  } else if (errors.some(e => e.startsWith('Antigravity'))) {
    lines.push('• 暂时无法更新，请查看 https://antigravityreset.com/')
  } else {
    lines.push('• 暂无数据')
  }

  if (errors.length) {
    lines.push('')
    lines.push(`⚠️ ${errors.join('；')}`)
  }

  lines.push('')
  lines.push(`本会话自动提醒：${subscribed ? '已开启' : '未开启'}（发送 /quota sub 开启，/quota test 预览推送）`)
  lines.push('Data: https://codex-reset.com/ · antigravityreset.com')
  return lines.join('\n')
}

async function loadSubs(ctx: PluginContext<Config>): Promise<SubscriptionTarget[]> {
  const data = await ctx.kv.getJSON<SubscriptionTarget[]>(SUBS_KEY)
  return Array.isArray(data) ? data : []
}

async function saveSubs(ctx: PluginContext<Config>, subs: SubscriptionTarget[]): Promise<void> {
  await ctx.kv.put(SUBS_KEY, JSON.stringify(subs))
}

async function loadState(ctx: PluginContext<Config>): Promise<StoredState> {
  const data = await ctx.kv.getJSON<StoredState>(STATE_KEY)
  if (data && Array.isArray(data.seenKeys)) return data
  return { seenKeys: [], initialized: false }
}

async function saveState(ctx: PluginContext<Config>, state: StoredState): Promise<void> {
  const trimmed: StoredState = {
    initialized: state.initialized,
    seenKeys: state.seenKeys.slice(-MAX_SEEN_KEYS),
    lastCheckAt: state.lastCheckAt,
  }
  await ctx.kv.put(STATE_KEY, JSON.stringify(trimmed))
}

function deliveryKeys(item: ResetAlertItem): string[] {
  return item.provider === 'codex'
    ? [item.key, `codex:${item.announcedAt}:${item.stage}`]
    : [item.key]
}

async function pollAndNotify(ctx: PluginContext<Config>): Promise<{ pushed: number; checked: number; errors: string[] }> {
  const subs = await loadSubs(ctx)
  if (!subs.length) return { pushed: 0, checked: 0, errors: [] }

  const { items, errors } = await fetchAllAlerts(ctx)
  if (!items.length) return { pushed: 0, checked: 0, errors }

  const state = await loadState(ctx)
  const seen = new Set(state.seenKeys)
  // Avoid repeat delivery if feed enrichment disappears or returns, or a legacy
  // false confirmation is now correctly classified as a preview.
  for (const item of items) {
    if (item.provider !== 'codex') continue
    const legacy = `codex:${item.id}:confirmed`
    if (item.stage === 'preview' && seen.delete(legacy)) seen.add(item.key)
    if (deliveryKeys(item).some(k => seen.has(k))) deliveryKeys(item).forEach(k => seen.add(k))
  }

  // First run after initialization: record existing items without spamming historical alerts
  if (!state.initialized) {
    for (const item of items) deliveryKeys(item).forEach(k => seen.add(k))
    await saveState(ctx, { initialized: true, seenKeys: [...seen], lastCheckAt: Date.now() })
    return { pushed: 0, checked: items.length, errors }
  }

  const fresh = items.filter((item) => !seen.has(item.key) && isRecent(item.announcedAt))
  if (!fresh.length) {
    if (seen.size !== state.seenKeys.length || state.seenKeys.some(k => !seen.has(k))) {
      await saveState(ctx, { ...state, seenKeys: [...seen] })
    }
    return { pushed: 0, checked: items.length, errors }
  }

  // Send oldest new alert first (e.g. preview before confirmed)
  fresh.reverse()
  let pushed = 0
  for (const item of fresh) {
    const itemTs = Date.parse(item.announcedAt)
    const msg = formatAlertMessage(item, false)
    for (const sub of subs) {
      // Never push announcements published before this chat subscribed
      if (Number.isFinite(itemTs) && sub.addedAt && itemTs <= sub.addedAt) continue
      const res = await ctx.api.sendMessage({ scene: sub.scene, id: sub.id }, msg)
      if (!res.ok) {
        ctx.logger.warn('重置提醒推送失败', { target: sub, key: item.key, error: res.error })
      } else {
        pushed++
      }
    }
    deliveryKeys(item).forEach(k => seen.add(k))
  }

  await saveState(ctx, { initialized: true, seenKeys: [...seen], lastCheckAt: Date.now() })
  return { pushed, checked: items.length, errors }
}

export default definePlugin<Config>({
  name: 'reset-alert',
  apiVersion: 1,
  displayName: '额度重置提醒',
  description: '追踪 OpenAI Codex 与 Google Antigravity 额度重置预告及重置生效公告，支持私聊/群聊查询与定时主动推送',
  permissions: ['net', 'kv', 'proactive'],

  configSchema: {
    type: 'object',
    properties: {
      enableCodex: {
        type: 'boolean',
        title: '监控 OpenAI Codex (codex-reset.com)',
        default: true,
      },
      enableAntigravity: {
        type: 'boolean',
        title: '监控 Google Antigravity (antigravityreset.com)',
        default: true,
      },
    },
  },
  defaultConfig: {
    enableCodex: true,
    enableAntigravity: true,
  },

  commands: {
    quota: {
      description: '查询或订阅 AI 额度重置提醒',
      usage: '/quota [sub|unsub|test|check]',
      aliases: ['重置', '额度重置', '重置提醒'],
      scenes: ['group', 'c2c'],
      async handler({ session, ctx, args }) {
        const subCmd = (args[0] ?? '').trim().toLowerCase()
        const scene = session.scene === 'group' ? 'group' : 'c2c'
        const targetId = (session as { targetId?: string; groupId?: string; userId?: string }).targetId
          || (session.scene === 'group' ? (session as { groupId?: string }).groupId : session.userId)
        if (!targetId) return '无法识别当前会话 ID'

        if (subCmd === 'sub' || subCmd === '订阅' || subCmd === 'on') {
          const subs = await loadSubs(ctx)
          const exists = subs.some((s) => s.scene === scene && s.id === targetId)
          if (!exists) {
            subs.push({ scene, id: targetId, addedAt: Date.now() })
            await saveSubs(ctx, subs)
          }
          // Seed known alerts on first subscription so old history doesn't spam
          const state = await loadState(ctx)
          if (!state.initialized) {
            const { items } = await fetchAllAlerts(ctx)
            await saveState(ctx, {
              initialized: true,
              seenKeys: items.flatMap(deliveryKeys),
              lastCheckAt: Date.now(),
            })
          }
          const tip =
            scene === 'group'
              ? '\n（群聊主动推送需群主在手机 QQ 机器人设置中开启「机器人主动在群聊内发言」）'
              : ''
          return `✅ 已开启本会话的额度重置提醒（每 10 分钟检测一次，重置预告与正式重置均会推送）。${tip}`
        }

        if (subCmd === 'unsub' || subCmd === '退订' || subCmd === 'off') {
          const subs = await loadSubs(ctx)
          const next = subs.filter((s) => !(s.scene === scene && s.id === targetId))
          if (next.length === subs.length) return '当前会话尚未订阅额度重置提醒。'
          await saveSubs(ctx, next)
          return '已关闭本会话的额度重置自动提醒。'
        }

        if (subCmd === 'test' || subCmd === '测试') {
          const { items, errors } = await fetchAllAlerts(ctx)
          const sample =
            items.find((i) => i.provider === 'codex' && i.stage === 'preview') ??
            items.find((i) => i.provider === 'codex') ??
            items[0]
          if (!sample) {
            return `未拉取到最新测试数据${errors.length ? `（${errors.join('；')}）` : ''}`
          }
          const agy = items.find((i) => i.provider === 'antigravity')
          const parts = [formatAlertMessage(sample, true)]
          if (agy && agy.key !== sample.key) {
            parts.push('---')
            parts.push(formatAlertMessage(agy, true))
          }
          return parts.join('\n')
        }

        if (subCmd === 'check' || subCmd === '检查') {
          const res = await pollAndNotify(ctx)
          if (res.checked === 0 && !res.errors.length) {
            return '当前没有任何已订阅会话，请先发送 /quota sub 开启订阅。'
          }
          return `检查完成：共扫描 ${res.checked} 条记录，新推送 ${res.pushed} 条${res.errors.length ? `\n⚠️ ${res.errors.join('；')}` : ''}。`
        }

        // Default: show latest status
        const [{ items, errors }, subs] = await Promise.all([fetchAllAlerts(ctx, true), loadSubs(ctx)])
        const subscribed = subs.some((s) => s.scene === scene && s.id === targetId)
        return formatStatusSummary(items, errors, subscribed)
      },
    },
  },

  cron: {
    'check-resets': {
      cron: '*/10 * * * *',
      async handler({ ctx }) {
        await pollAndNotify(ctx)
      },
    },
  },
})
