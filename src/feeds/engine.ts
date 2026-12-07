/**
 * 订阅源规则引擎 — legado 语法的 TS 实现（对齐 LegadoTeam/legado AnalyzeRule/AnalyzeByJSoup）。
 *
 * 核心语义（之前最大的坑，修对了才能命中）：
 *   @ 是【链式选择分隔符】，不是属性后缀！
 *     h2@a@text           = 选 h2 → 里面选 a → 取 text
 *     .layui-card-body@.ylist = 两层嵌套选择（返回 .ylist 元素列表）
 *     a@href              = 选 a → 取 href 属性
 *   组合符：&&（并集）||（首个非空）%%（按索引交错）
 *   ElementsSingle 前缀：class.x→.x | tag.x→x | id.x→#x | text.x→含文本过滤 | children→子元素
 *   索引：.N / .-N / .N:M:K / !N:M（排除）/[0,2:5,-1]（集合）
 *   取值末段：text | html | ownText | textNodes | all | 属性名
 *
 * 列表规则（ruleArticles）→ 返回元素列表
 * 字段规则（ruleTitle 等）→ 在列表元素作用域内返回值
 * JS：支持 <js>...</js> 块和 @js: 前缀
 * {{}} 模板：@开头=子规则 | $./$[=JSONPath | // =XPath | 其余=JS 表达式
 * ## 正则替换 | @put:{key} / @get:{key}
 */

/** 规则模式 */
export type RuleKind = 'css' | 'xpath' | 'json' | 'js'

/** 一段规则解析后的结构（兼容旧接口） */
export interface ParsedRule {
  kind: RuleKind
  selector: string
  attr: string | null
  mode: 'text' | 'html'
  index: number | null
  replaceRegex?: string
  replacement?: string
  replaceFirst?: boolean
  putKey?: string
  getKey?: string
}

// ─── 变量存储（@put / @get） ───
const varStore = new Map<string, string>()
export const clearVars = (): void => varStore.clear()

// ─── legado 全局注入（java.ajax / cache / org.jsoup / source 等）───
// 引导型源靠这些全局在 JS 里自动选活域名。由 fetch 管线在拉取前 setJsGlobals 注入，
// 求值完可 clearJsGlobals 清理（避免串味）。
let jsGlobals: Record<string, unknown> = {}
export const setJsGlobals = (g: Record<string, unknown>): void => { jsGlobals = g }
export const clearJsGlobals = (): void => { jsGlobals = {} }

// ─── JS 求值（<js> 和 {{}} 用） ───

const evalJS = (
  code: string,
  result: unknown,
  subEval?: (rule: string) => string,
): string => {
  try {
    // 组装注入参数：内置 result/java + jsapi 桥接的全套 legado 全局
    const globals: Record<string, unknown> = {
      ...jsGlobals,
      result,
      java: {
        ...(jsGlobals.java as Record<string, unknown> | undefined),
        getString: (rule: string) => (subEval ? subEval(rule) : ''),
        getStringList: (rule: string): string[] => {
          const s = subEval ? subEval(rule) : ''
          return s ? s.split('\n') : []
        },
      },
    }
    const keys = Object.keys(globals)
    const vals = keys.map((k) => globals[k])
    const head = `"use strict";`
    try {
      const fn = new Function(...keys, `${head} return (${code})`)
      const out = fn(...vals)
      return out != null ? String(out) : ''
    } catch {
      const fn = new Function(...keys, `${head} ${code}`)
      const out = fn(...vals)
      return out != null ? String(out) : ''
    }
  } catch {
    return ''
  }
}

// ─── 正则替换 ───

const applyReplace = (
  val: string,
  replaceRegex: string,
  replacement: string,
  replaceFirst: boolean,
): string => {
  if (!replaceRegex) return val
  try {
    const re = new RegExp(replaceRegex, replaceFirst ? '' : 'g')
    return val.replace(re, replacement)
  } catch {
    return val
  }
}

// ─── 索引解析 ───

/** 索引集合规格 */
type IndexSpec =
  | { type: 'none' }
  | { type: 'single'; indices: number[] }
  | { type: 'exclude'; from: number; to: number }
  | { type: 'set'; groups: Array<{ from: number; to?: number }> }

/** 从链式步骤末尾解析索引，返回 { selector: 去-index 选择器, spec: 索引规格 } */
const parseIndexSuffix = (part: string): { selector: string; spec: IndexSpec } => {
  // [...,...] 显式集合
  const bracketM = /\[([-\d\s:,]+)\]$/.exec(part)
  if (bracketM) {
    const selector = part.slice(0, bracketM.index)
    const groups: Array<{ from: number; to?: number }> = []
    for (const token of bracketM[1].split(',')) {
      const t = token.trim()
      if (!t) continue
      const nm = /^(-?\d+)(?::(-?\d+)(?::(-?\d+))?)?$/.exec(t)
      if (nm) {
        groups.push({ from: Number(nm[1]), to: nm[2] ? Number(nm[2]) : undefined })
      }
    }
    return { selector, spec: { type: 'set', groups } }
  }

  // !N:M 排除
  const exclM = /!\s*(\d+)\s*:\s*(\d+)$/.exec(part)
  if (exclM) {
    return {
      selector: part.slice(0, exclM.index),
      spec: { type: 'exclude', from: Number(exclM[1]), to: Number(exclM[2]) },
    }
  }

  // .N:M:K 范围（带步长，步长暂忽略）
  const rangeStepM = /\.(-?\d+):(-?\d+):(-?\d+)$/.exec(part)
  if (rangeStepM) {
    return {
      selector: part.slice(0, rangeStepM.index),
      spec: { type: 'set', groups: [{ from: Number(rangeStepM[1]), to: Number(rangeStepM[2]) }] },
    }
  }

  // .N:M 范围
  const rangeM = /\.(-?\d+):(-?\d+)$/.exec(part)
  if (rangeM) {
    return {
      selector: part.slice(0, rangeM.index),
      spec: { type: 'set', groups: [{ from: Number(rangeM[1]), to: Number(rangeM[2]) }] },
    }
  }

  // .N 单索引（N 为纯数字，可为负）
  const singleM = /\.(-?\d+)$/.exec(part)
  if (singleM) {
    return {
      selector: part.slice(0, singleM.index),
      spec: { type: 'set', groups: [{ from: Number(singleM[1]) }] },
    }
  }

  return { selector: part, spec: { type: 'none' } }
}

/** 对元素列表应用索引规格 */
const applyIndex = (els: Element[], spec: IndexSpec): Element[] => {
  if (spec.type === 'none') return els
  if (spec.type === 'single') {
    return spec.indices.map((i) => els[i]).filter(Boolean)
  }
  if (spec.type === 'exclude') {
    const from = spec.from < 0 ? els.length + spec.from : spec.from
    const to = spec.to < 0 ? els.length + spec.to : spec.to
    return els.filter((_, i) => i < from || i >= to)
  }
  if (spec.type === 'set') {
    const result: Element[] = []
    for (const g of spec.groups) {
      if (g.to == null) {
        // 单索引
        const idx = g.from < 0 ? els.length + g.from : g.from
        const el = els[idx]
        if (el) result.push(el)
      } else {
        // 范围
        let start = g.from < 0 ? els.length + g.from : g.from
        let end = g.to < 0 ? els.length + g.to : g.to
        if (start < 0) start = 0
        if (end > els.length) end = els.length
        if (start <= end) {
          for (let i = start; i < end; i++) result.push(els[i])
        }
      }
    }
    return result
  }
  return els
}

// ─── ElementsSingle：单个 CSS 选择器（带前缀） ───

/** 把 legado 的 ElementsSingle 前缀转写为可查询操作 */
const resolveSelectorStep = (
  scope: Element | Document,
  part: string,
): Element[] => {
  const { selector, spec } = parseIndexSuffix(part)
  const sel = selector.trim()
  if (!sel) {
    // 空选择器 → 直接用当前 scope 的子元素
    const children = scope instanceof Document ? [] : Array.from(scope.children)
    return applyIndex(children, spec)
  }

  let els: Element[] = []

  if (sel.startsWith('class.')) {
    const className = sel.slice(6)
    els = Array.from(scope.querySelectorAll(`.${className}`))
  } else if (sel.startsWith('tag.')) {
    const tag = sel.slice(4)
    els = Array.from(scope.querySelectorAll(tag))
  } else if (sel.startsWith('id.')) {
    const id = sel.slice(3)
    els = Array.from(scope.querySelectorAll(`#${id}`))
  } else if (sel.startsWith('text.')) {
    const text = sel.slice(5)
    // 含文本过滤（ownText，即直接文本节点）
    const all = Array.from(scope.querySelectorAll('*'))
    els = all.filter((el) => {
      let ownText = ''
      for (const node of el.childNodes) {
        if (node.nodeType === Node.TEXT_NODE) ownText += node.textContent ?? ''
      }
      return ownText.includes(text)
    })
  } else if (sel === 'children') {
    els = scope instanceof Document ? [] : Array.from(scope.children)
  } else if (sel.startsWith('children.')) {
    const childSel = sel.slice(9)
    els = Array.from(scope.querySelectorAll(`:scope > ${childSel}`))
  } else {
    // 普通 CSS 选择器
    try {
      els = Array.from(scope.querySelectorAll(sel))
    } catch {
      return []
    }
  }

  return applyIndex(els, spec)
}

// ─── 取值 ───

/** 从元素按取值类型提取字符串 */
const extractValue = (
  el: Element | undefined,
  extraction: string,
): string => {
  if (!el) return ''
  switch (extraction) {
    case 'text':
      return (el.textContent ?? '').replace(/\s+/g, ' ').trim()
    case 'html':
      return el.innerHTML
    case 'ownText': {
      let ownText = ''
      for (const node of el.childNodes) {
        if (node.nodeType === Node.TEXT_NODE) ownText += node.textContent ?? ''
      }
      return ownText.trim()
    }
    case 'textNodes':
      return (el.textContent ?? '').trim()
    case 'all':
      return el.outerHTML
    default:
      // 属性名
      return el.getAttribute(extraction) ?? ''
  }
}

// ─── @ 链式选择 ───

/**
 * 拆分 @ 链。按 @ 切分，但跳过转义的 \@ 和 {{}} 内部的 @。
 * 简单实现：按 @ split，对常见规则够了。
 */
const splitChain = (rule: string): string[] => {
  return rule.split('@').filter((p) => p !== '')
}

/**
 * 在作用域内执行一条链式选择（所有步骤都是子选择器）。
 * 用于列表规则：返回最终元素列表。
 */
const evalChainList = (
  scope: Element | Document,
  chainParts: string[],
): Element[] => {
  let current: Element[] = [scope as Element]
  let isFirst = true
  for (const part of chainParts) {
    if (!part.trim()) continue
    if (isFirst && scope instanceof Document) {
      current = resolveSelectorStep(scope, part)
      isFirst = false
    } else {
      const next: Element[] = []
      for (const el of current) {
        next.push(...resolveSelectorStep(el, part))
      }
      current = next
      isFirst = false
    }
  }
  return current
}

/**
 * 在作用域内执行一条链式选择 + 取值。
 * 用于字段规则：所有步骤（除最后一步）都是子选择器，最后一步是取值类型。
 *   已知取值关键字：text/html/ownText/textNodes/all
 *   其他末段：属性名（如 href、src、data-url）
 */
const evalChainField = (
  scope: Element | Document,
  chainParts: string[],
): string => {
  if (chainParts.length === 0) return ''

  const knownExtractions = new Set(['text', 'html', 'ownText', 'textNodes', 'all'])

  // 单步骤情况
  if (chainParts.length === 1) {
    const part = chainParts[0]
    if (knownExtractions.has(part)) {
      return extractValue(scope as Element, part)
    }
    // 当作选择器，默认取 text
    const els = resolveSelectorStep(scope, part)
    for (const el of els) {
      const v = extractValue(el, 'text')
      if (v) return v
    }
    return ''
  }

  // 多步骤：所有（除最后）都是子选择器
  const selectorParts = chainParts.slice(0, -1)
  const lastPart = chainParts[chainParts.length - 1]

  let current: Element[] = [scope as Element]
  for (const part of selectorParts) {
    if (!part.trim()) continue
    const next: Element[] = []
    for (const el of current) {
      next.push(...resolveSelectorStep(el, part))
    }
    current = next
  }

  // 最后一步：已知取值关键字 → 从当前元素取值
  if (knownExtractions.has(lastPart)) {
    for (const el of current) {
      const v = extractValue(el, lastPart)
      if (v) return v
    }
    return ''
  }

  // 最后一步：属性名 → 从当前元素取属性（a@href → 取 a 元素的 href 属性）
  for (const el of current) {
    const v = extractValue(el, lastPart)
    if (v) return v
  }
  return ''
}

// ─── 组合符 ───

/**
 * 按顶层组合符切分规则（&& || %%）。
 * 注意：不能切开 <js>...</js> 或 @js: 块。
 */
const splitByCombinator = (
  rule: string,
  op: '&&' | '||' | '%%',
): string[] => {
  if (!rule.includes(op)) return [rule]
  const parts: string[] = []
  let depth = 0
  let inJs = false
  let start = 0
  for (let i = 0; i < rule.length; i++) {
    if (rule.startsWith('<js>', i)) { inJs = true; continue }
    if (rule.startsWith('</js>', i)) { inJs = false; continue }
    if (inJs) continue
    if (rule[i] === '{') depth++
    if (rule[i] === '}') depth--
    if (depth === 0 && rule.startsWith(op, i)) {
      parts.push(rule.slice(start, i))
      start = i + op.length
      i = start - 1
    }
  }
  parts.push(rule.slice(start))
  return parts
}

/** 在字段规则中执行 || / && / %% 组合 */
const evalFieldWithCombinators = (
  scope: Element | Document,
  rule: string,
  subEval?: (rule: string) => string,
): string => {
  // || 首个非空
  if (rule.includes('||')) {
    for (const part of splitByCombinator(rule, '||')) {
      const v = evalFieldCore(scope, part, subEval)
      if (v) return v
    }
    return ''
  }
  // %% 交错
  if (rule.includes('%%')) {
    const results = splitByCombinator(rule, '%%').map((p) =>
      evalFieldCore(scope, p, subEval),
    )
    const interleaved: string[] = []
    const maxLen = Math.max(...results.map((r) => r.length), 0)
    for (let i = 0; i < maxLen; i++) {
      for (const r of results) {
        if (i < r.length) interleaved.push(r)
      }
    }
    return interleaved.join('')
  }
  // && 并集
  if (rule.includes('&&')) {
    return splitByCombinator(rule, '&&')
      .map((p) => evalFieldCore(scope, p, subEval))
      .filter(Boolean)
      .join('\n')
  }
  return evalFieldCore(scope, rule, subEval)
}

// ─── {{}} 模板 ───

/**
 * 处理规则字符串中的 {{...}} 模板。
 * 模板外文字保留，模板内按类型求值：
 *   @开头  → 子规则（CSS 链）
 *   $. / $[ → JSONPath
 *   //     → XPath
 *   其余   → JS 表达式
 */
const evalTemplate = (
  scope: Element | Document,
  rule: string,
  result: unknown,
  subEval?: (rule: string) => string,
): string => {
  let out = ''
  let lastIdx = 0
  const TEMPLATE_RE = /\{\{([\s\S]*?)\}\}/g
  let m: RegExpExecArray | null
  TEMPLATE_RE.lastIndex = 0
  while ((m = TEMPLATE_RE.exec(rule))) {
    out += rule.slice(lastIdx, m.index)
    const expr = m[1].trim()
    const evaled = evalTemplateExpr(scope, expr, result, subEval)
    out += evaled
    lastIdx = m.index + m[0].length
  }
  out += rule.slice(lastIdx)
  return out
}

/** 求值单个模板表达式 */
const evalTemplateExpr = (
  scope: Element | Document,
  expr: string,
  result: unknown,
  subEval?: (rule: string) => string,
): string => {
  // 先分离 ## 替换参数
  let replaceRegex = ''
  let replacement = ''
  let replaceFirst = false
  let workingExpr = expr
  const hashParts = workingExpr.split('##')
  if (hashParts.length >= 3) {
    workingExpr = hashParts[0]
    replaceRegex = hashParts[1]
    replacement = hashParts[2]
    if (hashParts[3] === '1') replaceFirst = true
  }

  let value: string

  // @开头 → 子规则（strip leading @，按 CSS 链求值）
  if (workingExpr.startsWith('@')) {
    const rule = workingExpr.slice(1).trim()
    value = evalChainField(scope, splitChain(rule))
  } else if (workingExpr.startsWith('$')) {
    // $. / $[ → JSONPath
    const v = jsonPath(result, workingExpr)
    value = stringifyJsonVal(Array.isArray(v) ? v[0] : v)
  } else if (workingExpr.startsWith('//') || workingExpr.startsWith('/')) {
    // // → XPath
    try {
      const doc = scope instanceof Document ? scope : scope.ownerDocument
      const resolver = doc.createNSResolver(doc.documentElement)
      const snap = doc.evaluate(workingExpr, scope, resolver, XPathResult.STRING_TYPE, null)
      value = snap.stringValue
    } catch {
      value = ''
    }
  } else {
    // 其余 → JS 表达式
    value = evalJS(workingExpr, result, subEval)
  }

  // 应用 ## 替换
  return applyReplace(value, replaceRegex, replacement, replaceFirst)
}

// ─── 核心字段求值（单条链或模板，不含组合符） ───

const evalFieldCore = (
  scope: Element | Document,
  rule: string,
  subEval?: (rule: string) => string,
): string => {
  const r = rule.trim()
  if (!r) return ''

  // @get:{key}
  const getM = /^@get:\{([^}]+)\}$/.exec(r)
  if (getM) return varStore.get(getM[1]) ?? ''

  // @put:{key}rule
  let putKey: string | null = null
  let remaining = r
  const putM = /^@put:\{([^}]+)\}([\s\S]*)$/.exec(r)
  if (putM) {
    putKey = putM[1]
    remaining = putM[2].trim()
  }

  // ## 替换
  let replaceRegex = ''
  let replacement = ''
  let replaceFirst = false
  const hashParts = remaining.split('##')
  if (hashParts.length >= 3) {
    remaining = hashParts[0]
    replaceRegex = hashParts[1]
    replacement = hashParts[2]
    if (hashParts[3] === '1') replaceFirst = true
  }

  let value: string

  // 模式前缀
  if (remaining.startsWith('@CSS:') || remaining.startsWith('@css:')) {
    const inner = remaining.slice(5).trim()
    value = evalChainField(scope, splitChain(inner))
  } else if (remaining.startsWith('@XPath:') || remaining.startsWith('@xpath:')) {
    const inner = remaining.slice(7).trim()
    value = evalXPathField(scope, inner)
  } else if (remaining.startsWith('@Json:') || remaining.startsWith('@json:')) {
    const inner = remaining.slice(6).trim()
    value = stringifyJsonVal(jsonPath(scope, inner))
  } else if (remaining.startsWith('@@')) {
    const inner = remaining.slice(2).trim()
    value = evalChainField(scope, splitChain(inner))
  } else if (remaining.startsWith('@js:')) {
    const code = remaining.slice(4)
    value = evalJS(code, scope, subEval)
  } else if (/^\$/.test(remaining)) {
    // JSONPath
    value = stringifyJsonVal(jsonPath(scope, remaining))
  } else if (remaining.startsWith('//') || remaining.startsWith('.//')) {
    value = evalXPathField(scope, remaining)
  } else if (/\{\{/.test(remaining)) {
    // 含 {{}} 模板
    value = evalTemplate(scope, remaining, scope, subEval)
  } else {
    // 普通 @ 链式规则
    value = evalChainField(scope, splitChain(remaining))
  }

  // ## 替换
  value = applyReplace(value, replaceRegex, replacement, replaceFirst)
  if (putKey) varStore.set(putKey, value)
  return value
}

/** XPath 字段求值 */
const evalXPathField = (scope: Element | Document, expr: string): string => {
  try {
    const doc = scope instanceof Document ? scope : scope.ownerDocument
    const resolver = doc.createNSResolver(doc.documentElement)
    const e = expr.startsWith('.') || expr.startsWith('/') ? expr : `.${expr}`
    const snap = doc.evaluate(e, scope, resolver, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null)
    for (let i = 0; i < snap.snapshotLength; i++) {
      const node = snap.snapshotItem(i)
      if (!node) continue
      if (node.nodeType === Node.ATTRIBUTE_NODE) return (node as Attr).value
      if (node.nodeType === Node.ELEMENT_NODE) return (node as Element).textContent?.trim() ?? ''
      return (node.textContent ?? '').trim()
    }
    return ''
  } catch {
    return ''
  }
}

// ─── 公开接口：evalField ───

/**
 * 在一个元素作用域内取某个值（返回单值）。
 * 支持：@ 链式选择 | {{}} 模板 | @js: / <js> | ## 替换 | @put/@get | &&/||/%% 组合符
 */
export const evalField = (
  scope: Element | Document,
  rule: string,
): string => {
  const segments = splitSegments(rule)
  if (!segments.length) return ''
  let result: string = ''
  let scopeForEval: Element | Document = scope
  for (const seg of segments) {
    if (seg.kind === 'js') {
      result = evalJS(seg.code, scopeForEval, (r) => evalField(scope, r))
      // JS 输出可能变成字符串，后续段用 result 作 scope
    } else {
      result = evalFieldWithCombinators(scopeForEval, seg.raw, (r) => evalField(scope, r))
    }
    // 应用 @put（在 evalFieldCore 里已处理，这里兜底）
  }
  return result
}

// ─── 分段（<js> 和 @js:） ───

const JS_BLOCK_RE = /<js>([\s\S]*?)<\/js>/gi

interface RawSegment {
  kind: RuleKind
  code: string  // JS code for js segments, raw rule text for css/other segments
  raw: string
}

/** 把规则字符串切成原始段（JS 块 / 非JS 文本） */
const splitSegments = (raw: string): RawSegment[] => {
  const segments: RawSegment[] = []
  const s = raw.trim()
  if (!s) return segments

  // @js: 前缀检查（整段是 JS）
  const jsPrefixM = /^@js:([\s\S]*)/i.exec(s)
  if (jsPrefixM) {
    segments.push({ kind: 'js', code: jsPrefixM[1], raw: s })
    return segments
  }

  // <js>...</js> 块切分
  let pos = 0
  JS_BLOCK_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = JS_BLOCK_RE.exec(s))) {
    if (m.index > pos) {
      const plain = s.slice(pos, m.index).trim()
      if (plain) segments.push({ kind: 'css', code: plain, raw: plain })
    }
    segments.push({ kind: 'js', code: m[1], raw: m[0] })
    pos = m.index + m[0].length
  }
  if (pos < s.length) {
    const rest = s.slice(pos).trim()
    if (rest) segments.push({ kind: 'css', code: rest, raw: rest })
  }
  return segments
}

// ─── 列表规则 ───

/**
 * 列表规则：在整页文档上跑，返回元素列表。
 * 支持 || 并集、- 前缀反转、<js> 块、@ 链式选择、&& / %% 组合符。
 */
export const evalList = (doc: Document, rule: string): Element[] => {
  const r = rule.trim()
  if (!r) return []

  // - 前缀反转
  let reverse = false
  let ruleStr = r
  if (ruleStr.startsWith('-')) {
    reverse = true
    ruleStr = ruleStr.slice(1).trim()
  }

  // || 多规则并集（对列表，|| = 合并所有结果，不是「首个非空」）
  if (ruleStr.includes('||')) {
    const out: Element[] = []
    for (const p of splitByCombinator(ruleStr, '||')) out.push(...evalList(doc, p))
    return dedupeEls(reverse ? out.reverse() : out)
  }

  // && 多规则并集
  if (ruleStr.includes('&&')) {
    const out: Element[] = []
    for (const p of splitByCombinator(ruleStr, '&&')) out.push(...evalList(doc, p))
    return dedupeEls(reverse ? out.reverse() : out)
  }

  // %% 交错
  if (ruleStr.includes('%%')) {
    const lists = splitByCombinator(ruleStr, '%%').map((p) => evalList(doc, p))
    const out: Element[] = []
    const maxLen = Math.max(...lists.map((l) => l.length), 0)
    for (let i = 0; i < maxLen; i++) {
      for (const list of lists) {
        if (i < list.length) out.push(list[i])
      }
    }
    return dedupeEls(reverse ? out.reverse() : out)
  }

  // <js> 块
  if (/<js>/.test(ruleStr)) {
    const segments = splitSegments(ruleStr)
    const out: Element[] = []
    for (const seg of segments) {
      if (seg.kind === 'js') {
        const v = evalJS(seg.code, doc)
        if (v && typeof v === 'string') {
          try {
            out.push(...Array.from(doc.querySelectorAll(v)))
          } catch { /* ignore */ }
        }
      } else {
        out.push(...evalList(doc, seg.raw))
      }
    }
    return dedupeEls(reverse ? out.reverse() : out)
  }

  // @js: 前缀
  if (ruleStr.startsWith('@js:')) {
    const code = ruleStr.slice(4)
    const v = evalJS(code, doc)
    if (v && typeof v === 'string') {
      try {
        return Array.from(doc.querySelectorAll(v))
      } catch {
        return []
      }
    }
    return []
  }

  // 模式前缀
  if (ruleStr.startsWith('@CSS:') || ruleStr.startsWith('@css:')) {
    ruleStr = ruleStr.slice(5).trim()
  } else if (ruleStr.startsWith('@@')) {
    ruleStr = ruleStr.slice(2).trim()
  }

  // XPath
  if (ruleStr.startsWith('//') || ruleStr.startsWith('.//')) {
    try {
      const resolver = doc.createNSResolver(doc.documentElement)
      const snap = doc.evaluate(ruleStr, doc, resolver, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null)
      const out: Element[] = []
      for (let i = 0; i < snap.snapshotLength; i++) {
        const n = snap.snapshotItem(i)
        if (n && n.nodeType === Node.ELEMENT_NODE) out.push(n as Element)
      }
      return reverse ? out.reverse() : out
    } catch {
      return []
    }
  }

  // CSS @ 链式选择
  const chainParts = splitChain(ruleStr)
  if (chainParts.length === 0) return []
  const out = evalChainList(doc, chainParts)
  return reverse ? out.reverse() : out
}

// ─── JSON ───

/** 列表规则的 JSON 版 */
export const evalJsonList = (data: unknown, rule: string): unknown[] => {
  const r = rule.trim()
  if (!r) return []

  // || 并集
  if (r.includes('||')) {
    const out: unknown[] = []
    for (const p of splitByCombinator(r, '||')) out.push(...evalJsonList(data, p))
    return out
  }
  // && 并集
  if (r.includes('&&')) {
    const out: unknown[] = []
    for (const p of splitByCombinator(r, '&&')) out.push(...evalJsonList(data, p))
    return out
  }
  // %% 交错
  if (r.includes('%%')) {
    const lists = splitByCombinator(r, '%%').map((p) => evalJsonList(data, p))
    const out: unknown[] = []
    const maxLen = Math.max(...lists.map((l) => l.length), 0)
    for (let i = 0; i < maxLen; i++) {
      for (const l of lists) if (i < l.length) out.push(l[i])
    }
    return out
  }

  // 解析规则：strip 前缀
  let selector = r
  if (selector.startsWith('@Json:') || selector.startsWith('@json:')) {
    selector = selector.slice(6).trim()
  }
  // 取 attr / text / html
  const attrM = /^(.*?)@([A-Za-z_][A-Za-z0-9_-]*)$/.exec(selector)
  let attr: string | null = null
  if (attrM) {
    selector = attrM[1].trim()
    attr = attrM[2]
    if (attr === 'text') attr = null  // JSON 里 text = 直接取值
  }

  const arr = jsonPath(data, selector)
  if (attr) {
    // 提取每个对象的属性
    if (Array.isArray(arr)) {
      return arr.map((item) => (item as Record<string, unknown>)?.[attr!])
    }
    return arr != null ? [(arr as Record<string, unknown>)?.[attr!]] : []
  }
  return Array.isArray(arr) ? arr : arr != null ? [arr] : []
}

/** JSON 字段取值 */
export const evalJsonField = (obj: unknown, rule: string): string => {
  const segments = splitSegments(rule)
  if (!segments.length) return ''
  let result: string = ''
  let resultObj: unknown = obj
  for (const seg of segments) {
    if (seg.kind === 'js') {
      result = evalJS(seg.code, resultObj, (r) => evalJsonField(obj, r))
    } else {
      result = evalJsonFieldCore(obj, resultObj, seg.raw, (r) => evalJsonField(obj, r))
    }
  }
  return result
}

const evalJsonFieldCore = (
  originalObj: unknown,
  currentResult: unknown,
  rule: string,
  subEval?: (rule: string) => string,
): string => {
  const r = rule.trim()
  if (!r) return ''

  // @get
  const getM = /^@get:\{([^}]+)\}$/.exec(r)
  if (getM) return varStore.get(getM[1]) ?? ''

  // @put
  let putKey: string | null = null
  let remaining = r
  const putM = /^@put:\{([^}]+)\}([\s\S]*)$/.exec(r)
  if (putM) {
    putKey = putM[1]
    remaining = putM[2].trim()
  }

  // ## 替换
  let replaceRegex = ''
  let replacement = ''
  let replaceFirst = false
  const hashParts = remaining.split('##')
  if (hashParts.length >= 3) {
    remaining = hashParts[0]
    replaceRegex = hashParts[1]
    replacement = hashParts[2]
    if (hashParts[3] === '1') replaceFirst = true
  }

  let value: string

  if (remaining.startsWith('@js:')) {
    value = evalJS(remaining.slice(4), currentResult, subEval)
  } else if (remaining.startsWith('@CSS:') || remaining.startsWith('@css:')) {
    // JSON 数据上不应该用 CSS，但有些源混用
    value = ''
  } else if (remaining.startsWith('@Json:') || remaining.startsWith('@json:')) {
    const inner = remaining.slice(6).trim()
    const attrSplit = inner.split('@')
    if (attrSplit.length >= 2) {
      const path = attrSplit[0]
      const attrName = attrSplit[1]
      const v = jsonPath(originalObj, path)
      if (Array.isArray(v)) {
        value = stringifyJsonVal((v[0] as Record<string, unknown>)?.[attrName])
      } else {
        value = stringifyJsonVal((v as Record<string, unknown>)?.[attrName])
      }
    } else {
      value = stringifyJsonVal(jsonPath(originalObj, inner))
    }
  } else if (/\{\{/.test(remaining)) {
    value = evalTemplate(originalObj as Element, remaining, currentResult, subEval)
  } else {
    // 普通 JSONPath 或属性
    // 尝试 attr 后缀
    const attrM = /^(.*?)@([A-Za-z_][A-Za-z0-9_-]*)$/.exec(remaining)
    if (attrM) {
      const path = attrM[1].trim()
      const attrName = attrM[2]
      if (attrName === 'text') {
        value = stringifyJsonVal(jsonPath(originalObj, path))
      } else {
        const v = jsonPath(originalObj, path)
        if (Array.isArray(v)) {
          value = stringifyJsonVal((v[0] as Record<string, unknown>)?.[attrName])
        } else {
          value = stringifyJsonVal((v as Record<string, unknown>)?.[attrName])
        }
      }
    } else {
      value = stringifyJsonVal(jsonPath(originalObj, remaining))
    }
  }

  value = applyReplace(value, replaceRegex, replacement, replaceFirst)
  if (putKey) varStore.set(putKey, value)
  return value
}

const stringifyJsonVal = (v: unknown): string => {
  if (v == null) return ''
  if (typeof v === 'string') return v
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  return JSON.stringify(v)
}

/** 手写 JSONPath 子集 */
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

// ─── 兼容旧接口 ───

/** 旧接口：解析规则字符串（供外部引用） */
export const parseRule = (raw: string): ParsedRule => {
  const segments = splitSegments(raw)
  const first = segments[0]
  if (!first || first.kind === 'js') {
    return { kind: 'css', selector: '', attr: null, mode: 'text', index: null }
  }
  const rule = first.code
  // 检测是否 JSON
  if (rule.startsWith('$')) return { kind: 'json', selector: rule, attr: null, mode: 'text', index: null }
  if (rule.startsWith('//')) return { kind: 'xpath', selector: rule, attr: null, mode: 'text', index: null }

  // @ 链
  const chainParts = splitChain(rule)
  if (chainParts.length >= 2) {
    const last = chainParts[chainParts.length - 1]
    const knownExtractions = new Set(['text', 'html', 'ownText', 'textNodes', 'all'])
    if (knownExtractions.has(last)) {
      return {
        kind: 'css',
        selector: chainParts.slice(0, -1).join('@'),
        attr: last === 'text' || last === 'html' ? null : null,
        mode: last === 'html' ? 'html' : 'text',
        index: null,
      }
    }
    return { kind: 'css', selector: chainParts.join('@'), attr: null, mode: 'text', index: null }
  }
  return { kind: 'css', selector: rule, attr: null, mode: 'text', index: null }
}

/** 旧接口：legado CSS 转写（已集成到 resolveSelectorStep，保留供外部引用） */
export const legadoCss = (r: string): string =>
  r
    .replace(/\bclass\./g, '.')
    .replace(/\btag\.([a-zA-Z0-9_]+)/g, '$1')
    .replace(/\bid\./g, '#')
    .replace(/\btext\./g, '')
    .replace(/\bchildren\./g, '')
    .trim()

const dedupeEls = (els: Element[]): Element[] => {
  const seen = new Set<Element>()
  return els.filter((e) => (seen.has(e) ? false : (seen.add(e), true)))
}

// ─── 列表规则逐段诊断 ───

export interface ListRuleDiag {
  kind: 'css-chain' | 'css' | 'json' | 'js' | 'xpath' | 'unknown'
  /** 每一段的命中情况（css-chain 时有） */
  steps: Array<{ seg: string; count: number }> | null
  /** 第一个命中 0 的段索引（css-chain 时） */
  brokenAt: number | null
  /** 整条规则最终命中数 */
  total: number
}

/**
 * 逐段诊断列表规则为什么命中 0。
 * 对 @ 链式规则，逐段求值找到第一个断掉的段；其余类型只报整体命中数。
 * 用于健康检查给用户可操作的提示（哪段选择器过时了）。
 */
export const diagnoseListRule = (doc: Document, rule: string): ListRuleDiag => {
  const r = rule.trim()
  if (!r) return { kind: 'css', steps: null, brokenAt: null, total: 0 }

  // JSON / JS / XPath 类型
  if (r.startsWith('$') || r.startsWith('@json:') || r.startsWith('@Json:')) {
    return { kind: 'json', steps: null, brokenAt: null, total: evalList(doc, r).length }
  }
  if (r.startsWith('@js:') || /<js>/.test(r)) {
    return { kind: 'js', steps: null, brokenAt: null, total: evalList(doc, r).length }
  }
  if (r.startsWith('//') || r.startsWith('.//')) {
    return { kind: 'xpath', steps: null, brokenAt: null, total: evalList(doc, r).length }
  }

  // 含组合符的规则：诊断第一段
  if (r.includes('||') || r.includes('&&') || r.includes('%%')) {
    const first = splitByCombinator(r, '||')[0]
    return diagnoseListRule(doc, first)
  }

  // @CSS: / @@ 前缀剥离后按 CSS 诊断
  let ruleStr = r
  if (ruleStr.startsWith('@CSS:') || ruleStr.startsWith('@css:')) ruleStr = ruleStr.slice(5).trim()
  else if (ruleStr.startsWith('@@')) ruleStr = ruleStr.slice(2).trim()

  const chainParts = splitChain(ruleStr)
  if (chainParts.length <= 1) {
    // 单段纯 CSS
    const total = evalList(doc, ruleStr).length
    return { kind: 'css', steps: null, brokenAt: null, total }
  }

  // @ 链式：逐段求值
  const steps: Array<{ seg: string; count: number }> = []
  let current: Element[] = [doc as unknown as Element]
  let brokenAt: number | null = null
  for (let i = 0; i < chainParts.length; i++) {
    const part = chainParts[i]
    const next: Element[] = []
    const resolved = i === 0
      ? resolveSelectorStep(doc, part)
      : current.flatMap((el) => resolveSelectorStep(el, part))
    next.push(...resolved)
    steps.push({ seg: part, count: next.length })
    if (next.length === 0 && brokenAt == null) {
      brokenAt = i
      // 继续记录后续段会全是 0，没必要，直接停
      for (let j = i + 1; j < chainParts.length; j++) steps.push({ seg: chainParts[j], count: 0 })
      break
    }
    current = next
  }
  return { kind: 'css-chain', steps, brokenAt, total: brokenAt == null ? current.length : 0 }
}
