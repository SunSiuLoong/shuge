/**
 * 订阅源数据模型。
 *
 * Feed = 一个源（站点 + 规则）。FeedItem = 源里的一篇文章。
 * 规则沿用 legado 的 RssSource 子集：列表规则 + 字段规则。
 */

/** 源健康状态（见 dev/rss-src-test/健康检查设计.md 的 8 级） */
export type FeedHealth =
  | 'healthy'     // 命中 > 0，正常
  | 'degraded'    // 命中数骤降 > 50%
  | 'stale'       // HTTP 200 但规则命中 0 → 规则失效，可修
  | 'unreachable' // 重试 3 次全败，连不上
  | 'blocked'     // 被反爬拦截（Cloudflare/验证码）
  | 'gone'        // HTTP 404/410，源已删除
  | 'error'       // HTTP 5xx，服务端错误
  | 'unknown'     // 从未验证过

/** 规则集。全部是 legado 语法字符串。 */
export interface FeedRules {
  /** 列表规则：返回文章元素/对象列表 */
  list: string
  title: string
  link: string
  /** 可选：摘要/正文 */
  summary?: string
  /** 可选：正文（点进文章后抓详情页用，空 = 列表页直接给全文） */
  content?: string
  /** 可选：发布时间 */
  published?: string
  /** 可选：封面图 */
  cover?: string
  /** 可选：下一页链接规则（分页） */
  nextPage?: string
}

/** 一个订阅源 */
export interface Feed {
  id?: number
  /** 显示名 */
  name: string
  /** 文章列表页 URL（相对的按 homeUrl 补全） */
  sourceUrl: string
  /** 站点首页，用于补全相对链接、展示域名 */
  homeUrl?: string
  /** 图标 URL；空 = 首字回退 */
  iconUrl?: string
  /** 站点编码，空 = 自动嗅探 */
  charset?: string
  /** 自定义 JS 库（legado 的 jsLib 字段）。地址发布页型源把「起始页 → 落地路径」映射存在这里，取订阅源落地路径用 */
  jsLib?: string
  /** 分组名，空 = 未分组 */
  group?: string
  /** 自定义 HTTP 请求头（JSON 字符串，legado 的 header 字段） */
  header?: string
  rules: FeedRules
  /** 源类型：normal=普通订阅源；repo=源仓库（文章流里列出其他订阅源链接，点击触发导入） */
  kind?: 'normal' | 'repo'
  /** 健康状态 */
  health: FeedHealth
  /** 人话说明，给用户看（健康检查写入） */
  healthMessage?: string
  /** 上次检查时间戳（0 = 没检查过） */
  lastCheckAt: number
  /** 上次成功时间戳 */
  lastOkAt: number
  /** 本次规则命中数 */
  itemCount: number
  /** 上次命中数（判 degraded 用） */
  prevItemCount?: number
  /** 是否被用户禁用（禁用后不拉取、不显示） */
  enabled: boolean
  /** 来源：'import' 手动导入 / 'ai' AI 生成 / 'manual' 手填规则 */
  origin: 'import' | 'ai' | 'manual'
  createdAt: number
}

/** 源里的一篇文章 */
export interface FeedItem {
  id?: number
  feedId: number
  /** 去重键：link 优先，没有用 title */
  guid: string
  title: string
  /** 文章链接（相对的已补全为绝对） */
  link: string
  summary?: string
  /** 正文（列表页直接给全文时填；否则点进后抓详情页） */
  content?: string
  coverUrl?: string
  publishedAt?: number
  /** 是否已读 */
  read: boolean
  fetchedAt: number
}
