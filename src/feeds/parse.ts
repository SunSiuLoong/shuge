import { evalField, evalList, evalJsonField, evalJsonList, parseRule } from './engine'
import { detectBlocked, type FetchResult } from './fetch'
import type { Feed, FeedItem, FeedRules } from './types'

/**
 * 解析层：把拉到的正文按规则解析成文章列表。
 *
 * 一条源可能是 HTML（CSS/XPath 规则）也可能是 JSON（JSONPath 规则）。
 * 这里按 list 规则的类型自动分流，对上层屏蔽差异——上层只管拿 FeedItem[]。
 */

export interface ParseResult {
  items: FeedItem[]
  /** 规则命中数（= items.length，但明确返回便于健康检查引用） */
  hit: number
}

/** 补全相对链接为绝对链接 */
export const absUrl = (link: string, base: string): string => {
  if (!link) return ''
  if (/^https?:\/\//i.test(link)) return link
  try {
    return new URL(link, base || undefined).href
  } catch {
    return link
  }
}

/** 首字回退用的显示名首字（图标取不到时显示） */
export const initialOf = (name: string): string => {
  const s = (name || '?').trim()
  return s ? Array.from(s)[0].toUpperCase() : '?'
}

/** 探测 list 规则是不是 JSON 型 */
const isJsonRule = (rule: string): boolean => parseRule(rule).kind === 'json'

/**
 * 尝试把正文按 JSON 解析（剥掉 JSONP 包裹 / 前置 HTML）。
 * 解不出返回 null，调用方回退到 HTML 解析。
 */
const tryParseJson = (text: string): unknown => {
  const t = text.trim()
  // 直接 JSON
  if (/^[[{]/.test(t)) {
    try { return JSON.parse(t) } catch { /* 继续 */ }
  }
  // JSONP：foo({...}) / foo([...])
  const m = /^[\w$.]+\s*\(([\s\S]*)\)\s*;?$/.exec(t)
  if (m) {
    try { return JSON.parse(m[1]) } catch { /* 继续 */ }
  }
  // HTML 里嵌的 var data = {...}
  const vm = /(?:var|let|const)\s+\w+\s*=\s*(\{[\s\S]*\})\s*;?/.exec(t)
  if (vm) {
    try { return JSON.parse(vm[1]) } catch { /* 继续 */ }
  }
  return null
}

/** 单条记录抽成一个 FeedItem */
const buildItem = (
  scope: Element | unknown,
  rules: FeedRules,
  baseUrl: string,
  feedId: number,
  now: number,
): FeedItem | null => {
  const title = evalField(scope as Element, rules.title).trim()
  let link = ''
  if (rules.link) link = evalField(scope as Element, rules.link).trim()
  if (!title && !link) return null
  const summary = rules.summary ? evalField(scope as Element, rules.summary).trim() : ''
  const content = rules.content ? evalField(scope as Element, rules.content).trim() : ''
  const coverUrl = rules.cover ? evalField(scope as Element, rules.cover).trim() : ''
  let publishedAt: number | undefined
  if (rules.published) {
    const raw = evalField(scope as Element, rules.published).trim()
    const t = raw ? Date.parse(raw) : NaN
    if (Number.isFinite(t)) publishedAt = t
  }
  const abs = absUrl(link, baseUrl)
  return {
    feedId,
    guid: abs || title,
    title: title || '(无标题)',
    link: abs,
    summary: summary || undefined,
    content: content || undefined,
    coverUrl: coverUrl ? absUrl(coverUrl, baseUrl) : undefined,
    publishedAt,
    read: false,
    fetchedAt: now,
  }
}

/** 单条 JSON 记录抽成 FeedItem */
const buildJsonItem = (
  obj: unknown,
  rules: FeedRules,
  baseUrl: string,
  feedId: number,
  now: number,
): FeedItem | null => {
  const title = evalJsonField(obj, rules.title).trim()
  const link = rules.link ? evalJsonField(obj, rules.link).trim() : ''
  if (!title && !link) return null
  const summary = rules.summary ? evalJsonField(obj, rules.summary).trim() : ''
  const content = rules.content ? evalJsonField(obj, rules.content).trim() : ''
  const coverUrl = rules.cover ? evalJsonField(obj, rules.cover).trim() : ''
  let publishedAt: number | undefined
  if (rules.published) {
    const raw = evalJsonField(obj, rules.published).trim()
    const t = raw ? Date.parse(raw) : NaN
    if (Number.isFinite(t)) publishedAt = t
  }
  const abs = absUrl(link, baseUrl)
  return {
    feedId,
    guid: abs || title,
    title: title || '(无标题)',
    link: abs,
    summary: summary || undefined,
    content: content || undefined,
    coverUrl: coverUrl ? absUrl(coverUrl, baseUrl) : undefined,
    publishedAt,
    read: false,
    fetchedAt: now,
  }
}

/**
 * 把一次拉取结果解析成文章列表。
 * @param feed 源（带规则）
 * @param res 拉取结果
 */
export const parseFeed = (feed: Feed, res: FetchResult): ParseResult => {
  const now = Date.now()
  const baseUrl = feed.homeUrl || feed.sourceUrl
  const rules = feed.rules

  // 反爬拦截优先判：体积小 + 关键词
  if (res.ok && detectBlocked(res.text)) {
    return { items: [], hit: 0 }
  }

  // 空列表规则 → 标准 RSS/Atom XML 解析
  if (!rules.list.trim()) {
    const rssItems = parseRssDefault(res.text, baseUrl, feed.id ?? 0, now)
    if (rssItems.length > 0) {
      return { items: rssItems, hit: rssItems.length }
    }
  }

  // JSON 型列表规则：先试 JSON
  if (isJsonRule(rules.list)) {
    const data = tryParseJson(res.text)
    if (data != null) {
      const arr = evalJsonList(data, rules.list)
      const items: FeedItem[] = []
      for (const obj of arr) {
        const it = buildJsonItem(obj, rules, baseUrl, feed.id ?? 0, now)
        if (it) items.push(it)
      }
      return { items, hit: items.length }
    }
    // JSON 解不出就落到 HTML（可能是规则写错或返回了错误页）
  }

  // HTML 型：DOMParser 解析
  const doc = new DOMParser().parseFromString(res.text, 'text/html')
  const els = evalList(doc, rules.list)
  const items: FeedItem[] = []
  for (const el of els) {
    const it = buildItem(el, rules, baseUrl, feed.id ?? 0, now)
    if (it) items.push(it)
  }

  // 去重（同 guid 留第一个）
  const seen = new Set<string>()
  const dedup = items.filter((x) => {
    if (!x.guid) return false
    if (seen.has(x.guid)) return false
    seen.add(x.guid)
    return true
  })
  return { items: dedup, hit: dedup.length }
}

/**
 * 标准 RSS/Atom XML 解析（RssParserDefault 语义）。
 * 用于列表规则为空的订阅源。
 */
const parseRssDefault = (
  text: string,
  baseUrl: string,
  feedId: number,
  now: number,
): FeedItem[] => {
  const doc = new DOMParser().parseFromString(text, 'text/xml')
  // RSS: <item>；Atom: <entry>
  const items = doc.querySelectorAll('item, entry')
  if (items.length === 0) return []

  const result: FeedItem[] = []
  for (const item of items) {
    // 标题
    const titleEl = item.querySelector('title')
    const title = titleEl?.textContent?.trim() ?? ''

    // 链接：RSS 用 <link> 文本，Atom 用 <link href="...">
    let link = ''
    const linkEl = item.querySelector('link')
    if (linkEl) {
      if (linkEl.getAttribute('href')) {
        link = linkEl.getAttribute('href')!
      } else {
        link = linkEl.textContent?.trim() ?? ''
      }
    }

    // 正文：RSS <description>，Atom <content> / <summary>
    let content = ''
    let summary = ''
    const descEl = item.querySelector('description')
    const contentEl = item.querySelector('content')
    const summaryEl = item.querySelector('summary')
    content = contentEl?.textContent?.trim() ?? descEl?.textContent?.trim() ?? ''
    summary = summaryEl?.textContent?.trim() ?? descEl?.textContent?.trim() ?? ''

    // 封面：enclosure[type^="image"] 或 <image><url>
    let coverUrl = ''
    const enclosure = item.querySelector('enclosure[type^="image"], enclosure')
    if (enclosure) {
      coverUrl = enclosure.getAttribute('url') ?? ''
    }
    if (!coverUrl) {
      const imgEl = item.querySelector('image url, image')
      coverUrl = imgEl?.textContent?.trim() ?? ''
    }

    // 时间：RSS <pubDate>，Atom <updated> / <published>
    let publishedAt: number | undefined
    const dateEl = item.querySelector('pubDate, updated, published')
    if (dateEl) {
      const t = Date.parse(dateEl.textContent?.trim() ?? '')
      if (Number.isFinite(t)) publishedAt = t
    }

    const abs = absUrl(link, baseUrl)
    if (!title && !abs) continue
    result.push({
      feedId,
      guid: abs || title,
      title: title || '(无标题)',
      link: abs,
      summary: summary || undefined,
      content: content || undefined,
      coverUrl: coverUrl ? absUrl(coverUrl, baseUrl) : undefined,
      publishedAt,
      read: false,
      fetchedAt: now,
    })
  }
  return result
}

/**
 * 正文 HTML 后处理：给视频补上网页自带播放器。
 *
 * 源站正文里的 <video> 常见两种「放不出来」：
 *  1. 没有 controls 属性（源站靠自家 JS 控件播放，进 App 没脚本就是个死框）；
 *  2. 真实地址挂在 data-src / data-original 等懒加载属性上，src 是空的。
 * 这里统一：把懒加载地址提升为 src，并强制加 controls（网页自带播放器）。
 */
export const withNativePlayer = (html: string): string => {
  if (!html || !/<video[\s>]/i.test(html)) return html
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html')
  const body = doc.body
  if (!body) return html
  for (const v of Array.from(body.querySelectorAll('video'))) {
    // 懒加载地址提升为真实 src
    if (!v.getAttribute('src')) {
      for (const attr of ['data-src', 'data-original', 'data-url', 'data-mp4']) {
        const lazy = v.getAttribute(attr)
        if (lazy) {
          v.setAttribute('src', lazy)
          break
        }
      }
    }
    // <source> 子元素同样处理
    for (const s of Array.from(v.querySelectorAll('source'))) {
      if (!s.getAttribute('src')) {
        for (const attr of ['data-src', 'data-original', 'data-url']) {
          const lazy = s.getAttribute(attr)
          if (lazy) {
            s.setAttribute('src', lazy)
            break
          }
        }
      }
    }
    // 网页自带播放器：controls + 竖屏内联播放
    v.setAttribute('controls', '')
    v.setAttribute('playsinline', '')
    v.setAttribute('preload', 'metadata')
    v.removeAttribute('autoplay')
  }
  return body.innerHTML
}
