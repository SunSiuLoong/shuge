import { ref } from 'vue'

export type Route =
  | { name: 'shelf' }
  | { name: 'reader'; id: number }
  | { name: 'feeds' }
  /** 订阅源的文章阅读视图：feedId 定位到某个源 */
  | { name: 'feed'; id: number }
  /** 订阅源管理页 */
  | { name: 'feedManage' }
  /** 「我的」页（承载设置入口与订阅源开关） */
  | { name: 'mine' }
  /** section 是设置页二级分类（theme/shelf/sync/meta/community/about），空表示分类列表 */
  | { name: 'settings'; section?: string }
  | { name: 'about' }

const parse = (): Route => {
  const raw = location.hash.replace(/^#/, '') || '/'
  const read = raw.match(/^\/read\/(\d+)/)
  if (read) return { name: 'reader', id: Number(read[1]) }
  if (raw.startsWith('/about')) return { name: 'about' }
  if (raw.startsWith('/settings')) {
    const sub = raw.match(/^\/settings\/([a-z]+)/)
    return { name: 'settings', section: sub?.[1] }
  }
  if (raw.startsWith('/feeds/manage')) return { name: 'feedManage' }
  if (raw.startsWith('/feeds/')) {
    const f = raw.match(/^\/feeds\/(\d+)/)
    if (f) return { name: 'feed', id: Number(f[1]) }
  }
  if (raw.startsWith('/feeds')) return { name: 'feeds' }
  if (raw.startsWith('/mine')) return { name: 'mine' }
  return { name: 'shelf' }
}

export const route = ref<Route>(parse())

window.addEventListener('hashchange', () => {
  route.value = parse()
})

/**
 * 记录「进入设置前所在的顶级页」，供设置页返回时退回来源。
 * 解决：从「我的」进设置、返回却回到书架的错位——顶级页有三个
 * （书架/订阅源/我的），写死回书架会让另外两个入口返回错位。
 */
const TAB_PATHS: Record<Route['name'], string> = {
  shelf: '/',
  reader: '/',
  feeds: '/feeds',
  feed: '/feeds',
  feedManage: '/feeds',
  mine: '/mine',
  settings: '/',
  about: '/',
}
let settingsReturnTo = '/'
export const settingsBackPath = (): string => settingsReturnTo

/**
 * 待在线导入的订阅源仓库链接。深链接（shuge://import?url=…）或
 * /feeds?import=… 进来时填上，订阅源页 onMounted 消费一次即清空，
 * 自动拉起「链接在线导入」面板。
 */
let pendingImportUrl = ''
export const takeImportUrl = (): string => {
  const u = pendingImportUrl
  pendingImportUrl = ''
  return u
}
export const setImportUrl = (u: string): void => {
  pendingImportUrl = u
}

export const navigate = (path: string): void => {
  if (location.hash === '#' + path) return
  // 目标是设置页时，把当前顶级页记下来（设置页自己不算顶级页，跳过）
  if (path.startsWith('/settings') && route.value.name !== 'settings') {
    settingsReturnTo = TAB_PATHS[route.value.name] ?? '/'
  }
  // /feeds?import=<url>：把链接塞进待导入通道（订阅源页消费）
  const q = path.match(/^\/feeds\?import=(.+)$/)
  if (q) pendingImportUrl = decodeURIComponent(q[1])
  location.hash = q ? '/feeds' : path
}

/** 返回上一页；栈里没有上一页时回书架 */
export const goBack = (): void => {
  if (history.length > 1) history.back()
  else navigate('/')
}
