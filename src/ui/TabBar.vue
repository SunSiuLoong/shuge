<script setup lang="ts">
import { BookOpen, Rss, User } from 'lucide-vue-next'
import { computed } from 'vue'
import { route, navigate } from '../router'
import { feedEnabled } from '../feeds/store'

/**
 * 底部三页导航：书架 / 订阅源 / 我的。
 * 只在三个顶级页显示；阅读页、设置页、订阅源详情/管理页不显示（沉浸）。
 * 订阅源开关关掉时不显示中间那格（回到两页：书架 / 我的）。
 */

const TABS = computed(() => {
  const base = [{ key: 'shelf', label: '书架', icon: BookOpen, path: '/' }]
  if (feedEnabled.value) {
    base.push({ key: 'feeds', label: '订阅源', icon: Rss, path: '/feeds' })
  }
  base.push({ key: 'mine', label: '我的', icon: User, path: '/mine' })
  return base
})

const active = computed<string>(() => {
  const r = route.value
  if (r.name === 'shelf' || r.name === 'reader') return 'shelf'
  if (r.name === 'feeds' || r.name === 'feed' || r.name === 'feedManage') return 'feeds'
  if (r.name === 'mine' || r.name === 'settings' || r.name === 'about') return 'mine'
  return 'shelf'
})

const go = (path: string): void => navigate(path)
</script>

<template>
  <nav class="tabbar">
    <button
      v-for="t in TABS"
      :key="t.key"
      class="tab"
      :class="{ 'is-active': active === t.key }"
      type="button"
      @click="go(t.path)"
    >
      <component :is="t.icon" class="tab__icon" :size="22" :stroke-width="1.7" />
      <span class="tab__label">{{ t.label }}</span>
    </button>
  </nav>
</template>

<style scoped>
.tabbar {
  display: flex;
  align-items: stretch;
  padding-bottom: var(--safe-bottom);
  /* [shuge] 浮在内容之上的一层（配合 m3e.css 的毛玻璃）：
     不在这里铺实底，滚动时页面内容从按钮后面穿过去，由外观样式决定给不给 blur */
  position: relative;
  z-index: 40;
}

.tab {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 3px;
  min-height: 54px;
  padding: 6px 0 4px;
  color: var(--text-3);
  transition: color var(--dur) var(--ease);
}

.tab__icon {
  flex: none;
}

.tab__label {
  font-size: 10.5px;
  letter-spacing: 0.02em;
}

.tab.is-active {
  color: var(--accent);
}

.tab:active {
  opacity: 0.6;
}
</style>
