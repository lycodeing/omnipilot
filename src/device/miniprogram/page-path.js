// 小程序页面路径校验与解析：设备门面 launch 与工具层共用同一份规则，避免两边校验漂移。
// 允许任意目录前缀（主包 pages/ 或分包 packageA/pages/，以及 packageA/foo/index 这种不含 pages
// 的合法页面），但仍要求至少三段（目录/子目录/页面），保持原有校验强度并拒绝裸文件名/前导 ..。
const MINIPROGRAM_PAGE_PATH_PATTERN = /^\/?(?:[A-Za-z0-9_-]+\/){2,}[A-Za-z0-9_-]+$/;
const MINIPROGRAM_PAGE_QUERY_PATTERN = /^\?[A-Za-z0-9_%.=&+\/-]+$/;

export function parseMiniprogramPagePath(value) {
  const source = String(value ?? '').trim();
  if (!source) return { error: 'launch 需要非空的小程序页面路径，例如 pages/home/home' };
  const queryIndex = source.indexOf('?');
  const rawPath = queryIndex >= 0 ? source.slice(0, queryIndex) : source;
  const query = queryIndex >= 0 ? source.slice(queryIndex) : '';
  if (!MINIPROGRAM_PAGE_PATH_PATTERN.test(rawPath) || (query && !MINIPROGRAM_PAGE_QUERY_PATTERN.test(query))) {
    return { error: `非法小程序页面路径: ${source}（应为 目录/子目录/页面，例如 pages/home/home，可带安全查询串，不允许前导 .. 或控制字符）` };
  }
  const path = rawPath.replace(/^\//, '');
  return { path, url: `/${path}${query}` };
}

export function isValidMiniprogramPagePath(value) {
  return !parseMiniprogramPagePath(value).error;
}
