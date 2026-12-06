<script setup lang="ts">
import { computed } from 'vue'
import { ChevronRight, Sparkles } from 'lucide-vue-next'
import { navigate } from '../router'
import { feedEnabled } from '../feeds/store'
import { aiConfig, aiConfigured } from '../feeds/ai'
import { APP_NAME } from '../appinfo'
import { APP_VERSION } from '../version'

/**
 * 「我的」页：三页导航的第三页。
 * 承载原设置入口 + 订阅源功能开关 + AI 设置。
 * 点分类进原有设置二级页（路由不变，仍走 /settings/:section）。
 */

const SECTIONS = [
  { key: 'theme', no: '01', label: '主题' },
  { key: 'shelf', no: '02', label: '书架' },
  { key: 'sync', no: '03', label: '同步' },
  { key: 'meta', no: '04', label: '标签、评分与评论' },
  { key: 'community', no: '05', label: '社区' },
  { key: 'about', no: '06', label: '关于' },
] as const

const open = (key: string): void => navigate(`/settings/${key}`)

const aiSummary = computed(() =>
  aiConfigured()
    ? `${aiConfig.model} · 已连接`
    : '未配置：填端点、key 和模型后可用「AI 生成订阅源」',
)
</script>

<template>
  <div class="mine">
    <header class="topbar">
      <h1 class="topbar__title">我的</h1>
    </header>

    <div class="scroll-y mine__scroll">
      <!-- 订阅源功能开关 -->
      <section class="card">
        <label class="row row--switch">
          <span class="row__main">
            <span class="row__name">订阅源</span>
            <span class="row__note">开启后在底部导航显示「订阅源」页</span>
          </span>
          <input v-model="feedEnabled.value" class="toggle" type="checkbox" />
        </label>
        <p v-if="feedEnabled.value" class="hint hint--tight">
          订阅源会联网拉取你订阅的站点（和评分查询一样走原生请求，内容只存本机）。
        </p>
      </section>

      <!-- AI 设置 -->
      <section v-if="feedEnabled.value" class="card">
        <button class="row row--btn" type="button" @click="navigate('/settings/ai')">
          <span class="row__main">
            <span class="row__name row__name--icon">
              <Sparkles :size="16" :stroke-width="1.8" /> AI 设置
            </span>
            <span class="row__note">{{ aiSummary }}</span>
          </span>
          <ChevronRight class="row__arrow" :size="18" :stroke-width="1.8" />
        </button>
      </section>

      <!-- 设置分类 -->
      <nav class="card cats">
        <button
          v-for="s in SECTIONS"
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

      <p class="note">
        {{ APP_NAME }} v{{ APP_VERSION }} · 本地优先：书籍与订阅内容都存在手机里，不上传。
      </p>
    </div>
  </div>
</template>

<style scoped>
.mine {
  display: flex;
  flex-direction: column;
  height: 100%;
}
.mine__scroll {
  flex: 1;
  padding: 10px 16px calc(24px + var(--safe-bottom));
}
.card {
  margin-bottom: 14px;
  padding: 6px 15px;
  border-radius: var(--radius-lg);
  background: var(--surface);
  border: 1px solid var(--line);
}
[data-scheme='dark'] .card {
  background: transparent;
}
.cats {
  padding: 0;
  overflow: hidden;
}
.cat {
  display: flex;
  align-items: center;
  gap: 12px;
  width: 100%;
  min-height: 60px;
  padding: 0 2px;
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
.cat__arrow {
  flex: none;
  color: var(--text-3);
}
.row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  width: 100%;
  min-height: 52px;
  font-size: 14px;
  text-align: left;
  color: var(--text);
}
.row--btn:active {
  opacity: 0.6;
}
.row--switch {
  cursor: pointer;
  -webkit-tap-highlight-color: transparent;
}
.row__main {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.row__name {
  font-size: 14px;
  color: var(--text);
}
.row__name--icon {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.row__note {
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--text-3);
}
.row__arrow {
  flex: none;
  color: var(--text-3);
}
.toggle {
  flex: none;
  width: 22px;
  height: 22px;
  accent-color: var(--accent);
}
.hint--tight {
  margin: 0 0 8px;
  font-size: 11.5px;
  line-height: 1.6;
  color: var(--text-3);
}
.note {
  margin: 18px 2px 0;
  font-size: 11.5px;
  line-height: 1.7;
  color: var(--text-3);
  text-align: center;
}
</style>
