<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch, nextTick } from 'vue'
import {
  ArrowLeft, ExternalLink, Globe, Import, RefreshCw,
  Settings2, Sparkles, Trash2,
} from 'lucide-vue-next'
import { navigate, route, takeImportUrl } from '../router'
import { openExternal } from '../links/open'
import {
  feedRelay, listFeeds, getFeed, addFeed, deleteFeed, resolveFeedUrl,
} from './store'
import { generateFromUrl, aiConfigured } from './ai'
import { fetchUrl } from './fetch'
import { initialOf } from './parse'
import { fetchOptimizedPage, isSourceJsonUrl, type OptimizedPage } from './webpage'
import type { Feed } from './types'
import { useSwipe } from '../ui/swipe'
import ConfirmDialog from '../ui/ConfirmDialog.vue'

/**
 * 订阅源视图（用路由区分）：
 *   feeds      → 图标网格（只列图标 + 名称）
 *   feedManage → 管理页（导入 / 源清单）
 * 点源图标 → 打开该源站点「解析 + 优化」后的网页，在页内自行浏览内容
 * （不抓信息流、不抓更新动态、不做未读计数）。
 */

const feeds = ref<Feed[]>([])
const loadingFeeds = ref(true)
const busy = ref(false)
const msg = ref('')

/* ---- 加载 ---- */
const refreshFeeds = async (): Promise<void> => {
  feeds.value = await listFeeds()
  loadingFeeds.value = false
  checkOverflow()
}

onMounted(async () => {
  window.addEventListener('shuge:back', onSystemBack)
  await refreshFeeds()
  if (route.value.name === 'feed') await openSiteById(route.value.id)
  // 源仓库点订阅源链接 / 深链接进来：自动拉起「链接在线导入」并预填
  const pending = takeImportUrl()
  if (pending) {
    urlInput.value = pending
    urlOpen.value = true
  }
})

onBeforeUnmount(() => {
  window.removeEventListener('shuge:back', onSystemBack)
})

watch(route, async (r) => {
  if (r.name === 'feeds' || r.name === 'feed') {
    if (r.name === 'feeds') msg.value = ''
    await refreshFeeds()
    // 已停在订阅源页时深链接进来（App 未重建、onMounted 不再触发）也要拉起导入面板
    const pending = takeImportUrl()
    if (pending) {
      urlInput.value = pending
      urlOpen.value = true
    }
    if (r.name === 'feed') await openSiteById(r.id)
  }
})

/* ---- 网格分组 ---- */
const grouped = computed(() => {
  const groups = new Map<string, Feed[]>()
  for (const f of feeds.value) {
    const g = f.group || '未分组'
    if (!groups.has(g)) groups.set(g, [])
    groups.get(g)!.push(f)
  }
  return Array.from(groups.entries())
})

/* ---- 图标配色：从名称哈希生成渐变色相 ---- */
const hueOf = (name: string): number => {
  let h = 0
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) % 360
  return h
}

/* ---- 名称滚动检测：溢出时加 marquee 动画 ---- */
// 注意：gridEl 绑在 v-for 里的 .fgrid 上，Vue 给的是元素数组而不是单个元素。
// 之前按单个元素用，root.querySelectorAll 直接抛 TypeError，名称滚动从未生效。
const gridEl = ref<HTMLElement | HTMLElement[] | null>(null)
const checkOverflow = (): void => {
  nextTick(() => {
    const v = gridEl.value
    const roots = (Array.isArray(v) ? v : v ? [v] : []).filter(Boolean)
    for (const root of roots) {
      for (const el of root.querySelectorAll<HTMLElement>('.fcell__name')) {
        const inner = el.querySelector('.fcell__name-inner')
        if (inner && inner.scrollWidth > el.clientWidth) {
          el.classList.add('is-scrolling')
        }
      }
    }
  })
}

/* ---- 导入 ---- */
const importInput = ref<HTMLInputElement | null>(null)

/** [shuge] 读文件文本：部分 Android WebView 里 file.text() 会因底层 blob 被回收而抛
 *  NotReadableError，用 arrayBuffer + TextDecoder 兜底；顺手去掉 BOM（记事本存的文件常带） */
const readTextFile = async (file: File): Promise<string> => {
  let text: string
  try {
    text = await file.text()
  } catch {
    text = new TextDecoder('utf-8').decode(await file.arrayBuffer())
  }
  return text.replace(/^\uFEFF/, '')
}

const onImportFile = async (e: Event): Promise<void> => {
  const input = e.target as HTMLInputElement
  const file = input.files?.[0]
  if (!file) return
  busy.value = true
  msg.value = ''
  try {
    // [shuge] 先把文件读完，最后再清 input.value：先清在某些 WebView 下会把 File 的底层 blob 释放掉
    const text = await readTextFile(file)
    const { added, skipped } = await importFeedsJson(text)
    msg.value = skipped > 0 ? `导入 ${added} 个源，跳过 ${skipped} 个已存在的` : `导入 ${added} 个源`
  } catch (err) {
    msg.value = err instanceof Error ? err.message : '导入失败'
  } finally {
    input.value = ''
    busy.value = false
  }
}

/** 解析 legado / 书阁格式的订阅源 JSON（数组，兼容 {rssSources:[...]} 包裹） */
const importFeedsJson = async (text: string): Promise<{ added: number; skipped: number }> => {
  const data = JSON.parse(text.replace(/^\uFEFF/, '')) as unknown
  const arr: unknown[] = Array.isArray(data)
    ? data
    : Array.isArray((data as { rssSources?: unknown[] })?.rssSources)
      ? (data as { rssSources: unknown[] }).rssSources
      : []
  if (!arr.length) throw new Error('文件里没找到订阅源数组')

  // [shuge] 导入去重：同一个文件反复导入不该堆出一堆同名源。
  // 判重看两条：① sourceUrl 归一化后相同（JS 引导源就是 http@js:...，多次导出也一模一样）；
  // ② 名称 + homeUrl 相同（同一站换了导出参数、sourceUrl 微调时兜底）。
  // 已存在的源一律跳过、不覆盖——用户可能手动改过规则或分组，覆盖等于替用户做决定。
  const existing = await listFeeds()
  const seen = new Set<string>()
  for (const f of existing) {
    seen.add(urlKey(f.sourceUrl))
    if (f.name) seen.add(nameKey(f.name, f.homeUrl))
  }

  let added = 0
  let skipped = 0
  let invalid = 0
  for (const raw of arr) {
    const r = raw as Record<string, unknown>
    const sourceUrl = String(r.sourceUrl ?? r.url ?? '').trim()
    const list = String(
      r.ruleArticles ?? (r.rules as Record<string, unknown>)?.list ?? '',
    ).trim()
    // [shuge] 订阅源只当「网站入口」：点进去打开解析优化后的网站，不再依赖列表规则。
    // sourceUrl 是 http(s) 地址、或 JS 引导型（http@js:...，运行时再算出真实地址）就放行
    const isJsSourceUrl = /@js:/i.test(sourceUrl)
    const isWebUrl = /^https?:\/\//i.test(sourceUrl)
    if (!sourceUrl || (!isJsSourceUrl && !isWebUrl)) {
      invalid += 1
      continue
    }
    const rules = {
      list,
      title: String(r.ruleTitle ?? (r.rules as Record<string, unknown>)?.title ?? 'tag.a@text'),
      link: String(r.ruleLink ?? (r.rules as Record<string, unknown>)?.link ?? 'tag.a@href'),
      summary: optStr(r.ruleDescription ?? r.ruleSummary ?? (r.rules as Record<string, unknown>)?.summary),
      content: optStr(r.ruleContent ?? (r.rules as Record<string, unknown>)?.content),
      published: optStr(r.rulePubDate ?? r.rulePublished ?? (r.rules as Record<string, unknown>)?.published),
      cover: optStr(r.ruleImage ?? r.ruleCover ?? (r.rules as Record<string, unknown>)?.cover),
      nextPage: optStr(r.ruleNextPage ?? (r.rules as Record<string, unknown>)?.nextPage),
    }
    // [shuge] 名字缺失时推导可读名：JS 引导源从代码里抓网址推，普通源从 sourceUrl 推（都不再用长串原名）
    const name =
      String(r.sourceName ?? r.name ?? r.title ?? '').trim() ||
      (isJsSourceUrl ? deriveJsName(sourceUrl) : deriveName(sourceUrl))
    // [shuge] JS 型 sourceUrl 不是真网址，别拿它当 homeUrl 补相对链接（补出来是错的），
    // 交给拉取后的 finalUrl
    const homeUrl = isJsSourceUrl ? '' : optStr(r.homeUrl) || sourceUrl

    const kUrl = urlKey(sourceUrl)
    const kName = nameKey(name, homeUrl)
    // 已存在，或同一份文件里出现了两遍，都算重复
    if (seen.has(kUrl) || (name && seen.has(kName))) {
      skipped += 1
      continue
    }
    seen.add(kUrl)
    if (name) seen.add(kName)

    await addFeed({
      name,
      sourceUrl,
      homeUrl,
      iconUrl: optStr(r.sourceIcon ?? r.iconUrl ?? r.logoUrl),
      charset: optStr(r.charset),
      jsLib: optStr(r.jsLib),
      group: optStr(r.sourceGroup ?? r.group) || undefined,
      header: optStr(r.header),
      rules,
      health: 'unknown',
      lastCheckAt: 0,
      lastOkAt: 0,
      itemCount: 0,
      enabled: r.enabled !== false,
      origin: 'import',
      createdAt: Date.now(),
    })
    added += 1
  }
  // [shuge] 一个都没加进去时，把原因说准：全重复 / 全无规则，是两回事
  if (added === 0 && skipped > 0 && skipped === arr.length) {
    throw new Error(`这 ${skipped} 个源都已经在列表里（按地址和名称判重），没有新增。要重新导入先删掉旧的`)
  }
  if (added === 0 && invalid > 0) {
    throw new Error(`文件里 ${arr.length} 个源都没有可打开的地址（sourceUrl），无法导入`)
  }
  await refreshFeeds()
  return { added, skipped }
}

const optStr = (v: unknown): string | undefined => {
  const s = String(v ?? '').trim()
  return s || undefined
}

/** [shuge] 判重用的地址键：去掉所有空白再比。JS 型源的 sourceUrl 里换行缩进很多，
 *  同一份导出文件不同版本的空行数都可能不一样，不去空白就会漏判。 */
const urlKey = (u: string): string => `u:${String(u ?? '').replace(/\s+/g, '')}`

/** [shuge] 判重用的名称键：名称 + homeUrl。名称单独比会误伤同名不同站，加地址才安全 */
const nameKey = (name: string, homeUrl?: string): string =>
  `n:${String(name ?? '').trim()}|${String(homeUrl ?? '').replace(/\s+/g, '')}`

/**
 * [shuge] 源名缺失时的兜底：从 sourceUrl 主机名推导一个可读名字。
 * 部分源 JSON 不带 sourceName，直接拿 sourceUrl 当名字会显示成一长串英文。
 * 规则：取 hostname → 去掉 www. 前缀 → 取主体（去公共后缀）→ 首字母大写。
 * 例：https://rss.caiyun.com/rss → rss.caiyun.com → caiyun.com → caiyun → Caiyun
 * 推导不出（非法 URL / 纯 IP）就退回原 URL，绝不丢信息。
 */
const deriveName = (url: string): string => {
  try {
    const host = new URL(url).hostname.replace(/^www\./i, '')
    // 去公共后缀，取主体段（简化版，覆盖 com/net/org/cc/me/top/xyz/info 及常见国别二级）
    const m = host.match(/^(.+)\.(com\.cn|com\.hk|co\.uk|com|net|org|cc|me|top|xyz|info|vip|site|online|app|cn)$/i)
    const core = (m ? m[1] : host).split('.').pop() || host
    const name = core.replace(/[-_]/g, ' ').trim()
    return name ? name.charAt(0).toUpperCase() + name.slice(1) : url
  } catch {
    return url
  }
}

/**
 * [shuge] JS 引导源（sourceUrl = http@js:eval(...)）的 sourceUrl 不是合法 URL，
 * deriveName 解析不了会原样返回长串。这里从引导代码里抓第一个 https:// 网址兜底推导；
 * 抓不到再退回固定名「订阅源」。让这类源名字也不至于是一长串 eval(...)。
 */
const deriveJsName = (sourceUrl: string): string => {
  const m = sourceUrl.match(/https?:\/\/[^\s'"()`]+/i)
  if (m) {
    const derived = deriveName(m[0])
    if (derived !== m[0]) return derived
  }
  return '订阅源'
}

/** 贴网址 → AI 生成 */
const aiOpen = ref(false)
const aiUrl = ref('')
const aiBusy = ref(false)
const aiMsg = ref('')

const runAi = async (): Promise<void> => {
  const url = aiUrl.value.trim()
  if (!url) return
  if (!aiConfigured()) {
    aiMsg.value = '先到「我的—AI 设置」里配置端点、key 和模型'
    return
  }
  aiBusy.value = true
  aiMsg.value = '抓取页面…'
  try {
    const r = await generateFromUrl(url, feedRelay.value)
    if (!r.ok || !r.rules) {
      aiMsg.value = r.message
      return
    }
    aiMsg.value = '校验通过，入库…'
    await addFeed({
      name: r.title || url,
      sourceUrl: url,
      homeUrl: url,
      rules: r.rules,
      health: 'healthy',
      healthMessage: `AI 生成 · 命中 ${r.hit ?? 0} 条`,
      lastCheckAt: Date.now(),
      lastOkAt: Date.now(),
      itemCount: r.hit ?? 0,
      enabled: true,
      origin: 'ai',
      createdAt: Date.now(),
    })
    await refreshFeeds()
    aiOpen.value = false
    aiUrl.value = ''
    aiMsg.value = ''
  } catch (e) {
    aiMsg.value = e instanceof Error ? e.message : '生成失败'
  } finally {
    aiBusy.value = false
  }
}

/* ---- 链接在线导入：贴一个源仓库/源列表网址，抓下来解析入库（像阅读那样） ---- */
const urlOpen = ref(false)
const urlInput = ref('')
const urlBusy = ref(false)
const urlMsg = ref('')

/** 抓远程 JSON 并复用文件导入的解析逻辑。源仓库链接（.json / 含 rssSources）都走这里 */
const runUrlImport = async (raw?: string): Promise<void> => {
  const url = (raw ?? urlInput.value).trim()
  if (!url) return
  if (!/^https?:\/\//i.test(url)) {
    urlMsg.value = '请填 http(s) 链接'
    return
  }
  urlBusy.value = true
  urlMsg.value = '抓取链接…'
  try {
    const res = await fetchUrl(url, { relay: feedRelay.value, timeout: 20000 })
    if (!res.ok || !res.text) {
      urlMsg.value = res.error || `抓取失败（HTTP ${res.status}）`
      return
    }
    urlMsg.value = '解析中…'
    const { added, skipped } = await importFeedsJson(res.text)
    urlMsg.value = skipped > 0 ? `导入 ${added} 个源，跳过 ${skipped} 个已存在的` : `导入 ${added} 个源`
    if (added > 0) {
      urlOpen.value = false
      urlInput.value = ''
    }
  } catch (e) {
    urlMsg.value = e instanceof Error ? e.message : '导入失败'
  } finally {
    urlBusy.value = false
  }
}

/* ---- 删除 ---- */
const delTarget = ref<Feed | null>(null)
const confirmDelete = async (): Promise<void> => {
  if (!delTarget.value?.id) return
  await deleteFeed(delTarget.value.id)
  delTarget.value = null
  await refreshFeeds()
}

/* ---- 源网站视图：拉取并优化源站点网页，页内自行浏览 ---- */
const siteOpen = ref(false)
const siteFeed = ref<Feed | null>(null)
const sitePages = ref<OptimizedPage[]>([])
const siteBusy = ref(false)
const siteError = ref('')
const siteFailedUrl = ref('')
const siteHeaders = ref<Record<string, string> | undefined>(undefined)
const siteOrigin = ref('')
const siteContentEl = ref<HTMLElement | null>(null)
/** 请求序号：关闭 / 发起新请求后丢弃过期响应 */
let siteSeq = 0

const sitePage = computed<OptimizedPage | null>(
  () => sitePages.value[sitePages.value.length - 1] ?? null,
)
const siteTitle = computed(() => siteFeed.value?.name || sitePage.value?.title || '订阅源')

const fetchIntoSite = async (url: string, mode: 'new' | 'push' | 'replace'): Promise<void> => {
  const seq = ++siteSeq
  siteBusy.value = true
  siteError.value = ''
  siteFailedUrl.value = url
  try {
    // 源的登录头/Cookie 只带给源站本身，站内链到第三方时不外泄
    let sameOrigin = false
    try { sameOrigin = !!siteOrigin.value && new URL(url).origin === siteOrigin.value } catch { /* 非法地址 */ }
    const r = await fetchOptimizedPage(url, {
      relay: feedRelay.value,
      headers: sameOrigin ? siteHeaders.value : undefined,
    })
    if (seq !== siteSeq || !siteOpen.value) return
    if (!r.ok || !r.page) {
      siteError.value = r.error || '打开失败'
      return
    }
    if (mode === 'new') sitePages.value = [r.page]
    else if (mode === 'replace') sitePages.value.splice(sitePages.value.length - 1, 1, r.page)
    else sitePages.value.push(r.page)
  } finally {
    if (seq === siteSeq) siteBusy.value = false
  }
}

const openSite = async (f: Feed): Promise<void> => {
  siteOpen.value = true
  siteFeed.value = f
  sitePages.value = []
  siteError.value = ''
  siteFailedUrl.value = ''
  siteHeaders.value = undefined
  siteOrigin.value = ''
  siteBusy.value = true
  const seq = ++siteSeq
  let targetUrl = ''
  try {
    const target = await resolveFeedUrl(f)
    targetUrl = target.url
    if (seq !== siteSeq || !siteOpen.value) return
    siteHeaders.value = target.headers
    try { siteOrigin.value = new URL(targetUrl).origin } catch { siteOrigin.value = '' }
  } catch (e) {
    if (seq === siteSeq) {
      siteError.value = e instanceof Error ? e.message : '打开失败'
      siteBusy.value = false
    }
    return
  }
  if (seq !== siteSeq || !siteOpen.value) return
  await fetchIntoSite(targetUrl, 'new')
}

const openSiteById = async (id: number): Promise<void> => {
  const f = await getFeed(id)
  if (f) await openSite(f)
}

const reloadSite = async (): Promise<void> => {
  if (siteBusy.value) return
  if (siteError.value && !siteFailedUrl.value && siteFeed.value) {
    await openSite(siteFeed.value)
    return
  }
  if (siteError.value && siteFailedUrl.value) {
    await fetchIntoSite(siteFailedUrl.value, sitePages.value.length ? 'push' : 'new')
    return
  }
  if (sitePage.value) await fetchIntoSite(sitePage.value.url, 'replace')
}

const closeSite = (): void => {
  siteSeq += 1
  siteOpen.value = false
  siteFeed.value = null
  sitePages.value = []
  siteBusy.value = false
  siteError.value = ''
  siteFailedUrl.value = ''
  siteHeaders.value = undefined
  siteOrigin.value = ''
  if (route.value.name === 'feed') navigate('/feeds')
}

const siteBack = (): void => {
  // 加载中按返回：取消在途请求；已有页面就留在当前页，首屏未出则直接关
  if (siteBusy.value) {
    siteSeq += 1
    siteBusy.value = false
    if (sitePage.value) return
  }
  if (siteError.value && sitePages.value.length > 0) {
    siteError.value = ''
    return
  }
  if (sitePages.value.length > 1) {
    sitePages.value.pop()
    siteError.value = ''
    return
  }
  closeSite()
}

const onSiteClick = (e: MouseEvent): void => {
  const a = (e.target as HTMLElement | null)?.closest?.('a[href]') as HTMLAnchorElement | null
  if (!a || !siteContentEl.value?.contains(a)) return
  const href = a.getAttribute('href') ?? ''
  if (!href) return
  e.preventDefault()
  if (href.startsWith('#')) {
    const id = href.slice(1)
    if (!id) {
      siteContentEl.value.scrollTo({ top: 0, behavior: 'smooth' })
      return
    }
    const safeId = id.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
    const target = siteContentEl.value.querySelector(`[id="${safeId}"]`)
    target?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    return
  }
  // 源仓库里的「订阅源 JSON」链接：不显示原始 JSON，直接拉起在线导入
  if (isSourceJsonUrl(href)) {
    urlInput.value = href
    urlMsg.value = ''
    urlOpen.value = true
    return
  }
  if (/^https?:\/\//i.test(href)) {
    if (siteBusy.value) return
    void fetchIntoSite(href, 'push')
    return
  }
  openExternal(href)
}

function onSystemBack(e: Event): void {
  if (urlOpen.value && !urlBusy.value) { urlOpen.value = false; e.preventDefault(); return }
  if (siteOpen.value) { e.preventDefault(); siteBack() }
}

/* ---- 右滑返回（管理 → 网格，网站 → 上一页/关闭） ---- */
const viewEl = ref<HTMLElement | null>(null)
useSwipe(viewEl, (dir) => {
  if (dir !== -1) return
  back()
}, { distance: 64, dominance: 1.2, ignore: 'input, textarea, select, [data-noswipe]' })

const back = (): void => {
  if (siteOpen.value) { siteBack(); return }
  if (route.value.name === 'feed' || route.value.name === 'feedManage') navigate('/feeds')
  else navigate('/mine')
}
</script>

<template>
  <div ref="viewEl" class="feeds">
    <!-- ① 图标网格：只列源图标 + 名称，点进去打开解析优化后的源网站 -->
    <template v-if="route.name === 'feeds' || route.name === 'feed'">
      <header class="topbar">
        <h1 class="topbar__title">订阅源</h1>
        <div class="topbar__tools">
          <button class="tools__btn" type="button" aria-label="管理" @click="navigate('/feeds/manage')">
            <Settings2 :size="18" :stroke-width="1.7" />
          </button>
        </div>
      </header>

      <div class="scroll-y feeds__scroll">
        <div v-if="loadingFeeds" class="feeds__empty">加载中…</div>
        <div v-else-if="!feeds.length" class="feeds__empty">
          <p>还没有订阅源</p>
          <button class="btn btn--primary" type="button" @click="navigate('/feeds/manage')">
            <Settings2 :size="16" :stroke-width="2" /> 去订阅源管理添加
          </button>
        </div>

        <div v-for="[g, list] in grouped" :key="g" class="fgroup">
          <p class="fgroup__name">{{ g }}</p>
          <div ref="gridEl" class="fgrid">
            <button
              v-for="f in list"
              :key="f.id"
              class="fcell"
              type="button"
              @click="openSite(f)"
            >
              <span class="fcell__icon" :style="{ background: `linear-gradient(135deg, hsl(${hueOf(f.name)}, 62%, 52%), hsl(${(hueOf(f.name) + 40) % 360}, 68%, 42%))` }">
                <span class="fcell__initial">{{ initialOf(f.name) }}</span>
                <img v-if="f.iconUrl" :src="f.iconUrl" alt="" @error="($event.target as HTMLImageElement).style.display = 'none'" />
              </span>
              <span class="fcell__name">
                <span class="fcell__name-inner">{{ f.name }}</span>
              </span>
            </button>
          </div>
        </div>

        <p v-if="msg" class="feeds__msg">{{ msg }}</p>
      </div>
    </template>

    <!-- ② 管理页 -->
    <template v-else-if="route.name === 'feedManage'">
      <header class="topbar">
        <button class="icon-btn" type="button" aria-label="返回" @click="navigate('/feeds')">
          <ArrowLeft :size="20" :stroke-width="1.7" />
        </button>
        <h1 class="topbar__title">订阅源管理</h1>
      </header>

      <div class="scroll-y feeds__scroll">
        <section class="macts">
          <button class="btn" type="button" @click="importInput?.click()">
            <Import :size="16" :stroke-width="1.8" /> 导入文件
          </button>
          <button class="btn" type="button" @click="urlInput = ''; urlMsg = ''; urlOpen = true">
            <Globe :size="16" :stroke-width="1.8" /> 在线导入
          </button>
          <button class="btn" type="button" @click="aiOpen = true">
            <Sparkles :size="16" :stroke-width="1.8" /> AI 生成
          </button>
        </section>

        <p v-if="msg" class="feeds__msg">{{ msg }}</p>

        <ul class="mlist">
          <li v-for="f in feeds" :key="f.id" class="mrow">
            <span class="mrow__icon">
              <span class="mrow__initial">{{ initialOf(f.name) }}</span>
              <img v-if="f.iconUrl" :src="f.iconUrl" alt="" @error="($event.target as HTMLImageElement).style.display = 'none'" />
            </span>
            <div class="mrow__main">
              <p class="mrow__name">{{ f.name }}</p>
            </div>
            <button class="mrow__act mrow__act--del" type="button" @click="delTarget = f">
              <Trash2 :size="16" :stroke-width="1.7" />
            </button>
          </li>
        </ul>
      </div>
    </template>

    <input ref="importInput" class="hidden" type="file" accept=".json,.txt,application/json,text/plain" @change="onImportFile" />

    <!-- AI 生成面板 -->
    <Transition name="fade">
      <div v-if="aiOpen" class="mask" @click="aiBusy || (aiOpen = false)">
        <div class="sheet" @click.stop>
          <p class="sheet__title">贴网址 AI 生成</p>
          <p class="sheet__note">
            输入源站点的网页地址，AI 分析并生成入口。{{ aiConfigured() ? '' : '（未配置 AI，先到「我的—AI 设置」填端点/key/模型）' }}
          </p>
          <input v-model="aiUrl" class="sheet__input" type="url" placeholder="https://example.com/news" />
          <p v-if="aiMsg" class="sheet__msg">{{ aiMsg }}</p>
          <button class="btn btn--primary" type="button" :disabled="aiBusy || !aiUrl.trim()" @click="runAi">
            {{ aiBusy ? '生成中…' : '生成' }}
          </button>
          <button class="sheet__opt sheet__opt--ghost" type="button" @click="aiOpen = false">取消</button>
        </div>
      </div>
    </Transition>

    <!-- 链接在线导入面板：贴源仓库/源列表网址，抓下来解析入库 -->
    <Transition name="fade">
      <div v-if="urlOpen" class="mask" @click="urlBusy || (urlOpen = false)">
        <div class="sheet" @click.stop>
          <p class="sheet__title">链接在线导入</p>
          <p class="sheet__note">
            粘贴订阅源仓库或源列表链接（.json），自动抓取并导入。
            在源仓库里点订阅源链接也能直接拉起这里。
          </p>
          <input
            v-model="urlInput"
            class="sheet__input"
            type="url"
            placeholder="https://.../sources.json"
            spellcheck="false"
            @keydown.enter="runUrlImport()"
          />
          <p v-if="urlMsg" class="sheet__msg">{{ urlMsg }}</p>
          <button
            class="btn btn--primary"
            type="button"
            :disabled="urlBusy || !urlInput.trim()"
            @click="runUrlImport()"
          >
            {{ urlBusy ? '导入中…' : '导入' }}
          </button>
          <button class="sheet__opt sheet__opt--ghost" type="button" @click="urlOpen = false">取消</button>
        </div>
      </div>
    </Transition>

    <!-- 删除确认 -->
    <ConfirmDialog
      v-if="delTarget"
      title="删除订阅源"
      :message="`确定删除「${delTarget.name}」？其文章一并删除。`"
      confirm-text="删除"
      danger
      @close="delTarget = null"
      @confirm="confirmDelete"
    />

    <!-- 源网站浮层：解析 + 优化后的网页，页内自行浏览 -->
    <Transition name="page">
      <div v-if="siteOpen" class="site">
        <header class="topbar">
          <button class="icon-btn" type="button" aria-label="返回" @click="siteBack">
            <ArrowLeft :size="20" :stroke-width="1.7" />
          </button>
          <h1 class="topbar__title">{{ siteTitle }}</h1>
          <div class="topbar__tools">
            <button
              class="icon-btn"
              type="button"
              aria-label="刷新"
              :disabled="siteBusy"
              @click="reloadSite"
            >
              <RefreshCw :size="18" :stroke-width="1.7" />
            </button>
            <button
              class="icon-btn"
              type="button"
              aria-label="在浏览器中打开"
              @click="sitePage && openExternal(sitePage.url)"
            >
              <ExternalLink :size="18" :stroke-width="1.7" />
            </button>
          </div>
        </header>
        <div ref="siteContentEl" class="scroll-y site__body">
          <div v-if="siteError" class="site__error">
            <p>{{ siteError }}</p>
            <button class="btn" type="button" :disabled="siteBusy" @click="reloadSite">
              <RefreshCw :size="16" :stroke-width="1.8" /> 重试
            </button>
          </div>
          <div v-else-if="siteBusy && !sitePage" class="site__loading">正在打开网页…</div>
          <div v-else-if="sitePage" class="site__content" v-html="sitePage.html" @click="onSiteClick" />
        </div>
      </div>
    </Transition>
  </div>
</template>

<style scoped>
.feeds {
  display: flex;
  flex-direction: column;
  height: 100%;
}
.feeds__scroll {
  flex: 1;
  /* 底部留白：给浮在上面的底栏（约 54px + 安全区）留位，最后一个图标不压在按钮后面 */
  padding: 4px 16px calc(78px + var(--safe-bottom));
}
.feeds__empty {
  padding: 60px 20px;
  text-align: center;
  color: var(--text-3);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 14px;
}
.feeds__msg {
  margin: 12px 2px 0;
  font-size: 12px;
  color: var(--text-2);
}

/* 网格 */
.fgroup {
  margin-bottom: 18px;
}
.fgroup__name {
  margin: 0 0 10px;
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.04em;
  color: var(--text-2);
}
.fgrid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(72px, 1fr));
  gap: 16px 6px;
}
.fcell {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  padding: 0;
  color: var(--text);
  min-width: 0;
}
.fcell__icon {
  position: relative;
  width: 54px;
  height: 54px;
  border-radius: 16px;
  background: var(--surface-2);
  border: 1px solid var(--line);
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
}
.fcell__icon img {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
  background: var(--surface-2);
}
.fcell__initial {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  font-family: var(--font-serif);
  font-size: 22px;
  font-weight: 700;
  color: #fff;
  text-shadow: 0 1px 3px rgba(0,0,0,0.18);
}
.fcell__name {
  max-width: 100%;
  font-size: 11px;
  color: var(--text-2);
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  line-height: 1.3;
}
.fcell__name-inner {
  display: inline-block;
}
/* 溢出时滚动（marquee 来回） */
.fcell__name.is-scrolling {
  text-overflow: clip;
}
.fcell__name.is-scrolling .fcell__name-inner {
  animation: nameScroll 6s ease-in-out infinite;
}
@keyframes nameScroll {
  0%, 15% { transform: translateX(0); }
  50%, 65% { transform: translateX(calc(-100% + 72px)); }
  100% { transform: translateX(0); }
}

/* 管理页 */
.macts {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 14px;
}
.mlist {
  list-style: none;
  margin: 0;
  padding: 0;
  border-top: 1px solid var(--line);
}
.mrow {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 2px;
  border-bottom: 1px solid var(--line);
}
.mrow__icon {
  position: relative;
  flex: none;
  width: 36px;
  height: 36px;
  border-radius: 9px;
  background: var(--surface-2);
  border: 1px solid var(--line);
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
}
.mrow__icon img {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
  background: var(--surface-2);
}
.mrow__initial {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  font-family: var(--font-serif);
  font-size: 16px;
  color: var(--accent);
}
.mrow__main {
  flex: 1;
  min-width: 0;
}
.mrow__name {
  margin: 0;
  font-size: 13.5px;
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.mrow__act {
  flex: none;
  min-height: 30px;
  padding: 0 10px;
  border-radius: 999px;
  font-size: 12px;
  color: var(--accent);
  background: var(--accent-soft);
}
.mrow__act--del {
  color: var(--text-3);
  background: transparent;
  box-shadow: inset 0 0 0 1px var(--line);
  padding: 0 8px;
}

/* 浮层 */
.mask {
  position: fixed;
  inset: 0;
  z-index: 85;
  background: rgba(0, 0, 0, 0.32);
  display: flex;
  align-items: flex-end;
  justify-content: center;
}
.sheet {
  width: 100%;
  max-width: 520px;
  padding: 16px 18px calc(20px + var(--safe-bottom));
  border-radius: 22px 22px 0 0;
  background: var(--surface);
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.sheet__title {
  margin: 0 0 8px;
  font-size: 16px;
  font-weight: 600;
  color: var(--text);
}
.sheet__note {
  margin: 0 0 8px;
  font-size: 12px;
  line-height: 1.6;
  color: var(--text-2);
}
.sheet__opt {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 46px;
  padding: 0 12px;
  border-radius: 12px;
  font-size: 14px;
  color: var(--text);
  background: var(--surface-2);
  text-align: left;
}
.sheet__opt--ghost {
  background: transparent;
  color: var(--text-2);
  justify-content: center;
}
.sheet__input {
  min-height: 44px;
  padding: 0 14px;
  border-radius: 12px;
  border: 1px solid var(--line);
  background: var(--surface-2);
  color: var(--text);
  font-size: 14px;
}
.sheet__msg {
  margin: 4px 0;
  font-size: 12px;
  color: var(--text-2);
}
.hidden {
  display: none;
}
.btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 40px;
  padding: 0 16px;
  border-radius: 999px;
  font-size: 13px;
  color: var(--accent);
  background: var(--accent-soft);
}
.btn--primary {
  color: var(--on-accent);
  background: var(--accent);
}
.btn:disabled {
  opacity: 0.5;
}
.icon-btn {
  flex: none;
  width: 34px;
  height: 34px;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 50%;
  color: var(--text);
}
.tools__btn {
  min-height: 32px;
  min-width: 32px;
  padding: 0 8px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 999px;
  color: var(--text-2);
}

/* 源网站浮层：解析 + 优化后的网页 */
.site {
  position: fixed;
  inset: 0;
  z-index: 70;
  display: flex;
  flex-direction: column;
  background: var(--bg);
}
.site__body {
  flex: 1;
  padding: 12px 18px calc(34px + var(--safe-bottom));
}
.site .topbar__tools {
  display: flex;
  align-items: center;
  gap: 2px;
  flex: none;
}
.site__loading,
.site__error {
  padding: 56px 12px;
  text-align: center;
  font-size: 13px;
  color: var(--text-2);
}
.site__error {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 14px;
}
.site__error p {
  margin: 0;
  line-height: 1.6;
}
.site__content {
  max-width: 760px;
  margin: 0 auto;
  font-size: 15.5px;
  line-height: 1.8;
  color: var(--text);
  word-break: break-word;
  overflow-wrap: anywhere;
}
.site__content :deep(h1),
.site__content :deep(h2),
.site__content :deep(h3),
.site__content :deep(h4) {
  margin: 1.1em 0 0.5em;
  font-weight: 600;
  line-height: 1.4;
  color: var(--text);
}
.site__content :deep(h1) { font-size: 21px; }
.site__content :deep(h2) { font-size: 18px; }
.site__content :deep(h3) { font-size: 16px; }
.site__content :deep(h4) { font-size: 15px; }
.site__content :deep(p) {
  margin: 0.6em 0;
}
.site__content :deep(a) {
  color: var(--accent);
  text-decoration: underline;
  text-underline-offset: 2px;
  text-decoration-thickness: 1px;
}
.site__content :deep(img),
.site__content :deep(video) {
  max-width: 100%;
  height: auto;
  border-radius: 8px;
}
.site__content :deep(video) {
  background: #000;
  margin: 10px 0;
}
.site__content :deep(ul),
.site__content :deep(ol) {
  padding-left: 1.4em;
}
.site__content :deep(li) {
  margin: 0.25em 0;
}
.site__content :deep(table) {
  width: 100%;
  border-collapse: collapse;
  font-size: 13.5px;
  margin: 12px 0;
}
.site__content :deep(th),
.site__content :deep(td) {
  padding: 8px 10px;
  border: 1px solid var(--line);
  text-align: left;
  vertical-align: top;
  word-break: break-all;
}
.site__content :deep(th) {
  background: var(--surface-2);
  font-weight: 600;
  white-space: nowrap;
}
.site__content :deep(hr) {
  border: 0;
  border-top: 1px solid var(--line);
  margin: 18px 0;
}
.site__content :deep(blockquote) {
  margin: 12px 0;
  padding: 4px 0 4px 12px;
  border-left: 3px solid var(--line);
  color: var(--text-2);
}
.site__content :deep(pre) {
  overflow-x: auto;
  padding: 12px;
  border-radius: 8px;
  background: var(--surface-2);
  font-size: 13px;
  line-height: 1.6;
}
.site__content :deep(code) {
  font-size: 0.92em;
}

/* 源仓库（Layui 合集页）的列表块：站点样式剥掉后统一成卡片 */
.site__content :deep(.ylist) {
  padding: 12px 14px;
  margin: 10px 0;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--surface);
}
.site__content :deep(.ylist h2) {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
  margin: 0 0 6px;
  font-size: 16px;
}
.site__content :deep(.ylist h2 a) {
  text-decoration: none;
}
.site__content :deep(.m-right) {
  flex: none;
  margin: 0;
  font-size: 12px;
  font-weight: 400;
  color: var(--text-3);
}
.site__content :deep([class*='badge']) {
  display: inline-block;
  margin: 2px 6px 0 0;
  padding: 1px 8px;
  border-radius: 999px;
  font-size: 11.5px;
  line-height: 1.7;
  color: var(--text-2);
  background: var(--surface-2);
}

/* 地址发布页（源仓库镜像全挂时的兜底页） */
.site__content :deep(.address-list) {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin: 12px 0;
}
.site__content :deep(.address-item) {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 14px;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--surface);
  color: var(--text);
  text-decoration: none;
}
.site__content :deep(.address-info) {
  min-width: 0;
}
.site__content :deep(.address-name) {
  font-weight: 600;
}
.site__content :deep(.address-url) {
  margin-top: 2px;
  font-size: 13px;
  color: var(--accent);
  word-break: break-all;
}
.site__content :deep(.address-desc) {
  margin-top: 2px;
  font-size: 12px;
  color: var(--text-3);
}
.site__content :deep(.go-btn) {
  display: none;
}

.fade-enter-active,
.fade-leave-active {
  transition: opacity 0.2s var(--ease);
}
.fade-enter-from,
.fade-leave-to {
  opacity: 0;
}
.page-enter-active,
.page-leave-active {
  transition: transform 0.28s var(--ease), opacity 0.22s var(--ease);
}
.page-enter-from,
.page-leave-to {
  transform: translateY(24px);
  opacity: 0;
}
</style>
