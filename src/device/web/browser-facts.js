// Web 浏览器事实采集（spec §5.2）：collectDeviceFacts web 分支与 doctor --device web 自检共用。
// 本目录当前仅此一个模块；完整门面适配器（browser/tree/action/state）属 spec 阶段 1，另行交付。
// playwright 为动态 import：未安装依赖时不影响 android 路径与无浏览器单元测试，
// 调用方（device-facts / doctor）各自 try/catch 降级或响亮报错。

/** 默认视口（spec §3.1：固定 1280×800、deviceScaleFactor=1，CSS 像素即截图像素） */
export const WEB_VIEWPORT = { width: 1280, height: 800 };

/**
 * 启动 Chromium：优先本机 Chrome channel（免下载二进制），失败回退 Playwright 自带 chromium。
 * @param {object} [opts]
 * @param {boolean} [opts.headless=true] 无头模式
 * @param {{width:number,height:number}} [opts.viewport] 视口尺寸
 * @returns {Promise<{browser: object, context: object, page: object}>} 调用方负责 close
 */
export async function launchWebBrowser({ headless = true, viewport = WEB_VIEWPORT } = {}) {
  const { chromium } = await import('playwright');
  let browser;
  try {
    browser = await chromium.launch({ headless, channel: 'chrome' });
  } catch {
    // 本机无 Chrome/Chrome channel 不可用 → 回退自带 chromium（缺二进制时在此响亮报错）
    browser = await chromium.launch({ headless });
  }
  try {
    const context = await browser.newContext({ viewport, deviceScaleFactor: 1 });
    const page = await context.newPage();
    return { browser, context, page };
  } catch (error) {
    await browser.close().catch(() => {});
    throw error;
  }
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
 * 设备门面附加方法（spec §5.2）：起浏览器 → 采事实 → 关闭。
 * 完整 web 门面落地后由门面装配复用本实现（会话内浏览器常驻时改读现成 page，不再临时起停）。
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