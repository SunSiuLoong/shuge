import { Capacitor } from '@capacitor/core'
import { computed, reactive, ref, watch } from 'vue'

/** 阅读配色。follow = 跟随 App 明暗（App 暗则夜读，亮则纸白） */
export type ThemeKey = 'follow' | 'paper' | 'rice' | 'green' | 'night'
/** 实际渲染用的配色（follow 解析后） */
export type ResolvedTheme = Exclude<ThemeKey, 'follow'>
/** App 界面的明暗 */
export type SchemeKey = 'auto' | 'light' | 'dark'
/** App 界面风格（只影响 UI，不影响阅读正文） */
export type UiStyleKey = 'classic' | 'monet' | 'glass'
/** serif/sans 是内置，custom:<id> 是用户导入的字体 */
export type FontKey = 'serif' | 'sans' | `custom:${string}`
export type FlowKey = 'paginated' | 'scrolled'
export type ShelfLayout = 'grid' | 'list'
/**
 * 排版模式。
 * reader  = 阅读器排版：统一字体/字号/行距/对齐/缩进（覆盖书自己的样式）
 * book    = 书版排版：保留出版方的字体、字号、对齐、缩进、行距等原样式，
 *           只保证配色（主题底色/文字色）与图片不溢出，不劫持排版属性
 */
export type TypesetKey = 'reader' | 'book'
/** 自动关联评分时优先信哪个站；auto = 谁评分人数多用谁 */
export type RatingSource = 'auto' | 'douban' | 'weread'
/**
 * 莫奈取色的颜色来源。
 * system = 手机系统壁纸的动态取色（Android 12+ Material You）
 * manual = 自选色板
 * image  = 从自己选的图片里取
 * 早期版本从「最近读的那本书的封面」取色，用户明确否掉了这条路，不再作为选项。
 */
export type MonetSource = 'system' | 'manual' | 'image'
/**
 * 莫奈主色的色彩浓度（饱和度档位）。
 * calm  = 素雅：primary chroma 锁死 36，官方 TonalSpot 的保守观感（发闷但耐看）
 * vivid = 鲜艳：primary chroma = clamp(种子chroma, 36, 60)，跟着取色源走（m3e-canvas 画板那套）
 * 两档算法骨架（HCT/CAM16/TonalPalette）完全一致，只差 chroma 跟不跟着种子走。
 */
export type MonetChroma = 'calm' | 'vivid'

export interface ReaderSettings {
  scheme: SchemeKey
  uiStyle: UiStyleKey
  theme: ThemeKey
  fontSize: number
  lineHeight: number
  /* [shuge] 字重：300 细 / 400 标准 / 500 中 / 700 粗（readest 的 fontWeight 对齐项） */
  fontWeight: number
  /* [shuge] 字间距，em（readest 的 letterSpacing 对齐项；0 为默认） */
  letterSpacing: number
  /* [shuge] 段间距，em（readest 的 paragraphMargin 对齐项；默认 0.35 与旧版视觉一致） */
  paragraphMargin: number
  /** 左右边距，px */
  margin: number
  fontFamily: FontKey
  justify: boolean
  indent: boolean
  flow: FlowKey
  /** 排版模式：reader 统一版式 / book 保留出版方原样式 */
  typeset: TypesetKey
  /** 书架呈现方式 */
  shelfLayout: ShelfLayout
  /** 网格列数，2–4 */
  shelfColumns: number
  /** 卡片/列表上显示「全书百分比」 */
  showPercent: boolean
  /** 书架顶部的标签页（全部 / 未分类 / 各题材） */
  shelfTabs: boolean
  /** 书卡封面下方的小标签行（含「未分类」占位） */
  showCardTags: boolean
  /** 莫奈主色的来源 */
  monetSource: MonetSource
  /** 莫奈主色的色彩浓度：素雅(calm) / 鲜艳(vivid)，仅 uiStyle='monet' 时生效 */
  monetChroma: MonetChroma
  /** 自选/图片取色得到的颜色，system 模式下作为取不到系统色时的兜底 */
  monetHex: string
  ratingSource: RatingSource
  /** 是否显示「书评」入口（阅读页底栏 + 书架长按的网文站入口） */
  showReview: boolean
  /** 液态玻璃的通透度 10-90（百分比），仅 uiStyle='glass' 时生效 */
  glassOpacity: number
  /** 导入时引用原文件（不复制到书库）。不支持的浏览器自动回退复制 */
  importByRef: boolean
  /** 已授权扫描的文件夹显示名（空 = 还没选过） */
  folderName: string
  /** 上次扫描时间戳（0 = 没扫过） */
  folderScanAt: number
  /** 文件夹里出现新书时自动导入（安卓 App 内，启动/回前台时补） */
  folderAutoImport: boolean
  /** 上次自动导入时间与结果文案，给设置页回显 */
  folderLastAutoAt: number
  folderLastAutoText: string
}

const KEY = 'shuge.settings.v1'

const DEFAULTS: ReaderSettings = {
  scheme: 'auto',
  uiStyle: 'classic',
  theme: 'follow',
  fontSize: 18,
  lineHeight: 1.75,
  fontWeight: 400,
  letterSpacing: 0,
  paragraphMargin: 0.35,
  margin: 24,
  fontFamily: 'serif',
  justify: true,
  indent: true,
  flow: 'paginated',
  typeset: 'reader',
  shelfLayout: 'grid',
  shelfColumns: 2,
  showPercent: false,
  shelfTabs: true,
  showCardTags: true,
  monetSource: 'system',
  monetChroma: 'vivid',
  monetHex: '#7c8f7a',
  ratingSource: 'auto',
  showReview: true,
  glassOpacity: 40,
  importByRef: true,
  folderName: '',
  folderScanAt: 0,
  folderAutoImport: false,
  folderLastAutoAt: 0,
  folderLastAutoText: '',
}

const THEMES: ThemeKey[] = ['follow', 'paper', 'rice', 'green', 'night']
const SCHEMES: SchemeKey[] = ['auto', 'light', 'dark']
const STYLES: UiStyleKey[] = ['classic', 'monet', 'glass']
const LAYOUTS: ShelfLayout[] = ['grid', 'list']
const SOURCES: RatingSource[] = ['auto', 'douban', 'weread']
const TYPESETS: TypesetKey[] = ['reader', 'book']
const MONET_SOURCES: MonetSource[] = ['system', 'manual', 'image']
const MONET_CHROMAS: MonetChroma[] = ['calm', 'vivid']

const pick = <T extends string>(list: T[], v: unknown, fallback: T): T =>
  typeof v === 'string' && (list as string[]).includes(v) ? (v as T) : fallback

/**
 * 老版本把 UI 主题和阅读主题混在一个字段里（auto/paper/rice/green/night）。
 * 现在拆成 scheme（App 明暗）+ theme（阅读配色）：
 * - 旧的 auto → scheme=auto, theme=follow（语义等价）
 * - 旧的 paper/rice/green → 浅色 App + 对应阅读配色
 * - 旧的 night → 深色 App + 夜读
 */
const migrate = (raw: Record<string, unknown>): Partial<ReaderSettings> => {
  const out: Record<string, unknown> = { ...raw }
  const old = raw.theme
  if (!('scheme' in raw)) {
    if (old === 'night') out.scheme = 'dark'
    else if (old === 'auto') out.scheme = 'auto'
    else out.scheme = 'light'
  }
  out.theme = old === 'auto' ? 'follow' : pick(THEMES, old, 'follow')
  out.scheme = pick(SCHEMES, out.scheme, 'auto')
  out.uiStyle = pick(STYLES, out.uiStyle, 'classic')
  out.shelfLayout = pick(LAYOUTS, out.shelfLayout, 'grid')
  out.ratingSource = pick(SOURCES, out.ratingSource, 'auto')
  /* [shuge] 排版模式：老存档没有该字段，默认「阅读器排版」，保持历史行为不变 */
  out.typeset = pick(TYPESETS, out.typeset, 'reader')
  const cols = Number(out.shelfColumns)
  out.shelfColumns = Number.isFinite(cols) ? Math.min(4, Math.max(2, Math.round(cols))) : 2
  if (typeof out.showPercent !== 'boolean') out.showPercent = false
  if (typeof out.shelfTabs !== 'boolean') out.shelfTabs = true
  if (typeof out.showCardTags !== 'boolean') out.showCardTags = true
  out.monetSource = pick(MONET_SOURCES, out.monetSource, 'system')
  /* [shuge] 色彩浓度：老存档没有该字段，默认「鲜艳」（跟取色源走），保持当前发布行为 */
  out.monetChroma = pick(MONET_CHROMAS, out.monetChroma, 'vivid')
  if (typeof out.showReview !== 'boolean') out.showReview = true
  if (typeof out.importByRef !== 'boolean') out.importByRef = true
  /* [shuge] 文件夹扫描：老存档没有这几项；类型写坏时退回默认，别让设置页崩 */
  if (typeof out.folderName !== 'string') out.folderName = ''
  if (typeof out.folderScanAt !== 'number' || !Number.isFinite(out.folderScanAt)) out.folderScanAt = 0
  if (typeof out.folderAutoImport !== 'boolean') out.folderAutoImport = false
  if (typeof out.folderLastAutoAt !== 'number' || !Number.isFinite(out.folderLastAutoAt)) {
    out.folderLastAutoAt = 0
  }
  if (typeof out.folderLastAutoText !== 'string') out.folderLastAutoText = ''
  out.glassOpacity = Math.min(90, Math.max(10,
    typeof out.glassOpacity === 'number' && Number.isFinite(out.glassOpacity)
      ? Math.round(out.glassOpacity)
      : 40))
  if (typeof out.monetHex !== 'string' || !/^#[0-9a-f]{6}$/i.test(out.monetHex)) {
    out.monetHex = DEFAULTS.monetHex
  }
  /* [shuge] 排版三项兜底：老存档没有这些字段；数值被写坏时退默认，不让正文排版炸掉 */
  const num = (v: unknown, fallback: number, min: number, max: number): number => {
    const n = Number(v)
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback
  }
  out.fontWeight = num(out.fontWeight, 400, 300, 700)
  out.letterSpacing = num(out.letterSpacing, 0, 0, 0.2)
  out.paragraphMargin = num(out.paragraphMargin, 0.35, 0, 1.5)
  return out as Partial<ReaderSettings>
}

const load = (): ReaderSettings => {
  try {
    const raw = localStorage.getItem(KEY)
    if (!raw) return { ...DEFAULTS }
    return { ...DEFAULTS, ...migrate(JSON.parse(raw) as Record<string, unknown>) }
  } catch {
    return { ...DEFAULTS }
  }
}

export const settings = reactive<ReaderSettings>(load())

watch(
  settings,
  (v) => {
    try {
      localStorage.setItem(KEY, JSON.stringify(v))
    } catch {
      /* 存储被禁用时静默降级 */
    }
  },
  { deep: true },
)

/** App 界面底色：跟着明暗走，与阅读配色无关 */
const SCHEME_COLORS: Record<'light' | 'dark', string> = {
  light: '#FBF9F4',
  dark: '#16181A',
}

const darkQuery =
  typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: dark)') : null

/** 系统暗色状态：做成响应式，阅读器要靠它重建 iframe 内的排版样式。 */
export const systemDark = ref(darkQuery?.matches ?? false)

/*
 * [shuge] 安卓原生壳里，WebView 的 prefers-color-scheme 在部分 ROM 上不可靠
 * （系统已切亮色、matchMedia 仍报 dark）。原生有 SystemColor.getDarkMode /
 * systemDarkChanged（uiMode 的 NIGHT_MASK），以它的值为准；
 * matchMedia 只作为网页端 / 插件没注册时的兜底。
 */
if (Capacitor.isNativePlatform()) {
  void import('./ui/systemcolor')
    .then(({ SystemColor }) =>
      Promise.all([
        SystemColor.getDarkMode(),
        SystemColor.addListener('systemDarkChanged', (data: { dark?: boolean }) => {
          if (typeof data?.dark !== 'boolean') return
          systemDark.value = data.dark
          applyTheme()
        }).catch(() => {
          /* 老插件没有这个事件，忽略 */
        }),
      ]),
    )
    .then(([mode]) => {
      if (mode && typeof mode.dark === 'boolean' && mode.dark !== systemDark.value) {
        systemDark.value = mode.dark
        applyTheme()
      }
    })
    .catch(() => {
      /* 插件未注册等场景安静降级，回 matchMedia */
    })
}

/** App 当前实际明暗（scheme=auto 时取系统） */
export const appDark = computed(() =>
  settings.scheme === 'auto' ? systemDark.value : settings.scheme === 'dark',
)

/** follow → 按 App 明暗解析为 night/paper，其余原样返回 */
export const resolveTheme = (theme: ThemeKey): ResolvedTheme => {
  if (theme !== 'follow') return theme
  return appDark.value ? 'night' : 'paper'
}

/** 当前阅读界面的解析配色 */
export const readerTheme = computed<ResolvedTheme>(() => resolveTheme(settings.theme))

/**
 * 把明暗与 UI 风格写到 <html> 上，样式表靠 [data-scheme] / [data-style] 命中。
 * 不再写 data-theme：阅读配色只作用于阅读页，不参与 App 配色。
 */
export const applyTheme = (): void => {
  const root = document.documentElement
  const scheme = appDark.value ? 'dark' : 'light'
  root.dataset.scheme = scheme
  root.dataset.style = settings.uiStyle
  document
    .querySelector('meta[name="theme-color"]')
    ?.setAttribute('content', SCHEME_COLORS[scheme])
}

applyTheme()

watch([() => settings.scheme, () => settings.uiStyle], applyTheme)

/** 跟随系统：暗色模式切换时若处于 auto，实时切换 */
if (darkQuery) {
  darkQuery.addEventListener('change', (e) => {
    systemDark.value = e.matches
    applyTheme()
  })
}

export const THEME_LABELS: Record<ThemeKey, string> = {
  follow: '跟随 App',
  paper: '纸白',
  rice: '宣纸',
  green: '护眼',
  night: '夜读',
}

export const SCHEME_LABELS: Record<SchemeKey, string> = {
  auto: '跟随系统',
  light: '浅色',
  dark: '深色',
}

export const UI_STYLE_LABELS: Record<UiStyleKey, string> = {
  classic: '极简',
  monet: '原生',
  glass: '液态玻璃',
}

export const UI_STYLE_NOTES: Record<UiStyleKey, string> = {
  classic: '纯白纸面、细线分层，只有一处蓝色点睛',
  monet: 'MD3 动态取色，跟系统壁纸走（谷歌 Material You 那套）',
  glass: '半透明磨砂，浮层像一片玻璃',
}

export const MONET_SOURCE_LABELS: Record<MonetSource, string> = {
  system: '系统取色',
  manual: '自选配色',
  image: '图片取色',
}

export const MONET_SOURCE_NOTES: Record<MonetSource, string> = {
  system: '读手机壁纸的动态色，Android 12 以上有效',
  manual: '从下面的色板里挑一个主色',
  image: '用一张自己的图取主色',
}

export const MONET_CHROMA_LABELS: Record<MonetChroma, string> = {
  calm: '素雅',
  vivid: '鲜艳',
}

export const MONET_CHROMA_NOTES: Record<MonetChroma, string> = {
  calm: '饱和度压低，接近官方 Material You 的保守观感，耐看不刺眼',
  vivid: '饱和度跟着取色源走，强调色更鲜亮，接近 M3 Expressive',
}

export const RATING_SOURCE_LABELS: Record<RatingSource, string> = {
  auto: '评分人数最多',
  douban: '优先豆瓣',
  weread: '优先微信读书',
}

export const resetSettings = (): void => {
  Object.assign(settings, DEFAULTS)
}
