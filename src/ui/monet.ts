/**
 * 莫奈取色：取一个主色，把整屏的强调色换掉。
 *
 * 颜色来源有三条路（见 settings.monetSource）：
 * - system：手机系统壁纸的动态取色（Android 12+ Material You），默认；
 * - manual：自选色板；
 * - image ：用户自己选的图片。
 *
 * 早期版本从「最近读的那本书的封面」取色——已废弃：用户要的是整机一致的观感，
 * 换本书就换一套颜色反而乱。
 *
 * 取不到色（非原生壳、系统低于 12、图片解码失败）时退回 settings.monetHex，
 * 不会让界面变成没有强调色的灰板。
 *
 * ---------------------------------------------------------------------------
 * 取色管线的分工（2025 本轮重写）：
 * 1. 主色提取（extractAccent）仍是本项目自己的 32×40 缩图 + 12 桶加权法，
 *    **不是**官方的 WSMeans / Celebi 量化，也没有实现官方 Score 排序。
 *    取舍：完整量化要移植 ~25KB 的 quantize 模块并对图片做多次迭代，代价高；
 *    书封/壁纸这种小图用桶加权取到的主色已经够用，所以保留原法。
 * 2. 主色 → 整屏配色（md3Roles）走的是**官方算法**：HCT/CAM16 色彩空间 +
 *    TonalPalette 按 tone 取色 + TonalSpot 的浅/深角色映射，代码在下方
 *    「官方 HCT/CAM16 核心」区块，逐行移植自 material-foundation /
 *    material-color-utilities（Apache License 2.0），版权与许可声明随代码保留。
 *    来源：https://github.com/material-foundation/material-color-utilities
 *
 * 【许可留痕 · 重要】下方「官方 HCT/CAM16 核心」区块属于**逐函数移植官方源码**，
 * 不是「借鉴思路后自行实现」，因此完整保留 Google 的 Apache 2.0 署名与许可声明。
 * 相对官方 TypeScript 源码，本项目的**修改点**如下（均为适配本项目，非功能性改写）：
 *   a) 官方按 ESM 多文件组织（utils/hct/palettes/scheme），此处合并进单文件、
 *      去掉跨文件 import，并加 TypeScript 显式类型注解；
 *   b) 只取取色链路所需部分：未移植 quantize（Wu/WSMeans/Celebi）、score、
 *      contrast 的 ContrastCurve 类（角色 tone 按 contrastLevel=0 固定为数值）、
 *      blend/temperature/dislike 等无关组件；
 *   c) 裁掉未用到的便捷重载：Cam16 的 distance/fromJch/fromUcs，HctSolver 的
 *      solveToCam，Hct 的 hue/chroma/tone setter 与 setInternalState（此处只读）；
 *      保留的核心计算式与常量（矩阵、CRITICAL_PLANES）与官方逐字一致；
 *   d) md3Roles 及其下方角色→令牌映射、applyMonet/applyRoles 是本项目自有代码：
 *      把官方 TonalSpot 的五组 TonalPalette 与 MaterialDynamicColors 的 tone 表
 *      映射到书阁自己的 --md-* / --accent 令牌，非官方源码复制。
 * 三套主题中，classic（极简）与 glass（液态玻璃）均为**本项目独立 CSS 实现**：
 *   - classic 只用独立 CSS 按 wizos/lightink（GPL-3.0）的配色/留白/字重做视觉语言
 *     提炼，未复制其 Kotlin/XML/图片/字体，未加 GPL 头，未将书阁声明为 GPL；
 *   - glass 只借鉴 huangder/Lumi_Books 与 Kyant0/AndroidLiquidGlass（均 Apache 2.0）
 *     的视觉思路（blur/saturate/高光内描边），未复制其 Compose/Kotlin 代码或截图资源，
 *     未对外声称官方或移植。
 * 官方仓库 / 许可核查见交付回传，不写进 App 对外文案。
 */

import type { MonetChroma } from '../settings'

export interface MonetColor {
  h: number
  s: number
  l: number
}

const DEFAULT_COLOR: MonetColor = { h: 14, s: 58, l: 44 }

const clamp = (v: number, min: number, max: number): number => Math.min(max, Math.max(min, v))

const rgbToHsl = (r: number, g: number, b: number): [number, number, number] => {
  const rr = r / 255
  const gg = g / 255
  const bb = b / 255
  const max = Math.max(rr, gg, bb)
  const min = Math.min(rr, gg, bb)
  const l = (max + min) / 2
  if (max === min) return [0, 0, l * 100]
  const d = max - min
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
  let h: number
  if (max === rr) h = ((gg - bb) / d + (gg < bb ? 6 : 0)) / 6
  else if (max === gg) h = ((bb - rr) / d + 2) / 6
  else h = ((rr - gg) / d + 4) / 6
  return [h * 360, s * 100, l * 100]
}

export const hslCss = (c: MonetColor, alpha?: number): string =>
  alpha == null
    ? `hsl(${Math.round(c.h)} ${Math.round(c.s)}% ${Math.round(c.l)}%)`
    : `hsl(${Math.round(c.h)} ${Math.round(c.s)}% ${Math.round(c.l)}% / ${alpha})`

/**
 * 抽主色：缩到 32×40 后按色相分 12 桶，取「饱和 × 中间亮度」权重最高的一桶。
 * 直接取平均色会得到一片灰——书封上大量留白和黑字会把均值拉平。
 * 见文件头的取舍说明：这是本项目的轻量量化，非官方 WSMeans/Celebi。
 */
export const extractAccent = async (blob: Blob): Promise<MonetColor | null> => {
  let bitmap: ImageBitmap | null = null
  try {
    bitmap = await createImageBitmap(blob)
    const W = 32
    const H = 40
    const canvas = document.createElement('canvas')
    canvas.width = W
    canvas.height = H
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (!ctx) return null
    ctx.drawImage(bitmap, 0, 0, W, H)
    const { data } = ctx.getImageData(0, 0, W, H)
    const buckets = new Map<number, { w: number; h: number; s: number; l: number }>()
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] < 200) continue
      const [h, s, l] = rgbToHsl(data[i], data[i + 1], data[i + 2])
      // 近黑、近白、纯灰不参与：它们做强调色要么看不见，要么像没上色
      if (l < 12 || l > 92 || s < 10) continue
      const key = Math.round(h / 30) % 12
      const weight = (s / 100) * (1 - Math.abs(l - 50) / 60)
      if (weight <= 0) continue
      const b = buckets.get(key)
      if (b) {
        b.w += weight
        b.h += h * weight
        b.s += s * weight
        b.l += l * weight
      } else {
        buckets.set(key, { w: weight, h: h * weight, s: s * weight, l: l * weight })
      }
    }
    let best: { w: number; h: number; s: number; l: number } | null = null
    for (const b of buckets.values()) {
      if (!best || b.w > best.w) best = b
    }
    if (!best || best.w <= 0) return null
    return { h: best.h / best.w, s: best.s / best.w, l: best.l / best.w }
  } catch {
    return null
  } finally {
    bitmap?.close?.()
  }
}

const hslToRgb = (c: MonetColor): [number, number, number] => {
  const h = ((c.h % 360) + 360) % 360 / 360
  const s = c.s / 100
  const l = c.l / 100
  if (s === 0) {
    const v = Math.round(l * 255)
    return [v, v, v]
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s
  const p = 2 * l - q
  const hue = (t: number): number => {
    let tt = t
    if (tt < 0) tt += 1
    if (tt > 1) tt -= 1
    if (tt < 1 / 6) return p + (q - p) * 6 * tt
    if (tt < 1 / 2) return q
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6
    return p
  }
  return [
    Math.round(hue(h + 1 / 3) * 255),
    Math.round(hue(h) * 255),
    Math.round(hue(h - 1 / 3) * 255),
  ]
}

/** WCAG 相对亮度，用来判断「白字压这个底色」够不够 */
const relLum = (c: MonetColor): number => {
  const [r, g, b] = hslToRgb(c).map((v) => {
    const x = v / 255
    return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4)
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

/**
 * 把取到的色压进「能当强调色」的区间。
 *
 * 两种明暗里 accent 的用途不同，约束也不同：
 * - 浅色：accent 主要当底色，上面压白字（主按钮、徽标），所以亮度要够低
 * - 深色：accent 主要当文字/线条压在近黑底上，亮度要够高；
 *   这时按钮上的字改用 --on-accent（近黑），不再是白字
 * 两边都按 WCAG 的亮度反推，而不是凭 HSL 的 L 猜——绿色在同样 L 下亮度远高于蓝色。
 */
const usable = (c: MonetColor, dark: boolean): MonetColor => {
  const s = clamp(c.s, 34, 72)
  if (dark) {
    let l = clamp(c.l, 44, 56)
    let guard = 0
    // 按最浅的那层底来算：#282c30（浮层面板 surface）比页面底色 #16181a 亮，
    // 只按 #16181a 过关的话，弹层里的选中文字会掉到 4.38。
    // 对 #282c30 达到 4.5:1 需要 relLum ≥ 0.294。
    while (guard < 24 && relLum({ h: c.h, s, l }) < 0.294) {
      l += 2
      guard += 1
    }
    return { h: c.h, s, l: Math.min(80, l) }
  }
  let l = clamp(c.l, 34, 46)
  let guard = 0
  // 白字要 4.5:1，底色 relLum 必须 ≤ 0.183
  while (guard < 24 && 1.05 / (relLum({ h: c.h, s, l }) + 0.05) < 4.5) {
    l -= 2
    guard += 1
  }
  return { h: c.h, s, l: Math.max(18, l) }
}

/**
 * 生成莫奈式背景晕染：主色两侧各偏 45° 的两个低饱和色，
 * 三个大半径径向渐变叠在底色上。刻意压低不透明度，正文区域不抢字。
 */
const washOf = (c: MonetColor, dark: boolean): string => {
  const a = dark ? 0.26 : 0.3
  const c1 = hslCss({ h: c.h, s: clamp(c.s * 0.82, 26, 60), l: dark ? 34 : 74 }, a)
  const c2 = hslCss(
    { h: (c.h + 48) % 360, s: clamp(c.s * 0.7, 20, 52), l: dark ? 30 : 78 },
    a * 0.85,
  )
  const c3 = hslCss(
    { h: (c.h + 312) % 360, s: clamp(c.s * 0.66, 18, 48), l: dark ? 28 : 80 },
    a * 0.8,
  )
  return [
    `radial-gradient(120% 80% at 12% 0%, ${c1} 0%, transparent 62%)`,
    `radial-gradient(100% 70% at 92% 12%, ${c2} 0%, transparent 58%)`,
    `radial-gradient(120% 90% at 50% 100%, ${c3} 0%, transparent 60%)`,
  ].join(',')
}

/* ===========================================================================
 * 官方 HCT/CAM16 核心
 * ---------------------------------------------------------------------------
 * @license
 * Copyright 2021 Google LLC
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *      http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 *
 * 移植自 material-foundation/material-color-utilities（Apache 2.0）：
 *   typescript/utils/{math_utils,color_utils}.ts
 *   typescript/hct/{viewing_conditions,cam16,hct,hct_solver}.ts
 *   typescript/palettes/tonal_palette.ts
 * 只取「颜色转换 → HCT → tonal palette → 按 tone 取色」所需的部分，
 * 未移植 quantize（WSMeans/Celebi/Wu）与 score，理由见文件头取舍说明。
 * 数值常量（矩阵、CRITICAL_PLANES 等）逐项照搬，保证与官方取色一致。
 * =========================================================================== */

const signum = (n: number): number => (n < 0 ? -1 : n > 0 ? 1 : 0)
const lerp = (start: number, stop: number, amount: number): number =>
  (1 - amount) * start + amount * stop
const clampInt = (min: number, max: number, input: number): number =>
  Math.min(max, Math.max(min, input))
const sanitizeDegreesDouble = (degrees: number): number => {
  degrees = degrees % 360
  return degrees < 0 ? degrees + 360 : degrees
}
const matrixMultiply = (row: number[], matrix: number[][]): number[] => [
  row[0] * matrix[0][0] + row[1] * matrix[0][1] + row[2] * matrix[0][2],
  row[0] * matrix[1][0] + row[1] * matrix[1][1] + row[2] * matrix[1][2],
  row[0] * matrix[2][0] + row[1] * matrix[2][1] + row[2] * matrix[2][2],
]

const SRGB_TO_XYZ = [
  [0.41233895, 0.35762064, 0.18051042],
  [0.2126, 0.7152, 0.0722],
  [0.01932141, 0.11916382, 0.95034478],
]
const XYZ_TO_SRGB = [
  [3.2413774792388685, -1.5376652402851851, -0.49885366846268053],
  [-0.9691452513005321, 1.8758853451067872, 0.04156585616912061],
  [0.05562093689691305, -0.20395524564742123, 1.0571799111220335],
]
const WHITE_POINT_D65 = [95.047, 100.0, 108.883]

const argbFromRgb = (red: number, green: number, blue: number): number =>
  ((255 << 24) | ((red & 255) << 16) | ((green & 255) << 8) | (blue & 255)) >>> 0
const redFromArgb = (argb: number): number => (argb >> 16) & 255
const greenFromArgb = (argb: number): number => (argb >> 8) & 255
const blueFromArgb = (argb: number): number => argb & 255
const linearized = (rgb: number): number => {
  const n = rgb / 255
  return n <= 0.040449936 ? n / 12.92 * 100 : Math.pow((n + 0.055) / 1.055, 2.4) * 100
}
const delinearized = (rgb: number): number => {
  const n = rgb / 100
  const out = n <= 0.0031308 ? n * 12.92 : 1.055 * Math.pow(n, 1 / 2.4) - 0.055
  return clampInt(0, 255, Math.round(out * 255))
}
const labF = (t: number): number => {
  const e = 216 / 24389
  const kappa = 24389 / 27
  return t > e ? Math.pow(t, 1 / 3) : (kappa * t + 16) / 116
}
const labInvf = (ft: number): number => {
  const e = 216 / 24389
  const kappa = 24389 / 27
  const ft3 = ft * ft * ft
  return ft3 > e ? ft3 : (116 * ft - 16) / kappa
}
const yFromLstar = (lstar: number): number => 100 * labInvf((lstar + 16) / 116)
const lstarFromY = (y: number): number => labF(y / 100) * 116 - 16
const xyzFromArgb = (argb: number): number[] =>
  matrixMultiply(
    [linearized(redFromArgb(argb)), linearized(greenFromArgb(argb)), linearized(blueFromArgb(argb))],
    SRGB_TO_XYZ,
  )
const argbFromXyz = (x: number, y: number, z: number): number => {
  const linearR = XYZ_TO_SRGB[0][0] * x + XYZ_TO_SRGB[0][1] * y + XYZ_TO_SRGB[0][2] * z
  const linearG = XYZ_TO_SRGB[1][0] * x + XYZ_TO_SRGB[1][1] * y + XYZ_TO_SRGB[1][2] * z
  const linearB = XYZ_TO_SRGB[2][0] * x + XYZ_TO_SRGB[2][1] * y + XYZ_TO_SRGB[2][2] * z
  return argbFromRgb(delinearized(linearR), delinearized(linearG), delinearized(linearB))
}
const argbFromLinrgb = (linrgb: number[]): number =>
  argbFromRgb(delinearized(linrgb[0]), delinearized(linrgb[1]), delinearized(linrgb[2]))
const lstarFromArgb = (argb: number): number => 116 * labF(xyzFromArgb(argb)[1] / 100) - 16
const argbFromLstar = (lstar: number): number => {
  const component = delinearized(yFromLstar(lstar))
  return argbFromRgb(component, component, component)
}

class ViewingConditions {
  n: number
  aw: number
  nbb: number
  ncb: number
  c: number
  nc: number
  rgbD: number[]
  fl: number
  fLRoot: number
  z: number

  constructor(
    n: number, aw: number, nbb: number, ncb: number, c: number,
    nc: number, rgbD: number[], fl: number, fLRoot: number, z: number,
  ) {
    this.n = n
    this.aw = aw
    this.nbb = nbb
    this.ncb = ncb
    this.c = c
    this.nc = nc
    this.rgbD = rgbD
    this.fl = fl
    this.fLRoot = fLRoot
    this.z = z
  }

  static make(
    whitePoint: number[] = WHITE_POINT_D65,
    adaptingLuminance = 200 / Math.PI * yFromLstar(50) / 100,
    backgroundLstar = 50,
    surround = 2,
    discountingIlluminant = false,
  ): ViewingConditions {
    const rW = whitePoint[0] * 0.401288 + whitePoint[1] * 0.650173 + whitePoint[2] * -0.051461
    const gW = whitePoint[0] * -0.250268 + whitePoint[1] * 1.204414 + whitePoint[2] * 0.045854
    const bW = whitePoint[0] * -0.002079 + whitePoint[1] * 0.048952 + whitePoint[2] * 0.953127
    const f = 0.8 + surround / 10
    const c = f >= 0.9 ? lerp(0.59, 0.69, (f - 0.9) * 10) : lerp(0.525, 0.59, (f - 0.8) * 10)
    let d = discountingIlluminant
      ? 1
      : f * (1 - (1 / 3.6) * Math.exp((-adaptingLuminance - 42) / 92))
    d = d > 1 ? 1 : d < 0 ? 0 : d
    const nc = f
    const rgbD = [
      d * (100 / rW) + 1 - d,
      d * (100 / gW) + 1 - d,
      d * (100 / bW) + 1 - d,
    ]
    const k = 1 / (5 * adaptingLuminance + 1)
    const k4 = k * k * k * k
    const k4F = 1 - k4
    const fl = k4 * adaptingLuminance + 0.1 * k4F * k4F * Math.cbrt(5 * adaptingLuminance)
    const n = yFromLstar(backgroundLstar) / whitePoint[1]
    const z = 1.48 + Math.sqrt(n)
    const nbb = 0.725 / Math.pow(n, 0.2)
    const ncb = nbb
    const rgbAFactors = [
      Math.pow(fl * rgbD[0] * rW / 100, 0.42),
      Math.pow(fl * rgbD[1] * gW / 100, 0.42),
      Math.pow(fl * rgbD[2] * bW / 100, 0.42),
    ]
    const rgbA = [
      400 * rgbAFactors[0] / (rgbAFactors[0] + 27.13),
      400 * rgbAFactors[1] / (rgbAFactors[1] + 27.13),
      400 * rgbAFactors[2] / (rgbAFactors[2] + 27.13),
    ]
    const aw = (2 * rgbA[0] + rgbA[1] + 0.05 * rgbA[2]) * nbb
    return new ViewingConditions(n, aw, nbb, ncb, c, nc, rgbD, fl, Math.pow(fl, 0.25), z)
  }

  static readonly DEFAULT: ViewingConditions = ViewingConditions.make()
}

class Cam16 {
  hue: number
  chroma: number
  j: number
  q: number
  m: number
  s: number
  jstar: number
  astar: number
  bstar: number

  constructor(
    hue: number, chroma: number, j: number, q: number,
    m: number, s: number, jstar: number, astar: number, bstar: number,
  ) {
    this.hue = hue
    this.chroma = chroma
    this.j = j
    this.q = q
    this.m = m
    this.s = s
    this.jstar = jstar
    this.astar = astar
    this.bstar = bstar
  }

  static fromInt(argb: number): Cam16 {
    return Cam16.fromIntInViewingConditions(argb, ViewingConditions.DEFAULT)
  }

  static fromIntInViewingConditions(argb: number, vc: ViewingConditions): Cam16 {
    const red = (argb & 0x00ff0000) >> 16
    const green = (argb & 0x0000ff00) >> 8
    const blue = argb & 0x000000ff
    const redL = linearized(red)
    const greenL = linearized(green)
    const blueL = linearized(blue)
    const x = 0.41233895 * redL + 0.35762064 * greenL + 0.18051042 * blueL
    const y = 0.2126 * redL + 0.7152 * greenL + 0.0722 * blueL
    const z = 0.01932141 * redL + 0.11916382 * greenL + 0.95034478 * blueL
    const rC = 0.401288 * x + 0.650173 * y - 0.051461 * z
    const gC = -0.250268 * x + 1.204414 * y + 0.045854 * z
    const bC = -0.002079 * x + 0.048952 * y + 0.953127 * z
    const rD = vc.rgbD[0] * rC
    const gD = vc.rgbD[1] * gC
    const bD = vc.rgbD[2] * bC
    const rAF = Math.pow(vc.fl * Math.abs(rD) / 100, 0.42)
    const gAF = Math.pow(vc.fl * Math.abs(gD) / 100, 0.42)
    const bAF = Math.pow(vc.fl * Math.abs(bD) / 100, 0.42)
    const rA = signum(rD) * 400 * rAF / (rAF + 27.13)
    const gA = signum(gD) * 400 * gAF / (gAF + 27.13)
    const bA = signum(bD) * 400 * bAF / (bAF + 27.13)
    const a = (11 * rA - 12 * gA + bA) / 11
    const b = (rA + gA - 2 * bA) / 9
    const u = (20 * rA + 20 * gA + 21 * bA) / 20
    const p2 = (40 * rA + 20 * gA + bA) / 20
    const atanDegrees = Math.atan2(b, a) * 180 / Math.PI
    const hue = atanDegrees < 0 ? atanDegrees + 360 : atanDegrees >= 360 ? atanDegrees - 360 : atanDegrees
    const hueRadians = hue * Math.PI / 180
    const ac = p2 * vc.nbb
    const j = 100 * Math.pow(ac / vc.aw, vc.c * vc.z)
    const q = (4 / vc.c) * Math.sqrt(j / 100) * (vc.aw + 4) * vc.fLRoot
    const huePrime = hue < 20.14 ? hue + 360 : hue
    const eHue = 0.25 * (Math.cos(huePrime * Math.PI / 180 + 2) + 3.8)
    const p1 = (50000 / 13) * eHue * vc.nc * vc.ncb
    const t = p1 * Math.sqrt(a * a + b * b) / (u + 0.305)
    const alpha = Math.pow(t, 0.9) * Math.pow(1.64 - Math.pow(0.29, vc.n), 0.73)
    const c = alpha * Math.sqrt(j / 100)
    const m = c * vc.fLRoot
    const s = 50 * Math.sqrt(alpha * vc.c / (vc.aw + 4))
    const jstar = (1 + 100 * 0.007) * j / (1 + 0.007 * j)
    const mstar = Math.log(1 + 0.0228 * m) / 0.0228
    const astar = mstar * Math.cos(hueRadians)
    const bstar = mstar * Math.sin(hueRadians)
    return new Cam16(hue, c, j, q, m, s, jstar, astar, bstar)
  }

  static fromJchInViewingConditions(j: number, c: number, h: number, vc: ViewingConditions): Cam16 {
    const q = (4 / vc.c) * Math.sqrt(j / 100) * (vc.aw + 4) * vc.fLRoot
    const m = c * vc.fLRoot
    const alpha = c / Math.sqrt(j / 100)
    const s = 50 * Math.sqrt(alpha * vc.c / (vc.aw + 4))
    const hueRadians = h * Math.PI / 180
    const jstar = (1 + 100 * 0.007) * j / (1 + 0.007 * j)
    const mstar = Math.log(1 + 0.0228 * m) / 0.0228
    const astar = mstar * Math.cos(hueRadians)
    const bstar = mstar * Math.sin(hueRadians)
    return new Cam16(h, c, j, q, m, s, jstar, astar, bstar)
  }

  static fromUcsInViewingConditions(jstar: number, astar: number, bstar: number, vc: ViewingConditions): Cam16 {
    const m = Math.sqrt(astar * astar + bstar * bstar)
    const M = (Math.exp(m * 0.0228) - 1) / 0.0228
    const c = M / vc.fLRoot
    let h = Math.atan2(bstar, astar) * (180 / Math.PI)
    if (h < 0) h += 360
    const j = jstar / (1 - (jstar - 100) * 0.007)
    return Cam16.fromJchInViewingConditions(j, c, h, vc)
  }

  toInt(): number {
    return this.viewed(ViewingConditions.DEFAULT)
  }

  viewed(vc: ViewingConditions): number {
    const alpha = this.chroma === 0 || this.j === 0 ? 0 : this.chroma / Math.sqrt(this.j / 100)
    const t = Math.pow(alpha / Math.pow(1.64 - Math.pow(0.29, vc.n), 0.73), 1 / 0.9)
    const hRad = this.hue * Math.PI / 180
    const eHue = 0.25 * (Math.cos(hRad + 2) + 3.8)
    const ac = vc.aw * Math.pow(this.j / 100, 1 / vc.c / vc.z)
    const p1 = eHue * (50000 / 13) * vc.nc * vc.ncb
    const p2 = ac / vc.nbb
    const hSin = Math.sin(hRad)
    const hCos = Math.cos(hRad)
    const gamma = 23 * (p2 + 0.305) * t / (23 * p1 + 11 * t * hCos + 108 * t * hSin)
    const a = gamma * hCos
    const b = gamma * hSin
    const rA = (460 * p2 + 451 * a + 288 * b) / 1403
    const gA = (460 * p2 - 891 * a - 261 * b) / 1403
    const bA = (460 * p2 - 220 * a - 6300 * b) / 1403
    const rCBase = Math.max(0, 27.13 * Math.abs(rA) / (400 - Math.abs(rA)))
    const rC = signum(rA) * (100 / vc.fl) * Math.pow(rCBase, 1 / 0.42)
    const gCBase = Math.max(0, 27.13 * Math.abs(gA) / (400 - Math.abs(gA)))
    const gC = signum(gA) * (100 / vc.fl) * Math.pow(gCBase, 1 / 0.42)
    const bCBase = Math.max(0, 27.13 * Math.abs(bA) / (400 - Math.abs(bA)))
    const bC = signum(bA) * (100 / vc.fl) * Math.pow(bCBase, 1 / 0.42)
    const rF = rC / vc.rgbD[0]
    const gF = gC / vc.rgbD[1]
    const bF = bC / vc.rgbD[2]
    const x = 1.86206786 * rF - 1.01125463 * gF + 0.14918677 * bF
    const y = 0.38752654 * rF + 0.62144744 * gF - 0.00897398 * bF
    const z = -0.01584150 * rF - 0.03412294 * gF + 1.04996444 * bF
    return argbFromXyz(x, y, z)
  }

  static fromXyzInViewingConditions(x: number, y: number, z: number, vc: ViewingConditions): Cam16 {
    const rC = 0.401288 * x + 0.650173 * y - 0.051461 * z
    const gC = -0.250268 * x + 1.204414 * y + 0.045854 * z
    const bC = -0.002079 * x + 0.048952 * y + 0.953127 * z
    const rD = vc.rgbD[0] * rC
    const gD = vc.rgbD[1] * gC
    const bD = vc.rgbD[2] * bC
    const rAF = Math.pow(vc.fl * Math.abs(rD) / 100, 0.42)
    const gAF = Math.pow(vc.fl * Math.abs(gD) / 100, 0.42)
    const bAF = Math.pow(vc.fl * Math.abs(bD) / 100, 0.42)
    const rA = signum(rD) * 400 * rAF / (rAF + 27.13)
    const gA = signum(gD) * 400 * gAF / (gAF + 27.13)
    const bA = signum(bD) * 400 * bAF / (bAF + 27.13)
    const a = (11 * rA - 12 * gA + bA) / 11
    const b = (rA + gA - 2 * bA) / 9
    const u = (20 * rA + 20 * gA + 21 * bA) / 20
    const p2 = (40 * rA + 20 * gA + bA) / 20
    const atanDegrees = Math.atan2(b, a) * 180 / Math.PI
    const hue = atanDegrees < 0 ? atanDegrees + 360 : atanDegrees >= 360 ? atanDegrees - 360 : atanDegrees
    const hueRadians = hue * Math.PI / 180
    const ac = p2 * vc.nbb
    const J = 100 * Math.pow(ac / vc.aw, vc.c * vc.z)
    const Q = (4 / vc.c) * Math.sqrt(J / 100) * (vc.aw + 4) * vc.fLRoot
    const huePrime = hue < 20.14 ? hue + 360 : hue
    const eHue = 0.25 * (Math.cos(huePrime * Math.PI / 180 + 2) + 3.8)
    const p1 = 50000 / 13 * eHue * vc.nc * vc.ncb
    const t = p1 * Math.sqrt(a * a + b * b) / (u + 0.305)
    const alpha = Math.pow(t, 0.9) * Math.pow(1.64 - Math.pow(0.29, vc.n), 0.73)
    const C = alpha * Math.sqrt(J / 100)
    const M = C * vc.fLRoot
    const s = 50 * Math.sqrt(alpha * vc.c / (vc.aw + 4))
    const jstar = (1 + 100 * 0.007) * J / (1 + 0.007 * J)
    const mstar = Math.log(1 + 0.0228 * M) / 0.0228
    const astar = mstar * Math.cos(hueRadians)
    const bstar = mstar * Math.sin(hueRadians)
    return new Cam16(hue, C, J, Q, M, s, jstar, astar, bstar)
  }

  xyzInViewingConditions(vc: ViewingConditions): number[] {
    const alpha = this.chroma === 0 || this.j === 0 ? 0 : this.chroma / Math.sqrt(this.j / 100)
    const t = Math.pow(alpha / Math.pow(1.64 - Math.pow(0.29, vc.n), 0.73), 1 / 0.9)
    const hRad = this.hue * Math.PI / 180
    const eHue = 0.25 * (Math.cos(hRad + 2) + 3.8)
    const ac = vc.aw * Math.pow(this.j / 100, 1 / vc.c / vc.z)
    const p1 = eHue * (50000 / 13) * vc.nc * vc.ncb
    const p2 = ac / vc.nbb
    const hSin = Math.sin(hRad)
    const hCos = Math.cos(hRad)
    const gamma = 23 * (p2 + 0.305) * t / (23 * p1 + 11 * t * hCos + 108 * t * hSin)
    const a = gamma * hCos
    const b = gamma * hSin
    const rA = (460 * p2 + 451 * a + 288 * b) / 1403
    const gA = (460 * p2 - 891 * a - 261 * b) / 1403
    const bA = (460 * p2 - 220 * a - 6300 * b) / 1403
    const rCBase = Math.max(0, 27.13 * Math.abs(rA) / (400 - Math.abs(rA)))
    const rC = signum(rA) * (100 / vc.fl) * Math.pow(rCBase, 1 / 0.42)
    const gCBase = Math.max(0, 27.13 * Math.abs(gA) / (400 - Math.abs(gA)))
    const gC = signum(gA) * (100 / vc.fl) * Math.pow(gCBase, 1 / 0.42)
    const bCBase = Math.max(0, 27.13 * Math.abs(bA) / (400 - Math.abs(bA)))
    const bC = signum(bA) * (100 / vc.fl) * Math.pow(bCBase, 1 / 0.42)
    const rF = rC / vc.rgbD[0]
    const gF = gC / vc.rgbD[1]
    const bF = bC / vc.rgbD[2]
    return [
      1.86206786 * rF - 1.01125463 * gF + 0.14918677 * bF,
      0.38752654 * rF + 0.62144744 * gF - 0.00897398 * bF,
      -0.01584150 * rF - 0.03412294 * gF + 1.04996444 * bF,
    ]
  }
}

class HctSolver {
  static readonly SCALED_DISCOUNT_FROM_LINRGB = [
    [0.001200833568784504, 0.002389694492170889, 0.0002795742885861124],
    [0.0005891086651375999, 0.0029785502573438758, 0.0003270666104008398],
    [0.00010146692491640572, 0.0005364214359186694, 0.0032979401770712076],
  ]
  static readonly LINRGB_FROM_SCALED_DISCOUNT = [
    [1373.2198709594231, -1100.4251190754821, -7.278681089101213],
    [-271.815969077903, 559.6580465940733, -32.46047482791194],
    [1.9622899599665666, -57.173814538844006, 308.7233197812385],
  ]
  static readonly Y_FROM_LINRGB = [0.2126, 0.7152, 0.0722]
  static readonly CRITICAL_PLANES = [
    0.015176349177441876, 0.045529047532325624, 0.07588174588720938,
    0.10623444424209313, 0.13658714259697685, 0.16693984095186062,
    0.19729253930674434, 0.2276452376616281, 0.2579979360165119,
    0.28835063437139563, 0.3188300904430532, 0.350925934958123,
    0.3848314933096426, 0.42057480301049466, 0.458183274052838,
    0.4976837250274023, 0.5391024159806381, 0.5824650784040898,
    0.6277969426914107, 0.6751227633498623, 0.7244668422128921,
    0.775853049866786, 0.829304845476233, 0.8848452951698498,
    0.942497089126609, 1.0022825574869039, 1.0642236851973577,
    1.1283421258858297, 1.1946592148522128, 1.2631959812511864,
    1.3339731595349034, 1.407011200216447, 1.4823302800086415,
    1.5599503113873272, 1.6398909516233677, 1.7221716113234105,
    1.8068114625156377, 1.8938294463134073, 1.9832442801866852,
    2.075074464868551, 2.1693382909216234, 2.2660538449872063,
    2.36523901573795, 2.4669114995532007, 2.5710888059345764,
    2.6777882626779785, 2.7870270208169257, 2.898822059350997,
    3.0131901897720907, 3.1301480604002863, 3.2497121605402226,
    3.3718988244681087, 3.4967242352587946, 3.624204428461639,
    3.754355295633311, 3.887192587735158, 4.022731918402185,
    4.160988767090289, 4.301978482107941, 4.445716283538092,
    4.592217266055746, 4.741496401646282, 4.893568542229298,
    5.048448422192488, 5.20615066083972, 5.3666897647573375,
    5.5300801301023865, 5.696336044816294, 5.865471690767354,
    6.037501145825082, 6.212438385869475, 6.390297286737924,
    6.571091626112461, 6.7548350853498045, 6.941541251256611,
    7.131223617812143, 7.323895587840543, 7.5195704746346665,
    7.7182615035334345, 7.919981813454504, 8.124744458384042,
    8.332562408825165, 8.543448553206703, 8.757415699253682,
    8.974476575321063, 9.194643831691977, 9.417930041841839,
    9.644347703669503, 9.873909240696694, 10.106627003236781,
    10.342513269534024, 10.58158024687427, 10.8238400726681,
    11.069304815507364, 11.317986476196008, 11.569896988756009,
    11.825048221409341, 12.083451977536606, 12.345119996613247,
    12.610063955123938, 12.878295467455942, 13.149826086772048,
    13.42466730586372, 13.702830557985108, 13.984327217668513,
    14.269168601521828, 14.55736596900856, 14.848930523210871,
    15.143873411576273, 15.44220572664832, 15.743938506781891,
    16.04908273684337, 16.35764934889634, 16.66964922287304,
    16.985093187232053, 17.30399201960269, 17.62635644741625,
    17.95219714852476, 18.281524751807332, 18.614349837764564,
    18.95068293910138, 19.290534541298456, 19.633915083172692,
    19.98083495742689, 20.331304511189067, 20.685334046541502,
    21.042933821039977, 21.404114048223256, 21.76888489811322,
    22.137256497705877, 22.50923893145328, 22.884842241736916,
    23.264076429332462, 23.6469514538663, 24.033477234264016,
    24.42366364919083, 24.817520537484558, 25.21505769858089,
    25.61628489293138, 26.021211842414342, 26.429848230738664,
    26.842203703840827, 27.258287870275353, 27.678110301598522,
    28.10168053274597, 28.529008062403893, 28.96010235337422,
    29.39497283293396, 29.83362889318845, 30.276079891419332,
    30.722335150426627, 31.172403958865512, 31.62629557157785,
    32.08401920991837, 32.54558406207592, 33.010999283389665,
    33.4802739966603, 33.953417292456834, 34.430438229418264,
    34.911345834551085, 35.39614910352207, 35.88485700094671,
    36.37747846067349, 36.87402238606382, 37.37449765026789,
    37.87891309649659, 38.38727753828926, 38.89959975977785,
    39.41588851594697, 39.93615253289054, 40.460400508064545,
    40.98864111053629, 41.520882981230194, 42.05713473317016,
    42.597404951718396, 43.141702194811224, 43.6900349931913,
    44.24241185063697, 44.798841244188324, 45.35933162437017,
    45.92389141541209, 46.49252901546552, 47.065252796817916,
    47.64207110610409, 48.22299226451468, 48.808024568002054,
    49.3971762874833, 49.9904556690408, 50.587870934119984,
    51.189430279724725, 51.79514187861014, 52.40501387947288,
    53.0190544071392, 53.637271562750364, 54.259673423945976,
    54.88626804504493, 55.517063457223934, 56.15206766869424,
    56.79128866487574, 57.43473440856916, 58.08241284012621,
    58.734331877617365, 59.39049941699807, 60.05092333227251,
    60.715611475655585, 61.38457167773311, 62.057811747619894,
    62.7353394731159, 63.417162620860914, 64.10328893648692,
    64.79372614476921, 65.48848194977529, 66.18756403501224,
    66.89098006357258, 67.59873767827808, 68.31084450182222,
    69.02730813691093, 69.74813616640164, 70.47333615344107,
    71.20291564160104, 71.93688215501312, 72.67524319850172,
    73.41800625771542, 74.16517879925733, 74.9167682708136,
    75.67278210128072, 76.43322770089146, 77.1981124613393,
    77.96744375590167, 78.74122893956174, 79.51947534912904,
    80.30219030335869, 81.08938110306934, 81.88105503125999,
    82.67721935322541, 83.4778813166706, 84.28304815182372,
    85.09272707154808, 85.90692527145302, 86.72564993000343,
    87.54890820862819, 88.3767072518277, 89.2090541872801,
    90.04595612594655, 90.88742016217518, 91.73345337380438,
    92.58406282226491, 93.43925555268066, 94.29903859396902,
    95.16341895893969, 96.03240364439274, 96.9059996312159,
    97.78421388448044, 98.6670533535366, 99.55452497210776,
  ]

  static sanitizeRadians(angle: number): number {
    return (angle + Math.PI * 8) % (Math.PI * 2)
  }
  static trueDelinearized(rgb: number): number {
    const n = rgb / 100
    const out = n <= 0.0031308 ? n * 12.92 : 1.055 * Math.pow(n, 1 / 2.4) - 0.055
    return out * 255
  }
  static chromaticAdaptation(component: number): number {
    const af = Math.pow(Math.abs(component), 0.42)
    return signum(component) * 400 * af / (af + 27.13)
  }
  static hueOf(linrgb: number[]): number {
    const scaledDiscount = matrixMultiply(linrgb, HctSolver.SCALED_DISCOUNT_FROM_LINRGB)
    const rA = HctSolver.chromaticAdaptation(scaledDiscount[0])
    const gA = HctSolver.chromaticAdaptation(scaledDiscount[1])
    const bA = HctSolver.chromaticAdaptation(scaledDiscount[2])
    return Math.atan2((rA + gA - 2 * bA) / 9, (11 * rA - 12 * gA + bA) / 11)
  }
  static areInCyclicOrder(a: number, b: number, c: number): boolean {
    return HctSolver.sanitizeRadians(b - a) < HctSolver.sanitizeRadians(c - a)
  }
  static intercept(source: number, mid: number, target: number): number {
    return (mid - source) / (target - source)
  }
  static lerpPoint(source: number[], t: number, target: number[]): number[] {
    return [
      source[0] + (target[0] - source[0]) * t,
      source[1] + (target[1] - source[1]) * t,
      source[2] + (target[2] - source[2]) * t,
    ]
  }
  static setCoordinate(source: number[], coordinate: number, target: number[], axis: number): number[] {
    return HctSolver.lerpPoint(source, HctSolver.intercept(source[axis], coordinate, target[axis]), target)
  }
  static isBounded(x: number): boolean {
    return 0 <= x && x <= 100
  }
  static nthVertex(y: number, n: number): number[] {
    const kR = HctSolver.Y_FROM_LINRGB[0]
    const kG = HctSolver.Y_FROM_LINRGB[1]
    const kB = HctSolver.Y_FROM_LINRGB[2]
    const coordA = n % 4 <= 1 ? 0 : 100
    const coordB = n % 2 === 0 ? 0 : 100
    if (n < 4) {
      const g = coordA
      const b = coordB
      const r = (y - g * kG - b * kB) / kR
      return HctSolver.isBounded(r) ? [r, g, b] : [-1, -1, -1]
    } else if (n < 8) {
      const b = coordA
      const r = coordB
      const g = (y - r * kR - b * kB) / kG
      return HctSolver.isBounded(g) ? [r, g, b] : [-1, -1, -1]
    } else {
      const r = coordA
      const g = coordB
      const b = (y - r * kR - g * kG) / kB
      return HctSolver.isBounded(b) ? [r, g, b] : [-1, -1, -1]
    }
  }
  static bisectToSegment(y: number, targetHue: number): number[][] {
    let left = [-1, -1, -1]
    let right = left
    let leftHue = 0
    let rightHue = 0
    let initialized = false
    let uncut = true
    for (let n = 0; n < 12; n++) {
      const mid = HctSolver.nthVertex(y, n)
      if (mid[0] < 0) continue
      const midHue = HctSolver.hueOf(mid)
      if (!initialized) {
        left = mid
        right = mid
        leftHue = midHue
        rightHue = midHue
        initialized = true
        continue
      }
      if (uncut || HctSolver.areInCyclicOrder(leftHue, midHue, rightHue)) {
        uncut = false
        if (HctSolver.areInCyclicOrder(leftHue, targetHue, midHue)) {
          right = mid
          rightHue = midHue
        } else {
          left = mid
          leftHue = midHue
        }
      }
    }
    return [left, right]
  }
  static midpoint(a: number[], b: number[]): number[] {
    return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2]
  }
  static criticalPlaneBelow(x: number): number {
    return Math.floor(x - 0.5)
  }
  static criticalPlaneAbove(x: number): number {
    return Math.ceil(x - 0.5)
  }
  static bisectToLimit(y: number, targetHue: number): number[] {
    const segment = HctSolver.bisectToSegment(y, targetHue)
    let left = segment[0]
    let leftHue = HctSolver.hueOf(left)
    let right = segment[1]
    for (let axis = 0; axis < 3; axis++) {
      if (left[axis] !== right[axis]) {
        let lPlane = -1
        let rPlane = 255
        if (left[axis] < right[axis]) {
          lPlane = HctSolver.criticalPlaneBelow(HctSolver.trueDelinearized(left[axis]))
          rPlane = HctSolver.criticalPlaneAbove(HctSolver.trueDelinearized(right[axis]))
        } else {
          lPlane = HctSolver.criticalPlaneAbove(HctSolver.trueDelinearized(left[axis]))
          rPlane = HctSolver.criticalPlaneBelow(HctSolver.trueDelinearized(right[axis]))
        }
        for (let i = 0; i < 8; i++) {
          if (Math.abs(rPlane - lPlane) <= 1) break
          const mPlane = Math.floor((lPlane + rPlane) / 2)
          const midPlaneCoordinate = HctSolver.CRITICAL_PLANES[mPlane]
          const mid = HctSolver.setCoordinate(left, midPlaneCoordinate, right, axis)
          const midHue = HctSolver.hueOf(mid)
          if (HctSolver.areInCyclicOrder(leftHue, targetHue, midHue)) {
            right = mid
            rPlane = mPlane
          } else {
            left = mid
            leftHue = midHue
            lPlane = mPlane
          }
        }
      }
    }
    return HctSolver.midpoint(left, right)
  }
  static inverseChromaticAdaptation(adapted: number): number {
    const adaptedAbs = Math.abs(adapted)
    const base = Math.max(0, 27.13 * adaptedAbs / (400 - adaptedAbs))
    return signum(adapted) * Math.pow(base, 1 / 0.42)
  }
  static findResultByJ(hueRadians: number, chroma: number, y: number): number {
    let j = Math.sqrt(y) * 11
    const vc = ViewingConditions.DEFAULT
    const tInnerCoeff = 1 / Math.pow(1.64 - Math.pow(0.29, vc.n), 0.73)
    const eHue = 0.25 * (Math.cos(hueRadians + 2) + 3.8)
    const p1 = eHue * (50000 / 13) * vc.nc * vc.ncb
    const hSin = Math.sin(hueRadians)
    const hCos = Math.cos(hueRadians)
    for (let iterationRound = 0; iterationRound < 5; iterationRound++) {
      const jNormalized = j / 100
      const alpha = chroma === 0 || j === 0 ? 0 : chroma / Math.sqrt(jNormalized)
      const t = Math.pow(alpha * tInnerCoeff, 1 / 0.9)
      const ac = vc.aw * Math.pow(jNormalized, 1 / vc.c / vc.z)
      const p2 = ac / vc.nbb
      const gamma = 23 * (p2 + 0.305) * t / (23 * p1 + 11 * t * hCos + 108 * t * hSin)
      const a = gamma * hCos
      const b = gamma * hSin
      const rA = (460 * p2 + 451 * a + 288 * b) / 1403
      const gA = (460 * p2 - 891 * a - 261 * b) / 1403
      const bA = (460 * p2 - 220 * a - 6300 * b) / 1403
      const rCScaled = HctSolver.inverseChromaticAdaptation(rA)
      const gCScaled = HctSolver.inverseChromaticAdaptation(gA)
      const bCScaled = HctSolver.inverseChromaticAdaptation(bA)
      const linrgb = matrixMultiply([rCScaled, gCScaled, bCScaled], HctSolver.LINRGB_FROM_SCALED_DISCOUNT)
      if (linrgb[0] < 0 || linrgb[1] < 0 || linrgb[2] < 0) return 0
      const kR = HctSolver.Y_FROM_LINRGB[0]
      const kG = HctSolver.Y_FROM_LINRGB[1]
      const kB = HctSolver.Y_FROM_LINRGB[2]
      const fnj = kR * linrgb[0] + kG * linrgb[1] + kB * linrgb[2]
      if (fnj <= 0) return 0
      if (iterationRound === 4 || Math.abs(fnj - y) < 0.002) {
        if (linrgb[0] > 100.01 || linrgb[1] > 100.01 || linrgb[2] > 100.01) return 0
        return argbFromLinrgb(linrgb)
      }
      j = j - (fnj - y) * j / (2 * fnj)
    }
    return 0
  }
  static solveToInt(hueDegrees: number, chroma: number, lstar: number): number {
    if (chroma < 0.0001 || lstar < 0.0001 || lstar > 99.9999) return argbFromLstar(lstar)
    hueDegrees = sanitizeDegreesDouble(hueDegrees)
    const hueRadians = hueDegrees / 180 * Math.PI
    const y = yFromLstar(lstar)
    const exactAnswer = HctSolver.findResultByJ(hueRadians, chroma, y)
    if (exactAnswer !== 0) return exactAnswer
    return argbFromLinrgb(HctSolver.bisectToLimit(y, hueRadians))
  }
}

class Hct {
  private argb: number
  private internalHue: number
  private internalChroma: number
  private internalTone: number

  static from(hue: number, chroma: number, tone: number): Hct {
    return new Hct(HctSolver.solveToInt(hue, chroma, tone))
  }
  static fromInt(argb: number): Hct {
    return new Hct(argb)
  }

  constructor(argb: number) {
    this.argb = argb
    const cam = Cam16.fromInt(argb)
    this.internalHue = cam.hue
    this.internalChroma = cam.chroma
    this.internalTone = lstarFromArgb(argb)
  }
  toInt(): number {
    return this.argb
  }
  get hue(): number {
    return this.internalHue
  }
  get chroma(): number {
    return this.internalChroma
  }
  get tone(): number {
    return this.internalTone
  }
  inViewingConditions(vc: ViewingConditions): Hct {
    const cam = Cam16.fromInt(this.argb)
    const viewed = cam.xyzInViewingConditions(vc)
    const recast = Cam16.fromXyzInViewingConditions(
      viewed[0], viewed[1], viewed[2], ViewingConditions.make(),
    )
    return Hct.from(recast.hue, recast.chroma, lstarFromY(viewed[1]))
  }
}

class KeyColor {
  private chromaCache = new Map<number, number>()
  private maxChromaValue = 200
  private hue: number
  private requestedChroma: number

  constructor(hue: number, requestedChroma: number) {
    this.hue = hue
    this.requestedChroma = requestedChroma
  }

  create(): Hct {
    const pivotTone = 50
    const toneStepSize = 1
    const epsilon = 0.01
    let lowerTone = 0
    let upperTone = 100
    while (lowerTone < upperTone) {
      const midTone = Math.floor((lowerTone + upperTone) / 2)
      const isAscending = this.maxChroma(midTone) < this.maxChroma(midTone + toneStepSize)
      const sufficientChroma = this.maxChroma(midTone) >= this.requestedChroma - epsilon
      if (sufficientChroma) {
        if (Math.abs(lowerTone - pivotTone) < Math.abs(upperTone - pivotTone)) {
          upperTone = midTone
        } else {
          if (lowerTone === midTone) return Hct.from(this.hue, this.requestedChroma, lowerTone)
          lowerTone = midTone
        }
      } else if (isAscending) {
        lowerTone = midTone + toneStepSize
      } else {
        upperTone = midTone
      }
    }
    return Hct.from(this.hue, this.requestedChroma, lowerTone)
  }

  private maxChroma(tone: number): number {
    const cached = this.chromaCache.get(tone)
    if (cached !== undefined) return cached
    const chroma = Hct.from(this.hue, this.maxChromaValue, tone).chroma
    this.chromaCache.set(tone, chroma)
    return chroma
  }
}

class TonalPalette {
  private cache = new Map<number, number>()
  readonly hue: number
  readonly chroma: number
  readonly keyColor: Hct

  private constructor(hue: number, chroma: number, keyColor: Hct) {
    this.hue = hue
    this.chroma = chroma
    this.keyColor = keyColor
  }

  static fromInt(argb: number): TonalPalette {
    return TonalPalette.fromHct(Hct.fromInt(argb))
  }
  static fromHct(hct: Hct): TonalPalette {
    return new TonalPalette(hct.hue, hct.chroma, hct)
  }
  static fromHueAndChroma(hue: number, chroma: number): TonalPalette {
    return new TonalPalette(hue, chroma, new KeyColor(hue, chroma).create())
  }

  tone(t: number): number {
    let argb = this.cache.get(t)
    if (argb === undefined) {
      argb = Hct.from(this.hue, this.chroma, t).toInt()
      this.cache.set(t, argb)
    }
    return argb
  }
  getHct(t: number): Hct {
    return Hct.fromInt(this.tone(t))
  }
}

/* ======================= 官方 HCT/CAM16 核心结束 ======================= */

let currentAccent: MonetColor | null = null
/** 实际写进 --accent 的官方 primary 色，供设置页回显「当前主色」用 */
let appliedHex: string | null = null

/** MonetColor(HSL) → 官方算法要的 ARGB 整数 */
const argbOf = (c: MonetColor): number => {
  const [r, g, b] = hslToRgb(c)
  return argbFromRgb(r, g, b)
}
const hexOf = (argb: number): string => `#${(argb & 0x00ffffff).toString(16).padStart(6, '0')}`
const rgbaOf = (argb: number, alpha: number): string =>
  `rgba(${redFromArgb(argb)}, ${greenFromArgb(argb)}, ${blueFromArgb(argb)}, ${alpha})`

export interface Md3Roles {
  bg: string
  bgAlt: string
  surface: string
  surface2: string
  text: string
  text2: string
  text3: string
  line: string
  primary: string
  onPrimary: string
  primaryContainer: string
  onPrimaryContainer: string
  secondaryContainer: string
  onSecondaryContainer: string
  /* [m3e] M3 Expressive 追加的角色：容层级（tonal elevation）、描边、
     三级色、错误色、反色面。Expressive 的层次全靠这几个容器色拉出来，
     不再用阴影——这也是为什么下面 CSS 里阴影基本被清空。 */
  surfaceContainerLowest: string
  surfaceContainerLow: string
  surfaceContainer: string
  surfaceContainerHigh: string
  surfaceContainerHighest: string
  outline: string
  outlineVariant: string
  tertiaryContainer: string
  onTertiaryContainer: string
  error: string
  errorContainer: string
  onErrorContainer: string
  inverseSurface: string
  inverseOnSurface: string
}

/**
 * 从取色源生成 MD3 scheme 角色——官方 TonalSpot 路径：
 * 取色源 → HCT 取 hue → 五组 TonalPalette（primary/secondary/tertiary/
 * neutral/neutral-variant，chroma 用官方 TonalSpot 固定值）→ 按 tone 取色。
 *
 * 角色 → tone 映射对齐 MaterialDynamicColors（contrastLevel=0）：
 * 浅色 surface=98 / container=94 / high=92 / onSurface=10 / variant=30；
 * 深色 surface=6 / container=12 / high=17 / onSurface=90 / variant=80。
 * 三级色 tertiary = 源 hue + 60°，撑起 Expressive 的彩色容器。
 */
export const md3Roles = (src: MonetColor, dark: boolean, chroma: MonetChroma = 'vivid'): Md3Roles => {
  const sourceHct = Hct.fromInt(argbOf(src))
  const hue = sourceHct.hue
  const P = TonalPalette.fromHueAndChroma
  /* 主色 chroma 两档：
     - vivid（默认，鲜艳）：primary chroma = clamp(种子chroma, 36, 60) —— 跟着取色源走，
       低饱和种子抬到 36 兜底（vivid lift），高饱和种子保留鲜艳度（上限 60 防过曝）。
       这是 m3e-canvas 画板的做法，让强调色跟用户选的色走。
     - calm（素雅）：primary chroma 锁死 36 —— 官方 TonalSpot 的保守观感，
       高饱和种子（如 #B14D2F 实测 chroma 53）会被压平成发闷的赭色（#8f4c38）。
     两档算法骨架（HCT/CAM16/TonalPalette）完全一致，只差 chroma 跟不跟着种子走。 */
  const primaryC =
    chroma === 'calm' ? 36 : Math.max(36, Math.min(sourceHct.chroma, 60))
  const primary = P(hue, primaryC)
  /* secondary / tertiary：vivid 档按 m3e-canvas 的比例从 primary 派生（/3 与 /2，tertiary hue+60）；
     calm 档回到官方 TonalSpot 的固定值（16 / 24），保证三色协调且不随种子漂移 */
  const secondary = P(hue, chroma === 'calm' ? 16 : primaryC / 3)
  const tertiary = P(sanitizeDegreesDouble(hue + 60), chroma === 'calm' ? 24 : primaryC / 2)
  const neutral = P(hue, 6)
  const neutralVariant = P(hue, 8)
  const error = P(25, 84)
  const hx = (p: TonalPalette, t: number): string => hexOf(p.tone(t))
  if (!dark) {
    return {
      bg: hx(neutral, 98),
      bgAlt: hx(neutral, 96),
      surface: hx(neutral, 98),
      surface2: hx(neutral, 94),
      text: hx(neutral, 10),
      text2: hx(neutralVariant, 30),
      text3: hx(neutralVariant, 40),
      line: rgbaOf(neutralVariant.tone(80), 0.55),
      primary: hx(primary, 40),
      onPrimary: hx(primary, 100),
      primaryContainer: hx(primary, 90),
      onPrimaryContainer: hx(primary, 10),
      secondaryContainer: hx(secondary, 90),
      onSecondaryContainer: hx(secondary, 10),
      surfaceContainerLowest: hx(neutral, 100),
      surfaceContainerLow: hx(neutral, 96),
      surfaceContainer: hx(neutral, 94),
      surfaceContainerHigh: hx(neutral, 92),
      surfaceContainerHighest: hx(neutral, 90),
      outline: hx(neutralVariant, 50),
      outlineVariant: hx(neutralVariant, 80),
      tertiaryContainer: hx(tertiary, 90),
      onTertiaryContainer: hx(tertiary, 10),
      error: hx(error, 40),
      errorContainer: hx(error, 90),
      onErrorContainer: hx(error, 10),
      inverseSurface: hx(neutral, 20),
      inverseOnSurface: hx(neutral, 95),
    }
  }
  return {
    bg: hx(neutral, 6),
    bgAlt: hx(neutral, 10),
    surface: hx(neutral, 6),
    surface2: hx(neutral, 12),
    text: hx(neutral, 90),
    text2: hx(neutralVariant, 80),
    text3: hx(neutralVariant, 70),
    line: rgbaOf(neutralVariant.tone(30), 0.6),
    primary: hx(primary, 80),
    onPrimary: hx(primary, 20),
    primaryContainer: hx(primary, 30),
    onPrimaryContainer: hx(primary, 90),
    secondaryContainer: hx(secondary, 30),
    onSecondaryContainer: hx(secondary, 90),
    surfaceContainerLowest: hx(neutral, 4),
    surfaceContainerLow: hx(neutral, 10),
    surfaceContainer: hx(neutral, 12),
    surfaceContainerHigh: hx(neutral, 17),
    surfaceContainerHighest: hx(neutral, 22),
    outline: hx(neutralVariant, 60),
    outlineVariant: hx(neutralVariant, 30),
    tertiaryContainer: hx(tertiary, 30),
    onTertiaryContainer: hx(tertiary, 90),
    error: hx(error, 80),
    errorContainer: hx(error, 30),
    onErrorContainer: hx(error, 80),
    inverseSurface: hx(neutral, 90),
    inverseOnSurface: hx(neutral, 20),
  }
}

/** 角色表 → App 现有令牌 + MD3 专属令牌的映射，写进 documentElement.style */
const applyRoles = (roles: Md3Roles): void => {
  const root = document.documentElement
  const set = (k: string, v: string): void => root.style.setProperty(k, v)
  set('--bg', roles.bg)
  set('--bg-alt', roles.bgAlt)
  set('--surface', roles.surface)
  set('--surface-2', roles.surface2)
  set('--text', roles.text)
  set('--text-2', roles.text2)
  set('--text-3', roles.text3)
  set('--line', roles.line)
  set('--md-primary', roles.primary)
  set('--md-primary-container', roles.primaryContainer)
  set('--md-on-primary-container', roles.onPrimaryContainer)
  set('--md-secondary-container', roles.secondaryContainer)
  set('--md-on-secondary-container', roles.onSecondaryContainer)
  /* [m3e] 层级容器与描边：CSS 里的彩色层次全靠这几个值 */
  set('--md-surface-container-lowest', roles.surfaceContainerLowest)
  set('--md-surface-container-low', roles.surfaceContainerLow)
  set('--md-surface-container', roles.surfaceContainer)
  set('--md-surface-container-high', roles.surfaceContainerHigh)
  set('--md-surface-container-highest', roles.surfaceContainerHighest)
  set('--md-outline', roles.outline)
  set('--md-outline-variant', roles.outlineVariant)
  set('--md-tertiary-container', roles.tertiaryContainer)
  set('--md-on-tertiary-container', roles.onTertiaryContainer)
  set('--md-error', roles.error)
  set('--md-error-container', roles.errorContainer)
  set('--md-on-error-container', roles.onErrorContainer)
  set('--md-inverse-surface', roles.inverseSurface)
  set('--md-inverse-on-surface', roles.inverseOnSurface)
}

/** clearMonet 时要一并撤掉的 MD3 令牌 */
const ROLE_KEYS = [
  '--bg',
  '--bg-alt',
  '--surface',
  '--surface-2',
  '--text',
  '--text-2',
  '--text-3',
  '--line',
  '--md-primary',
  '--md-primary-container',
  '--md-on-primary-container',
  '--md-secondary-container',
  '--md-on-secondary-container',
  '--md-surface-container-lowest',
  '--md-surface-container-low',
  '--md-surface-container',
  '--md-surface-container-high',
  '--md-surface-container-highest',
  '--md-outline',
  '--md-outline-variant',
  '--md-tertiary-container',
  '--md-on-tertiary-container',
  '--md-error',
  '--md-error-container',
  '--md-on-error-container',
  '--md-inverse-surface',
  '--md-inverse-on-surface',
]

/** 把取色结果写到根节点；无封面时用默认色，保证风格不发灰 */
export const applyMonet = (color: MonetColor | null, dark: boolean, chroma: MonetChroma = 'vivid'): void => {
  const src = color ?? DEFAULT_COLOR
  const roles = md3Roles(src, dark, chroma)
  const c = usable(src, dark)
  currentAccent = c
  const root = document.documentElement
  /* --accent 走官方 primary tone（40/80），整屏强调色与角色表同源；
     --accent-soft 用它混透明，--on-accent 用官方 onPrimary，
     避免「莫奈取亮了主色、白字就看不清」的老问题 */
  root.style.setProperty('--accent', roles.primary)
  root.style.setProperty('--accent-soft', `color-mix(in srgb, ${roles.primary} 14%, transparent)`)
  root.style.setProperty('--on-accent', roles.onPrimary)
  root.style.setProperty('--monet-wash', washOf(c, dark))
  appliedHex = roles.primary
  /* [shuge] 原生外观走完整 MD3 角色表：表面/文字/描边全部从取色源生成，
     不再沿用经典纸色——这才叫「整屏跟着壁纸变」 */
  applyRoles(roles)
}

/** 切回经典/玻璃时把覆盖掉的变量清掉，否则会一直延续上一个封面的颜色 */
export const clearMonet = (): void => {
  currentAccent = null
  appliedHex = null
  const root = document.documentElement
  root.style.removeProperty('--accent')
  root.style.removeProperty('--accent-soft')
  root.style.removeProperty('--on-accent')
  root.style.removeProperty('--monet-wash')
  for (const k of ROLE_KEYS) root.style.removeProperty(k)
}

/** 明暗切换后按新底色重算一次亮度区间 */
export const refreshMonet = (dark: boolean, chroma: MonetChroma = 'vivid'): void => {
  if (currentAccent) applyMonet(currentAccent, dark, chroma)
}

/** 从一本书的封面 Blob 取色并应用；没有封面时用默认色 */
export const applyMonetFromCover = async (blob: Blob | undefined, dark: boolean, chroma: MonetChroma = 'vivid'): Promise<void> => {
  const color = blob && blob.size > 0 ? await extractAccent(blob) : null
  applyMonet(color, dark, chroma)
}

/* ---------- hex 往来：系统动态色 / 色板 / 图片取色最后都落到 hex ---------- */

export const hexToMonet = (hex: string): MonetColor | null => {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim())
  if (!m) return null
  const n = Number.parseInt(m[1], 16)
  const [h, s, l] = rgbToHsl((n >> 16) & 255, (n >> 8) & 255, n & 255)
  return { h, s, l }
}

export const monetToHex = (c: MonetColor): string => {
  const [r, g, b] = hslToRgb(c)
  return `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`
}

/** 当前生效的强调色（hex）。设置页拿它显示「当前主色」——返回官方算法实际落地的 primary */
export const currentAccentHex = (): string | null => appliedHex

/**
 * 按 hex 上色。会先压进「能当强调色」的亮度区间，
 * 所以设置页显示的颜色可能和用户选的略有出入——这是为了对比度，不是 bug。
 */
export const applyAccentHex = (hex: string, dark: boolean, chroma: MonetChroma = 'vivid'): string | null => {
  const c = hexToMonet(hex)
  if (!c) return null
  applyMonet(c, dark, chroma)
  return monetToHex(usable(c, dark))
}

/** 图片取色：和封面取色共用一套算法，只是入口不同 */
export const accentFromImage = async (blob: Blob): Promise<string | null> => {
  const c = await extractAccent(blob)
  return c ? monetToHex(c) : null
}

export interface MonetPreset {
  key: string
  name: string
  /** 主色（真正拿去当 accent 的那个） */
  accent: string
  /** 色板预览：主色 + 深浅搭配，和壁纸取色出来的是一套思路 */
  swatches: string[]
}

/** 自选配色的六个预设。名字走「物候」而不是「红黄蓝绿」，和书阁的纸感调子一致 */
export const MONET_PRESETS: MonetPreset[] = [
  { key: 'pine', name: '雾松', accent: '#4a6b5a', swatches: ['#2f5347', '#4a6b5a', '#7a9a86', '#cfdcd2', '#eef2ed'] },
  { key: 'sea', name: '浅海', accent: '#2f6f8f', swatches: ['#1f4f68', '#2f6f8f', '#7fadc4', '#cfe0e9', '#edf4f7'] },
  { key: 'iris', name: '鸢尾', accent: '#5b4a82', swatches: ['#3f3560', '#5b4a82', '#9a8fbd', '#ddd8ea', '#f2eff8'] },
  { key: 'rouge', name: '胭脂', accent: '#8c3b3b', swatches: ['#6b2b2b', '#8c3b3b', '#c08080', '#e8cfcf', '#f7eeee'] },
  { key: 'wheat', name: '麦穗', accent: '#7a6a2f', swatches: ['#5c4f22', '#7a6a2f', '#b0a269', '#e2dcc2', '#f5f2e6'] },
  { key: 'graphite', name: '石墨', accent: '#3b4a5a', swatches: ['#2a3644', '#3b4a5a', '#7d8b9a', '#d3d9df', '#eef1f4'] },
]
