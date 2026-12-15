import { fetchUrl, detectBlocked } from './fetch'
import { absUrl, withNativePlayer } from './parse'

/**
 * 订阅源「优化网站」视图：拉取源站点 HTML → 清洗/重排 → 交给阅读视图渲染。
 *
 * 按产品口径，订阅源只做两件事：
 *   1. 订阅源网格：只列图标 + 名称；
 *   2. 点进去：打开该源站点的网页（解析 + 优化后的 HTML），用户在页内自行浏览链接。
 * 不抓信息流、不抓更新动态、不做未读计数。
 */

export interface OptimizedPage {
  /** 实际落地 URL（跟随重定向后的地址），刷新 / 补全相对链接用 */
  url: string
  title: string
  /** 清洗、补全地址后的正文 HTML */
  html: string
}

export interface PageResult {
  ok: boolean
  page?: OptimizedPage
  error?: string
}

/** 需要整块丢弃的标签：脚本/样式/表单/嵌入对象等（iframe 一律不渲染，防止绕过清洗执行脚本） */
const DROP_TAGS = [
  'script', 'noscript', 'style', 'link', 'meta', 'base', 'title', 'template',
  'canvas', 'svg', 'dialog', 'iframe', 'object', 'embed',
  'form', 'input', 'select', 'textarea', 'button',
].join(',')

/** 页面骨架噪音：导航、页脚、侧栏、面包屑等（正文根另行挑选） */
const NOISE_SELECTOR = [
  'header', 'nav', 'footer', 'aside',
  '[role="navigation"]', '[role="banner"]', '[role="contentinfo"]', '[role="complementary"]',
  '[aria-hidden="true"]',
  '.header', '.footer', '.nav', '.navbar', '.topbar', '.topnav', '.usernav',
  '.menunav', '.menu', '.sidebar', '.breadcrumb',
  '.layui-nav', '.layui-header', '.layui-footer', '.layui-side',
  '.site-header', '.site-footer', '.site-nav', '.site-sidebar',
].join(',')

/** 正文根候选：从语义标签到常见内容容器，取第一个有文字内容的 */
const ROOT_CANDIDATES = [
  'article', 'main', '[role="main"]',
  '.main', '#content', '.content', '.post', '.article', '.entry-content',
]

const pickRoot = (doc: Document): Element => {
  for (const sel of ROOT_CANDIDATES) {
    const el = doc.querySelector(sel)
    if (el && (el.textContent ?? '').trim().length > 0) return el
  }
  return doc.body
}

const SAFE_SCHEME = /^(https?:|mailto:|tel:)/i

/** 清洗单个 <a href>：相对地址补绝对；legado:// 导入深链取其 src 里的真实 JSON 地址；危险协议丢弃 */
const cleanLinkHref = (raw: string, base: string): string => {
  const v = raw.trim()
  if (!v) return ''
  if (v.startsWith('#')) return v
  if (/^legado:\/\//i.test(v)) {
    try {
      const src = new URL(v).searchParams.get('src') ?? ''
      if (src) {
        const abs = absUrl(src, base)
        return SAFE_SCHEME.test(abs) ? abs : ''
      }
    } catch { /* 忽略 */ }
    return ''
  }
  const abs = /^[a-z][a-z0-9+.-]*:/i.test(v) ? v : absUrl(v, base)
  return SAFE_SCHEME.test(abs) ? abs : ''
}

/** 地址是否指向订阅源 JSON 文件（源仓库里的「下载/导入」入口） */
export const isSourceJsonUrl = (url: string): boolean => {
  try {
    return /\.json$/i.test(new URL(url).pathname)
  } catch {
    return /\.json(\?|#|$)/i.test(url)
  }
}

/**
 * 清理 + 优化网页 HTML：
 * - 去脚本 / 样式 / 表单 / iframe 等可执行与交互噪音；
 * - 去站点壳（导航、页眉页脚、侧栏、面包屑），尽量只留正文；
 * - 去掉 on 开头的事件属性、style、target 等属性，链接/图片/视频地址补成绝对地址；
 * - 图片懒加载地址提升为 src，视频补原生 controls。
 */
export const optimizePageHtml = (raw: string, pageUrl: string): { title: string; html: string } => {
  const doc = new DOMParser().parseFromString(raw, 'text/html')
  const title =
    (doc.title || '').trim() ||
    (doc.querySelector('h1')?.textContent ?? '').trim()

  doc.querySelectorAll(DROP_TAGS).forEach((el) => el.remove())

  const root = pickRoot(doc)
  for (const el of Array.from(root.querySelectorAll(NOISE_SELECTOR))) {
    // 文章内部的 <header>（标题/作者/时间）属于正文，保留
    if (el.tagName === 'HEADER' && el.closest('article')) continue
    el.remove()
  }

  const els: Element[] = [root, ...Array.from(root.querySelectorAll('*'))]
  for (const el of els) {
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase()
      if (name === 'href' || name === 'xlink:href') {
        const cleaned = cleanLinkHref(attr.value, pageUrl)
        if (cleaned) el.setAttribute(attr.name, cleaned)
        else el.removeAttribute(attr.name)
        continue
      }
      if (
        name.startsWith('on') ||
        name === 'style' ||
        name === 'srcdoc' ||
        name === 'formaction' ||
        name === 'ping' ||
        name === 'srcset' ||
        name === 'target'
      ) {
        el.removeAttribute(attr.name)
      }
    }

    const tag = el.tagName
    if (tag === 'A') {
      const href = el.getAttribute('href')
      if (href != null) {
        const cleaned = cleanLinkHref(href, pageUrl)
        if (cleaned) el.setAttribute('href', cleaned)
        else el.removeAttribute('href')
      }
    } else if (tag === 'IMG') {
      const lazy =
        el.getAttribute('data-src') ||
        el.getAttribute('data-original') ||
        el.getAttribute('data-lazy-src') ||
        ''
      const cur = el.getAttribute('src') || ''
      const chosen = (lazy || cur).trim()
      el.removeAttribute('data-src')
      el.removeAttribute('data-original')
      el.removeAttribute('data-lazy-src')
      if (chosen && !/^data:/i.test(chosen)) {
        const abs = absUrl(chosen, pageUrl)
        if (/^https?:\/\//i.test(abs)) el.setAttribute('src', abs)
        else el.removeAttribute('src')
      } else {
        el.removeAttribute('src')
      }
      el.setAttribute('loading', 'lazy')
      el.setAttribute('decoding', 'async')
    } else if (tag === 'VIDEO' || tag === 'AUDIO' || tag === 'SOURCE') {
      for (const attrName of ['src', 'poster']) {
        const v = el.getAttribute(attrName)
        if (!v) continue
        const abs = absUrl(v, pageUrl)
        if (/^https?:\/\//i.test(abs)) el.setAttribute(attrName, abs)
        else el.removeAttribute(attrName)
      }
    }
  }

  // 视频补网页自带播放器（controls + 懒加载地址提升 + playsinline）
  const html = withNativePlayer(root.innerHTML)
  return { title, html }
}

/** 拉取一个网页地址并优化。失败不抛，把原因放进 error 交给 UI 提示 */
export const fetchOptimizedPage = async (
  url: string,
  opts: { relay?: string; headers?: Record<string, string>; timeout?: number } = {},
): Promise<PageResult> => {
  try {
    const res = await fetchUrl(url, {
      relay: opts.relay,
      headers: opts.headers,
      timeout: opts.timeout ?? 20000,
    })
    if (!res.ok) {
      return { ok: false, error: `打开失败：HTTP ${res.status}${res.error ? ` · ${res.error}` : ''}` }
    }
    const blocked = detectBlocked(res.text)
    if (blocked) {
      return { ok: false, error: blocked === 'cloudflare' ? '被站点反爬拦截（Cloudflare）' : '被站点反爬拦截（验证码）' }
    }
    const finalUrl = res.finalUrl || url
    const { title, html } = optimizePageHtml(res.text, finalUrl)
    if (!html.trim()) return { ok: false, error: '这个页面没有可显示的内容' }
    return { ok: true, page: { url: finalUrl, title, html } }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : '打开失败' }
  }
}
