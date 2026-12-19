// 设备舞台策略（策略模式）：根据设备类型决定回放舱宽高比与布局参数。
// 后续新增桌面端/小程序端只需注册新策略，不改 App.vue 布局逻辑。

/**
 * @typedef {Object} StageProfile
 * @property {number} aspect        - 截图宽高比（w/h），用于 CSS --stage-aspect
 * @property {string} orientation   - 'portrait' | 'landscape'
 * @property {number} maxWidthVw    - 播放器最大宽度占视口百分比上限
 * @property {number} minWidthPx    - 播放器最小宽度像素
 * @property {string} label         - 设备类型显示标签
 */

/** 解析 "1080x2400" / "1920×1080" 格式的尺寸字符串 */
export function parseDeviceSize(sizeStr) {
  if (typeof sizeStr !== 'string') return null
  const m = /^(\d+)\s*[x×*]\s*(\d+)$/i.exec(sizeStr.trim())
  if (!m) return null
  const w = Number(m[1])
  const h = Number(m[2])
  return w > 0 && h > 0 ? { w, h } : null
}

/** 根据宽高比推断设备方向 */
function inferOrientation(w, h) {
  return w >= h ? 'landscape' : 'portrait'
}

// ---- 策略注册表 ----

// 小程序舞台档的 deviceType 词汇：设备层自报 miniprogram / wmpf；miniapp 为旧 run.json 兼容。
const MINIAPP_DEVICE_TYPES = new Set(['miniprogram', 'wmpf', 'miniapp'])

const STRATEGIES = {
  /** 手机竖屏（默认）：窄柱回放，详情区占主导 */
  mobile: {
    match: (size) => size && size.h > size.w,
    profile: (size) => ({
      aspect: size.w / size.h,
      orientation: 'portrait',
      maxWidthVw: 38,
      minWidthPx: 260,
      label: '手机',
    }),
  },
  /** 桌面横屏：宽幅回放，播放器可占更大比例 */
  desktop: {
    match: (size) => size && size.w >= size.h && size.w >= 1280,
    profile: (size) => ({
      aspect: size.w / size.h,
      orientation: 'landscape',
      maxWidthVw: 52,
      minWidthPx: 400,
      label: '桌面',
    }),
  },
  /** 小程序（尺寸与手机相同，但未来可能有独立布局需求） */
  miniapp: {
    // 尺寸与手机相同，无法靠尺寸区分；由 meta.deviceType 显式触发
    // （miniprogram / wmpf，兼容旧 run.json 的 miniapp）。
    match: () => false,
    profile: (size) => ({
      aspect: size ? size.w / size.h : 9 / 19.5,
      orientation: 'portrait',
      maxWidthVw: 38,
      minWidthPx: 260,
      label: '小程序',
    }),
  },
}

/** 兜底策略：无法识别时按手机竖屏处理 */
const FALLBACK_PROFILE = {
  aspect: 9 / 19.5,
  orientation: 'portrait',
  maxWidthVw: 38,
  minWidthPx: 260,
  label: '未知设备',
}

/**
 * 工厂方法：根据设备元信息选择舞台策略，返回 StageProfile。
 * @param {Object} deviceMeta - meta.device 对象 { serial, size, model }
 * @param {string} [deviceType] - meta.deviceType（'android'|'ios'|'desktop'|'miniprogram'|'wmpf'，
 *   兼容旧 run.json 的 'miniapp'）
 * @returns {StageProfile}
 */
export function resolveStageProfile(deviceMeta, deviceType) {
  // 显式设备类型优先
  if (MINIAPP_DEVICE_TYPES.has(deviceType)) {
    const size = parseDeviceSize(deviceMeta && deviceMeta.size)
    return STRATEGIES.miniapp.profile(size)
  }
  if (deviceType === 'desktop') {
    const size = parseDeviceSize(deviceMeta && deviceMeta.size) || { w: 1920, h: 1080 }
    return STRATEGIES.desktop.profile(size)
  }

  // 按尺寸自动推断
  const size = parseDeviceSize(deviceMeta && deviceMeta.size)
  if (!size) return { ...FALLBACK_PROFILE }

  for (const strategy of Object.values(STRATEGIES)) {
    if (strategy.match(size)) return strategy.profile(size)
  }
  // P1-7：未匹配任何策略时用真实尺寸计算 aspect，而非一律竖屏兜底
  return {
    aspect: size.w / size.h,
    orientation: inferOrientation(size.w, size.h),
    maxWidthVw: size.w >= size.h ? 52 : 38,
    minWidthPx: size.w >= size.h ? 400 : 260,
    label: '未知设备',
  }
}

/**
 * 生成 CSS 自定义属性对象，供播放器容器 :style 绑定。
 * @param {StageProfile} profile
 * @returns {Object}
 */
export function stageStyleVars(profile) {
  return {
    '--stage-aspect': String(profile.aspect),
    '--stage-max-vw': `${profile.maxWidthVw}vw`,
    '--stage-min-px': `${profile.minWidthPx}px`,
  }
}