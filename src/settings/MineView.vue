<script setup lang="ts">
import { navigate } from '../router'
import { APP_NAME } from '../appinfo'
import { APP_VERSION } from '../version'
import SettingsCats from './SettingsCats.vue'

/**
 * 「我的」页：三页导航的第三页。
 * 之前自己写了一套「卡片+开关」，跟设置页的编号分类列表对不上，视觉突兀。
 * 现在直接复用设置页同一套编号列表（SettingsCats），风格严格一致。
 * 订阅源开关与 AI 配置都收进「06 订阅源」分类里（见 SettingsView 的 feeds section）。
 */

const SECTIONS = [
  { key: 'theme', no: '01', label: '主题' },
  { key: 'shelf', no: '02', label: '书架' },
  { key: 'sync', no: '03', label: '同步' },
  { key: 'meta', no: '04', label: '标签、评分与评论' },
  { key: 'community', no: '05', label: '社区' },
  { key: 'feeds', no: '06', label: '订阅源' },
  { key: 'about', no: '07', label: '关于' },
] as const

const open = (key: string): void => navigate(`/settings/${key}`)
</script>

<template>
  <div class="mine">
    <header class="topbar">
      <h1 class="topbar__title">我的</h1>
    </header>

    <div class="scroll-y mine__scroll">
      <SettingsCats :sections="SECTIONS" :open="open" />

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
  /* 底部留白：给浮在上面的底栏（约 54px + 安全区）留位，末尾说明不压在按钮后面 */
  padding: 10px 16px calc(78px + var(--safe-bottom));
}
.note {
  margin: 18px 2px 0;
  font-size: 11.5px;
  line-height: 1.7;
  color: var(--text-3);
  text-align: center;
}
</style>
