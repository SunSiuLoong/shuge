const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

const debounce = (f, wait, immediate) => {
    let timeout
    return (...args) => {
        const later = () => {
            timeout = null
            if (!immediate) f(...args)
        }
        const callNow = immediate && !timeout
        if (timeout) clearTimeout(timeout)
        timeout = setTimeout(later, wait)
        if (callNow) f(...args)
    }
}

const lerp = (min, max, x) => x * (max - min) + min
const easeOutQuad = x => 1 - (1 - x) * (1 - x)
const animate = (a, b, duration, ease, render) => new Promise(resolve => {
    let start
    const step = now => {
        if (document.hidden) {
            render(lerp(a, b, 1))
            return resolve()
        }
        start ??= now
        const fraction = Math.min(1, (now - start) / duration)
        render(lerp(a, b, ease(fraction)))
        if (fraction < 1) requestAnimationFrame(step)
        else resolve()
    }
    if (document.hidden) {
        render(lerp(a, b, 1))
        return resolve()
    }
    requestAnimationFrame(step)
})

// collapsed range doesn't return client rects sometimes (or always?)
// try make get a non-collapsed range or element
const uncollapse = range => {
    if (!range?.collapsed) return range
    const { endOffset, endContainer } = range
    if (endContainer.nodeType === 1) {
        const node = endContainer.childNodes[endOffset]
        if (node?.nodeType === 1) return node
        return endContainer
    }
    if (endOffset + 1 < endContainer.length) range.setEnd(endContainer, endOffset + 1)
    else if (endOffset > 1) range.setStart(endContainer, endOffset - 1)
    else return endContainer.parentNode
    return range
}

const makeRange = (doc, node, start, end = start) => {
    const range = doc.createRange()
    range.setStart(node, start)
    range.setEnd(node, end)
    return range
}

// use binary search to find an offset value in a text node
const bisectNode = (doc, node, cb, start = 0, end = node.nodeValue.length) => {
    if (end - start === 1) {
        const result = cb(makeRange(doc, node, start), makeRange(doc, node, end))
        return result < 0 ? start : end
    }
    const mid = Math.floor(start + (end - start) / 2)
    const result = cb(makeRange(doc, node, start, mid), makeRange(doc, node, mid, end))
    return result < 0 ? bisectNode(doc, node, cb, start, mid)
        : result > 0 ? bisectNode(doc, node, cb, mid, end) : mid
}

const { SHOW_ELEMENT, SHOW_TEXT, SHOW_CDATA_SECTION,
    FILTER_ACCEPT, FILTER_REJECT, FILTER_SKIP } = NodeFilter

const filter = SHOW_ELEMENT | SHOW_TEXT | SHOW_CDATA_SECTION

// needed cause there seems to be a bug in `getBoundingClientRect()` in Firefox
// where it fails to include rects that have zero width and non-zero height
// (CSSOM spec says "rectangles [...] of which the height or width is not zero")
// which makes the visible range include an extra space at column boundaries
const getBoundingClientRect = target => {
    let top = Infinity, right = -Infinity, left = Infinity, bottom = -Infinity
    for (const rect of target.getClientRects()) {
        left = Math.min(left, rect.left)
        top = Math.min(top, rect.top)
        right = Math.max(right, rect.right)
        bottom = Math.max(bottom, rect.bottom)
    }
    return new DOMRect(left, top, right - left, bottom - top)
}

const getVisibleRange = (doc, start, end, mapRect) => {
    // first get all visible nodes
    const acceptNode = node => {
        const name = node.localName?.toLowerCase()
        // ignore all scripts, styles, and their children
        if (name === 'script' || name === 'style') return FILTER_REJECT
        if (node.nodeType === 1) {
            const { left, right } = mapRect(node.getBoundingClientRect())
            // no need to check child nodes if it's completely out of view
            if (right < start || left > end) return FILTER_REJECT
            // elements must be completely in view to be considered visible
            // because you can't specify offsets for elements
            if (left >= start && right <= end) return FILTER_ACCEPT
            // TODO: it should probably allow elements that do not contain text
            // because they can exceed the whole viewport in both directions
            // especially in scrolled mode
        } else {
            // ignore empty text nodes
            if (!node.nodeValue?.trim()) return FILTER_SKIP
            // create range to get rect
            const range = doc.createRange()
            range.selectNodeContents(node)
            const { left, right } = mapRect(range.getBoundingClientRect())
            // it's visible if any part of it is in view
            if (right >= start && left <= end) return FILTER_ACCEPT
        }
        return FILTER_SKIP
    }
    const walker = doc.createTreeWalker(doc.body, filter, { acceptNode })
    const nodes = []
    for (let node = walker.nextNode(); node; node = walker.nextNode())
        nodes.push(node)

    // we're only interested in the first and last visible nodes
    const from = nodes[0] ?? doc.body
    const to = nodes[nodes.length - 1] ?? from

    // find the offset at which visibility changes
    const startOffset = from.nodeType === 1 ? 0
        : bisectNode(doc, from, (a, b) => {
            const p = mapRect(getBoundingClientRect(a))
            const q = mapRect(getBoundingClientRect(b))
            if (p.right < start && q.left > start) return 0
            return q.left > start ? -1 : 1
        })
    const endOffset = to.nodeType === 1 ? 0
        : bisectNode(doc, to, (a, b) => {
            const p = mapRect(getBoundingClientRect(a))
            const q = mapRect(getBoundingClientRect(b))
            if (p.right < end && q.left > end) return 0
            return q.left > end ? -1 : 1
        })

    const range = doc.createRange()
    range.setStart(from, startOffset)
    range.setEnd(to, endOffset)
    return range
}

const selectionIsBackward = sel => {
    const range = document.createRange()
    range.setStart(sel.anchorNode, sel.anchorOffset)
    range.setEnd(sel.focusNode, sel.focusOffset)
    return range.collapsed
}

const setSelectionTo = (target, collapse) => {
    let range
    if (target.startContainer) range = target.cloneRange()
    else if (target.nodeType) {
        range = document.createRange()
        range.selectNode(target)
    }
    if (range) {
        const sel = range.startContainer.ownerDocument.defaultView.getSelection()
        if (sel) {
            sel.removeAllRanges()
            if (collapse === -1) range.collapse(true)
            else if (collapse === 1) range.collapse()
            sel.addRange(range)
        }
    }
}

const getDirection = doc => {
    const { defaultView } = doc
    // [shuge] 关书转场时文档可能已被拆掉，body/视图拿不到就按默认横排处理
    if (!doc.body || !doc.documentElement || !defaultView) return { vertical: false, rtl: false }
    const { writingMode, direction } = defaultView.getComputedStyle(doc.body)
    const vertical = writingMode === 'vertical-rl'
        || writingMode === 'vertical-lr'
    const rtl = doc.body.dir === 'rtl'
        || direction === 'rtl'
        || doc.documentElement.dir === 'rtl'
    return { vertical, rtl }
}

const getBackground = doc => {
    // [shuge] 同上：文档已卸载时直接返回空，别让转场页脚本报错
    if (!doc?.body || !doc.defaultView) return ''
    const bodyStyle = doc.defaultView.getComputedStyle(doc.body)
    return bodyStyle.backgroundColor === 'rgba(0, 0, 0, 0)'
        && bodyStyle.backgroundImage === 'none'
        ? doc.defaultView.getComputedStyle(doc.documentElement).background
        : bodyStyle.background
}

const makeMarginals = (length, part) => Array.from({ length }, () => {
    const div = document.createElement('div')
    const child = document.createElement('div')
    div.append(child)
    child.setAttribute('part', part)
    return div
})

const setStylesImportant = (el, styles) => {
    // [shuge] 文档被卸载（iframe 拆除 / 切换书籍）时 expand() 可能晚一步触发，
    // 此时 doc.body 已为 null，原实现会抛 "Cannot destructure property 'style' of null"
    if (!el) return
    const { style } = el
    for (const [k, v] of Object.entries(styles)) style.setProperty(k, v, 'important')
}

class View {
    #observer = new ResizeObserver(() => this.expand())
    // [shuge] 只有 section 真正 load 完成到 destroy 之间才允许布局/测量。
    // 换章时 #createView 先把新 View 挂上、iframe 还是 about:blank（无 body），
    // 这期间容器 resize（系统小窗、系统栏收放）会触发 render()/expand()：
    // 在空文档上排版 + 用**换章前的旧 anchor** 重锚，表现就是「翻到下一章又跳回
    // 上一章开头」。对应上游 foliate-js #166 / #170 未合并的修法。
    #ready = false
    #element = document.createElement('div')
    #iframe = document.createElement('iframe')
    #contentRange = document.createRange()
    #overlayer
    #vertical = false
    #rtl = false
    #column = true
    #size
    #layout = {}
    constructor({ container, onExpand }) {
        this.container = container
        this.onExpand = onExpand
        this.#iframe.setAttribute('part', 'filter')
        this.#element.append(this.#iframe)
        Object.assign(this.#element.style, {
            boxSizing: 'content-box',
            position: 'relative',
            overflow: 'hidden',
            flex: '0 0 auto',
            width: '100%', height: '100%',
            display: 'flex',
            justifyContent: 'center',
            alignItems: 'center',
        })
        Object.assign(this.#iframe.style, {
            overflow: 'hidden',
            border: '0',
            display: 'none',
            width: '100%', height: '100%',
        })
        // `allow-scripts` is needed for events because of WebKit bug
        // https://bugs.webkit.org/show_bug.cgi?id=218086
        // [shuge] allowfullscreen：EPUB 3.3 允许书里带 <video>，controls 的全屏按钮
        // 没有这个权限会静默失败（点全屏无反应），不是编解码问题
        this.#iframe.setAttribute('sandbox', 'allow-same-origin allow-scripts allowfullscreen')
        this.#iframe.setAttribute('scrolling', 'no')
    }
    get element() {
        return this.#element
    }
    get document() {
        return this.#iframe.contentDocument
    }
    async load(src, afterLoad, beforeRender) {
        if (typeof src !== 'string') throw new Error(`${src} is not string`)
        return new Promise(resolve => {
            this.#iframe.addEventListener('load', () => {
                const doc = this.document
                afterLoad?.(doc)

                // it needs to be visible for Firefox to get computed style
                this.#iframe.style.display = 'block'
                const { vertical, rtl } = getDirection(doc)
                const background = getBackground(doc)
                this.#iframe.style.display = 'none'

                this.#vertical = vertical
                this.#rtl = rtl

                this.#contentRange.selectNodeContents(doc.body)
                const layout = beforeRender?.({ vertical, rtl, background })
                this.#iframe.style.display = 'block'
                // [shuge] 从这里起文档才有 body，允许 render/expand 动手
                this.#ready = true
                this.render(layout)
                this.#observer.observe(doc.body)

                // the resize observer above doesn't work in Firefox
                // (see https://bugzilla.mozilla.org/show_bug.cgi?id=1832939)
                // until the bug is fixed we can at least account for font load
                doc.fonts.ready.then(() => this.expand())

                resolve()
            }, { once: true })
            this.#iframe.src = src
        })
    }
    get ready() {
        return this.#ready
    }
    render(layout) {
        if (!layout || !this.#ready) return
        this.#column = layout.flow !== 'scrolled'
        this.#layout = layout
        if (this.#column) this.columnize(layout)
        else this.scrolled(layout)
    }
    scrolled({ gap, columnWidth }) {
        const vertical = this.#vertical
        const doc = this.document
        setStylesImportant(doc.documentElement, {
            'box-sizing': 'border-box',
            'padding': vertical ? `${gap}px 0` : `0 ${gap}px`,
            'column-width': 'auto',
            'height': 'auto',
            'width': 'auto',
        })
        setStylesImportant(doc.body, {
            [vertical ? 'max-height' : 'max-width']: `${columnWidth}px`,
            'margin': 'auto',
        })
        this.setImageSize()
        this.expand()
    }
    columnize({ width, height, gap, columnWidth }) {
        const vertical = this.#vertical
        this.#size = vertical ? height : width

        const doc = this.document
        setStylesImportant(doc.documentElement, {
            'box-sizing': 'border-box',
            'column-width': `${Math.trunc(columnWidth)}px`,
            'column-gap': `${gap}px`,
            'column-fill': 'auto',
            ...(vertical
                ? { 'width': `${width}px` }
                : { 'height': `${height}px` }),
            'padding': vertical ? `${gap / 2}px 0` : `0 ${gap / 2}px`,
            'overflow': 'hidden',
            // force wrap long words
            'overflow-wrap': 'break-word',
            // reset some potentially problematic props
            'position': 'static', 'border': '0', 'margin': '0',
            'max-height': 'none', 'max-width': 'none',
            'min-height': 'none', 'min-width': 'none',
            // fix glyph clipping in WebKit
            '-webkit-line-box-contain': 'block glyphs replaced',
        })
        setStylesImportant(doc.body, {
            'max-height': 'none',
            'max-width': 'none',
            'margin': '0',
        })
        this.setImageSize()
        this.expand()
    }
    setImageSize() {
        const { width, height, margin } = this.#layout
        const vertical = this.#vertical
        const doc = this.document
        // [shuge] 同上：文档已卸载时 body 为 null，直接跳过
        if (!doc?.body) return
        for (const el of doc.body.querySelectorAll('img, svg, video')) {
            // [shuge] 关书转场瞬间 iframe 可能已被拆除：旧文档的元素还在
            // 遍历列表里，但 doc.defaultView 已销毁，getComputedStyle 会抛
            // 「parameter 1 is not of type 'Element'」。文档一死就整体放弃。
            if (!el.isConnected) continue
            let style
            try {
                style = doc.defaultView.getComputedStyle(el)
            } catch {
                return
            }
            const { maxHeight, maxWidth } = style
            setStylesImportant(el, {
                'max-height': vertical
                    ? (maxHeight !== 'none' && maxHeight !== '0px' ? maxHeight : '100%')
                    : `${height - margin * 2}px`,
                'max-width': vertical
                    ? `${width - margin * 2}px`
                    : (maxWidth !== 'none' && maxWidth !== '0px' ? maxWidth : '100%'),
                'object-fit': 'contain',
                'page-break-inside': 'avoid',
                'break-inside': 'avoid',
                'box-sizing': 'border-box',
            })
        }
    }
    expand() {
        // [shuge] 未 load 完 / 已 destroy 的 View 不测量，避免空文档上算出 NaN 尺寸
        if (!this.#ready) return
        const { documentElement } = this.document
        if (this.#column) {
            const side = this.#vertical ? 'height' : 'width'
            const otherSide = this.#vertical ? 'width' : 'height'
            const contentRect = this.#contentRange.getBoundingClientRect()
            const rootRect = documentElement.getBoundingClientRect()
            // offset caused by column break at the start of the page
            // which seem to be supported only by WebKit and only for horizontal writing
            const contentStart = this.#vertical ? 0
                : this.#rtl ? rootRect.right - contentRect.right : contentRect.left - rootRect.left
            const contentSize = contentStart + contentRect[side]
            const pageCount = Math.ceil(contentSize / this.#size)
            const expandedSize = pageCount * this.#size
            this.#element.style.padding = '0'
            this.#iframe.style[side] = `${expandedSize}px`
            this.#element.style[side] = `${expandedSize + this.#size * 2}px`
            this.#iframe.style[otherSide] = '100%'
            this.#element.style[otherSide] = '100%'
            documentElement.style[side] = `${this.#size}px`
            if (this.#overlayer) {
                this.#overlayer.element.style.margin = '0'
                this.#overlayer.element.style.left = this.#vertical ? '0' : `${this.#size}px`
                this.#overlayer.element.style.top = this.#vertical ? `${this.#size}px` : '0'
                this.#overlayer.element.style[side] = `${expandedSize}px`
                this.#overlayer.redraw()
            }
        } else {
            const side = this.#vertical ? 'width' : 'height'
            const otherSide = this.#vertical ? 'height' : 'width'
            const contentSize = documentElement.getBoundingClientRect()[side]
            const expandedSize = contentSize
            const { margin } = this.#layout
            const padding = this.#vertical ? `0 ${margin}px` : `${margin}px 0`
            this.#element.style.padding = padding
            this.#iframe.style[side] = `${expandedSize}px`
            this.#element.style[side] = `${expandedSize}px`
            this.#iframe.style[otherSide] = '100%'
            this.#element.style[otherSide] = '100%'
            if (this.#overlayer) {
                this.#overlayer.element.style.margin = padding
                this.#overlayer.element.style.left = '0'
                this.#overlayer.element.style.top = '0'
                this.#overlayer.element.style[side] = `${expandedSize}px`
                this.#overlayer.redraw()
            }
        }
        this.onExpand()
    }
    set overlayer(overlayer) {
        this.#overlayer = overlayer
        this.#element.append(overlayer.element)
    }
    get overlayer() {
        return this.#overlayer
    }
    destroy() {
        // [shuge] 拆掉的 View 不再参与布局：ResizeObserver 的回调可能晚一步到
        this.#ready = false
        if (this.document) this.#observer.unobserve(this.document.body)
    }
}

// NOTE: everything here assumes the so-called "negative scroll type" for RTL
export class Paginator extends HTMLElement {
    static observedAttributes = [
        'flow', 'gap', 'margin',
        'max-inline-size', 'max-block-size', 'max-column-count',
    ]
    #root = this.attachShadow({ mode: 'closed' })
    #observer = new ResizeObserver(() => this.render())
    #top
    #background
    #container
    #header
    #footer
    #view
    #vertical = false
    #rtl = false
    #margin = 0
    #index = -1
    #anchor = 0 // anchor view to a fraction (0-1), Range, or Element
    #justAnchored = false
    #locked = false // while true, prevent any further navigation
    // [shuge] 滚动模式连续多视图：sectionIndex → View。
    // 相邻章节预载进同一个滚动容器，两章内容像一章一样无缝滚动；
    // 分页模式仍保持单视图（一次只有一章）。算法参考 readest 的 foliate-js fork。
    #views = new Map()
    #primaryIndex = -1
    #filling = false // 正在预载相邻章节（期间抑制 onExpand 重定位）
    #styles
    #styleMap = new WeakMap()
    #mediaQuery = matchMedia('(prefers-color-scheme: dark)')
    #mediaQueryListener
    #scrollBounds
    #touchState
    #touchScrolled
    // [shuge] 触摸监听按 flow 选 passive：滚动模式下 #onTouchMove 直接早退，
    // 不需要 preventDefault，可仍挂非 passive 监听的话 WebView 每帧都要等主线程
    // 回话，滑动就会时不时顿一下。分页模式必须非 passive（要拦原生滚动自己做翻页）。
    #touchBound
    // [shuge] 最近一次滚动落点时间戳 + 兜底重锚定时器：用于抑制「滚动未停稳时
    // resize / expand 用旧 anchor 重锚」——否则换章瞬间图片/字体晚加载会把
    // 视口拽回上一章开头。
    #lastScrollAt = -Infinity
    #pendingReAnchor
    #touchDocs = []
    #touchActive = false
    #lastVisibleRange
    constructor() {
        super()
        this.#root.innerHTML = `<style>
        :host {
            display: block;
            container-type: size;
        }
        :host, #top {
            box-sizing: border-box;
            position: relative;
            overflow: hidden;
            width: 100%;
            height: 100%;
        }
        #top {
            --_gap: 7%;
            --_margin: 48px;
            --_max-inline-size: 720px;
            --_max-block-size: 1440px;
            --_max-column-count: 2;
            --_max-column-count-portrait: 1;
            --_max-column-count-spread: var(--_max-column-count);
            --_half-gap: calc(var(--_gap) / 2);
            --_max-width: calc(var(--_max-inline-size) * var(--_max-column-count-spread));
            --_max-height: var(--_max-block-size);
            display: grid;
            grid-template-columns:
                minmax(var(--_half-gap), 1fr)
                var(--_half-gap)
                minmax(0, calc(var(--_max-width) - var(--_gap)))
                var(--_half-gap)
                minmax(var(--_half-gap), 1fr);
            grid-template-rows:
                minmax(var(--_margin), 1fr)
                minmax(0, var(--_max-height))
                minmax(var(--_margin), 1fr);
            &.vertical {
                --_max-column-count-spread: var(--_max-column-count-portrait);
                --_max-width: var(--_max-block-size);
                --_max-height: calc(var(--_max-inline-size) * var(--_max-column-count-spread));
            }
            @container (orientation: portrait) {
                & {
                    --_max-column-count-spread: var(--_max-column-count-portrait);
                }
                &.vertical {
                    --_max-column-count-spread: var(--_max-column-count);
                }
            }
        }
        #background {
            grid-column: 1 / -1;
            grid-row: 1 / -1;
        }
        #container {
            grid-column: 2 / 5;
            grid-row: 2;
            overflow: hidden;
        }
        :host([flow="scrolled"]) #container {
            grid-column: 1 / -1;
            grid-row: 1 / -1;
            overflow: auto;
            /* [shuge] 关掉浏览器滚动锚定：裁剪/前插章节时我们自己补偿 scrollTop，
               不关的话浏览器会再补一次，双倍补偿导致向前读时跳回前面章节 */
            overflow-anchor: none;
        }
        #header {
            grid-column: 3 / 4;
            grid-row: 1;
        }
        #footer {
            grid-column: 3 / 4;
            grid-row: 3;
            align-self: end;
        }
        #header, #footer {
            display: grid;
            height: var(--_margin);
        }
        :is(#header, #footer) > * {
            display: flex;
            align-items: center;
            min-width: 0;
        }
        :is(#header, #footer) > * > * {
            width: 100%;
            overflow: hidden;
            white-space: nowrap;
            text-overflow: ellipsis;
            text-align: center;
            font-size: .75em;
            opacity: .6;
        }
        </style>
        <div id="top">
            <div id="background" part="filter"></div>
            <div id="header"></div>
            <div id="container"></div>
            <div id="footer"></div>
        </div>
        `

        this.#top = this.#root.getElementById('top')
        this.#background = this.#root.getElementById('background')
        this.#container = this.#root.getElementById('container')
        this.#header = this.#root.getElementById('header')
        this.#footer = this.#root.getElementById('footer')

        this.#observer.observe(this.#container)
        this.#container.addEventListener('scroll', () => {
            this.dispatchEvent(new Event('scroll'))
            // [shuge] 记账「最近还在滚动」，供重锚守卫判断是否停稳
            this.#lastScrollAt = performance.now()
            // [shuge] 连续滚动：接近已加载内容边缘时立即预载相邻章节，
            // 不等 debounce（手指拖动中跳过——主线程加载会掉帧；松手后的
            // 收尾滚动会再次触发）。#preloadNext 自带 #filling 防重入。
            if (this.scrolled && !this.#filling && !this.#touchActive
                && this.#view && this.size > 0
                && (this.#renderedViewSize - this.end < this.size * 3
                    || this.start < this.size * 2))
                void this.#preloadNext()
        })
        this.#container.addEventListener('scroll', debounce(() => {
            if (this.scrolled) {
                // 滚动彻底停下：手指状态兜底复位（touchcancel 偶发收不到）
                this.#touchActive = false
                // [shuge] 程序化跳转（跨章/跳章/定位）落地后的第一个滚动事件
                // 只用于重置状态，不再触发 relocate（写进度/更新锚点）
                if (this.#justAnchored) {
                    this.#justAnchored = false
                    return
                }
                this.#afterScroll('scroll')
            }
        }, 250))

        this.#bindTouch()
        this.addEventListener('load', ({ detail: { doc } }) => {
            if (!this.#touchDocs.includes(doc)) this.#touchDocs.push(doc)
            // 只留最近 12 个：读完几百章后别把旧 iframe 的 document 一直攒着
            if (this.#touchDocs.length > 12) this.#touchDocs = this.#touchDocs.slice(-12)
            this.#bindTouch()
        })

        this.addEventListener('relocate', ({ detail }) => {
            if (detail.reason === 'selection') setSelectionTo(this.#anchor, 0)
            else if (detail.reason === 'navigation') {
                if (this.#anchor === 1) setSelectionTo(detail.range, 1)
                else if (typeof this.#anchor === 'number')
                    setSelectionTo(detail.range, -1)
                else setSelectionTo(this.#anchor, -1)
            }
        })
        const checkPointerSelection = debounce((range, sel) => {
            if (!sel.rangeCount) return
            const selRange = sel.getRangeAt(0)
            const backward = selectionIsBackward(sel)
            if (backward && selRange.compareBoundaryPoints(Range.START_TO_START, range) < 0)
                this.prev()
            else if (!backward && selRange.compareBoundaryPoints(Range.END_TO_END, range) > 0)
                this.next()
        }, 700)
        this.addEventListener('load', ({ detail: { doc } }) => {
            let isPointerSelecting = false
            doc.addEventListener('pointerdown', () => isPointerSelecting = true)
            doc.addEventListener('pointerup', () => isPointerSelecting = false)
            let isKeyboardSelecting = false
            doc.addEventListener('keydown', () => isKeyboardSelecting = true)
            doc.addEventListener('keyup', () => isKeyboardSelecting = false)
            doc.addEventListener('selectionchange', () => {
                if (this.scrolled) return
                const range = this.#lastVisibleRange
                if (!range) return
                const sel = doc.getSelection()
                if (!sel.rangeCount) return
                if (isPointerSelecting && sel.type === 'Range')
                    checkPointerSelection(range, sel)
                else if (isKeyboardSelecting) {
                    const selRange = sel.getRangeAt(0).cloneRange()
                    const backward = selectionIsBackward(sel)
                    if (!backward) selRange.collapse()
                    this.#scrollToAnchor(selRange)
                }
            })
            doc.addEventListener('focusin', e => this.scrolled ? null :
                // NOTE: `requestAnimationFrame` is needed in WebKit
                requestAnimationFrame(() => this.#scrollToAnchor(e.target)))
        })

        this.#mediaQueryListener = () => {
            if (!this.#view) return
            this.#background.style.background = getBackground(this.#view.document)
        }
        this.#mediaQuery.addEventListener('change', this.#mediaQueryListener)
    }
    attributeChangedCallback(name, _, value) {
        switch (name) {
            case 'flow':
                // [shuge] 模式切换：滚动→分页收缩回单视图；分页→滚动把当前
                // 视图登记进多视图表并立即补齐相邻章节
                if (this.#view) {
                    if (value !== 'scrolled') {
                        for (const [i, v] of [...this.#views])
                            if (v !== this.#view) this.#destroyView(i)
                        this.#views.clear()
                        this.#primaryIndex = this.#index
                    } else {
                        this.#views.set(this.#index, this.#view)
                        this.#primaryIndex = this.#index
                        void this.#preloadNext()
                    }
                }
                this.#bindTouch()
                this.render()
                break
            case 'gap':
            case 'margin':
            case 'max-block-size':
            case 'max-column-count':
                this.#top.style.setProperty('--_' + name, value)
                break
            case 'max-inline-size':
                // needs explicit `render()` as it doesn't necessarily resize
                this.#top.style.setProperty('--_' + name, value)
                this.render()
                break
        }
    }
    open(book) {
        this.bookDir = book.dir
        this.sections = book.sections
        book.transformTarget?.addEventListener('data', ({ detail }) => {
            if (detail.type !== 'text/css') return
            const w = innerWidth
            const h = innerHeight
            detail.data = Promise.resolve(detail.data).then(data => data
                // unprefix as most of the props are (only) supported unprefixed
                .replace(/(?<=[{\s;])-epub-/gi, '')
                // replace vw and vh as they cause problems with layout
                .replace(/(\d*\.?\d+)vw/gi, (_, d) => parseFloat(d) * w / 100 + 'px')
                .replace(/(\d*\.?\d+)vh/gi, (_, d) => parseFloat(d) * h / 100 + 'px')
                // `page-break-*` unsupported in columns; replace with `column-break-*`
                .replace(/page-break-(after|before|inside)\s*:/gi, (_, x) =>
                    `-webkit-column-break-${x}:`)
                .replace(/break-(after|before|inside)\s*:\s*(avoid-)?page/gi, (_, x, y) =>
                    `break-${x}: ${y ?? ''}column`))
        })
    }
    #createView() {
        if (this.#view) {
            this.#view.destroy()
            this.#container.removeChild(this.#view.element)
        }
        this.#view = new View({
            container: this,
            onExpand: () => this.#scrollToAnchor(this.#anchor),
        })
        this.#container.append(this.#view.element)
        return this.#view
    }
    #beforeRender({ vertical, rtl, background }) {
        this.#vertical = vertical
        this.#rtl = rtl
        this.#top.classList.toggle('vertical', vertical)

        // set background to `doc` background
        // this is needed because the iframe does not fill the whole element
        this.#background.style.background = background

        const { width, height } = this.#container.getBoundingClientRect()
        const size = vertical ? height : width

        const style = getComputedStyle(this.#top)
        const maxInlineSize = parseFloat(style.getPropertyValue('--_max-inline-size'))
        const maxColumnCount = parseInt(style.getPropertyValue('--_max-column-count-spread'))
        const margin = parseFloat(style.getPropertyValue('--_margin'))
        this.#margin = margin

        const g = parseFloat(style.getPropertyValue('--_gap')) / 100
        // The gap will be a percentage of the #container, not the whole view.
        // This means the outer padding will be bigger than the column gap. Let
        // `a` be the gap percentage. The actual percentage for the column gap
        // will be (1 - a) * a. Let us call this `b`.
        //
        // To make them the same, we start by shrinking the outer padding
        // setting to `b`, but keep the column gap setting the same at `a`. Then
        // the actual size for the column gap will be (1 - b) * a. Repeating the
        // process again and again, we get the sequence
        //     x₁ = (1 - b) * a
        //     x₂ = (1 - x₁) * a
        //     ...
        // which converges to x = (1 - x) * a. Solving for x, x = a / (1 + a).
        // So to make the spacing even, we must shrink the outer padding with
        //     f(x) = x / (1 + x).
        // But we want to keep the outer padding, and make the inner gap bigger.
        // So we apply the inverse, f⁻¹ = -x / (x - 1) to the column gap.
        const gap = -g / (g - 1) * size

        const flow = this.getAttribute('flow')
        if (flow === 'scrolled') {
            // FIXME: vertical-rl only, not -lr
            this.setAttribute('dir', vertical ? 'rtl' : 'ltr')
            this.#top.style.padding = '0'
            const columnWidth = maxInlineSize

            this.heads = null
            this.feet = null
            this.#header.replaceChildren()
            this.#footer.replaceChildren()

            return { flow, margin, gap, columnWidth }
        }

        const divisor = Math.min(maxColumnCount, Math.ceil(size / maxInlineSize))
        const columnWidth = (size / divisor) - gap
        this.setAttribute('dir', rtl ? 'rtl' : 'ltr')

        const marginalDivisor = vertical
            ? Math.min(2, Math.ceil(width / maxInlineSize))
            : divisor
        const marginalStyle = {
            gridTemplateColumns: `repeat(${marginalDivisor}, 1fr)`,
            gap: `${gap}px`,
            direction: this.bookDir === 'rtl' ? 'rtl' : 'ltr',
        }
        Object.assign(this.#header.style, marginalStyle)
        Object.assign(this.#footer.style, marginalStyle)
        const heads = makeMarginals(marginalDivisor, 'head')
        const feet = makeMarginals(marginalDivisor, 'foot')
        this.heads = heads.map(el => el.children[0])
        this.feet = feet.map(el => el.children[0])
        this.#header.replaceChildren(...heads)
        this.#footer.replaceChildren(...feet)

        return { height, width, margin, gap, columnWidth }
    }
    render() {
        if (!this.#view) return
        const layout = this.#beforeRender({
            vertical: this.#vertical,
            rtl: this.#rtl,
        })
        // [shuge] 滚动模式重排所有已加载视图；分页模式仍只有单视图
        if (this.scrolled && this.#views.size > 0)
            for (const [, v] of this.#views) v.render(layout)
        else this.#view.render(layout)
        // [shuge] 只有负责定位的视图已经 load 完才重锚。换章的空窗期里
        // （新 view 挂着、文档还没解析完）容器 resize 若重锚，用的还是
        // 换章前的旧 anchor —— 系统小窗下 resize 频繁，正好命中这里。
        const anchorView = this.scrolled
            ? this.#primaryView ?? this.#view : this.#view
        if (anchorView?.ready) this.#scrollToAnchor(this.#anchor)
        else if (this.#anchor != null && typeof this.#anchor !== 'number')
            // 诊断：换章空窗期的 resize 被跳过，留一条日志便于定位小窗问题
            console.warn('[shuge] paginator: skip re-anchor while section loading')
    }
    get scrolled() {
        return this.getAttribute('flow') === 'scrolled'
    }
    get scrollProp() {
        const { scrolled } = this
        return this.#vertical ? (scrolled ? 'scrollLeft' : 'scrollTop')
            : scrolled ? 'scrollTop' : 'scrollLeft'
    }
    get sideProp() {
        const { scrolled } = this
        return this.#vertical ? (scrolled ? 'width' : 'height')
            : scrolled ? 'height' : 'width'
    }
    get size() {
        return this.#container.getBoundingClientRect()[this.sideProp]
    }
    get viewSize() {
        return this.#viewSizeOf(this.#index)
    }
    // [shuge] 单个视图（章节）在滚动轴上的尺寸；无对应视图时返回 0
    #viewSizeOf(index) {
        const view = this.#views.get(index)
            ?? (index === this.#index ? this.#view : null)
        return view?.element.getBoundingClientRect()[this.sideProp] ?? 0
    }
    // [shuge] 所有已加载视图的总高度（连续滚动的虚拟内容总长）
    get #renderedViewSize() {
        let total = 0
        for (const [, view] of this.#views)
            total += view.element.getBoundingClientRect()[this.sideProp]
        return total
    }
    get #sortedViews() {
        return [...this.#views.entries()].sort(([a], [b]) => a - b)
    }
    get #primaryView() {
        return this.scrolled
            ? (this.#views.get(this.#primaryIndex) ?? this.#view)
            : this.#view
    }
    // [shuge] 某视图之前所有视图的高度和 = 它在滚动容器内的偏移
    #getViewOffset(index) {
        let offset = 0
        for (const [i, view] of this.#sortedViews) {
            if (i === index) return offset
            offset += view.element.getBoundingClientRect()[this.sideProp]
        }
        return offset
    }
    #indexOfView(view) {
        for (const [i, v] of this.#views) if (v === view) return i
        return this.#index
    }
    get start() {
        return Math.abs(this.#container[this.scrollProp])
    }
    get end() {
        return this.start + this.size
    }
    get page() {
        return Math.floor(((this.start + this.end) / 2) / this.size)
    }
    get pages() {
        return Math.round(this.viewSize / this.size)
    }
    scrollBy(dx, dy) {
        const delta = this.#vertical ? dy : dx
        const element = this.#container
        const { scrollProp } = this
        const [offset, a, b] = this.#scrollBounds
        const rtl = this.#rtl
        const min = rtl ? offset - b : offset - a
        const max = rtl ? offset + a : offset + b
        element[scrollProp] = Math.max(min, Math.min(max,
            element[scrollProp] + delta))
    }
    snap(vx, vy) {
        // [shuge] 滚动模式为原生滚动 + 连续多视图，没有页栅格可吸附
        if (this.scrolled) return
        // [shuge] 触摸设备上每次点按都会触发 touchend → snap，与 click 路径的
        // #turnPage 并发。章末 snap 会自行 #goTo 跳章，与 #turnPage 的 #goTo
        // 双重加载同一章节、互相破坏视图状态，导致翻页永久卡死。
        // 与 #turnPage 一样纳入 #locked，并发时只走一条路径。
        if (this.#locked) return
        this.#locked = true
        const velocity = this.#vertical ? vy : vx
        const [offset, a, b] = this.#scrollBounds
        const { start, end, pages, size } = this
        const min = Math.abs(offset) - a
        const max = Math.abs(offset) + b
        const d = velocity * (this.#rtl ? -size : size)
        const page = Math.floor(
            Math.max(min, Math.min(max, (start + end) / 2
                + (isNaN(d) ? 0 : d))) / size)

        this.#scrollToPage(page, 'snap').then(() => {
            const dir = page <= 0 ? -1 : page >= pages - 1 ? 1 : null
            if (dir) return this.#goTo({
                index: this.#adjacentIndex(dir),
                anchor: dir < 0 ? () => 1 : () => 0,
            })
        }).finally(() => {
            this.#locked = false
        })
    }
    /** 按当前 flow 重新绑定触摸监听（passive 只能在注册时定，切模式要重挂） */
    #bindTouch() {
        if (!this.#touchBound) {
            this.#touchBound = {
                start: this.#onTouchStart.bind(this),
                move: this.#onTouchMove.bind(this),
                end: this.#onTouchEnd.bind(this),
            }
        }
        const opts = { passive: this.scrolled }
        const { start, move, end } = this.#touchBound
        for (const target of [this, ...this.#touchDocs]) {
            target.removeEventListener('touchstart', start)
            target.removeEventListener('touchmove', move)
            target.removeEventListener('touchend', end)
            target.addEventListener('touchstart', start, opts)
            target.addEventListener('touchmove', move, opts)
            target.addEventListener('touchend', end)
        }
    }
    #onTouchStart(e) {
        this.#touchActive = true
        const touch = e.changedTouches[0]
        this.#touchState = {
            x: touch?.screenX, y: touch?.screenY,
            t: e.timeStamp,
            vx: 0, xy: 0,
        }
    }
    #onTouchMove(e) {
        const state = this.#touchState
        if (state.pinched) return
        state.pinched = globalThis.visualViewport.scale > 1
        if (this.scrolled || state.pinched) return
        if (e.touches.length > 1) {
            if (this.#touchScrolled) e.preventDefault()
            return
        }
        e.preventDefault()
        const touch = e.changedTouches[0]
        const x = touch.screenX, y = touch.screenY
        const dx = state.x - x, dy = state.y - y
        const dt = e.timeStamp - state.t
        state.x = x
        state.y = y
        state.t = e.timeStamp
        state.vx = dx / dt
        state.vy = dy / dt
        this.#touchScrolled = true
        this.scrollBy(dx, dy)
    }
    #onTouchEnd() {
        this.#touchScrolled = false
        this.#touchActive = false
        if (this.scrolled) return

        // XXX: Firefox seems to report scale as 1... sometimes...?
        // at this point I'm basically throwing `requestAnimationFrame` at
        // anything that doesn't work
        requestAnimationFrame(() => {
            if (globalThis.visualViewport.scale === 1)
                this.snap(this.#touchState.vx, this.#touchState.vy)
        })
    }
    // allows one to process rects as if they were LTR and horizontal
    #getRectMapper() {
        if (this.scrolled) {
            const size = this.viewSize
            const margin = this.#margin
            return this.#vertical
                ? ({ left, right }) =>
                    ({ left: size - right - margin, right: size - left - margin })
                : ({ top, bottom }) => ({ left: top + margin, right: bottom + margin })
        }
        const pxSize = this.pages * this.size
        return this.#rtl
            ? ({ left, right }) =>
                ({ left: pxSize - right, right: pxSize - left })
            : this.#vertical
                ? ({ top, bottom }) => ({ left: top, right: bottom })
                : f => f
    }
    async #scrollToRect(rect, reason, view) {
        if (this.scrolled) {
            // [shuge] 多视图：rect 是该章节文档内坐标，需加上该视图在
            // 滚动容器内的偏移
            const idx = view ? this.#indexOfView(view)
                : (this.#primaryIndex >= 0 ? this.#primaryIndex : this.#index)
            const offset = this.#getRectMapper()(rect).left - this.#margin
                + this.#getViewOffset(idx)
            return this.#scrollTo(offset, reason)
        }
        const offset = this.#getRectMapper()(rect).left
        return this.#scrollToPage(Math.floor(offset / this.size) + (this.#rtl ? -1 : 1), reason)
    }
    async #scrollTo(offset, reason, smooth) {
        const element = this.#container
        const { scrollProp, size } = this
        if (element[scrollProp] === offset) {
            this.#scrollBounds = [offset, this.atStart ? 0 : size, this.atEnd ? 0 : size]
            this.#afterScroll(reason)
            return
        }
        // FIXME: vertical-rl only, not -lr
        if (this.scrolled && this.#vertical) offset = -offset
        if ((reason === 'snap' || smooth) && this.hasAttribute('animated')) return animate(
            element[scrollProp], offset, 300, easeOutQuad,
            x => element[scrollProp] = x,
        ).then(() => {
            this.#scrollBounds = [offset, this.atStart ? 0 : size, this.atEnd ? 0 : size]
            this.#afterScroll(reason)
        })
        else {
            element[scrollProp] = offset
            this.#scrollBounds = [offset, this.atStart ? 0 : size, this.atEnd ? 0 : size]
            this.#afterScroll(reason)
        }
    }
    async #scrollToPage(page, reason, smooth) {
        const offset = this.size * (this.#rtl ? -page : page)
        return this.#scrollTo(offset, reason, smooth)
    }
    // [shuge] 滚动是否已停稳：手指仍按住（任意时长的拖动）或刚松手未停稳，
    // 都算「滚动未落定」
    #scrollSettled() {
        return !this.#touchActive
            && performance.now() - this.#lastScrollAt >= 350
    }
    /**
     * [shuge] 滚动停稳后再重锚：停稳返回 true（立即重锚），仍在滚动 / 停稳窗口内
     * 返回 false（排一次兜底，等 debounce 落定后用最新 anchor 重锚）。仅连续滚动
     * 模式有意义，分页模式恒 true。
     */
    #reAnchorIfSettled() {
        if (!this.scrolled) return true
        if (this.#scrollSettled()) return true
        clearTimeout(this.#pendingReAnchor)
        this.#pendingReAnchor = setTimeout(() => {
            this.#pendingReAnchor = null
            // [shuge] 到期仍在滑（惯性未停 / 又滑了）：继续等，绝不能拿旧锚点
            // 把视口拽回去。等真正停稳后 #anchor 已由 #afterScroll 刷新（或仍是
            // 导航写入的落点），此时重锚才是安全且正确的。
            if (this.scrolled && !this.#scrollSettled()) {
                this.#reAnchorIfSettled()
                return
            }
            // [shuge] 兜底用内部 'reanchor'：既不再过停稳守卫（否则仍在滚动时
            // 会被拦下又排一次兜底、无限空转），又能正常触发 #afterScroll 更新
            // 锚点（用 'navigation' 会走 justAnchored 吞掉这次落点，进度会算错）。
            void this.#scrollToAnchor(this.#anchor, 'reanchor')
        }, 360)
        return false
    }
    async scrollToAnchor(anchor, select) {
        return this.#scrollToAnchor(anchor, select ? 'selection' : 'navigation')
    }
    async #scrollToAnchor(anchor, reason = 'anchor') {
        // [shuge] 锚点可能还挂在已经被拆掉的旧章节文档上（换章瞬间的 resize /
        // expand 回调晚到一步）。这类 anchor 一律丢弃：既不重锚，也不写进
        // #anchor，否则会把读者拽回上一章开头。
        if (anchor != null && typeof anchor !== 'number' && typeof anchor !== 'function') {
            const node = anchor.startContainer ?? anchor
            // [shuge] iframe 被移除后旧文档的节点 isConnected 仍可能为 true，
            // 还得看 ownerDocument 是否仍属于当前存活视图
            const doc = node?.ownerDocument
            const stale = node && (node.isConnected === false
                || (this.scrolled && doc && doc !== this.#view?.document
                    && ![...this.#views.values()].some(v => v.document === doc)))
            if (stale) {
                console.warn(`[shuge] paginator: drop stale anchor (index=${this.#index})`)
                return
            }
        }
        this.#anchor = anchor
        // [shuge] 显式跳转落地后，之前排的「停稳重锚」作废（落点已由本次跳转决定）
        if (reason === 'navigation' || reason === 'selection') {
            clearTimeout(this.#pendingReAnchor)
            this.#pendingReAnchor = null
        }
        // [shuge] 滚动模式下，滚动落点驱动的重锚（reason='anchor'，含 resize /
        // expand 转发）必须等滚动停稳再执行。滑动途中 resize / expand 回调拿到的
        // 还是上一章的旧 anchor，此刻重锚会把读者拽回上一章开头——正常窗口的
        // 图片晚加载、系统小窗的频繁 resize 都命中。'navigation' / 'selection'
        // 是用户主动跳转、'snap' 是翻页吸附、'reanchor' 是停稳兜底，都不拦。
        if (reason === 'anchor' && this.scrolled && !this.#reAnchorIfSettled()) return
        // [shuge] 连续滚动模式：分数锚点 = 主视图偏移 + 分数×主视图高度；
        // Range/Element 锚点先找到所属视图，再加上该视图在容器内的偏移
        if (this.scrolled && this.#views.size > 0) {
            if (anchor == null || typeof anchor === 'number') {
                const off = this.#primaryIndex >= 0
                    ? this.#getViewOffset(this.#primaryIndex)
                    : this.#getViewOffset(this.#index)
                const vSize = this.#viewSizeOf(
                    this.#primaryIndex >= 0 ? this.#primaryIndex : this.#index)
                return this.#scrollTo(off + (anchor ?? 0) * vSize, reason)
            }
            const rects = uncollapse(anchor)?.getClientRects?.()
            if (rects) {
                const rect = Array.from(rects)
                    .find(r => r.width > 0 && r.height > 0) || rects[0]
                if (!rect) return
                const doc = anchor.startContainer?.ownerDocument
                    ?? (anchor.nodeType ? anchor.ownerDocument : null)
                let view = this.#primaryView
                for (const [, v] of this.#views)
                    if (v.document === doc) { view = v; break }
                await this.#scrollToRect(rect, reason, view)
                return
            }
            return
        }
        // if anchor is an element or a range
        const rects = uncollapse(anchor)?.getClientRects?.()
        // when the start of the range is immediately after a hyphen in the
        // previous column, there is an extra zero width rect in that column
        if (rects) {
            const rect = Array.from(rects)
                .find(r => r.width > 0 && r.height > 0) || rects[0]
            if (!rect) return
            await this.#scrollToRect(rect, reason)
            return
        }
        // if anchor is a fraction
        if (this.scrolled) {
            await this.#scrollTo(anchor * this.viewSize, reason)
            return
        }
        const { pages } = this
        if (!pages) return
        const textPages = pages - 2
        const newPage = Math.round(anchor * (textPages - 1))
        await this.#scrollToPage(newPage + 1, reason)
    }
    #getVisibleRange() {
        if (this.scrolled) {
            // [shuge] 多视图：视口可能同时跨两个章节。以覆盖视口中线的视图为
            // 主（读者真正在读的那章，进度/章节标题跟它走），其余落在视口内
            // 的视图作兜底；整段折叠（如纯图片章节）的留作最后手段
            const center = this.start + this.size / 2
            let fallback
            let collapsed
            for (const [index, v] of this.#sortedViews) {
                if (!v.document?.body) continue
                const off = this.#getViewOffset(index)
                const vSize = v.element.getBoundingClientRect()[this.sideProp]
                if (off + vSize <= this.start || off >= this.end) continue
                let range
                try {
                    range = getVisibleRange(v.document,
                        this.start + this.#margin - off,
                        this.end - this.#margin - off,
                        this.#getRectMapper())
                } catch { continue }
                if (!range) continue
                const coversCenter = center >= off && center < off + vSize
                if (range.collapsed) {
                    if (!collapsed || coversCenter) collapsed = { range, index }
                    continue
                }
                if (coversCenter) return { range, index }
                fallback ??= { range, index }
            }
            return fallback ?? collapsed
        }
        const size = this.#rtl ? -this.size : this.size
        const range = getVisibleRange(this.#view.document,
            this.start - size, this.end - size, this.#getRectMapper())
        // [shuge] 与滚动模式统一返回 {range, index}，#afterScroll 的解构
        // 两种模式共用（原分页路径直接返回 Range，解构会让 index 变 undefined）
        return range ? { range, index: this.#index } : undefined
    }
    #afterScroll(reason) {
        // [shuge] iframe 尚未 load 完时 document.body 为 null，
        // getVisibleRange 内部会解构 body 抛 TypeError，导致 #locked 卡死
        if (this.#view && !this.#view.document?.body) return
        const found = this.#getVisibleRange()
        if (!found?.range) return
        const { range, index: visibleIndex } = found
        this.#lastVisibleRange = range
        // don't set new anchor if relocation was to scroll to anchor
        if (reason !== 'selection' && reason !== 'navigation' && reason !== 'anchor')
            this.#anchor = range
        else this.#justAnchored = true

        // [shuge] 连续滚动：视口中线跨入新章节时切换主视图（进度、目录
        // 高亮、跳章箭头的基准都跟着走），并按需裁剪/补载
        if (this.scrolled && visibleIndex != null
            && visibleIndex !== this.#primaryIndex && this.#views.has(visibleIndex)) {
            this.#primaryIndex = visibleIndex
            this.#index = visibleIndex
            this.#view = this.#views.get(visibleIndex)
            this.#trimDistantViews()
            void this.#preloadNext()
        }

        const index = visibleIndex ?? this.#index
        const detail = { reason, range, index }
        if (this.scrolled) {
            // [shuge] 分数相对主视图内部，保持与单视图时代一致的口径
            const off = this.#getViewOffset(index)
            const vSize = this.#viewSizeOf(index)
            detail.fraction = vSize > 0
                ? Math.min(1, Math.max(0, (this.start - off) / vSize)) : 0
        } else if (this.pages > 0) {
            const { page, pages } = this
            this.#header.style.visibility = page > 1 ? 'visible' : 'hidden'
            detail.fraction = (page - 1) / (pages - 2)
            detail.size = 1 / (pages - 2)
        }
        this.dispatchEvent(new CustomEvent('relocate', { detail }))
    }
    /** 显示某个章节，返回是否真的显示成功（空章节 / 加载失败返回 false） */
    async #display(promise) {
        const result = await promise
        // [shuge] 章节加载失败时 #goTo 的 catch 会解析为 null，
        // 必须早退并保留旧 #index —— 否则 #index 变 undefined，
        // #adjacentIndex 变 NaN、atEnd 恒 true，翻页永久失效
        if (result == null || result.index == null) return false
        const { index, src, anchor, onLoad, select } = result
        // [shuge] 滚动模式走连续多视图路径（章节由 #displayScrolled 自行加载）
        if (this.scrolled) {
            await this.#displayScrolled(index, anchor, select)
            return true
        }
        const sameSection = index === this.#index
        // [shuge] 目标章节没有内容可显示（空文件、zip 里缺该条目：
        // Loader.loadReplaced 会解析为 null）。原实现会先把 #index 推到目标章节，
        // 再拿**旧章节的 view** 执行 scrollToAnchor(0)：画面跳回上一章开头，
        // 而 #index 与视图从此错位（后续翻页在旧章内容里走，进度却算新章）。
        // 现在原地返回 false，#index 与旧视图都不动，交给 #goTo 决定跳过。
        // 注意判断要放在推进 #index 之前——旧视图还活着是这里唯一的差别。
        if (!src && !sameSection) return false
        const hasFocus = this.#view?.document?.hasFocus()
        // 先推进 #index 再加载：加载期间 expand/relocate 都拿它算章节号与进度，
        // 拖到加载后会让首章出现 index=-1 的 relocate（sections[-1] 未定义）
        this.#index = index
        if (src) {
            const view = this.#createView()
            const afterLoad = doc => {
                if (doc.head) {
                    const $styleBefore = doc.createElement('style')
                    doc.head.prepend($styleBefore)
                    const $style = doc.createElement('style')
                    doc.head.append($style)
                    this.#styleMap.set(doc, [$styleBefore, $style])
                }
                onLoad?.({ doc, index })
            }
            const beforeRender = this.#beforeRender.bind(this)
            try {
                await view.load(src, afterLoad, beforeRender)
            } catch (e) {
                // [shuge] 章节文档本身加载失败：#createView 已经把旧视图换掉，
                // 没有可回退的画面。返回 false 让 #goTo 沿原方向跳过，
                // 下一次 #createView 会回收这个坏视图。
                console.warn('[shuge] section view load failed', e)
                return false
            }
            this.dispatchEvent(new CustomEvent('create-overlayer', {
                detail: {
                    doc: view.document, index,
                    attach: overlayer => view.overlayer = overlayer,
                },
            }))
            this.#view = view
        }
        await this.scrollToAnchor((typeof anchor === 'function'
            ? anchor(this.#view.document) : anchor) ?? 0, select)
        if (hasFocus) this.focusView()
        return true
    }
    // [shuge] ================= 连续滚动多视图（滚动模式专用） =================

    /** 每个新文档都要：建样式挂载点、补一份缓存阅读样式、通知 view.js 挂链接 */
    #afterLoadFor(index) {
        return doc => {
            if (doc.head) {
                const $styleBefore = doc.createElement('style')
                doc.head.prepend($styleBefore)
                const $style = doc.createElement('style')
                doc.head.append($style)
                this.#styleMap.set(doc, [$styleBefore, $style])
            }
            this.setStyles(this.#styles)
            this.dispatchEvent(new CustomEvent('load', { detail: { doc, index } }))
        }
    }

    #attachOverlayer(view, index) {
        this.dispatchEvent(new CustomEvent('create-overlayer', {
            detail: {
                doc: view.document, index,
                attach: overlayer => view.overlayer = overlayer,
            },
        }))
    }

    /** 创建视图并按 section 顺序插进滚动容器（不打断既有视图） */
    #createAdjacentView(index) {
        const view = new View({
            container: this,
            onExpand: () => {
                // [shuge] 只有主视图的 expand 才允许重定位到当前锚点；
                // 预载期间一律抑制，避免加载中的布局抖动把视口拽走
                if (!this.#filling && this.#views.get(this.#primaryIndex) === view)
                    this.#scrollToAnchor(this.#anchor)
            },
        })
        const el = view.element
        let inserted = false
        for (const [i, v] of this.#sortedViews) {
            if (i > index) {
                this.#container.insertBefore(el, v.element)
                inserted = true
                break
            }
        }
        if (!inserted) this.#container.append(el)
        this.#views.set(index, view)
        return view
    }

    /** 预载相邻章节：上方插入时做滚动补偿，视口内容保持不动 */
    async #loadAdjacentSection(index) {
        if (this.#views.has(index) || !this.#canGoToIndex(index)) return
        const section = this.sections[index]
        if (!section || section.linear === 'no') return
        const firstIndex = this.#sortedViews[0]?.[0]
        const isPrepend = firstIndex != null && index < firstIndex
        let startBefore = 0
        try {
            startBefore = isPrepend ? this.#container[this.scrollProp] : 0
        } catch { startBefore = 0 }
        let src
        try {
            src = await section.load()
        } catch (e) {
            console.warn(e)
            console.warn(new Error(`Failed to load section ${index}`))
            return
        }
        const view = this.#createAdjacentView(index)
        const direction = this.#vertical ? -1 : 1
        // [shuge] 插入占位（视口高）后先补偿一次；加载完拿到真实高度再补偿。
        // 两次都以「目标位置 = 插入前位置 + 新增高度」收敛，浏览器若已做
        // scroll anchoring，correction 自然为 0
        const compensate = () => {
            if (!isPrepend) return
            const added = view.element.getBoundingClientRect()[this.sideProp]
            const current = this.#container[this.scrollProp]
            const correction = startBefore + direction * added - current
            if (Math.abs(correction) > 0.5)
                this.#container[this.scrollProp] += correction
        }
        compensate()
        try {
            await view.load(src, this.#afterLoadFor(index), this.#beforeRender.bind(this))
        } catch (e) {
            console.warn(e)
            this.#destroyView(index)
            return
        }
        this.#attachOverlayer(view, index)
        compensate()
    }

    /** 销毁单个视图并回收章节内容（blob URL） */
    #destroyView(index) {
        const view = this.#views.get(index)
        if (!view) return
        view.destroy()
        view.element.remove()
        this.#views.delete(index)
        this.sections[index]?.unload?.()
    }

    /** 前后补齐相邻章节，直到各方向留够缓冲或到书头/书尾 */
    async #preloadNext() {
        if (this.#filling || !this.scrolled) return
        this.#filling = true
        try {
            for (let i = 0; i < 6; i++) {
                if (this.size > 0
                    && this.#renderedViewSize - this.end >= this.size * 4) break
                const last = this.#sortedViews[this.#sortedViews.length - 1]?.[0]
                if (last == null) break
                const nextIdx = this.#adjacentIndex(1, last)
                if (nextIdx == null || this.#views.has(nextIdx)) break
                await this.#loadAdjacentSection(nextIdx)
                if (!this.#views.has(nextIdx)) break
            }
            for (let i = 0; i < 6; i++) {
                if (this.size > 0 && this.start >= this.size * 3) break
                const first = this.#sortedViews[0]?.[0]
                if (first == null) break
                const prevIdx = this.#adjacentIndex(-1, first)
                if (prevIdx == null || this.#views.has(prevIdx)) break
                await this.#loadAdjacentSection(prevIdx)
                if (!this.#views.has(prevIdx)) break
            }
            // 等一帧让 ResizeObserver 回调跑完（#filling 仍为 true，
            // onExpand 不会重定位），再放开
            await new Promise(r => requestAnimationFrame(r))
        } finally {
            this.#filling = false
        }
    }

    /** 裁剪离视口太远的视图，长书久读不涨内存；后方裁剪带滚动补偿 */
    #trimDistantViews() {
        const size = this.size
        if (!size || !this.scrolled) return
        const maxDistance = size * 6
        const maxViews = 8
        for (const [index] of this.#sortedViews) {
            if (index <= this.#primaryIndex) continue
            const off = this.#getViewOffset(index)
            if (off - this.end > maxDistance) this.#destroyView(index)
        }
        let views = this.#sortedViews
        while (views.length > maxViews) {
            const [index, view] = views[0]
            if (index >= this.#primaryIndex) break
            const off = this.#getViewOffset(index)
            const vSize = view.element.getBoundingClientRect()[this.sideProp]
            if (off + vSize >= this.start - maxDistance) break
            // 先减滚动位置再摘除，视口停留不动
            this.#container[this.scrollProp] -= vSize
            this.#destroyView(index)
            views = this.#sortedViews
        }
    }

    /** 滚动模式的 #display：目标视图已预载就直接滚过去，否则加载后接管主视图 */
    async #displayScrolled(index, anchor, select) {
        const section = this.sections[index]
        if (!section || section.linear === 'no') return
        const wasPrimary = this.#primaryIndex
        let view = this.#views.get(index)
        if (!view) {
            const adjacent = wasPrimary >= 0 && Math.abs(index - wasPrimary) === 1
            let src
            try {
                src = await section.load()
            } catch (e) {
                console.warn(e)
                console.warn(new Error(`Failed to load section ${index}`))
                return
            }
            view = this.#createAdjacentView(index)
            try {
                await view.load(src, this.#afterLoadFor(index),
                    this.#beforeRender.bind(this))
            } catch (e) {
                console.warn(e)
                this.#destroyView(index)
                return
            }
            this.#attachOverlayer(view, index)
            // 跨多章跳转（目录/进度）：切掉其它视图，落到目标章
            if (!adjacent && wasPrimary >= 0)
                for (const [i] of [...this.#views])
                    if (i !== index) this.#destroyView(i)
        }
        this.#primaryIndex = index
        this.#view = view
        this.#index = index
        // [shuge] 显式传 reason：select 未传时 #scrollToAnchor 的默认参数是
        // 'anchor'（滚动落点重锚），会被停稳守卫拦下，导致目录 / 下一章箭头 /
        // 进度条在刚滑过之后跳章失效或延迟回弹。
        await this.#scrollToAnchor((typeof anchor === 'function'
            ? anchor(view.document) : anchor) ?? 0,
            select ? 'selection' : 'navigation')
        this.#trimDistantViews()
        void this.#preloadNext()
    }

    // ====================================================================

    #canGoToIndex(index) {
        return index >= 0 && index <= this.sections.length - 1
    }
    async #goTo({ index, anchor, select}) {
        // [shuge] 滚动模式：视图可能已预载，直接走连续路径，不重复 load
        if (this.scrolled) {
            if (!this.sections[index]) return
            await this.#displayScrolled(index, anchor, select)
            return
        }
        const dir = index > this.#index ? 1 : index < this.#index ? -1 : 0
        const oldIndex = this.#index
        const onLoad = detail => {
            this.sections[oldIndex]?.unload?.()
            this.setStyles(this.#styles)
            this.dispatchEvent(new CustomEvent('load', { detail }))
        }
        // [shuge] 空章节（空文件 / zip 缺条目）没有内容可显示，#display 会返回
        // false。沿原方向跳过，最多走完整本书——否则用户会卡在这种过渡章节上：
        // 以前的表现是「翻到下一章却跳回上一章开头」，然后怎么也翻不过去。
        let target = index
        let targetAnchor = anchor
        for (let step = 0; step <= this.sections.length; step++) {
            const section = this.sections[target]
            if (!section) return
            const ok = target === this.#index
                ? await this.#display({ index: target, anchor: targetAnchor, select })
                : await this.#display(Promise.resolve(section.load())
                    .then(src => ({ index: target, src, anchor: targetAnchor, onLoad, select }))
                    .catch(e => {
                        console.warn(e)
                        console.warn(new Error(`Failed to load section ${target}`))
                        return null
                    }))
            if (ok) return
            if (!dir) return
            const next = this.#adjacentIndex(dir, target)
            if (next == null) return
            target = next
            // 被跳过的章节没有可用锚点，落点按方向取章首 / 章末
            targetAnchor = dir > 0 ? () => 0 : () => 1
            select = false
        }
    }
    async goTo(target) {
        if (this.#locked) return
        const resolved = await target
        if (this.#canGoToIndex(resolved.index)) return this.#goTo(resolved)
    }
    #scrollPrev(distance) {
        if (!this.#primaryView) return true
        if (this.scrolled) {
            // [shuge] 连续滚动：视口内还有内容就滚一屏（返回 promise，
            // #turnPage 视为「没到书头，不用 goTo」）
            if (this.start > 0) return this.#scrollTo(
                Math.max(0, this.start - (distance ?? this.size)), null, true)
            // 已滚到已加载内容顶部：先补载上一章，再往上一屏
            const first = this.#sortedViews[0]?.[0]
            const prevIdx = first != null
                ? this.#adjacentIndex(-1, first) : this.#adjacentIndex(-1)
            if (prevIdx != null) return this.#loadAdjacentSection(prevIdx)
                .then(() => this.#scrollTo(
                    Math.max(0, this.start - (distance ?? this.size)), null, true))
                .catch(() => { /* 加载失败停住即可 */ })
            return true // 真正的书头
        }
        if (this.atStart) return
        const page = this.page - 1
        return this.#scrollToPage(page, 'page', true).then(() => page <= 0)
    }
    #scrollNext(distance) {
        if (!this.#primaryView) return true
        if (this.scrolled) {
            const max = this.#renderedViewSize - this.size
            if (this.end < max - 2) return this.#scrollTo(
                Math.min(max, this.start + (distance ?? this.size)), null, true)
            // 已滚到已加载内容底部：先补载下一章，再往下一屏
            const last = this.#sortedViews[this.#sortedViews.length - 1]?.[0]
            const nextIdx = last != null
                ? this.#adjacentIndex(1, last) : this.#adjacentIndex(1)
            if (nextIdx != null) return this.#loadAdjacentSection(nextIdx)
                .then(() => {
                    const max2 = this.#renderedViewSize - this.size
                    if (this.end < max2 - 2) return this.#scrollTo(
                        Math.min(max2, this.start + (distance ?? this.size)), null, true)
                })
                .catch(() => { /* 加载失败停住即可 */ })
            return true // 真正的书尾
        }
        if (this.atEnd) return
        const page = this.page + 1
        const pages = this.pages
        return this.#scrollToPage(page, 'page', true).then(() => page >= pages - 1)
    }
    get atStart() {
        // [shuge] 滚动模式：容器滚到顶且第一个已加载视图之前再无章节
        if (this.scrolled) {
            const first = this.#sortedViews[0]?.[0]
            return this.start <= 0
                && this.#adjacentIndex(-1, first ?? this.#index) == null
        }
        return this.#adjacentIndex(-1) == null && this.page <= 1
    }
    get atEnd() {
        // [shuge] 滚动模式：滚到已加载内容底部且最后一个视图之后再无章节
        if (this.scrolled) {
            const last = this.#sortedViews[this.#sortedViews.length - 1]?.[0]
            return this.#renderedViewSize - this.end <= 2
                && this.#adjacentIndex(1, last ?? this.#index) == null
        }
        return this.#adjacentIndex(1) == null && this.page >= this.pages - 2
    }
    #adjacentIndex(dir, from = this.#index) {
        for (let index = from + dir; this.#canGoToIndex(index); index += dir)
            if (this.sections[index]?.linear !== 'no') return index
    }
    async #turnPage(dir, distance) {
        if (this.#locked) return
        this.#locked = true
        try {
            const prev = dir === -1
            const shouldGo = await (prev ? this.#scrollPrev(distance) : this.#scrollNext(distance))
            if (shouldGo) await this.#goTo({
                index: this.#adjacentIndex(dir),
                anchor: prev ? () => 1 : () => 0,
            })
            if (shouldGo || !this.hasAttribute('animated')) await wait(100)
        } finally {
            // [shuge] 链路里任何一步抛异常都不能让 #locked 永久卡死
            this.#locked = false
        }
    }
    prev(distance) {
        return this.#turnPage(-1, distance)
    }
    next(distance) {
        return this.#turnPage(1, distance)
    }
    prevSection() {
        return this.goTo({ index: this.#adjacentIndex(-1) })
    }
    nextSection() {
        return this.goTo({ index: this.#adjacentIndex(1) })
    }
    firstSection() {
        const index = this.sections.findIndex(section => section.linear !== 'no')
        return this.goTo({ index })
    }
    lastSection() {
        const index = this.sections.findLastIndex(section => section.linear !== 'no')
        return this.goTo({ index })
    }
    getContents() {
        // [shuge] 多视图：返回所有已加载章节（搜索/标注/TTS 逐文档遍历）
        if (this.scrolled) {
            const out = []
            for (const [index, view] of this.#sortedViews)
                if (view.document)
                    out.push({ index, overlayer: view.overlayer, doc: view.document })
            return out
        }
        if (this.#view) return [{
            index: this.#index,
            overlayer: this.#view.overlayer,
            doc: this.#view.document,
        }]
        return []
    }
    setStyles(styles) {
        this.#styles = styles
        const applyTo = doc => {
            const $$styles = this.#styleMap.get(doc)
            if (!$$styles) return
            const [$beforeStyle, $style] = $$styles
            if (Array.isArray(styles)) {
                const [beforeStyle, style] = styles
                $beforeStyle.textContent = beforeStyle
                $style.textContent = style
            } else $style.textContent = styles
        }
        // [shuge] 多视图：夜读/字号切换时所有已加载章节同步换样式
        if (this.scrolled) {
            for (const [, view] of this.#views)
                if (view.document) applyTo(view.document)
        } else applyTo(this.#view?.document)

        // NOTE: needs `requestAnimationFrame` in Chromium
        requestAnimationFrame(() => {
            const doc = this.#primaryView?.document ?? this.#view?.document
            if (doc) this.#background.style.background = getBackground(doc)
        })

        // needed because the resize observer doesn't work in Firefox
        const views = this.scrolled ? [...this.#views.values()] : [this.#view]
        for (const view of views)
            view?.document?.fonts?.ready?.then(() => view.expand())
    }
    focusView() {
        this.#view.document.defaultView.focus()
    }
    destroy() {
        this.#observer.unobserve(this)
        // [shuge] 关书时取消未落地的兜底重锚，别在已销毁的实例上再碰滚动位置
        clearTimeout(this.#pendingReAnchor)
        this.#pendingReAnchor = null
        // [shuge] 多视图：全部销毁并回收章节内容
        for (const [index] of [...this.#views]) this.#destroyView(index)
        if (this.#view) {
            this.#view.destroy()
            this.#view = null
        }
        this.sections[this.#index]?.unload?.()
        this.#mediaQuery.removeEventListener('change', this.#mediaQueryListener)
    }
}

customElements.define('foliate-paginator', Paginator)
