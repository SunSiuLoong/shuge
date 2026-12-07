<script setup lang="ts">
import { computed, onMounted, ref, watch, nextTick } from 'vue'
import {
  ArrowLeft, Check, Copy, ExternalLink, Globe, Import, Plus, RefreshCw,
  Search, Settings2, Sparkles, Trash2, ShieldAlert,
} from 'lucide-vue-next'
import { navigate, route, takeImportUrl } from '../router'
import { openExternal } from '../links/open'
import {
  feedRelay, listFeeds, listItems, getFeed, addFeed, deleteFeed,
  fetchFeed, fetchAllFeeds, markAllRead, markItemRead,
} from './store'
import { checkHealth, checkAllFeeds, isStaleCheck } from './health'
import { generateFromUrl, aiConfigured } from './ai'
import { fetchUrl } from './fetch'
import { initialOf, withNativePlayer } from './parse'
import type { Feed, FeedItem, FeedHealth } from './types'
import { useSwipe } from '../ui/swipe'
import ConfirmDialog from '../ui/ConfirmDialog.vue'

/**
 * 订阅源三视图合一（用路由区分，返回键/右滑一级级退）：
 *   feeds      → 图标网格
 *   feed/:id   → 某个源的文章流（优化阅读）
 *   feedManage → 管理页（导入 / AI 生成 / 全部检查 / 源清单）
 */

const feeds = ref<Feed[]>([])
const items = ref<FeedItem[]>([])
const current = ref<Feed | null>(null)
const loadingFeeds = ref(true)
const busy = ref(false)
const msg = ref('')
/** 全部检查进度：done/total，null = 未在检查 */
const checkProgress = ref<{ done: number; total: number; ok: number; fail: number } | null>(null)

/* ---- 健康状态呈现 ---- */
const HEALTH_DOT: Record<FeedHealth, string> = {
  healthy: 'var(--ok, #3a9e5c)',
  degraded: '#d99a1e',
  stale: '#e07b39',
  unreachable: 'var(--text-3)',
  blocked: 'var(--text-3)',
  gone: '#c0483c',
  error: '#c0483c',
  unknown: 'transparent',
}

const healthLabel = (f: Feed): string => {
  if (!f.lastCheckAt) return '未验证'
  const d = new Date(f.lastCheckAt)
  const p = (n: number): string => String(n).padStart(2, '0')
  const t = `${p(d.getMonth() + 1)}-${p(d.getDate())}`
  if (isStaleCheck(f.lastCheckAt)) return `${t} 未验证`
  return f.healthMessage || f.health
}

/* ---- 加载 ---- */
const refreshFeeds = async (): Promise<void> => {
  feeds.value = await listFeeds()
  loadingFeeds.value = false
  checkOverflow()
}

const loadCurrent = async (id: number): Promise<void> => {
  current.value = (await getFeed(id)) ?? null
  items.value = current.value ? await listItems(id) : []
}

onMounted(async () => {
  await refreshFeeds()
  if (route.value.name === 'feed') await loadCurrent(route.value.id)
  // 源仓库点订阅源链接 / 深链接进来：自动拉起「链接在线导入」并预填
  const pending = takeImportUrl()
  if (pending) {
    urlInput.value = pending
    urlOpen.value = true
  }
})

watch(route, async (r) => {
  if (r.name === 'feeds') {
    await refreshFeeds()
    // 已停在订阅源页时深链接进来（App 未重建、onMounted 不再触发）也要拉起导入面板
    const pending = takeImportUrl()
    if (pending) {
      urlInput.value = pending
      urlOpen.value = true
    }
  } else if (r.name === 'feed') await loadCurrent(r.id)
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

const openFeed = (f: Feed): void => navigate(`/feeds/${f.id}`)

/* ---- 图标配色：从名称哈希生成渐变色相 ---- */
const hueOf = (name: string): number => {
  let h = 0
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) % 360
  return h
}

/* ---- 名称滚动检测：溢出时加 marquee 动画 ---- */
const gridEl = ref<HTMLElement | null>(null)
const checkOverflow = (): void => {
  nextTick(() => {
    const root = gridEl.value
    if (!root) return
    for (const el of root.querySelectorAll<HTMLElement>('.fcell__name')) {
      const inner = el.querySelector('.fcell__name-inner')
      if (inner && inner.scrollWidth > el.clientWidth) {
        el.classList.add('is-scrolling')
      }
    }
  })
}

/* ---- 添加 / 导入 ---- */
const addOpen = ref(false)
const importInput = ref<HTMLInputElement | null>(null)

const onImportFile = async (e: Event): Promise<void> => {
  const input = e.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  busy.value = true
  msg.value = ''
  try {
    const text = await file.text()
    const added = await importFeedsJson(text)
    msg.value = `导入 ${added} 个源`
    addOpen.value = false
  } catch (err) {
    msg.value = err instanceof Error ? err.message : '导入失败'
  } finally {
    busy.value = false
  }
}

/** 解析 legado / 书阁格式的订阅源 JSON（数组，兼容 {rssSources:[...]} 包裹） */
const importFeedsJson = async (text: string): Promise<number> => {
  const data = JSON.parse(text) as unknown
  const arr: unknown[] = Array.isArray(data)
    ? data
    : Array.isArray((data as { rssSources?: unknown[] })?.rssSources)
      ? (data as { rssSources: unknown[] }).rssSources
      : []
  if (!arr.length) throw new Error('文件里没找到订阅源数组')
  let added = 0
  for (const raw of arr) {
    const r = raw as Record<string, unknown>
    const sourceUrl = String(r.sourceUrl ?? r.url ?? '').trim()
    const list = String(
      r.ruleArticles ?? (r.rules as Record<string, unknown>)?.list ?? '',
    ).trim()
    // [shuge] JS 型 sourceUrl（http@js: / @js:）即使无 list 也放行——这类"地址发布页"源
    // 靠引导 JS 自动选活域名，rules 留空走源仓库/RSS 解析。没有 JS 型 URL 又没 list 的才跳过
    const isJsSourceUrl = /@js:/i.test(sourceUrl)
    if (!sourceUrl || (!list && !isJsSourceUrl)) continue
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
    await addFeed({
      name: String(r.sourceName ?? r.name ?? r.title ?? sourceUrl).trim(),
      sourceUrl,
      homeUrl: optStr(r.homeUrl) || sourceUrl,
      iconUrl: optStr(r.sourceIcon ?? r.iconUrl ?? r.logoUrl),
      charset: optStr(r.charset),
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
  await refreshFeeds()
  return added
}

const optStr = (v: unknown): string | undefined => {
  const s = String(v ?? '').trim()
  return s || undefined
}

/** 贴网址 → AI 生成 */
const aiOpen = ref(false)
const aiUrl = ref('')
const aiBusy = ref(false)
const aiMsg = ref('')
/** AI 生成时是否标记为源仓库（文章流里列出订阅源链接，点击触发导入） */
const aiAsRepo = ref(false)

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
      kind: aiAsRepo.value ? 'repo' : 'normal',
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
    aiAsRepo.value = false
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
    const added = await importFeedsJson(res.text)
    urlMsg.value = `导入 ${added} 个源`
    if (added > 0) {
      urlOpen.value = false
      urlInput.value = ''
      addOpen.value = false
    }
  } catch (e) {
    urlMsg.value = e instanceof Error ? e.message : '导入失败'
  } finally {
    urlBusy.value = false
  }
}

/* ---- 拉取 / 检查 ---- */
const pullAll = async (): Promise<void> => {
  if (busy.value) return
  busy.value = true
  msg.value = ''
  let added = 0
  const enabled = feeds.value.filter((f) => f.enabled)
  await fetchAllFeeds(enabled, (done, total, feed) => {
    msg.value = `拉取中 ${done}/${total} · ${feed.name}`
  }).then((rs) => {
    added = rs.reduce((s, r) => s + r.added, 0)
  })
  msg.value = `拉取完成，新增 ${added} 篇`
  busy.value = false
}

const checkAll = async (): Promise<void> => {
  if (busy.value) return
  busy.value = true
  msg.value = ''
  const total = feeds.value.length
  let done = 0
  let ok = 0
  let fail = 0
  checkProgress.value = { done: 0, total, ok: 0, fail: 0 }
  await checkAllFeeds(feeds.value, feedRelay.value, (_id, result) => {
    done++
    if (result.status === 'healthy') ok++
    else if (result.status !== 'unknown') fail++
    checkProgress.value = { done, total, ok, fail }
    void refreshFeeds()
  })
  checkProgress.value = null
  msg.value = `检查完成：${ok} 正常 / ${fail} 异常 / ${total} 共`
  busy.value = false
}

const pullOne = async (f: Feed): Promise<void> => {
  const r = await fetchFeed(f, feedRelay.value)
  msg.value = r.ok ? `${f.name}：新增 ${r.added} 篇` : `${f.name}：${r.error ?? '拉取失败'}`
  await refreshFeeds()
}

const checkOne = async (f: Feed): Promise<void> => {
  await checkHealth(f, feedRelay.value)
  await refreshFeeds()
}

/* ---- 删除 ---- */
const delTarget = ref<Feed | null>(null)
const confirmDelete = async (): Promise<void> => {
  if (!delTarget.value?.id) return
  await deleteFeed(delTarget.value.id)
  delTarget.value = null
  await refreshFeeds()
}

/* ---- 文章阅读 ---- */
const reading = ref<FeedItem | null>(null)
/** 正文 HTML：补上网页自带播放器（视频 controls + 懒加载地址提升） */
const readingHtml = computed(() =>
  reading.value?.content ? withNativePlayer(reading.value.content) : '',
)
/** 复制原文链接（老 WebView 没 clipboard API 时退到 execCommand） */
const linkCopied = ref(false)
const copyLink = async (): Promise<void> => {
  const url = reading.value?.link
  if (!url) return
  try {
    await navigator.clipboard.writeText(url)
  } catch {
    const ta = document.createElement('textarea')
    ta.value = url
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    try {
      document.execCommand('copy')
    } catch {
      /* 复制不了就算了 */
    }
    document.body.removeChild(ta)
  }
  linkCopied.value = true
  window.setTimeout(() => (linkCopied.value = false), 1600)
}
const openItem = async (it: FeedItem): Promise<void> => {
  // 源仓库：点击订阅源链接 → 拉起在线导入（不打开文章）
  if (current.value?.kind === 'repo') {
    if (it.link && /^https?:\/\//i.test(it.link)) {
      urlInput.value = it.link
      urlOpen.value = true
      urlMsg.value = ''
    } else {
      msg.value = '这条没抓到订阅源链接'
    }
    return
  }
  reading.value = it
  if (it.id && !it.read) {
    await markItemRead(it.id)
    it.read = true
  }
}

const markRead = async (): Promise<void> => {
  if (!current.value?.id) return
  await markAllRead(current.value.id)
  items.value = await listItems(current.value.id)
}

/* ---- 右滑返回（详情/管理 → 网格，文章 → 流） ---- */
const viewEl = ref<HTMLElement | null>(null)
useSwipe(viewEl, (dir) => {
  if (dir !== -1) return
  back()
}, { distance: 64, dominance: 1.2, ignore: 'input, textarea, select, [data-noswipe]' })

const back = (): void => {
  if (reading.value) { reading.value = null; return }
  if (route.value.name === 'feed' || route.value.name === 'feedManage') navigate('/feeds')
  else navigate('/mine')
}
</script>

<template>
  <div ref="viewEl" class="feeds">
    <!-- ① 图标网格 -->
    <template v-if="route.name === 'feeds'">
      <header class="topbar">
        <h1 class="topbar__title">订阅源</h1>
        <div class="topbar__tools">
          <button class="tools__btn" type="button" aria-label="搜索" @click="msg = '搜索待实现'">
            <Search :size="18" :stroke-width="1.7" />
          </button>
          <button class="tools__btn" type="button" aria-label="管理" @click="navigate('/feeds/manage')">
            <Settings2 :size="18" :stroke-width="1.7" />
          </button>
        </div>
      </header>

      <div class="scroll-y feeds__scroll">
        <div v-if="loadingFeeds" class="feeds__empty">加载中…</div>
        <div v-else-if="!feeds.length" class="feeds__empty">
          <p>还没有订阅源</p>
          <button class="btn btn--primary" type="button" @click="addOpen = true">
            <Plus :size="16" :stroke-width="2" /> 添加订阅源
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
              @click="openFeed(f)"
              @contextmenu.prevent="checkOne(f)"
            >
              <span class="fcell__icon" :style="f.iconUrl ? {} : { background: `linear-gradient(135deg, hsl(${hueOf(f.name)}, 62%, 52%), hsl(${(hueOf(f.name) + 40) % 360}, 68%, 42%))` }">
                <img v-if="f.iconUrl" :src="f.iconUrl" alt="" @error="($event.target as HTMLImageElement).style.display = 'none'" />
                <span v-else class="fcell__initial">{{ initialOf(f.name) }}</span>
                <i class="fcell__dot" :style="{ background: HEALTH_DOT[f.health] }" />
              </span>
              <span class="fcell__name">
                <span class="fcell__name-inner">{{ f.name }}</span>
              </span>
            </button>
            <button class="fcell fcell--add" type="button" @click="addOpen = true">
              <span class="fcell__icon fcell__icon--add"><Plus :size="22" :stroke-width="1.8" /></span>
              <span class="fcell__name">添加</span>
            </button>
          </div>
        </div>

        <p v-if="msg" class="feeds__msg">{{ msg }}</p>
      </div>
    </template>

    <!-- ② 某个源的文章流 -->
    <template v-else-if="route.name === 'feed' && current">
      <header class="topbar">
        <button class="icon-btn" type="button" aria-label="返回" @click="navigate('/feeds')">
          <ArrowLeft :size="20" :stroke-width="1.7" />
        </button>
        <h1 class="topbar__title">{{ current.name }}</h1>
        <button class="icon-btn" type="button" aria-label="全部已读" @click="markRead">
          <Check :size="18" :stroke-width="1.7" />
        </button>
        <button class="icon-btn" type="button" aria-label="刷新" @click="pullOne(current)">
          <RefreshCw :size="18" :stroke-width="1.7" />
        </button>
      </header>

      <div class="scroll-y feeds__scroll">
        <div v-if="current.kind === 'repo'" class="repo-hint">
          📚 这是源仓库，点击列表里的订阅源链接可一键导入
        </div>
        <div v-if="!items.length" class="feeds__empty">
          <p>还没有{{ current.kind === 'repo' ? '订阅源链接' : '文章' }}</p>
          <button class="btn" type="button" @click="pullOne(current)">
            <RefreshCw :size="16" :stroke-width="1.8" /> 拉取
          </button>
        </div>
        <article
          v-for="it in items"
          :key="it.id"
          class="fitem"
          :class="{ 'is-read': it.read, 'is-repo': current.kind === 'repo' }"
          @click="openItem(it)"
        >
          <div class="fitem__main">
            <h3 class="fitem__title">{{ it.title }}</h3>
            <p v-if="it.summary" class="fitem__summary">{{ it.summary }}</p>
            <p class="fitem__meta">
              <span v-if="current.kind === 'repo'" class="fitem__repo-tag">订阅源</span>
              <span v-else-if="it.publishedAt">{{ new Date(it.publishedAt).toLocaleDateString() }}</span>
              <span v-if="current.kind !== 'repo' && !it.read" class="fitem__unread">未读</span>
            </p>
          </div>
          <button v-if="current.kind === 'repo'" class="fitem__import-btn" type="button" @click.stop="openItem(it)">
            <Plus :size="14" :stroke-width="2" /> 导入
          </button>
          <img v-else-if="it.coverUrl" class="fitem__thumb" :src="it.coverUrl" alt="" loading="lazy" />
        </article>
      </div>
    </template>

    <!-- ③ 管理页 -->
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
          <button class="btn" type="button" :disabled="busy" @click="checkAll">
            <ShieldAlert :size="16" :stroke-width="1.8" />
            <template v-if="checkProgress">
              检查中 {{ checkProgress.done }}/{{ checkProgress.total }}
              <span v-if="checkProgress.ok" class="check-ok">{{ checkProgress.ok }}✓</span>
              <span v-if="checkProgress.fail" class="check-fail">{{ checkProgress.fail }}✗</span>
            </template>
            <template v-else>全部检查</template>
          </button>
          <button class="btn btn--primary" type="button" :disabled="busy" @click="pullAll">
            <RefreshCw :size="16" :stroke-width="1.8" /> 全部拉取
          </button>
        </section>

        <p v-if="msg" class="feeds__msg">{{ msg }}</p>

        <ul class="mlist">
          <li v-for="f in feeds" :key="f.id" class="mrow">
            <span class="mrow__icon">
              <span v-if="!f.iconUrl" class="mrow__initial">{{ initialOf(f.name) }}</span>
              <img v-else :src="f.iconUrl" alt="" />
              <i class="mrow__dot" :style="{ background: HEALTH_DOT[f.health] }" />
            </span>
            <div class="mrow__main">
              <p class="mrow__name">{{ f.name }}</p>
              <p class="mrow__health">{{ healthLabel(f) }}</p>
            </div>
            <button class="mrow__act" type="button" @click="checkOne(f)">检查</button>
            <button class="mrow__act" type="button" @click="pullOne(f)">拉取</button>
            <button class="mrow__act mrow__act--del" type="button" @click="delTarget = f">
              <Trash2 :size="16" :stroke-width="1.7" />
            </button>
          </li>
        </ul>
      </div>
    </template>

    <input ref="importInput" class="hidden" type="file" accept=".json,application/json" @change="onImportFile" />

    <!-- 添加面板 -->
    <Transition name="fade">
      <div v-if="addOpen" class="mask" @click="addOpen = false">
        <div class="sheet" @click.stop>
          <p class="sheet__title">添加订阅源</p>
          <button class="sheet__opt" type="button" @click="importInput?.click()">
            <Import :size="18" :stroke-width="1.8" /> 导入 JSON 文件
          </button>
          <button class="sheet__opt" type="button" @click="addOpen = false; urlInput = ''; urlMsg = ''; urlOpen = true">
            <Globe :size="18" :stroke-width="1.8" /> 链接在线导入
          </button>
          <button class="sheet__opt" type="button" @click="addOpen = false; aiOpen = true">
            <Sparkles :size="18" :stroke-width="1.8" /> 贴网址 AI 生成
          </button>
          <button class="sheet__opt sheet__opt--ghost" type="button" @click="addOpen = false">取消</button>
        </div>
      </div>
    </Transition>

    <!-- AI 生成面板 -->
    <Transition name="fade">
      <div v-if="aiOpen" class="mask" @click="aiBusy || (aiOpen = false)">
        <div class="sheet" @click.stop>
          <p class="sheet__title">贴网址 AI 生成</p>
          <p class="sheet__note">
            输入文章列表页网址，AI 分析结构生成规则并实测。{{ aiConfigured() ? '' : '（未配置 AI，先到「我的—AI 设置」填端点/key/模型）' }}
          </p>
          <input v-model="aiUrl" class="sheet__input" type="url" placeholder="https://example.com/news" />
          <label class="sheet__check">
            <input v-model="aiAsRepo" type="checkbox" />
            <span>作为源仓库添加（文章流里列出订阅源链接，点击可导入）</span>
          </label>
          <p v-if="aiMsg" class="sheet__msg">{{ aiMsg }}</p>
          <button class="btn btn--primary" type="button" :disabled="aiBusy || !aiUrl.trim()" @click="runAi">
            {{ aiBusy ? '生成中…' : '生成' }}
          </button>
          <button class="sheet__opt sheet__opt--ghost" type="button" @click="aiOpen = false; aiAsRepo = false">取消</button>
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

    <!-- 文章阅读浮层 -->
    <Transition name="page">
      <div v-if="reading" class="reader">
        <header class="topbar">
          <button class="icon-btn" type="button" aria-label="返回" @click="reading = null">
            <ArrowLeft :size="20" :stroke-width="1.7" />
          </button>
          <h1 class="topbar__title">{{ reading.title }}</h1>
          <div class="topbar__tools">
            <button
              v-if="reading.link"
              class="icon-btn"
              type="button"
              aria-label="浏览器打开"
              @click="openExternal(reading.link)"
            >
              <ExternalLink :size="18" :stroke-width="1.7" />
            </button>
            <button
              v-if="reading.link"
              class="icon-btn"
              :class="{ 'is-active': linkCopied }"
              type="button"
              :aria-label="linkCopied ? '已复制' : '复制链接'"
              @click="copyLink()"
            >
              <Check v-if="linkCopied" :size="18" :stroke-width="1.7" />
              <Copy v-else :size="18" :stroke-width="1.7" />
            </button>
          </div>
        </header>
        <div class="scroll-y reader__body">
          <p class="reader__meta">
            {{ current?.name }}<span v-if="reading.publishedAt"> · {{ new Date(reading.publishedAt).toLocaleString() }}</span>
          </p>
          <div v-if="reading.content" class="reader__content" v-html="readingHtml" />
          <p v-else-if="reading.summary" class="reader__content">{{ reading.summary }}</p>
          <p v-else class="reader__content">（没有正文，点下面看原文）</p>
          <a v-if="reading.link" class="btn" :href="reading.link" @click.prevent="openExternal(reading.link)">
            <Globe :size="16" :stroke-width="1.8" /> 查看原文
          </a>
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
  padding: 4px 16px calc(24px + var(--safe-bottom));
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
/* 全部检查进度 */
.btn .check-ok { color: var(--primary); margin-left: 4px; }
.btn .check-fail { color: var(--error, #e53935); margin-left: 4px; }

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
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.fcell__initial {
  font-family: var(--font-serif);
  font-size: 22px;
  font-weight: 700;
  color: #fff;
  text-shadow: 0 1px 3px rgba(0,0,0,0.18);
}
.fcell__dot {
  position: absolute;
  right: 3px;
  bottom: 3px;
  width: 10px;
  height: 10px;
  border-radius: 50%;
  border: 2px solid var(--bg);
}
.fcell__dot[style*='transparent'] {
  border: 2px dashed var(--text-3);
  background: transparent;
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
.fcell__icon--add {
  color: var(--text-3);
  background: transparent;
  border-style: dashed;
}
.fcell--add .fcell__name {
  color: var(--text-3);
}

/* 文章流 */
.repo-hint {
  margin: 0 0 12px;
  padding: 10px 14px;
  border-radius: 10px;
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--text-2);
  background: var(--surface-2);
  border: 1px solid var(--line);
}
.fitem__repo-tag {
  color: var(--accent);
  font-weight: 600;
}
.fitem__import-btn {
  flex: none;
  align-self: center;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-height: 32px;
  padding: 0 12px;
  border-radius: 999px;
  font-size: 12.5px;
  color: var(--on-accent);
  background: var(--accent);
}
.fitem.is-repo .fitem__title {
  font-size: 14.5px;
}
.fitem {
  display: flex;
  gap: 12px;
  padding: 14px 2px;
  border-bottom: 1px solid var(--line);
  cursor: pointer;
}
.fitem.is-read .fitem__title {
  color: var(--text-3);
  font-weight: 400;
}
.fitem__main {
  flex: 1;
  min-width: 0;
}
.fitem__title {
  margin: 0 0 4px;
  font-size: 15px;
  font-weight: 600;
  line-height: 1.4;
  color: var(--text);
}
.fitem__summary {
  margin: 0 0 6px;
  font-size: 12.5px;
  line-height: 1.6;
  color: var(--text-2);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.fitem__meta {
  margin: 0;
  display: flex;
  gap: 10px;
  font-size: 11px;
  color: var(--text-3);
}
.fitem__unread {
  color: var(--accent);
  font-weight: 600;
}
.fitem__thumb {
  flex: none;
  width: 72px;
  height: 72px;
  border-radius: 8px;
  object-fit: cover;
  background: var(--surface-2);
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
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.mrow__initial {
  font-family: var(--font-serif);
  font-size: 16px;
  color: var(--accent);
}
.mrow__dot {
  position: absolute;
  right: 2px;
  bottom: 2px;
  width: 9px;
  height: 9px;
  border-radius: 50%;
  border: 1.5px solid var(--bg);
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
.mrow__health {
  margin: 2px 0 0;
  font-size: 11px;
  color: var(--text-3);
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
  z-index: 60;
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
.sheet__check {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 4px 0 8px;
  font-size: 12.5px;
  color: var(--text-2);
  cursor: pointer;
}
.sheet__check input {
  width: 16px;
  height: 16px;
  accent-color: var(--accent);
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

/* 文章阅读浮层 */
.reader {
  position: fixed;
  inset: 0;
  z-index: 70;
  display: flex;
  flex-direction: column;
  background: var(--bg);
}
.reader__body {
  flex: 1;
  padding: 8px 18px calc(30px + var(--safe-bottom));
}
.reader__meta {
  margin: 0 0 14px;
  font-size: 12px;
  color: var(--text-3);
}
.reader .topbar__tools {
  display: flex;
  align-items: center;
  gap: 2px;
  flex: none;
}
.reader__content {
  font-family: var(--font-serif);
  font-size: 16.5px;
  line-height: 1.9;
  color: var(--text);
  margin-bottom: 20px;
}
.reader__content :deep(img) {
  max-width: 100%;
  height: auto;
  border-radius: 6px;
}
.reader__content :deep(video) {
  width: 100%;
  max-width: 100%;
  height: auto;
  border-radius: 8px;
  background: #000;
  margin: 10px 0;
}
.reader__content :deep(iframe) {
  max-width: 100%;
  border-radius: 8px;
  margin: 10px 0;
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
