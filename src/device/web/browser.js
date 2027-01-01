// 浏览器生命周期（web 平台设计 §3.1）：launch / connectOverCDP 双模式入口。
// viewport 固定 1280×800、deviceScaleFactor:1——分辨率从渲染源头控制，不做截图后缩放
// （借鉴 Midscene 官方建议，密集布局小字多，后缩糊掉定位精度）。
// 浏览器方式用本机 Chrome channel（免下载二进制）；channel 不可用时回退 playwright
// 自带 chromium（需 npx playwright install chromium，doctor 提示）。
// cdp 分支首期留缝不实现（§4.4 / §7）：二期接管带 --remote-debugging-port 的本机 Chrome 复用登录态。

/** 默认 viewport（写入 facts，VLM 坐标换算按实际 viewport 走） */
export const DEFAULT_VIEWPORT = { width: 1280, height: 800 };

/** launch 模式导航/启动的默认超时（毫秒） */
const LAUNCH_TIMEOUT_MS = 30_000;

/**
 * 创建浏览器会话。
 * @param {object} options
 * @param {'launch'|'cdp'} [options.mode='launch'] - launch=自起浏览器；cdp=接管既有 Chrome（首期抛错）
 * @param {string|null} [options.cdpUrl=null] - cdp 模式的连接地址（留缝）
 * @param {boolean} [options.headless=true] - 无头模式
 * @param {{width:number,height:number}} [options.viewport] - 视口尺寸（缺省 1280×800）
 * @param {object|null} [options.playwright=null] - 测试注入用 playwright 模块（缺省动态 import 'playwright'）
 * @returns {Promise<{browser: object, context: object, page: object, viewport: {width:number,height:number}, close: Function}>}
 */
export async function createBrowser({ mode = 'launch', cdpUrl = null, headless = true, viewport = DEFAULT_VIEWPORT, playwright = null } = {}) {
  if (mode === 'cdp') {
    // 接口留缝（§4.4）：签名先立住，实现二期交付。响亮报错，不静默回退 launch。
    throw new Error(`web 平台 connectOverCDP 暂未实现（cdpUrl=${cdpUrl ?? '未提供'}）：首期仅支持 mode:'launch'，二期接管本机 Chrome 复用登录态`);
  }
  if (mode !== 'launch') throw new Error(`未知浏览器模式: ${mode}（可用: launch/cdp）`);

  const pw = playwright ?? await import('playwright');
  const { chromium } = pw;
  // 优先本机 Chrome channel（spike 已验证 chrome channel headless 可用）；
  // channel 缺失（未装 Chrome）时回退 playwright chromium 二进制。
  let browser;
  try {
    browser = await chromium.launch({ channel: 'chrome', headless, timeout: LAUNCH_TIMEOUT_MS });
  } catch (channelError) {
    try {
      browser = await chromium.launch({ headless, timeout: LAUNCH_TIMEOUT_MS });
    } catch (fallbackError) {
      throw new Error(`浏览器启动失败：chrome channel 不可用（${String(channelError?.message ?? channelError).split('\n')[0]}），chromium 回退也失败（${String(fallbackError?.message ?? fallbackError).split('\n')[0]}）。请安装 Chrome 或运行 npx playwright install chromium`);
    }
  }
  try {
    // acceptDownloads：下载事件捕获（waitForDownload/saveDownload 依赖）；
    // Playwright 默认即为 true，显式声明防版本行为回退。
    const context = await browser.newContext({ viewport, deviceScaleFactor: 1, acceptDownloads: true });
    const page = await context.newPage();
    return {
      browser,
      context,
      page,
      viewport,
      async close() {
        await browser.close().catch(() => {});
      },
    };
  } catch (error) {
    await browser.close().catch(() => {});
    throw error;
  }
}