import { reactive, watch } from 'vue'
import { fetchUrl, detectBlocked } from './fetch'
import { parseFeed } from './parse'
import type { FeedRules } from './types'

/**
 * AI 生成订阅源规则。
 *
 * 参考 sakura-read 的 AiSourceStudio 机制（GPL-3.0，只借思路不抄码）：
 *   抓页面 → 提纯 HTML（去 script/style/注释，压到 6–10k 字符）→ LLM 生成规则 JSON
 *   → 4 阶段实测（列表/标题/链接/正文）→ 失败把出错页的精简 HTML 回喂重生成（≤4 轮）。
 *
 * 端点与 key 由用户在设置里自配（OpenAI 兼容 /chat/completions），存 localStorage，
 * 不进包、不入库、不上传自有服务器——符合 AGENTS.md「书籍文件只存本机 / 不设自有云」红线。
 * 走原生 HTTP（CapacitorHttp）避免 CORS；网页端走 relay。
 */

export interface AiConfig {
  /** OpenAI 兼容端点，例如 https://api.openai.com/v1 或 https://api.deepseek.com/v1 */
  baseUrl: string
  apiKey: string
  model: string
}

const AI_KEY = 'shuge.aiConfig.v1'

const loadAi = (): AiConfig => {
  try {
    const raw = localStorage.getItem(AI_KEY)
    if (!raw) return { baseUrl: '', apiKey: '', model: '' }
    return { baseUrl: '', apiKey: '', model: '', ...(JSON.parse(raw) as Partial<AiConfig>) }
  } catch {
    return { baseUrl: '', apiKey: '', model: '' }
  }
}

export const aiConfig = reactive<AiConfig>(loadAi())
watch(aiConfig, (v) => {
  try { localStorage.setItem(AI_KEY, JSON.stringify(v)) } catch { /* 忽略 */ }
}, { deep: true })

export const aiConfigured = (): boolean =>
  Boolean(aiConfig.baseUrl.trim() && aiConfig.apiKey.trim() && aiConfig.model.trim())

/* ---- HTML 提纯：去 script/style/注释/隐藏块，压到目标长度 ---- */

const distill = (html: string, maxLen = 9000): string => {
  let t = html
  t = t.replace(/<script[\s\S]*?<\/script>/gi, '')
  t = t.replace(/<style[\s\S]*?<\/style>/gi, '')
  t = t.replace(/<!--[\s\S]*?-->/g, '')
  t = t.replace(/<noscript[\s\S]*?<\/noscript>/gi, '')
  t = t.replace(/<(svg|iframe|canvas|form)[\s\S]*?<\/\1>/gi, '')
  // 压缩空白
  t = t.replace(/\n\s*\n+/g, '\n')
  t = t.replace(/[ \t]+/g, ' ')
  if (t.length > maxLen) {
    // 截断：优先保留前半（列表通常在页面主体靠前），尾部留一点收尾标签
    t = t.slice(0, maxLen) + '\n<!-- truncated -->'
  }
  return t
}

/** 从 HTML 抠出 <title>，给源起默认名 */
export const titleFromHtml = (html: string): string => {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)
  return m ? m[1].replace(/\s+/g, ' ').trim() : ''
}

/* ---- LLM 调用（OpenAI 兼容） ---- */

const callLlm = async (
  prompt: string,
  relay?: string,
): Promise<string> => {
  const { baseUrl, apiKey, model } = aiConfig
  const url = `${baseUrl.replace(/\/+$/, '')}/chat/completions`
  const body = JSON.stringify({
    model,
    messages: [
      {
        role: 'system',
        content:
          '你是网页抓取规则生成器。根据给定 HTML，输出一个 JSON 对象，字段为 legado 阅读器订阅源规则：' +
          '{"list":"列表规则","title":"标题","link":"链接","summary":"摘要(可选)","content":"正文(可选)","published":"时间(可选)","cover":"封面(可选)"}。' +
          'list 规则选中文章容器元素（如 class.xxx / tag.a / @XPath://div[@class="x"]）；' +
          '其余字段在该容器内取值，取属性用 @href/@src，取文本用 >text 或留空。' +
          '只输出 JSON，不要 markdown 代码块，不要解释。',
      },
      { role: 'user', content: prompt },
    ],
    temperature: 0.2,
    response_format: { type: 'json_object' },
  })

  // 优先原生 HTTP（无 CORS）；网页端没 relay 时退回直连（可能被拦，让用户看到报错）
  const headers = {
    authorization: `Bearer ${apiKey}`,
    'content-type': 'application/json',
  }

  const { Capacitor, CapacitorHttp } = await import('@capacitor/core')
  if (Capacitor.isNativePlatform()) {
    const res = await CapacitorHttp.request({
      url, method: 'POST', headers, data: body,
      connectTimeout: 30000, readTimeout: 60000,
    })
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`LLM HTTP ${res.status}`)
    }
    const raw = typeof res.data === 'string' ? res.data : JSON.stringify(res.data)
    return extractContent(raw)
  }

  const target = relay?.trim()
    ? `${relay.replace(/\/+$/, '')}/api/rss/?to=${encodeURIComponent(url)}`
    : url
  const res = await fetch(target, {
    method: 'POST', headers,
    body,
    signal: AbortSignal.timeout(60000),
  })
  if (!res.ok) throw new Error(`LLM HTTP ${res.status}`)
  return extractContent(await res.text())
}

const extractContent = (raw: string): string => {
  try {
    const j = JSON.parse(raw) as { choices?: Array<{ message?: { content?: string } }> }
    return j.choices?.[0]?.message?.content ?? ''
  } catch {
    return raw
  }
}

/** 从 LLM 回复里抠出 JSON 对象（容忍被 markdown 包裹） */
const parseRulesJson = (text: string): FeedRules | null => {
  let t = text.trim()
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(t)
  if (fence) t = fence[1].trim()
  const start = t.indexOf('{')
  const end = t.lastIndexOf('}')
  if (start < 0 || end < 0) return null
  try {
    const j = JSON.parse(t.slice(start, end + 1)) as Partial<FeedRules>
    if (!j.list || !j.title || !j.link) return null
    return {
      list: j.list, title: j.title, link: j.link,
      summary: j.summary, content: j.content,
      published: j.published, cover: j.cover,
    }
  } catch {
    return null
  }
}

/* ---- 4 阶段实测 ---- */

export interface GenResult {
  ok: boolean
  rules?: FeedRules
  hit?: number
  rounds: number
  message: string
}

/**
 * 生成规则并实测。失败自动回喂重生成，最多 maxRounds 轮。
 * @param url 目标页 URL
 * @param html 该页 HTML（已拉好，调用方拉一次复用多轮）
 * @param sample 可选：用户提供的示例（比如「我要抓这个列表」）
 */
export const generateRules = async (
  url: string,
  html: string,
  relay?: string,
  maxRounds = 4,
): Promise<GenResult> => {
  if (!aiConfigured()) {
    return { ok: false, rounds: 0, message: '未配置 AI 端点。到「我的—AI 设置」里填地址、key 和模型。' }
  }

  const distilled = distill(html)
  let feedback = ''
  let lastHit = 0

  for (let round = 1; round <= maxRounds; round++) {
    const prompt = feedback
      ? `${distilled}\n\n上一次生成的规则实测失败：${feedback}。请重新分析 HTML 结构，给出修正后的规则。`
      : `${distilled}\n\n这是页面 ${url} 的 HTML。请生成抓取文章列表的规则。`

    let raw: string
    try {
      raw = await callLlm(prompt, relay)
    } catch (e) {
      return { ok: false, rounds: round, message: `调用 AI 失败：${e instanceof Error ? e.message : '未知错误'}` }
    }

    const rules = parseRulesJson(raw)
    if (!rules) {
      feedback = '返回内容不是合法的规则 JSON（缺 list/title/link 字段）。'
      continue
    }

    // 用生成规则跑一次解析，验证 list/title/link 是否真的命中
    const probe: { id?: number; name: string; sourceUrl: string; homeUrl?: string; rules: FeedRules } = {
      name: 'probe', sourceUrl: url, homeUrl: url, rules,
    }
    const res = { ok: true, status: 200, text: html, bytes: html.length, finalUrl: url }
    const { items, hit } = parseFeed(probe as never, res)
    lastHit = hit

    if (hit === 0) {
      feedback = `list 规则 "${rules.list}" 在页面上命中 0 个元素。请换一个更通用的选择器。`
      continue
    }
    // 抽查前 3 条的标题和链接
    const sample = items.slice(0, 3)
    const badTitle = sample.filter((x) => !x.title || x.title === '(无标题)').length
    const badLink = sample.filter((x) => !x.link).length
    if (badTitle === sample.length && badLink === sample.length) {
      feedback = `list 命中 ${hit} 条，但标题和链接规则都取不到值（title="${rules.title}" link="${rules.link}"）。请检查字段规则。`
      continue
    }
    if (badTitle === sample.length) {
      feedback = `list 命中 ${hit} 条，但标题规则 "${rules.title}" 取不到文本。`
      continue
    }
    if (badLink === sample.length) {
      feedback = `list 命中 ${hit} 条，但链接规则 "${rules.link}" 取不到 href。`
      continue
    }

    return { ok: true, rules, hit, rounds: round, message: `生成成功（第 ${round} 轮，命中 ${hit} 条）` }
  }

  return {
    ok: false,
    rounds: maxRounds,
    hit: lastHit,
    message: `${maxRounds} 轮都没生成出可用规则。这个站可能结构特殊，试试手填规则。`,
  }
}

/** 生成入口：拉页面 + 生成（生成时阻塞，因为要拿着结果才能入库） */
export const generateFromUrl = async (
  url: string,
  relay?: string,
): Promise<GenResult & { html?: string; title?: string }> => {
  const res = await fetchUrl(url, { relay })
  if (!res.ok) {
    return { ok: false, rounds: 0, message: `抓取页面失败：HTTP ${res.status}${res.error ? ` · ${res.error}` : ''}` }
  }
  const blocked = detectBlocked(res.text)
  if (blocked) {
    return { ok: false, rounds: 0, message: `页面被反爬拦截（${blocked}），无法生成` }
  }
  const r = await generateRules(url, res.text, relay)
  return { ...r, html: res.text, title: titleFromHtml(res.text) }
}
