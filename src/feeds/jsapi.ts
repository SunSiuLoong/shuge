/**
 * legado JS 全局桥接。
 *
 * 很多订阅源（尤其"地址发布页"型）靠 JS 自动选活域名：header 里一段引导 JS 用
 * java.ajax 抓发布页 → 解析 → 测速 → cache.putMemory 存真实域名；sourceUrl 是
 * http@js:eval(cache.getFromMemory(...))。阅读（Rhino）能跑是因为有这套全局，
 * 这里在 WebView 里补齐等价 API，让这类引导源能跑。
 *
 * 关键约束：引导 JS 是同步风格（java.ajax 同步返回正文）。浏览器里用同步 XHR 实现
 * （WebView 允许；网页端受限，属预期——订阅源本质是 App 功能）。
 */

import type { FetchResult } from './fetch'

/** 内存缓存（putMemory/getFromMemory）——本次会话内有效，跨源共享 */
const memCache = new Map<string, string>()
/** 持久缓存（cache.put/get 带 TTL）——存 localStorage，跨启动有效 */
const LS_KEY = 'shuge.feeds.jscache.v1'

type PersistEntry = { v: string; exp: number | null }

const loadPersist = (): Record<string, PersistEntry> => {
  try {
    return JSON.parse(localStorage.getItem(LS_KEY) || '{}')
  } catch {
    return {}
  }
}
const savePersist = (data: Record<string, PersistEntry>): void => {
  try {
    localStorage.setItem(LS_KEY, JSON.stringify(data))
  } catch { /* 存储满等，忽略 */ }
}

/** 网页端调试用的 relay 地址（APK 不走它，直接用原生 HTTP） */
const relayBase = (): string => {
  try { return (localStorage.getItem('shuge.feedRelay.v1') ?? '').trim().replace(/\/+$/, '') } catch { return '' }
}

/** 清空本次会话的内存缓存（健康检查/拉取前可选调用） */
export const clearMemCache = (): void => memCache.clear()

/**
 * 同步抓一个 URL，返回正文；失败返回 null。
 *
 * 优先走原生桥（APK 里的 ShugeSync，HttpURLConnection 同步请求）：引导型源要的是
 * 「真能连上」而不是「浏览器同源策略允许」。实测同一台手机，WebView 同步 XHR 对
 * www.yck2026.fun 直接 NetworkError（对方没给 CORS 头），原生通道 832ms 返回 200。
 * 网页端没有这个桥，退回同步 XHR。
 */
const ajaxSync = (url: string, headers?: Record<string, string>): string | null => {
  const native = (window as unknown as { ShugeSync?: { get(u: string, h: string): string } }).ShugeSync
  if (native && typeof native.get === 'function') {
    try {
      const raw = native.get(url, JSON.stringify(headers ?? {}))
      const envelope = JSON.parse(raw) as { ok?: boolean; body?: string }
      return envelope?.ok ? String(envelope.body ?? '') : null
    } catch {
      return null
    }
  }
  try {
    // 网页端：方括号里的发布页/镜像站通常不带 CORS 头，同步 XHR 直连会被拦。
    // 配了 relay 就同步打中继（中继返回 ACAO:*），和 fetchUrl 的网页路径保持一致。
    const relay = relayBase()
    const target = relay ? `${relay}/api/rss/?to=${encodeURIComponent(url)}` : url
    const xhr = new XMLHttpRequest()
    xhr.open('GET', target, false) // 同步
    if (!relay) {
      xhr.setRequestHeader('User-Agent', getUA())
      if (headers) for (const [k, v] of Object.entries(headers)) { try { xhr.setRequestHeader(k, v) } catch { /* 忽略非法头 */ } }
    }
    // 同步 XHR 不能设 timeout（浏览器禁止），靠整体调用方超时兜底
    xhr.send(null)
    if (xhr.status >= 200 && xhr.status < 400) return xhr.responseText
    return null
  } catch {
    return null
  }
}

/**
 * 同步 HEAD 测速，返回耗时 ms；失败返回一个足够大的数（引导源挑最快域名用）。
 *
 * 失败必须返回「很大」而不是 -1：引导 JS 的判定是 `if (tm<900) {surl=url; break}`，
 * 返回 -1 会被当成最快的一个直接选中，结果挑中最先抛错（CORS 拦 / 站点已死）的域名。
 * 实测坑：www.yckceo.com 早已打不开，却被选成了落地域名，整条源 502。
 */
const headLatency = (url: string, timeout = 5000): number => {
  const t0 = Date.now()
  void timeout
  // 同步 XHR 不能设 timeout（会抛 InvalidAccessError）；能测的前提是「真的连上了」，
  // 连不上的一律给个足够大的数，避免被引导 JS 的 tm<900 判定当成最快
  const body = ajaxSync(url)
  console.warn(`[latency] ${Date.now() - t0}ms ${body == null ? 'FAIL' : 'ok'} ${url}`)
  return body == null ? 99999 : Date.now() - t0
}

const UA =
  'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36'
const getUA = (): string => UA

// ─── org.jsoup 模拟：用 DOMParser 解析，暴露 select/attr/text ───
// 引导 JS 里形如 rr = org.jsoup.Jsoup.parse(html); rr.select("a"); char.attr("href")
// erasableSyntaxOnly 禁止 class 构造参数属性，故用工厂函数返回纯对象。

/** 把一个 Element 包成 Jsoup 风格对象 */
const wrapEl = (el: Element): Record<string, unknown> => ({
  _el: el,
  attr: (name: string): string => el.getAttribute(name) ?? '',
  text: (): string => (el.textContent ?? '').trim(),
  ownText: (): string => (el.textContent ?? '').trim(),
  html: (): string => el.innerHTML,
  select: (sel: string): unknown => wrapEls(Array.from(el.querySelectorAll(sel))),
  children: (): unknown => wrapEls(Array.from(el.children)),
  get length(): number { return 1 },
  // 索引访问 a[0]
  0: undefined,
})

/** 把 Element[] 包成 Jsoup 风格集合（length / 索引 / reverse / select / 遍历） */
const wrapEls = (els: Element[]): unknown => {
  const arr = els.map(wrapEl)
  const coll: Record<string, unknown> = {
    length: arr.length,
    reverse: (): unknown => { arr.reverse(); return coll },
    select: (sel: string): unknown => wrapEls(arr.flatMap((a) => Array.from((a as { _el: Element })._el.querySelectorAll(sel)))),
    attr: (i: number, name: string): string => els[i]?.getAttribute(name) ?? '',
    text: (i?: number): string => {
      if (i != null) return (els[i]?.textContent ?? '').trim()
      return els.map((e) => (e.textContent ?? '').trim()).join('\n')
    },
    [Symbol.iterator]: (): Iterator<Record<string, unknown>> => arr[Symbol.iterator](),
  }
  // rr[0]、rr[1]... 索引访问
  arr.forEach((a, i) => { coll[i] = a })
  return coll
}

const Jsoup = {
  parse: (html: string): unknown => {
    const doc = new DOMParser().parseFromString(html, 'text/html')
    return wrapEl(doc.documentElement)
  },
  connect: (url: string): unknown => connectChain(url),
}

/**
 * Jsoup.connect(url) 的链式调用模拟：任何方法都返回自身，execute() 才真发请求。
 *
 * execute() 失败必须抛异常。引导 JS 的测速是
 *   try { Jsoup.connect(url)....execute() } catch(err) {}
 *   if (tm<900) {...} if (tm<mint) {mint=tm; surl=url}
 * 不抛的话，连不上的域名也会被算进「耗时」，而失败往往返回得比成功更快，
 * 结果整条源被钉在一个死域名上（真机实测挑中已停的 www.yckceo.com，报 Connection reset）。
 * 抛出去，引导 JS 的 catch 才会跳过它；全都不通时 surl 保持发布页默认域名。
 */
const connectChain = (url: string): unknown => {
  const api: Record<string, unknown> = {
    execute: (): { body: string } => {
      const t0 = Date.now()
      const body = ajaxSync(url)
      console.warn(`[probe] ${Date.now() - t0}ms ${body == null ? 'FAIL' : 'ok'} ${url}`)
      if (body == null) throw new Error(`connect failed: ${url}`)
      return { body }
    },
  }
  api.get = (): unknown => (api.execute as () => unknown)()
  api.post = (): unknown => (api.execute as () => unknown)()
  api.response = (): unknown => (api.execute as () => unknown)()
  const chain: unknown = new Proxy(api, {
    get: (target, key) => (key in target ? target[key as string] : (): unknown => chain),
  })
  return chain
}

/**
 * 构造注入 JS 求值环境的 legado 全局对象。
 * engine.evalJS 用它替换目前精简的 java 对象。
 */
export const buildLegadoGlobals = (ctx: {
  baseUrl: string
  source?: Record<string, unknown>
  fetchResult?: FetchResult
  subEval?: (rule: string) => string
  result?: unknown
}): Record<string, unknown> => {
  const source = ctx.source ?? {}
  const persist = loadPersist()

  const cache = {
    getFromMemory: (k: string): string => memCache.get(k) ?? '',
    putMemory: (k: string, v: unknown): void => { memCache.set(String(k), String(v)) },
    get: (k: string): string => {
      const e = persist[String(k)]
      if (!e) return ''
      if (e.exp != null && e.exp < Date.now()) { delete persist[String(k)]; savePersist(persist); return '' }
      return e.v
    },
    put: (k: string, v: unknown, ttlSec?: number): void => {
      persist[String(k)] = { v: String(v), exp: ttlSec ? Date.now() + ttlSec * 1000 : null }
      savePersist(persist)
    },
  }

  const cookie = {
    getCookie: (_url: string): string => '',
    setCookie: (_url: string, _ck: string): void => {},
    removeCookie: (_url: string): void => {},
  }

  const java = {
    ajax: (url: string): string => ajaxSync(url) ?? '',
    get: (url: string): string => ajaxSync(url) ?? '',
    post: (url: string, body: unknown): string => {
      try {
        const xhr = new XMLHttpRequest()
        xhr.open('POST', url, false)
        xhr.setRequestHeader('Content-Type', 'application/x-www-form-urlencoded')
        xhr.send(typeof body === 'string' ? body : JSON.stringify(body))
        return xhr.status < 400 ? xhr.responseText : ''
      } catch { return '' }
    },
    getWebViewUA: (): string => getUA(),
    getString: (rule: string): string => (ctx.subEval ? ctx.subEval(rule) : ''),
    getStringList: (rule: string): string[] => {
      const s = ctx.subEval ? ctx.subEval(rule) : ''
      return s ? s.split('\n') : []
    },
    ajaxGet: (url: string): string => ajaxSync(url) ?? '',
    headLatency,
    toast: (_msg: unknown): void => {},
    longToast: (_msg: unknown): void => {},
    startBrowserAwait: (_url: string, _title: string): void => {},
    getLoginHeaderMap: (): Record<string, string> => ({}),
    timeFormat: (ts: number, fmt?: string): string => {
      const d = new Date(ts)
      const pad = (n: number): string => String(n).padStart(2, '0')
      return (fmt || 'yyyy-MM-dd HH:mm')
        .replace('yyyy', String(d.getFullYear())).replace('MM', pad(d.getMonth() + 1))
        .replace('dd', pad(d.getDate())).replace('HH', pad(d.getHours()))
        .replace('mm', pad(d.getMinutes())).replace('ss', pad(d.getSeconds()))
    },
  }

  const sourceApi = {
    get: (k: string): string => String(source[k] ?? ''),
    put: (k: string, v: unknown): void => { source[k] = v },
    getLoginHeaderMap: (): Record<string, string> => ({}),
  }

  // org.jsoup 全局（引导 JS 用 org.jsoup.Jsoup.parse / Packages.org.jsoup...）
  const org = { jsoup: { Jsoup, Connection: { Method: { HEAD: 'HEAD', GET: 'GET' } } } }
  const Packages = { org, java: { util: { Collections: { reverse: (a: { reverse(): unknown }) => a.reverse() } }, lang: { Thread: { sleep: (_ms: number): void => {} } } } }

  // 注意：必须是可 new 的普通函数。引导 JS 里写的是 new JavaImporter(...)，
  // 箭头函数没有 [[Construct]]，会抛 "JavaImporter is not a constructor"。
  const JavaImporter = function JavaImporter(..._pkgs: unknown[]): Record<string, unknown> {
    return { Jsoup, Connection: org.jsoup.Connection }
  }

  return {
    java,
    cache,
    cookie,
    source: sourceApi,
    org,
    Packages,
    JavaImporter,
    baseUrl: ctx.baseUrl,
    book: {},
    result: ctx.result,
  }
}

// ─── URL 解析：识别 http@js: / @js: 前缀，求值成真实 URL ───

/**
 * 判断 sourceUrl 是否是 JS 求值型（@js: 前缀，前面可能带 http / http://）。
 * 纯 indexOf 实现，绕开 ? 量词在某些环境下的诡异行为。
 */
export const isJsUrl = (url: string): boolean => {
  const i = url.indexOf('@js:')
  if (i < 0) return false
  const prefix = url.slice(0, i).toLowerCase().replace(/\s/g, '')
  return prefix === '' || prefix === 'http' || prefix === 'https' || prefix === 'http://' || prefix === 'https://'
}

/**
 * 求值 JS 型 sourceUrl 成真实 URL。
 * 传入已构造好的 globals（含跑过引导后的 cache）。
 */
export const evalJsUrl = (url: string, globals: Record<string, unknown>): string => {
  const i = url.indexOf('@js:')
  const code = (i < 0 ? url : url.slice(i + 4)).trim()
  // [shuge] 不能剥掉外层 eval()。引导源的写法是两层：
  //   header 里 cache.putMemory('yckdm', String.raw`<整段脚本>`) → 存的是脚本源码文本
  //   sourceUrl 是 http@js:eval(String(cache.getFromMemory('yckdm'))) → 取出源码再 eval 才得到域名
  // 剥掉外壳会变成 String(cache.getFromMemory(...))，拿回的是那段源码本身（911 字节的脚本文本），
  // 当成 URL 去 fetch 必然失败。整段交给 eval 求值，两层都由 JS 自己处理。
  try {
    const keys = Object.keys(globals)
    // 当函数体执行。引导脚本末尾常是裸表达式（如 surl），需把它的值作为返回值——
    // 但它没写 return，直接 new Function(body) 会返回 undefined。
    // 解法：包一层 eval，eval 的返回值就是脚本最后一个表达式的值（非严格模式）。
    const fn = new Function(...keys, `return eval(${JSON.stringify(code)})`)
    const out = fn(...keys.map((k) => globals[k]))
    console.warn('[jsapi] sourceUrl 求值结果 =', out == null ? '(null)' : String(out).trim())
    return out != null ? String(out).trim() : ''
  } catch (e) {
    // 兜底：当单表达式求值
    try {
      const keys = Object.keys(globals)
      const fn = new Function(...keys, `return (${code})`)
      const out = fn(...keys.map((k) => globals[k]))
      return out != null ? String(out).trim() : ''
    } catch {
      console.warn('[jsapi] evalJsUrl 失败:', (e as Error).message)
      return ''
    }
  }
}
