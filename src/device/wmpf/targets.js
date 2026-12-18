// WMPF target 解析：从 Target.getTargets 结果里挑小程序渲染层 page target。
// 与 appId 归一/首页路径归一等「目标身份」概念一起放这里，供会话层与门面共用。

const SERVICE_URL_RE = /^https:\/\/servicewechat\.com\/([^/]+)\//;

export function appIdOf(url) {
  const matched = SERVICE_URL_RE.exec(String(url ?? ''));
  return matched ? matched[1] : null;
}

/**
 * 从 Target.getTargets 结果中挑选小程序渲染层 page target。
 * appId 未指定且只有一个候选时自动选中；多个候选要求显式指定，避免点错小程序。
 */
export function pickTarget(targets, appId = null) {
  const pages = (Array.isArray(targets) ? targets : []).filter((target) => (
    target && target.type === 'page' && appIdOf(target.url)
  ));
  if (pages.length === 0) {
    throw new Error('未找到小程序页面 target：确认微信已打开目标小程序，且 WMPFDebugger 正在运行');
  }
  if (appId) {
    const matched = pages.find((target) => appIdOf(target.url) === appId);
    if (matched) return matched;
    throw new Error(`未找到 appId=${appId} 的小程序 target，当前已打开：${pages.map((t) => appIdOf(t.url)).join(', ')}`);
  }
  if (pages.length > 1) {
    throw new Error(`同时打开多个小程序，请设置 ASK_WMPF_APPID 指定：${pages.map((t) => appIdOf(t.url)).join(', ')}`);
  }
  return pages[0];
}

// 首页路径归一：配置可写 pages/x 或 /pages/x（wx.reLaunch 需要绝对路径）。
// 空值返回 null——回首页能力需要显式配置（渲染层 wx 不提供 getLaunchOptionsSync）。
export function normalizeHomePath(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  return raw.startsWith('/') ? raw : `/${raw}`;
}
