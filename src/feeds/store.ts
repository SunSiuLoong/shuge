import { reactive, watch } from 'vue'
import { db } from '../db'
import { fetchUrl } from './fetch'
import { parseFeed } from './parse'
import { buildLegadoGlobals, isJsUrl, evalJsUrl, clearMemCache } from './jsapi'
import { setJsGlobals, clearJsGlobals, clearVars } from './engine'
import type { Feed, FeedItem } from './types'

/**
 * 从源自带的 jsLib（地址发布页型源的 qiehuanlib 起始页映射）里提取订阅源落地路径。
 *
 * 这类源的 sourceUrl 靠 JS 算出当前活域名，只得到一个裸域名（如 https://www.yck2026.fun），
 * 而「订阅源合集」项目列表其实挂在子路径上。路径不写死，从源自己的 jsLib 取：
 *   qiehuanlib=[{首页:""},{阅读:"/yuedu/index/index.html"},...,{订阅源合集:"/yuedu/rsss/index.html"}];
 * 优先取「订阅源合集」，没有再取「订阅源」，取不到回退「阅读」首页，都没有就返回 ''（用裸域名）。
 * 返回的路径带前导斜杠、不带尾斜杠（'' 表示不加路径）。
 */
const landingPathFromJsLib = (jsLib: string | undefined): string => {
  if (!jsLib) return ''
  const collectPaths = (label: string): string[] => {
    const out: string[] = []
    const all = jsLib.match(new RegExp(`\\{[^{}]*?${label}[^{}]*?:\\\\?"[^"\\\\}]+`, 'g'))
    for (const m of all ?? []) {
      const v = new RegExp(`:\\\\?"([^"\\\\}]+)`).exec(m)
      if (v?.[1]) out.push(v[1])
    }
    return out
  }
  for (const label of ['订阅源合集', '订阅源', '阅读']) {
    for (const p of collectPaths(label)) {
      const path = p.startsWith('/') ? p : `/${p}`
      if (/^\/[\w./-]+$/.test(path) && !path.endsWith('/')) return path
    }
  }
  return ''
}

/** 引导代码里的发布页域名（如 yckceo.vip）。镜像都挂时 sourceUrl 会落回这个默认域名 */
const publishHostOf = (code: string): string => {
  const m = /https?:\/\/[^\s'"`,)\\]+/.exec(code)
  if (!m) return ''
  try { return new URL(m[0]).hostname } catch { return '' }
}

/**
 * 订阅源存储层：CRUD + 拉取入库。
 *
 * 去重靠 [feedId+guid] 唯一索引（guid = 文章 link，没 link 用 title）。
 * 拉取是「增量合并」：新文章插入，已存在的更新标题/摘要，已读状态保留。
 */

/* ---- 订阅源功能总开关（持久化到 localStorage） ---- */
const FEED_ENABLED_KEY = 'shuge.feedEnabled.v1'

const loadEnabled = (): boolean => {
  try {
    const raw = localStorage.getItem(FEED_ENABLED_KEY)
    if (raw == null) return true // 默认开
    return raw === '1'
  } catch {
    return true
  }
}

export const feedEnabled = reactive<{ value: boolean }>({ value: loadEnabled() })

watch(feedEnabled, (v) => {
  try { localStorage.setItem(FEED_ENABLED_KEY, v.value ? '1' : '0') } catch { /* 忽略 */ }
}, { deep: true })

/* ---- relay 地址（浏览器端反代，APK 用不到） ---- */
const RELAY_KEY = 'shuge.feedRelay.v1'

const loadRelay = (): string => {
  try { return localStorage.getItem(RELAY_KEY) ?? '' } catch { return '' }
}

export const feedRelay = reactive<{ value: string }>({ value: loadRelay() })

watch(feedRelay, (v) => {
  try { localStorage.setItem(RELAY_KEY, v.value) } catch { /* 忽略 */ }
}, { deep: true })

/* ---- CRUD ---- */

export const listFeeds = async (): Promise<Feed[]> => {
  const all = await db.feeds.toArray()
  return all.sort((a, b) => a.name.localeCompare(b.name, 'zh'))
}

export const getFeed = (id: number): Promise<Feed | undefined> => db.feeds.get(id)

export const addFeed = async (feed: Omit<Feed, 'id'>): Promise<number> =>
  db.feeds.add(feed as Feed)

export const patchFeed = async (id: number, patch: Partial<Feed>): Promise<void> => {
  // Dexie 不接受 undefined，深度清一遍（同 patchBook 的处理）
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(patch)) out[k] = v === undefined ? null : v
  await (db.feeds as unknown as {
    update: (key: number, changes: Record<string, unknown>) => Promise<number>
  }).update(id, out)
}

export const deleteFeed = async (id: number): Promise<void> => {
  await db.transaction('rw', [db.feeds, db.feedItems], async () => {
    await db.feeds.delete(id)
    await db.feedItems.where('feedId').equals(id).delete()
  })
}

/** 按源拿文章列表（已读/未读都返回，按发布时间倒序，没时间的按抓取时间倒序） */
export const listItems = async (feedId: number): Promise<FeedItem[]> => {
  const all = await db.feedItems.where('feedId').equals(feedId).toArray()
  return all.sort(
    (a, b) => (b.publishedAt ?? b.fetchedAt) - (a.publishedAt ?? a.fetchedAt),
  )
}

export const markItemRead = async (itemId: number, read = true): Promise<void> => {
  await db.feedItems.update(itemId, { read })
}

/** 把某源所有文章标已读 */
export const markAllRead = async (feedId: number): Promise<void> => {
  const items = await db.feedItems.where('feedId').equals(feedId).toArray()
  await db.transaction('rw', db.feedItems, async () => {
    for (const it of items) {
      if (!it.read) await db.feedItems.update(it.id!, { read: true })
    }
  })
}

/** 未读数（书架/列表角标用） */
export const unreadCount = async (feedId: number): Promise<number> =>
  db.feedItems.where('feedId').equals(feedId).and((x) => !x.read).count()

/* ---- 拉取入库 ---- */

export interface FetchReport {
  feedId: number
  added: number
  updated: number
  hit: number
  ok: boolean
  error?: string
}

export interface ResolvedTarget {
  /** 实际要抓/打开的地址（@js: 引导源已求值，并补上 jsLib 里的落地路径） */
  url: string
  /** 引导 JS 算出的 HTTP 头（如 User-Agent） */
  headers?: Record<string, string>
}

/**
 * 解析订阅源的真实地址。
 *
 * 普通源 sourceUrl 原样返回；地址发布页型引导源（sourceUrl 是 http@js:...）先跑原生预引导
 * 或同步引导 JS 选出活域名，再按 jsLib 里的起始页映射补上落地路径。
 */
export const resolveFeedUrl = async (feed: Feed): Promise<ResolvedTarget> => {
  // [shuge] legado 全局注入：引导型源靠 header 里的 JS 自动选活域名，
  // sourceUrl 是 http@js:eval(cache.getFromMemory(...))。求值前先注入全套全局。
  clearMemCache()
  clearVars()
  const globals = buildLegadoGlobals({ baseUrl: feed.sourceUrl, source: { sourceUrl: feed.sourceUrl, name: feed.name } })
  setJsGlobals(globals)
  try {
    // header 可能是 JSON（HTTP 头）也可能是 @js: 引导 JS。@js: 先执行，末尾 JSON.stringify 的返回值当 HTTP 头
    let customHeaders: Record<string, string> | undefined
    let publishHost = ''
    const headerRaw = (feed.header ?? '').trim()
    if (headerRaw.startsWith('@js:')) {
      // 引导 JS：跑一遍（内部 cache.putMemory 存真实域名）。返回值若是 JSON 串则当作 HTTP 头
      const bootCode = headerRaw.slice(4)
      publishHost = publishHostOf(bootCode)
      let bootOut = ''
      try {
        const keys = Object.keys(globals)
        // 不能用 "use strict"：引导 JS 里有 with(aly){...}，严格模式禁止 with 会直接语法错误；
        // 且末尾 JSON.stringify(...) 是表达式非 return，靠 cache.putMemory 副作用存真实域名
        const fn = new Function(...keys, `${bootCode}\n`)
        const out = fn(...keys.map((k) => globals[k]))
        bootOut = out != null ? String(out) : ''
      } catch { /* 引导失败继续，靠 sourceUrl 求值兜底 */ }
      const t = bootOut.trim()
      if (t.startsWith('{')) {
        try { customHeaders = JSON.parse(t) as Record<string, string> } catch { /* 忽略 */ }
      }
    } else if (headerRaw) {
      try {
        const h = JSON.parse(headerRaw) as Record<string, string>
        if (h && typeof h === 'object') customHeaders = h
      } catch { /* 非 JSON 忽略 */ }
    }

    // sourceUrl：@js: 型先求值成真实 URL，否则原样用
    let targetUrl = feed.sourceUrl
    if (isJsUrl(targetUrl)) {
      const evaled = evalJsUrl(targetUrl, globals)
      if (evaled) {
        targetUrl = evaled
        // [shuge] 地址发布页型源只算出裸域名，而订阅源项目列表挂在子路径（源自带 jsLib 里
        // 的起始页映射）。裸域名落地会是导航首页，命中的不是订阅源项目，这里补上落地路径。
        // 镜像全挂时会退回发布页默认域名；这时别硬拼子路径（必然 404），直接显示发布页兜底。
        let fellBackToPublish = false
        try { fellBackToPublish = !!publishHost && new URL(evaled).hostname === publishHost } catch { /* 忽略 */ }
        const path = fellBackToPublish ? '' : landingPathFromJsLib(feed.jsLib)
        if (path) {
          try { targetUrl = new URL(path, evaled.replace(/\/+$/, '')).href } catch { /* 保持裸域名 */ }
        }
      }
    }
    return { url: targetUrl, headers: customHeaders }
  } finally {
    clearJsGlobals()
  }
}

/**
 * 拉一个源的最新文章并入库（增量合并，保留已读状态）。
 * 返回报告供 UI 提示。失败时不抛，把错误塞进报告（调用方决定怎么提示）。
 */
export const fetchFeed = async (feed: Feed, relay?: string): Promise<FetchReport> => {
  const base: FetchReport = { feedId: feed.id!, added: 0, updated: 0, hit: 0, ok: false }
  if (!feed.id) return { ...base, error: '源未入库' }
  try {
    const { url: targetUrl, headers: customHeaders } = await resolveFeedUrl(feed)
    const res = await fetchUrl(targetUrl, {
      relay: relay ?? feedRelay.value,
      headers: customHeaders,
    })
    if (!res.ok) {
      return { ...base, error: `HTTP ${res.status}${res.error ? ` · ${res.error}` : ''}` }
    }
    const { items, hit } = parseFeed(feed, res)
    if (hit === 0) {
      return { ...base, hit: 0, error: '规则未命中任何条目' }
    }
    // 增量合并
    const existing = await db.feedItems.where('feedId').equals(feed.id).toArray()
    const byGuid = new Map(existing.map((x) => [x.guid, x]))
    let added = 0
    let updated = 0
    await db.transaction('rw', db.feedItems, async () => {
      for (const it of items) {
        const old = byGuid.get(it.guid)
        if (!old) {
          await db.feedItems.add({ ...it, id: undefined })
          added += 1
        } else {
          // 已存在：更新标题/摘要/正文，保留已读
          await db.feedItems.update(old.id!, {
            title: it.title,
            summary: it.summary,
            content: it.content,
            coverUrl: it.coverUrl,
            fetchedAt: it.fetchedAt,
          })
          updated += 1
        }
      }
    })
    // 顺手更新命中数（健康检查的免费探针）
    await patchFeed(feed.id, { itemCount: hit, lastOkAt: Date.now() })
    return { ...base, added, updated, hit, ok: true }
  } catch (e) {
    return { ...base, error: e instanceof Error ? e.message : '拉取失败' }
  }
}

/** 批量拉取：串行 + 每源之间歇 300ms，避免并发太高被第三方拒 */
export const fetchAllFeeds = async (
  feeds: Feed[],
  onProgress?: (done: number, total: number, feed: Feed) => void,
): Promise<FetchReport[]> => {
  const reports: FetchReport[] = []
  let done = 0
  for (const feed of feeds) {
    if (!feed.enabled) { done += 1; continue }
    reports.push(await fetchFeed(feed))
    done += 1
    onProgress?.(done, feeds.length, feed)
    if (done < feeds.length) await new Promise((r) => setTimeout(r, 300))
  }
  return reports
}

/* ---- 导出：把源导成 legado 格式 JSON（备份/分享/诊断） ---- */

/** 把单个源还原成 legado 订阅源 JSON 结构（字段名对齐 legado） */
const feedToLegado = (f: Feed): Record<string, unknown> => ({
  sourceName: f.name,
  sourceUrl: f.sourceUrl,
  sourceIcon: f.iconUrl ?? '',
  sourceGroup: f.group ?? '',
  articleStyle: 0,
  type: 0,
  header: f.header ?? '',
  enabled: f.enabled,
  singleUrl: f.rules.list.trim() === '',
  sortUrl: '',
  lastUpdateTime: f.lastOkAt ?? 0,
  customOrder: 0,
  ruleArticles: f.rules.list,
  ruleTitle: f.rules.title,
  ruleLink: f.rules.link,
  rulePubDate: f.rules.published ?? '',
  ruleImage: f.rules.cover ?? '',
  ruleSummary: f.rules.summary ?? '',
  ruleContent: f.rules.content ?? '',
  ruleNextPage: f.rules.nextPage ?? '',
})

/** 导出全部源为 legado 格式 JSON 字符串 */
export const exportFeedsJson = async (): Promise<string> => {
  const all = await db.feeds.toArray()
  return JSON.stringify(all.map(feedToLegado), null, 2)
}
