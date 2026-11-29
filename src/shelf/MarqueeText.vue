<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'

/**
 * [shuge] 单行文本溢出滚动（跑马灯），供书卡书名/作者使用。
 * 性能约束（书架一屏可能渲染几十张卡片，缺一不可）：
 * 1. 只在文本真溢出时才挂动画（挂载/文本变化时量一次 + 字体加载完补量一次）；
 * 2. 只在视口内滚（IntersectionObserver，滚出屏幕暂停）；
 * 3. 书架滚动时暂停（scroll 捕获监听，停稳 180ms 后恢复）；
 * 4. 延迟 2 秒起滚：先静态展示，再开始来回滚动；
 * 5. 尊重系统「减少动态效果」设置。
 * 动画只动 transform，走合成器线程，不触发重排重绘。
 */
const props = defineProps<{ text: string }>()

const host = ref<HTMLElement | null>(null)
const inner = ref<HTMLElement | null>(null)

const overflowing = ref(false)
const shift = ref(0) // 溢出像素数 = 滚动终点
const duration = ref(6) // 一个来回的秒数
const inView = ref(false)
const scrollPaused = ref(false)
const started = ref(false) // 2 秒延迟起滚

const reducedMotion =
  typeof matchMedia === 'function' &&
  matchMedia('(prefers-reduced-motion: reduce)').matches

let io: IntersectionObserver | null = null
let scrollTimer: number | undefined
let startTimer: number | undefined

/** 量溢出：文本宽度超出容器才算滚，结尾留 8px 间隙不至于顶边 */
function measure() {
  const el = host.value
  const sp = inner.value
  if (!el || !sp) return
  const over = Math.ceil(sp.getBoundingClientRect().width - el.clientWidth)
  if (over > 2) {
    overflowing.value = true
    shift.value = over + 8
    // 移动速度约 24px/s；关键帧里约 75% 时间在移动，折算成整周期时长。
    // 最短 6 秒，避免轻微溢出的卡片来回抽动
    duration.value = Math.max(6, (shift.value / 24) * 1.34)
  } else {
    overflowing.value = false
    started.value = false
  }
}

function onScrollCapture() {
  if (!overflowing.value) return
  scrollPaused.value = true
  window.clearTimeout(scrollTimer)
  scrollTimer = window.setTimeout(() => {
    scrollPaused.value = false
  }, 180)
}

const playing = computed(
  () =>
    overflowing.value &&
    started.value &&
    inView.value &&
    !scrollPaused.value &&
    !reducedMotion,
)

const runStyle = computed(() => ({
  '--shift': `${shift.value}px`,
  'animation-duration': `${duration.value}s`,
  'animation-play-state': playing.value ? 'running' : 'paused',
}))

watch(
  () => props.text,
  () => measure(),
)

onMounted(() => {
  measure()
  // 字体就位后文本宽度可能变化（字体替换、首次加载），补量一次
  document.fonts?.ready.then(measure).catch(() => {})
  io = new IntersectionObserver(
    (entries) => {
      inView.value = entries[0]?.isIntersecting ?? false
    },
    { threshold: 0 },
  )
  if (host.value) io.observe(host.value)
  // scroll 事件不冒泡，但捕获阶段能到达 window，这样任何滚动容器（书架列表、页面）都能被监听到
  window.addEventListener('scroll', onScrollCapture, { capture: true, passive: true })
  startTimer = window.setTimeout(() => {
    started.value = true
  }, 2000)
})

onBeforeUnmount(() => {
  io?.disconnect()
  window.removeEventListener('scroll', onScrollCapture, { capture: true })
  window.clearTimeout(scrollTimer)
  window.clearTimeout(startTimer)
})
</script>

<template>
  <span ref="host" class="mq">
    <span
      ref="inner"
      class="mq__text"
      :class="{ 'mq__text--run': overflowing }"
      :style="overflowing ? runStyle : undefined"
      >{{ text }}</span
    >
  </span>
</template>

<style scoped>
.mq {
  display: block;
  min-width: 0;
  overflow: hidden;
}

.mq__text {
  display: inline-block;
  white-space: nowrap;
  vertical-align: top;
}

.mq__text--run {
  will-change: transform;
  animation: mq-slide linear infinite;
}

/* 来回滚动：到头停 15%、回起点停 10%，节奏接近老式车机/手表的跑马灯 */
@keyframes mq-slide {
  0%,
  6% {
    transform: translateX(0);
  }
  45%,
  60% {
    transform: translateX(calc(-1 * var(--shift)));
  }
  96%,
  100% {
    transform: translateX(0);
  }
}
</style>
