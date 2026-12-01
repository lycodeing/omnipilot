// Web 浏览器事实采集（spec §5.2）：collectDeviceFacts web 分支与 doctor --device web 自检共用。
// 浏览器启动统一走 browser.js createBrowser（单一真源：chrome channel 回退 + LAUNCH_TIMEOUT_MS），
// 本模块只保留事实采集逻辑，不再自带第二套启动实现（评审 finding：两套并存漂移风险）。
// playwright 经 browser.js 动态 import：未安装依赖时不影响 android 路径与无浏览器单元测试，
// 调用方（device-facts / doctor）各自 try/catch 降级或响亮报错。

import { createBrowser, DEFAULT_VIEWPORT } from './browser.js';

/** 默认视口 re-export（既有消费方 import 路径零改；真源在 browser.js） */
export const WEB_VIEWPORT = DEFAULT_VIEWPORT;

/**
 * 启动 Chromium（委托 browser.js createBrowser，launch 模式）。
 * @param {object} [opts]
 * @param {boolean} [opts.headless=true] 无头模式
 * @param {{width:number,height:number}} [opts.viewport] 视口尺寸
 * @returns {Promise<{browser: object, context: object, page: object}>} 调用方负责 close
 */
export async function launchWebBrowser({ headless = true, viewport = WEB_VIEWPORT } = {}) {
  const session = await createBrowser({ mode: 'launch', headless, viewport });
  return { browser: session.browser, context: session.context, page: session.page };
}

/**
 * 采集浏览器静态事实（L2 提示词占位符填充用）。
 * @param {object} page Playwright Page（已就绪）
 * @returns {Promise<{browserVersion: string, viewport: {w:number,h:number}|null, userAgent: string|null}>}
 *   viewport 键形状与 facts.screenSize 一致（w/h），供 prompt.js 现有占位符逻辑直接消费。
 */
export async function collectBrowserFacts(page) {
  const browserVersion = page.context().browser()?.version() ?? null;
  const size = page.viewportSize();
  const viewport = size && Number(size.width) > 0 && Number(size.height) > 0
    ? { w: Number(size.width), h: Number(size.height) }
    : null;
  const userAgent = await page.evaluate(() => navigator.userAgent).catch(() => null);
  return { browserVersion, viewport, userAgent };
}

/**
 * 独立事实采集（起浏览器 → 采事实 → 关闭）：doctor 等无会话场景用。
 * 门面内 browserFacts 读常驻 page（index.js），不经此路径。
 * @returns {Promise<{browserVersion: string, viewport: object|null, userAgent: string|null}>}
 */
export async function browserFacts() {
  const { browser, page } = await launchWebBrowser();
  try {
    return await collectBrowserFacts(page);
  } finally {
    await browser.close().catch(() => {});
  }
}