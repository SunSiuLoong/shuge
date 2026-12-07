<script setup lang="ts">
import { ChevronRight } from 'lucide-vue-next'

/**
 * 编号分类列表——「我的」页和设置页共用的第一层列表。
 * 抽成组件是为了两处**风格严格一致**：之前「我的」页自己写了一套
 * 卡片+开关，跟设置页的编号列表对不上，视觉上很突兀。
 * 只负责「列分类、点进去」，具体每类的内容由各页的二级视图渲染。
 */
defineProps<{
  sections: ReadonlyArray<{ key: string; no: string; label: string }>
  open: (key: string) => void
}>()
</script>

<template>
  <nav class="cats-card">
    <button
      v-for="s in sections"
      :key="s.key"
      class="cat"
      type="button"
      @click="open(s.key)"
    >
      <span class="cat__no">{{ s.no }}</span>
      <span class="cat__name">{{ s.label }}</span>
      <ChevronRight class="cat__arrow" :size="18" :stroke-width="1.8" />
    </button>
  </nav>
</template>

<style scoped>
/* 容器面借 .card（外观切换时自动跟玻璃/纸面），只去掉内边距让行贴边。
   名字用 cats-card 不叫 card，避免和设置页里真正的 .card 内容卡混淆。
   [shuge] 底色掺一层极淡的强调色：纯 --surface（浅色）/透明（深色）下七个分类
   看着发灰、跟莫奈取色脱节，掺 accent 后整块卡随壁纸主色走，仍是低对比容器面 */
.cats-card {
  padding: 0;
  overflow: hidden;
  border-radius: var(--radius-lg);
  background: color-mix(in srgb, var(--accent) 7%, var(--surface));
  border: 1px solid var(--line);
}
[data-scheme='dark'] .cats-card {
  background: color-mix(in srgb, var(--accent) 9%, transparent);
}

.cat {
  display: flex;
  align-items: center;
  gap: 12px;
  width: 100%;
  min-height: 60px;
  padding: 0 14px 0 16px;
  text-align: left;
  color: var(--text);
  transition: background-color var(--dur) var(--ease);
}

.cat + .cat {
  border-top: 1px solid var(--line);
}

.cat:active {
  background: color-mix(in srgb, var(--text) 8%, transparent);
}

.cat__no {
  flex: none;
  width: 20px;
  font-size: 10px;
  letter-spacing: 0.14em;
  font-variant-numeric: tabular-nums;
  color: var(--text-3);
}

.cat__name {
  flex: 1;
  font-family: var(--font-serif);
  font-size: 15.5px;
  letter-spacing: 0.02em;
}

/* 经典外观（非玻璃/纸面）下分类名换回无衬线加粗，跟设置页其它标题一致 */
[data-style='classic'] .cat__name {
  font-family: var(--font-ui);
  font-weight: 700;
  letter-spacing: 0.01em;
}

.cat__arrow {
  flex: none;
  color: var(--text-3);
}
</style>
