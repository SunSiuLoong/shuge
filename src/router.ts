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

export const navigate = (path: string): void => {
  if (location.hash === '#' + path) return
  location.hash = path
}

/** 返回上一页；栈里没有上一页时回书架 */
export const goBack = (): void => {
  if (history.length > 1) history.back()
  else navigate('/')
}
