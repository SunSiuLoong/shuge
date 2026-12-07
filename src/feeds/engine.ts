/**
 * 订阅源规则引擎 — legado 语法的 TS 实现（对齐 LegadoTeam/legado 的 AnalyzeRule）。
 *
 * 关键语义（legado 的核心，混用就全空）：
 *   列表规则（ruleArticles）→ 返回【元素列表】
 *   字段规则（ruleTitle 等）→ 在列表元素作用域内返回【值】
 *
 * 规则模式（Mode）：
 *   Default (CSS/JSoup) · XPath · Json · Js (<js>...</js>) · Regex (##替换)
 *
 * 规则流水线：一条规则可由多段拼成（<js> 块 / 普通段），按序执行、上一段输出喂下一段。
 * 支持：@CSS: @XPath: @Json: 前缀 | $ 自动 Json | / 自动 XPath | - 反转
 *      ## 正则替换 | @put:{key} / @get:{key} | {{js}} 模板表达式 | .0 索引
 *
 * 全部用浏览器原生 API + new Function 跑 <js>（WebView 环境，和 legado 的 Rhino 对齐）。
 */

/** 规则模式 */
export type RuleKind = 'css' | 'xpath' | 'json' | 'js' | 'regex'

/** 一段规则解析后的结构 */
export interface ParsedRule {
  kind: RuleKind
  /** 去掉前缀、attr、索引、>text/>html 之后的纯选择器 / JS 代码 */
  selector: string
  /** 要取的属性名；text/html 是特殊值 */
  attr: string | null
  /** 取文本还是取 innerHTML */
  mode: 'text' | 'html'
  /** .0 / .1 索引（取第几个），null = 全部 */
  index: number | null
  /** ## 正则替换参数 */
  replaceRegex?: string
  replacement?: string
  replaceFirst?: boolean
  /** @put:{key} 存变量 */
  putKey?: string
  /** @get:{key} 取变量 */
  getKey?: string
}

/** 规则流水线的一段 */
interface RuleSegment {
  kind: RuleKind
  /** CSS/XPath/Json 选择器 或 JS 代码 */
  code: string
  attr: string | null
  mode: 'text' | 'html'
  index: number | null
  /** ## 正则替换 */
  replaceRegex: string
  replacement: string
  replaceFirst: boolean
  /** @put */
  putKey: string | null
  /** @get */
  getKey: string | null
  /** 原始文本 */
  raw: string
}

/** 变量存储（@put / @get） */
const varStore = new Map<string, string>()

export const clearVars = (): void => varStore.clear()

// ─── JS 求值（<js> 和 {{}} 用） ───

/** 求值 <js> 代码 / {{}} 表达式。java.getString(rule) 可回调子规则 */
const evalJS = (
  code: string,
  result: unknown,
  subEval?: (rule: string) => string,
): string => {
  try {
    const java = {
      getString: (rule: string) => (subEval ? subEval(rule) : ''),
      getStringList: (rule: string) => {
        const s = subEval ? subEval(rule) : ''
        return s ? s.split('\n') : []
      },
    }
    // 先试表达式（最常见），失败再试语句
    try {
      const fn = new Function('result', 'java', `"use strict"; return (${code})`)
      const out = fn(result, java)
      return out != null ? String(out) : ''
    } catch {
      const fn = new Function('result', 'java', `"use strict"; ${code}`)
      const out = fn(result, java)
      return out != null ? String(out) : ''
    }
  } catch {
    return ''
  }
}

// ─── 规则分段（<js> 块切分） ───

const JS_BLOCK = /<js>([\s\S]*?)<\/js>/gi

/** 把规则字符串切成流水线段 */
const splitSegments = (raw: string): RuleSegment[] => {
  const segments: RuleSegment[] = []
  const s = raw.trim()
  if (!s) return segments

  let pos = 0
  JS_BLOCK.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = JS_BLOCK.exec(s))) {
    if (m.index > pos) {
      const plain = s.slice(pos, m.index).trim()
      if (plain) segments.push(parseSegment(plain))
    }
    segments.push({
      kind: 'js',
      code: m[1],
      attr: null,
      mode: 'text',
      index: null,
      replaceRegex: '',
      replacement: '',
      replaceFirst: false,
      putKey: null,
      getKey: null,
      raw: m[0],
    })
    pos = m.index + m[0].length
  }
  if (pos < s.length) {
    const rest = s.slice(pos).trim()
    if (rest) segments.push(parseSegment(rest))
  }
  return segments
}

/** 解析一段非 JS 规则（含 ## 替换、@put/@get、{{}}） */
const parseSegment = (raw: string): RuleSegment => {
  let rule = raw.trim()
  const seg: RuleSegment = {
    kind: 'css',
    code: '',
    attr: null,
    mode: 'text',
    index: null,
    replaceRegex: '',
    replacement: '',
    replaceFirst: false,
    putKey: null,
    getKey: null,
    raw,
  }

  // @put:{key}rule
  const putM = /^@put:\{([^}]+)\}([\s\S]*)$/.exec(rule)
  if (putM) {
    seg.putKey = putM[1]
    rule = putM[2].trim()
  }

  // @get:{key} — 整段就是取变量
  const getM = /^@get:\{([^}]+)\}$/.exec(rule)
  if (getM) {
    seg.getKey = getM[1]
    seg.kind = 'regex' // 用 regex 槽位存 getKey，不跑选择器
    return seg
  }

  // ## 正则替换：rule##pattern##replacement[##1]
  const hashParts = rule.split('##')
  if (hashParts.length >= 3) {
    rule = hashParts[0]
    seg.replaceRegex = hashParts[1]
    seg.replacement = hashParts[2]
    if (hashParts[3] === '1') seg.replaceFirst = true
  }

  // {{...}} 模板表达式：整段或内嵌
  if (/^\{\{[\s\S]*\}\}$/.test(rule)) {
    seg.kind = 'js'
    seg.code = rule.slice(2, -2)
    return seg
  }

  // 模式前缀
  if (rule.startsWith('@CSS:') || rule.startsWith('@css:')) {
    seg.kind = 'css'
    rule = rule.slice(5).trim()
  } else if (rule.startsWith('@XPath:') || rule.startsWith('@xpath:')) {
    seg.kind = 'xpath'
    rule = rule.slice(7).trim()
  } else if (rule.startsWith('@Json:') || rule.startsWith('@json:')) {
    seg.kind = 'json'
    rule = rule.slice(6).trim()
  } else if (rule.startsWith('@@')) {
    seg.kind = 'css'
    rule = rule.slice(2).trim()
  } else if (/^\$/.test(rule)) {
    seg.kind = 'json'
  } else if (/^\//.test(rule) || /^\.\.?\//.test(rule)) {
    seg.kind = 'xpath'
  }

  // CSS：>text/>html 后缀 + @attr + .N 索引
  if (seg.kind === 'css') {
    if (rule.endsWith('>text')) { rule = rule.slice(0, -5).trim(); seg.mode = 'text' }
    else if (rule.endsWith('>html')) { rule = rule.slice(0, -5).trim(); seg.mode = 'html' }
    const m = /^(.*?)@([A-Za-z_][A-Za-z0-9_-]*)$/.exec(rule)
    if (m) {
      rule = m[1].trim()
      seg.attr = m[2]
      if (seg.attr === 'text') seg.mode = 'text'
      else if (seg.attr === 'html') seg.mode = 'html'
      if (rule.endsWith('>text')) { rule = rule.slice(0, -5).trim(); seg.mode = 'text' }
      else if (rule.endsWith('>html')) { rule = rule.slice(0, -5).trim(); seg.mode = 'html' }
    }
    const im = /^(.*?)\.(\d+)$/.exec(rule)
    if (im) { rule = im[1].trim(); seg.index = Number(im[2]) }
  } else if (seg.kind === 'json') {
    const m = /^(.*?)@([A-Za-z_][A-Za-z0-9_-]*)$/.exec(rule)
    if (m) { rule = m[1].trim(); seg.attr = m[2] }
  }

  seg.code = rule
  return seg
}

// ─── 向后兼容：parseRule ───

/** 把带前缀的规则字符串切成结构（兼容旧接口） */
export const parseRule = (raw: string): ParsedRule => {
  const segs = splitSegments(raw)
  const seg = segs[0]
  if (!seg) return { kind: 'css', selector: '', attr: null, mode: 'text', index: null }
  return {
    kind: seg.kind,
    selector: seg.code,
    attr: seg.attr,
    mode: seg.mode,
    index: seg.index,
    replaceRegex: seg.replaceRegex || undefined,
    replacement: seg.replacement || undefined,
    replaceFirst: seg.replaceFirst || undefined,
    putKey: seg.putKey || undefined,
    getKey: seg.getKey || undefined,
  }
}

// ─── legado CSS 转写 ───

/** legado 的 CSS 转写：class.x→.x、tag.a→a、id.x→#x、text.x→x、children.→空 */
export const legadoCss = (r: string): string =>
  r
    .replace(/\bclass\./g, '.')
    .replace(/\btag\.([a-zA-Z0-9_]+)/g, '$1')
    .replace(/\bid\./g, '#')
    .replace(/\btext\./g, '')
    .replace(/\bchildren\./g, '')
    .replace(/\bcontains\(([^,]+),\s*["']([^"']+)["']\)\)/g, ':contains("$2")')
    .trim()

// ─── 正则替换 ───

const applyReplace = (val: string, seg: RuleSegment): string => {
  if (!seg.replaceRegex) return val
  try {
    const re = new RegExp(seg.replaceRegex, seg.replaceFirst ? '' : 'g')
    return val.replace(re, seg.replacement)
  } catch {
    return val
  }
}

// ─── 核心求值 ───

/** 在一个元素作用域内跑一段 CSS 规则 */
const evalCssSegment = (scope: Element | Document, seg: RuleSegment): string => {
  const sel = legadoCss(seg.code)
  if (!sel) return ''
  let els: Element[] = []
  try {
    els = Array.from(scope.querySelectorAll(sel))
  } catch {
    return ''
  }
  if (seg.index != null) {
    const base = sel.replace(/\d+$/, '')
    try {
      const same = Array.from(scope.querySelectorAll(base))
      els = same[seg.index] ? [same[seg.index]] : []
    } catch { /* 忽略 */ }
  }
  return extractValue(els[0], seg.attr, seg.mode)
}

/** 在一个元素作用域内跑一段 XPath 规则 */
const evalXPathSegment = (scope: Element | Document, seg: RuleSegment): string => {
  try {
    const doc = scope instanceof Document ? scope : scope.ownerDocument
    const resolver = doc.createNSResolver(doc.documentElement)
    const expr = seg.code.startsWith('.') || seg.code.startsWith('/')
      ? seg.code
      : `.${seg.code.startsWith('/') ? '' : '/'}${seg.code}`
    const snap = doc.evaluate(expr, scope, resolver, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null)
    const node = snap.snapshotItem(seg.index ?? 0)
    if (!node) return ''
    if (node.nodeType === Node.ATTRIBUTE_NODE) return (node as Attr).value
    if (node.nodeType === Node.ELEMENT_NODE) {
      const el = node as Element
      if (seg.attr && seg.attr !== 'text' && seg.attr !== 'html') {
        return el.getAttribute(seg.attr) ?? ''
      }
      return seg.mode === 'html' ? el.innerHTML : (el.textContent ?? '').trim()
    }
    return (node.textContent ?? '').trim()
  } catch {
    return ''
  }
}

/** 从一个元素按 attr/mode 抽值 */
const extractValue = (
  el: Element | undefined,
  attr: string | null,
  mode: 'text' | 'html',
): string => {
  if (!el) return ''
  if (attr && attr !== 'text' && attr !== 'html') return el.getAttribute(attr) ?? ''
  if (mode === 'html') return el.innerHTML
  return (el.textContent ?? '').replace(/\s+/g, ' ').trim()
}

/** 在一个作用域内跑一段规则（单段） */
const evalSegment = (
  scope: unknown,
  seg: RuleSegment,
  subEval?: (rule: string) => string,
): string => {
  // @get 取变量
  if (seg.getKey) return varStore.get(seg.getKey) ?? ''

  // JS 模式
  if (seg.kind === 'js') {
    return evalJS(seg.code, scope, subEval)
  }

  // JSON 模式：在对象上跑 JSONPath
  if (seg.kind === 'json') {
    const v = jsonPath(scope, seg.code)
    return stringifyJsonVal(Array.isArray(v) ? v[0] : v)
  }

  // CSS / XPath：需要 Element/Document
  const el = scope as Element | Document
  if (!el || typeof el.querySelectorAll !== 'function' && !(el instanceof Document)) {
    // 不是 DOM 节点，可能是字符串——用文本模式
    return String(scope ?? '')
  }
  if (seg.kind === 'xpath') return evalXPathSegment(el, seg)
  return evalCssSegment(el, seg)
}

/**
 * 在一个元素作用域内取某个值。返回单值（列表规则命中多个时取第一个非空）。
 * 支持多段流水线：<js> 块、## 替换、@put/@get、{{}}。
 */
export const evalField = (
  scope: Element | Document,
  rule: string,
): string => {
  const segments = splitSegments(rule)
  if (!segments.length) return ''
  let result: unknown = scope
  for (const seg of segments) {
    // @get 不需要 scope
    if (seg.getKey) {
      const v = varStore.get(seg.getKey) ?? ''
      result = applyReplace(v, seg)
      continue
    }
    // {{}} 模板
    if (seg.kind === 'js') {
      const v = evalJS(seg.code, result, (r) => evalField(scope, r))
      result = applyReplace(v, seg)
    } else {
      const v = evalSegment(result, seg, (r) => evalField(scope, r))
      result = applyReplace(v, seg)
    }
    // @put 存变量
    if (seg.putKey) varStore.set(seg.putKey, String(result ?? ''))
  }
  return result != null ? String(result) : ''
}

// ─── 列表规则 ───

/**
 * 列表规则：在整页文档上跑，返回元素列表（每条是一篇文章的容器）。
 * 支持 || 多规则并集、- 前缀反转、<js> 块。
 */
export const evalList = (
  doc: Document,
  rule: string,
): Element[] => {
  const r = rule.trim()
  if (!r) return []

  // - 前缀反转
  let reverse = false
  let ruleStr = r
  if (ruleStr.startsWith('-')) {
    reverse = true
    ruleStr = ruleStr.slice(1).trim()
  }

  // || 多规则并集
  if (ruleStr.includes('||')) {
    const out: Element[] = []
    for (const p of ruleStr.split('||')) out.push(...evalList(doc, p))
    const deduped = dedupeEls(out)
    return reverse ? deduped.reverse() : deduped
  }

  // <js> 块在列表规则里：跑 JS 返回元素数组
  if (/<js>/.test(ruleStr)) {
    const segments = splitSegments(ruleStr)
    const out: Element[] = []
    for (const seg of segments) {
      if (seg.kind === 'js') {
        const v = evalJS(seg.code, doc)
        // JS 返回 CSS 选择器字符串时再查 DOM
        if (v && typeof v === 'string') {
          try {
            out.push(...Array.from(doc.querySelectorAll(v)))
          } catch { /* 忽略 */ }
        }
      } else {
        out.push(...evalList(doc, seg.raw))
      }
    }
    const deduped = dedupeEls(out)
    return reverse ? deduped.reverse() : deduped
  }

  const segs = splitSegments(ruleStr)
  const seg = segs[0]
  if (!seg) return []

  let out: Element[] = []
  if (seg.kind === 'json') {
    return [] // JSON 列表走 evalJsonList
  }
  if (seg.kind === 'xpath') {
    try {
      const resolver = doc.createNSResolver(doc.documentElement)
      const snap = doc.evaluate(
        seg.code, doc, resolver, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null,
      )
      for (let i = 0; i < snap.snapshotLength; i++) {
        const n = snap.snapshotItem(i)
        if (n && n.nodeType === Node.ELEMENT_NODE) out.push(n as Element)
      }
    } catch {
      return []
    }
  } else {
    const sel = legadoCss(seg.code)
    try {
      out = Array.from(doc.querySelectorAll(sel))
      if (seg.index != null) {
        const base = sel.replace(/\d+$/, '')
        const same = Array.from(doc.querySelectorAll(base))
        out = same[seg.index] ? [same[seg.index]] : []
      }
    } catch {
      return []
    }
  }
  return reverse ? out.reverse() : out
}

// ─── JSON ───

/** 列表规则的 JSON 版：返回值数组（每项是一篇文章的 JSON 对象） */
export const evalJsonList = (data: unknown, rule: string): unknown[] => {
  const parsed = parseRule(rule)
  const arr = jsonPath(data, parsed.selector)
  return Array.isArray(arr) ? arr : arr != null ? [arr] : []
}

/** JSON 字段取值：在一个对象里按字段规则取 */
export const evalJsonField = (obj: unknown, rule: string): string => {
  const segments = splitSegments(rule)
  if (!segments.length) return ''
  let result: unknown = obj
  for (const seg of segments) {
    if (seg.getKey) {
      result = varStore.get(seg.getKey) ?? ''
      continue
    }
    if (seg.kind === 'js') {
      result = evalJS(seg.code, result, (r) => evalJsonField(obj, r))
    } else if (seg.attr && !seg.code) {
      result = stringifyJsonVal((result as Record<string, unknown>)?.[seg.attr])
    } else {
      const v = jsonPath(result, seg.code)
      result = stringifyJsonVal(Array.isArray(v) ? v[0] : v)
    }
    if (seg.putKey) varStore.set(seg.putKey, String(result ?? ''))
  }
  return result != null ? String(result) : ''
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
    }
  }
  return cur
}

const dedupeEls = (els: Element[]): Element[] => {
  const seen = new Set<Element>()
  return els.filter((e) => (seen.has(e) ? false : (seen.add(e), true)))
}
