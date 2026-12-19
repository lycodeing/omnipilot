// 设备门面工厂（契约 §1.1）：工具层只认 createDevice，不直接 import 平台实现内部模块。
//
// 平台分发缝：createDevice({ platform }) 按平台名选实现工厂。已注册 android/web/miniprogram/wmpf；
// 新增 iOS/桌面 = 在 FACTORIES 注册一行 + 对应子目录实现同一门面契约，
// 引擎（session/tools）只消费门面方法，不感知传输层（平台薄分发见 src/platform/）。
//
// 共享模块（平台无关，留在 src/device/ 根）：
//   uitree.js（UiNode 形状/树 hash）、locate.js（selector 语法）、cache.js（树缓存三态）、
//   png.js（像素校验）、poll.js、errors.js、tap-each-row.js（逐行作答引擎）、
//   coord/（VLM 坐标策略）、profiles/（场景时序预设）、screenshot-redact.js、locate-policy.js
// 平台实现（src/device/android/ 等）：adb/uia2/弹窗/网络档位/短信等传输与系统知识。

const FACTORIES = {
  android: () => import('./android/index.js'),
  web: () => import('./web/index.js'),
  miniprogram: () => import('./miniprogram/index.js'),
  wmpf: () => import('./wmpf/index.js'),
};

/**
 * 创建设备门面。platform 缺省 'android'（向后兼容既有调用）。
 * 未知平台响亮报错（不静默回退）——与 resolvePlatform 同口径。
 * @param {object} opts 透传给平台实现工厂（serial/timeouts/probeFile/missDumpDir 等）
 * @returns {Promise<object>} 设备门面（契约 §1.1 方法集）
 */
export async function createDevice({ platform = 'android', ...opts } = {}) {
  const name = String(platform).toLowerCase();
  const load = FACTORIES[name];
  if (!load) throw new Error(`未知设备平台: ${platform}（当前支持: ${Object.keys(FACTORIES).join(', ')}）`);
  const { createDevice: createPlatformDevice } = await load();
  return createPlatformDevice(opts);
}

export function listDevicePlatforms() { return Object.keys(FACTORIES); }