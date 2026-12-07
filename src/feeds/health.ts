import { fetchUrl, detectBlocked } from './fetch'
import { parseFeed } from './parse'
import { diagnoseListRule } from './engine'
import { patchFeed } from './store'
import type { Feed, FeedHealth } from './types'

/**
 * 订阅源健康检查 — 三层探测 + 8 级状态。
 *
 * 实测依据（见 dev/rss-src-test/健康检查设计.md）：
 * - 光看 HTTP 状态码不够：知乎日报 HTTP 200、14KB 正文，但规则命中 0（站点改版）。
 *   只查连通性会误判「健康」，用户点进去还是空列表。→ 必须含「规则命中数」层。
 * - 单次失败不可判失效：同源连抓 3 次体积会抖动（14823→14791）。
 *   网络抖动/限流/真实失效在单次请求下无法区分。→ 连通性失败时单次检查内重试 3 次。
 *
 * 不做定时后台探测（省掉 Capacitor 后台调度 / Doze 兼容一整块）。
 * 只两个时机：① 写入时（导入非阻塞 / AI 生成阻塞）② 用户手动点检查。
 */

export interface HealthResult {
  status: FeedHealth
  message: string   // 人话说明，给用户看
  detail?: string   // 技术细节，排障用
  hit: number       // 本次规则命中数
  httpStatus: number
}

const RETRIES = 3
const RETRY_DELAYS = [0, 1000, 2000] // 首次立即，失败后 1s / 2s
const SMALL_BODY = 5 * 1024 // < 5KB 且 200 → 几乎必然是验证页/错误页

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/**
 * 跑一次完整健康检查（连通性 + 规则命中），并把结果写回源记录。
 * @param feed 源
 * @param relay 浏览器端反代地址
 */
export const checkHealth = async (feed: Feed, relay?: string): Promise<HealthResult> => {
  if (!feed.id) {
    return { status: 'unknown', message: '源未入库', hit: 0, httpStatus: 0 }
  }

  let lastStatus = 0
  let lastError = ''
  let lastBytes = 0
  let blocked = ''

  // 第 1 层 连通性：失败重试 3 次
  let res = null
  for (let i = 0; i < RETRIES; i++) {
    if (RETRY_DELAYS[i]) await sleep(RETRY_DELAYS[i])
    res = await fetchUrl(feed.sourceUrl, { relay, timeout: 8000 })
    lastStatus = res.status
    lastError = res.error ?? ''
    lastBytes = res.bytes
    if (res.ok) {
      blocked = detectBlocked(res.text) ?? ''
      if (blocked) break // 被拦截，不用再重试
      // 200 但体积异常小，也当成验证页，不重试
      if (res.bytes > 0 && res.bytes < SMALL_BODY) break
      // 成功且不是验证页 → 跳出
      break
    }
  }

  if (!res || !res.ok) {
    // 连通性失败：按错误类型分级
    const status = classifyNetFail(lastStatus, lastError)
    await persist(feed.id, status.status, status.message, 0)
    return { ...status, hit: 0, httpStatus: lastStatus }
  }

  if (blocked) {
    const r: HealthResult = {
      status: 'blocked',
      message: `被反爬拦截（${blocked === 'cloudflare' ? 'Cloudflare 挑战页' : '验证码'}），需 Cookie 或换源`,
      detail: `响应 ${lastBytes} 字节，命中反爬特征`,
      hit: 0,
      httpStatus: lastStatus,
    }
    await persist(feed.id, r.status, r.message, 0)
    return r
  }

  // 第 2 层 结构：规则命中数。命中 0 不重试（HTTP 200 说明站点活着，命中 0 是确定性结果）
  const { hit } = parseFeed(feed, res)
  if (hit === 0) {
    // 诊断：页面标题 + 正文摘要，帮用户判断是不是 SPA / 验证页
    const titleMatch = /<title[^>]*>([^<]*)<\/title>/i.exec(res.text)
    const pageTitle = titleMatch?.[1]?.trim() ?? ''
    const isSpa = /<div id="app"><\/div>|<div id="root"><\/div>|__NEXT_DATA__/.test(res.text)
    const spaNote = isSpa ? '；页面是 JS 渲染的 SPA 空壳，需 WebView 渲染' : ''

    // 逐段诊断列表规则（CSS 链式可定位断在哪一段）
    let ruleHint: string
    let detail = `HTTP ${lastStatus}，${lastBytes} 字节，页面标题「${pageTitle}」${isSpa ? '（SPA）' : ''}`
    const listRule = feed.rules.list
    if (!listRule.trim()) {
      ruleHint = '列表规则为空（走 RSS/Atom 解析）但页面不是有效 RSS'
    } else if (isSpa) {
      ruleHint = `列表规则「${listRule}」（页面为 SPA，规则无法在静态 HTML 上命中）`
    } else {
      try {
        const doc = new DOMParser().parseFromString(res.text, 'text/html')
        const diag = diagnoseListRule(doc, listRule)
        if (diag.kind === 'css-chain' && diag.brokenAt != null && diag.steps) {
          const broken = diag.steps[diag.brokenAt]
          const prefix = diag.brokenAt > 0
            ? `前 ${diag.brokenAt} 段命中，第 ${diag.brokenAt + 1} 段`
            : '第 1 段'
          ruleHint = `列表规则第 ${diag.brokenAt + 1} 段「${broken.seg}」未命中（${prefix}选择器在页面上找不到元素，站点可能改版了）`
          detail += `；逐段：${diag.steps.map((s) => `${s.seg}→${s.count}`).join(' → ')}`
        } else if (diag.kind === 'json') {
          ruleHint = `JSON 列表规则「${listRule}」未命中（接口返回结构可能变了，或需登录/Cookie）`
        } else if (diag.kind === 'js') {
          ruleHint = `JS 列表规则未命中（规则含 JS 逻辑，需检查 JS 执行环境）`
        } else if (diag.total === 0) {
          ruleHint = `列表规则「${listRule}」在页面上找不到任何元素（站点可能改版了）`
        } else {
          ruleHint = `列表规则「${listRule}」命中 ${diag.total} 个容器但字段抽取为空`
        }
      } catch {
        ruleHint = `列表规则「${listRule}」`
      }
    }

    const r: HealthResult = {
      status: 'stale',
      message: `规则未命中 · ${ruleHint}${spaNote}`,
      detail,
      hit: 0,
      httpStatus: lastStatus,
    }
    await persist(feed.id, r.status, r.message, 0)
    return r
  }

  // 第 3 层 内容：命中数骤降判 degraded（基准 = 上次记录的命中数）
  const prev = feed.prevItemCount ?? feed.itemCount
  let status: FeedHealth = 'healthy'
  let message = `正常 · 命中 ${hit} 条`
  if (prev > 0 && hit < prev * 0.5) {
    status = 'degraded'
    message = `内容变少了：上次 ${prev} 条，现在 ${hit} 条`
  }

  await persist(feed.id, status, message, hit, prev)
  return { status, message, hit, httpStatus: lastStatus }
}

/** 连通性失败分级 */
const classifyNetFail = (status: number, error: string): { status: FeedHealth; message: string; detail?: string } => {
  if (status === 404 || status === 410) {
    return { status: 'gone', message: '源已不存在（404）', detail: `HTTP ${status}` }
  }
  if (status >= 500) {
    return { status: 'error', message: `服务端错误（${status}）`, detail: `HTTP ${status}` }
  }
  if (status === 403) {
    return { status: 'blocked', message: '被拒绝访问（403）', detail: '可能需要登录或 Cookie' }
  }
  const err = error.toLowerCase()
  if (/certificate|ssl|tls/.test(err)) {
    return { status: 'unreachable', message: '连接失败：证书异常（TLS 握手失败）', detail: error }
  }
  if (/timeout|timed?\s?out|abort/.test(err)) {
    return { status: 'unreachable', message: '连接超时，检查网络或换源', detail: error }
  }
  return { status: 'unreachable', message: '连不上，检查网络或换源', detail: error || `HTTP ${status}` }
}

/** 把检查结果写回源记录 */
const persist = async (
  id: number,
  status: FeedHealth,
  message: string,
  hit: number,
  prev?: number,
): Promise<void> => {
  const now = Date.now()
  const patch: Partial<Feed> = {
    health: status,
    healthMessage: message,
    lastCheckAt: now,
    itemCount: hit,
  }
  if (hit > 0) patch.lastOkAt = now
  if (prev != null) patch.prevItemCount = prev
  await patchFeed(id, patch)
}

/**
 * 批量检查：并发上限 3，每批之间歇 500ms（实测大量并发请求第三方站会被拒）。
 * @param onResult 单个源检查完成回调（用于行内刷新）
 */
export const checkAllFeeds = async (
  feeds: Feed[],
  relay?: string,
  onResult?: (feedId: number, result: HealthResult) => void,
): Promise<Map<number, HealthResult>> => {
  const results = new Map<number, HealthResult>()
  const queue = [...feeds]
  const workers: Promise<void>[] = []

  const worker = async (): Promise<void> => {
    while (queue.length) {
      const feed = queue.shift()
      if (!feed) break
      const r = await checkHealth(feed, relay)
      results.set(feed.id!, r)
      onResult?.(feed.id!, r)
      await sleep(500)
    }
  }
  for (let i = 0; i < 3; i++) workers.push(worker())
  await Promise.all(workers)
  return results
}

/** 上次检查距今是否超 7 天（列表标「久未验证」浅灰虚环） */
export const isStaleCheck = (lastCheckAt: number): boolean => {
  if (!lastCheckAt) return true
  return Date.now() - lastCheckAt > 7 * 24 * 3600 * 1000
}
