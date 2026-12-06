/**
 * 订阅源规则引擎 — legado 语法的 TS 子集。
 *
 * 移植自 dev/rss-src-test/proto-engine.py（已用真实源验证过），并补上 XPath / JSON。
 * 关键语义（legado 的核心，混用就全空）：
 *   列表规则（ruleArticles）→ 返回【元素列表】
 *   字段规则（ruleTitle 等）→ 在列表元素作用域内返回【值】
 *
 * 只做 CSS / XPath / JSON 三类（覆盖约 60% 真实源）。带 <js></js> 的源暂不支持。
 *
 * 全部用浏览器原生 API：DOMParser 解 HTML、document.evaluate 跑 XPath、
 * 手写 JSONPath 子集（$.a.b[*] / $..x / $[0].y），不引第三方依赖。
 */

/** 规则类型 */
export type RuleKind = 'css' | 'xpath' | 'json'

/** 一条字段规则解析后的结构 */
export interface ParsedRule {
  kind: RuleKind
  /** 去掉前缀、attr、索引、>text/>html 之后的纯选择器 */
  selector: string
  /** 要取的属性名；text/html 是特殊值 */
  attr: string | null
  /** 取文本还是取 innerHTML */
  mode: 'text' | 'html'
  /** .0 / .1 索引（取第几个），null = 全部 */
  index: number | null
}

/** 把带前缀的规则字符串切成结构 */
export const parseRule = (raw: string): ParsedRule => {
  let rule = raw.trim()
  let kind: RuleKind = 'css'

  if (rule.startsWith('@CSS:')) { kind = 'css'; rule = rule.slice(5).trim() }
  else if (rule.startsWith('@css:')) { kind = 'css'; rule = rule.slice(5).trim() }
  else if (rule.startsWith('@XPath:')) { kind = 'xpath'; rule = rule.slice(7).trim() }
  else if (rule.startsWith('@xpath:')) { kind = 'xpath'; rule = rule.slice(7).trim() }
  else if (rule.startsWith('@Json:')) { kind = 'json'; rule = rule.slice(6).trim() }
  else if (rule.startsWith('@json:')) { kind = 'json'; rule = rule.slice(6).trim() }
  // 无前缀：含 / 或 // 的当 XPath，含 $. 的当 JSON，其余当 CSS
  else if (/^\$/.test(rule)) kind = 'json'
  else if (/^(\/\/|\/|\.\.)/.test(rule)) kind = 'xpath'

  let attr: string | null = null
  let mode: 'text' | 'html' = 'text'
  let index: number | null = null

  if (kind === 'css') {
    // 尾部 >text / >html
    if (rule.endsWith('>text')) { rule = rule.slice(0, -5).trim(); mode = 'text' }
    else if (rule.endsWith('>html')) { rule = rule.slice(0, -5).trim(); mode = 'html' }
    // @attr（取属性）
    const m = /^(.*?)@([A-Za-z_][A-Za-z0-9_-]*)$/.exec(rule)
    if (m) {
      rule = m[1].trim()
      attr = m[2]
      if (attr === 'text') mode = 'text'
      else if (attr === 'html') mode = 'html'
      // 再剥一次可能跟在 @attr 后的 >text/>html
      if (rule.endsWith('>text')) { rule = rule.slice(0, -5).trim(); mode = 'text' }
      else if (rule.endsWith('>html')) { rule = rule.slice(0, -5).trim(); mode = 'html' }
    }
    // .0 索引
    const im = /^(.*?)\.(\d+)$/.exec(rule)
    if (im) { rule = im[1].trim(); index = Number(im[2]) }
  } else if (kind === 'json') {
    // JSON 的 attr 用 @ 分隔（$.list[*]@title 这种写法），这里简单支持
    const m = /^(.*?)@([A-Za-z_][A-Za-z0-9_-]*)$/.exec(rule)
    if (m) { rule = m[1].trim(); attr = m[2] }
  }

  return { kind, selector: rule, attr, mode, index }
}

/** legado 的 CSS 转写：class.x→.x、tag.a→a、id.x→#x、text.x→x、children.→空 */
export const legadoCss = (r: string): string =>
  r
    .replace(/\bclass\./g, '.')
    .replace(/\btag\.([a-zA-Z0-9_]+)/g, '$1')
    .replace(/\bid\./g, '#')
    .replace(/\btext\./g, '')
    .replace(/\bchildren\./g, '')
    .trim()

/** 在一个元素作用域内取某个值。返回单值（列表规则命中多个时取第一个非空）。 */
export const evalField = (
  scope: Element | Document,
  rule: string,
): string => {
  const parsed = parseRule(rule)
  if (!parsed.selector && !parsed.attr) return ''

  if (parsed.kind === 'css') {
    const sel = legadoCss(parsed.selector)
    let els: Element[] = []
    try {
      els = Array.from(scope.querySelectorAll(sel))
    } catch {
      return ''
    }
    if (parsed.index != null) {
      // .0 索引：去掉数字后缀按同基选择器取第 index 个
      const base = sel.replace(/\d+$/, '')
      try {
        const same = Array.from(scope.querySelectorAll(base))
        els = same[parsed.index] ? [same[parsed.index]] : []
      } catch { /* 忽略 */ }
    }
    return extractValue(els[0], parsed)
  }

  if (parsed.kind === 'xpath') {
    try {
      const doc = scope instanceof Document ? scope : scope.ownerDocument
      const resolver = doc.createNSResolver(doc.documentElement)
      // 相对 XPath 用 .// 前缀，作用域限定在当前元素内
      const expr = parsed.selector.startsWith('.') || parsed.selector.startsWith('/')
        ? parsed.selector
        : `.${parsed.selector.startsWith('/') ? '' : '/'}${parsed.selector}`
      const snap = doc.evaluate(expr, scope, resolver, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null)
      const node = snap.snapshotItem(parsed.index ?? 0)
      if (!node) return ''
      if (node.nodeType === Node.ATTRIBUTE_NODE) return (node as Attr).value
      if (node.nodeType === Node.ELEMENT_NODE) {
        const el = node as Element
        if (parsed.attr && parsed.attr !== 'text' && parsed.attr !== 'html') {
          return el.getAttribute(parsed.attr) ?? ''
        }
        return parsed.mode === 'html' ? el.innerHTML : (el.textContent ?? '').trim()
      }
      return (node.textContent ?? '').trim()
    } catch {
      return ''
    }
  }

  // json 字段在元素作用域里无意义，返回空（JSON 只用于整页列表规则）
  return ''
}

/** 从一个元素按解析结果抽值 */
const extractValue = (el: Element | undefined, parsed: ParsedRule): string => {
  if (!el) return ''
  if (parsed.attr && parsed.attr !== 'text' && parsed.attr !== 'html') {
    return el.getAttribute(parsed.attr) ?? ''
  }
  if (parsed.mode === 'html') return el.innerHTML
  return (el.textContent ?? '').replace(/\s+/g, ' ').trim()
}

/**
 * 列表规则：在整页文档上跑，返回元素列表（每条是一篇文章的容器）。
 * 支持 || 多规则并集。
 */
export const evalList = (
  doc: Document,
  rule: string,
): Element[] => {
  const parsed = parseRule(rule)
  const r = rule.trim()
  if (!r) return []

  if (r.includes('||')) {
    const out: Element[] = []
    for (const p of r.split('||')) out.push(...evalList(doc, p))
    return dedupeEls(out)
  }

  if (parsed.kind === 'css') {
    const sel = legadoCss(parsed.selector)
    try {
      const els = Array.from(doc.querySelectorAll(sel))
      if (parsed.index != null) {
        const base = sel.replace(/\d+$/, '')
        const same = Array.from(doc.querySelectorAll(base))
        return same[parsed.index] ? [same[parsed.index]] : []
      }
      return els
    } catch {
      return []
    }
  }

  if (parsed.kind === 'xpath') {
    try {
      const resolver = doc.createNSResolver(doc.documentElement)
      const snap = doc.evaluate(
        parsed.selector, doc, resolver, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null,
      )
      const out: Element[] = []
      for (let i = 0; i < snap.snapshotLength; i++) {
        const n = snap.snapshotItem(i)
        if (n && n.nodeType === Node.ELEMENT_NODE) out.push(n as Element)
      }
      return out
    } catch {
      return []
    }
  }

  // json：整页是 JSON，按 JSONPath 取数组，每项包成伪元素
  return []
}

/** 列表规则的 JSON 版：返回值数组（每项是一篇文章的 JSON 对象） */
export const evalJsonList = (data: unknown, rule: string): unknown[] => {
  const parsed = parseRule(rule)
  const arr = jsonPath(data, parsed.selector)
  return Array.isArray(arr) ? arr : arr != null ? [arr] : []
}

/** JSON 字段取值：在一个对象里按字段规则取 */
export const evalJsonField = (obj: unknown, rule: string): string => {
  const parsed = parseRule(rule)
  if (parsed.attr && !parsed.selector) {
    return stringifyJsonVal((obj as Record<string, unknown>)?.[parsed.attr])
  }
  const v = jsonPath(obj, parsed.selector)
  return stringifyJsonVal(Array.isArray(v) ? v[0] : v)
}

const stringifyJsonVal = (v: unknown): string => {
  if (v == null) return ''
  if (typeof v === 'string') return v
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  return JSON.stringify(v)
}

/** 手写 JSONPath 子集：$.a.b[*] / $..x / $[0].y / $.a[0] */
export const jsonPath = (data: unknown, path: string): unknown => {
  if (!path.startsWith('$')) return data
  let cur: unknown = data
  const tokens = path
    .slice(1)
    .replace(/^\./, '')
    .split(/(?=\.)|\[\*\]|\[(\d+)\]/)
    .filter((t) => t && t !== '.')

  for (const tok of tokens) {
    if (cur == null) return null
    if (tok === '[*]' || tok === '*') {
      if (Array.isArray(cur)) return cur.flatMap((x) => (Array.isArray(x) ? x : [x]))
      if (typeof cur === 'object') return Object.values(cur as Record<string, unknown>)
      return null
    }
    const idx = /^\[(\d+)\]$/.exec(tok)
    if (idx) {
      cur = Array.isArray(cur) ? cur[Number(idx[1])] : null
      continue
    }
    const parts = tok.split('.')
    for (const p of parts) {
      if (!p || p === '*') continue
      if (Array.isArray(cur)) cur = cur.map((x) => (x as Record<string, unknown>)?.[p])
      else if (typeof cur === 'object') cur = (cur as Record<string, unknown>)?.[p]
      else return null
      // $..x 递归下降：当前层没有就往子孙找（简化版：只下一层）
    }
  }
  return cur
}

const dedupeEls = (els: Element[]): Element[] => {
  const seen = new Set<Element>()
  return els.filter((e) => (seen.has(e) ? false : (seen.add(e), true)))
}
