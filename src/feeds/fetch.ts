import { Capacitor, CapacitorHttp } from '@capacitor/core'

/**
 * 订阅源拉取层。
 *
 * 为什么不能前端直连：绝大多数网站不返回 CORS 头，WebView/浏览器里 fetch 会被拦。
 * 和 WebDAV（sync/webdav.ts）、评分查询（meta/douban.ts）同一套解法：
 *   1. APK 里走 Capacitor 原生 HTTP（不受同源策略约束）；
 *   2. 浏览器里走 relay 反代（npm run relay）。
 * 原生是主路径——订阅源本质是手机 App 功能，网页端只作调试兜底。
 */

export interface FetchResult {
  ok: boolean
  status: number
  /** 已按 charset 解码的正文 */
  text: string
  /** 响应字节数（按解码前的二进制长度估），用于反爬检测（验证页体积异常小） */
  bytes: number
  finalUrl: string
  /** 失败原因（网络层），仅 ok=false 时有值 */
  error?: string
}

const UA =
  'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36'

const isNative = (): boolean => Capacitor.isNativePlatform()

/** 从 Content-Type 或正文嗅探 charset；中文站常见 gbk/gb2312 必须解对，否则乱码 */
const detectCharset = (contentType: string, text: string): string => {
  const m = /charset=["']?([\w-]+)/i.exec(contentType ?? '')
  if (m) return m[1].toLowerCase()
  // 正文里的 meta 声明（原生层给的是已按 utf-8 容错解码的串，仍能认出 charset 字样）
  const meta = /<meta[^>]+charset=["']?([\w-]+)/i.exec(text.slice(0, 2048))
  if (meta) return meta[1].toLowerCase()
  return 'utf-8'
}

/** 把原生层返回的串按真实 charset 重解一遍：CapacitorHttp 默认按 utf-8 容错解码，
 *  gbk 站会乱码，这里用 TextDecoder 纠回来。 */
const redecode = (raw: string, charset: string): string => {
  if (!charset || charset === 'utf-8' || charset === 'utf8') return raw
  try {
    // 原生层是 latin1 容错读的：每个 char code 就是原字节，转回字节数组再解码
    const bytes = new Uint8Array(raw.length)
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i) & 0xff
    return new TextDecoder(charset).decode(bytes)
  } catch {
    return raw
  }
}

/** 探测反爬拦截页：体积异常小 + 关键词 */
export const detectBlocked = (text: string): string | null => {
  const t = text.slice(0, 4096).toLowerCase()
  if (/just a moment|cf-browser-verification|cf_chl/.test(t)) return 'cloudflare'
  if (/captcha|验证码|人机验证/.test(t)) return 'captcha'
  return null
}

export class FetchError extends Error {
  status: number
  constructor(message: string, status = 0) {
    super(message)
    this.name = 'FetchError'
    this.status = status
  }
}

/**
 * 拉一个 URL 的正文。native 走 CapacitorHttp，web 走 relay。
 * @param relay 浏览器端反代地址（空则 web 端直接报错，不静默失败）
 */
export const fetchUrl = async (
  url: string,
  opts: { relay?: string; timeout?: number; headers?: Record<string, string> } = {},
): Promise<FetchResult> => {
  const timeout = opts.timeout ?? 15000
  const headers: Record<string, string> = {
    'User-Agent': UA,
    Accept: 'text/html,application/xhtml+xml,*/*',
    ...(opts.headers ?? {}),
  }

  if (isNative()) {
    let cur = url
    for (let hop = 0; hop < 5; hop++) {
      try {
        const res = await CapacitorHttp.request({
          url: cur,
          method: 'GET',
          headers,
          responseType: 'text',
          connectTimeout: timeout,
          readTimeout: timeout,
        })
        // [shuge] 手动跟随 3xx 重定向：CapacitorHttp 底层不跨协议（http→https）自动跳，
        // 订阅源站常见 301 到 https，不跟随就报「抓取失败（HTTP301）」
        if (res.status >= 300 && res.status < 400) {
          const loc = (res.headers?.['Location'] ?? res.headers?.['location'] ?? '') as string
          if (!loc) break
          cur = new URL(loc, cur).href
          continue
        }
        const raw = typeof res.data === 'string' ? res.data : JSON.stringify(res.data ?? '')
        const charset = detectCharset(
          (res.headers?.['Content-Type'] ?? res.headers?.['content-type'] ?? '') as string,
          raw,
        )
        const text = redecode(raw, charset)
        return {
          ok: res.status >= 200 && res.status < 300,
          status: res.status,
          text,
          bytes: raw.length,
          finalUrl: cur,
        }
      } catch (e) {
        return {
          ok: false,
          status: 0,
          text: '',
          bytes: 0,
          finalUrl: cur,
          error: e instanceof Error ? e.message : '网络错误',
        }
      }
    }
    return {
      ok: false,
      status: 0,
      text: '',
      bytes: 0,
      finalUrl: cur,
      error: '重定向次数过多',
    }
  }

  // 浏览器端：走 relay 反代
  const relay = (opts.relay ?? '').trim()
  if (!relay) {
    throw new FetchError(
      '浏览器里直连第三方站会被 CORS 拦。装成 App 用，或在设置里填一个中继地址（本机跑 npm run relay 后填 http://127.0.0.1:8787）。',
    )
  }
  try {
    const ctl = new AbortController()
    const timer = window.setTimeout(() => ctl.abort(), timeout)
    const res = await fetch(`${relay.replace(/\/+$/, '')}/api/rss/?to=${encodeURIComponent(url)}`, {
      headers,
      signal: ctl.signal,
    })
    window.clearTimeout(timer)
    const buf = await res.arrayBuffer()
    const charset = detectCharset(res.headers.get('Content-Type') ?? '', '')
    let text: string
    try {
      text = new TextDecoder(charset).decode(buf)
    } catch {
      text = new TextDecoder('utf-8').decode(buf)
    }
    return {
      ok: res.ok,
      status: res.status,
      text,
      bytes: buf.byteLength,
      finalUrl: res.headers.get('x-final-url') || url,
    }
  } catch (e) {
    return {
      ok: false,
      status: 0,
      text: '',
      bytes: 0,
      finalUrl: url,
      error: e instanceof Error ? e.message : '网络错误',
    }
  }
}
