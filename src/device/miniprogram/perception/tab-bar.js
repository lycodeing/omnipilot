// tabBar 策略：只接受当前页面真实 DOM 的实测几何；配置仅用于关联页面路径。
import { domJsonToUiNodes } from './dom-to-uitree.js';

function normalizePagePath(value) {
  return String(value ?? '').replace(/\.html$/, '').replace(/^\/+/, '');
}

function normalizeItems(config) {
  if (!config || !Array.isArray(config.list)) return [];
  return config.list.map((item) => ({
    text: String(item?.text ?? '').trim(),
    pagePath: normalizePagePath(item?.pagePath),
  })).filter((item) => item.pagePath);
}

function validLayout(layout, count) {
  const width = Number(layout?.viewport?.width ?? layout?.viewport?.w);
  const height = Number(layout?.viewport?.height ?? layout?.viewport?.h);
  const tabHeight = Number(layout?.height);
  if (!(width > 0) || !(height > 0) || !(tabHeight > 0) || tabHeight > height || count < 1) return null;
  return { width, height, tabHeight };
}

export function composeTabBarNodes(config, layout) {
  const items = normalizeItems(config);
  const geometry = validLayout(layout, items.length);
  if (!geometry) return [];
  const width = geometry.width / items.length;
  const itemsJson = items.map((item, index) => ({
    tag: 'tabbar-item',
    className: 'tab-bar-item',
    ariaRole: 'tab',
    ariaLabel: item.text,
    text: item.text,
    visible: true,
    bounds: {
      x: index * width,
      y: geometry.height - geometry.tabHeight,
      width,
      height: geometry.tabHeight,
    },
    children: [],
  }));
  return domJsonToUiNodes(itemsJson, { viewport: layout.viewport }).map((node, index) => ({ ...node, resourceId: items[index].pagePath, pagePath: items[index].pagePath, isTabBar: true }));
}

function linkConfig(node, items) {
  const byText = items.find((item) => item.text && (item.text === node.text || item.text === node.contentDesc));
  if (!byText) return node;
  const linkedChildren = node.children.map((child) => linkTree(child, items));
  return {
    ...node,
    resourceId: byText.pagePath,
    pagePath: byText.pagePath,
    isTabBar: true,
    clickable: true,
    children: linkedChildren,
  };
}

function linkTree(node, items) {
  const linked = linkConfig(node, items);
  return { ...linked, children: linked.children.map((child) => linkTree(child, items)) };
}

const TAB_BAR_ROOT_TOKENS = new Set(['tabbar', 't-tab-bar', 'wx-tab-bar', 'custom-tab-bar']);
const TAB_BAR_ITEM_TOKEN = /^(?:t-)?(?:tab-bar-item|tabbar-item|tab-item)$/i;
const TAB_WORD = /(?:^|[-_\s])tab(?:[-_\s]|$)/i;

function classTokens(node) {
  return String(node.cls || '').split(/\s+/).filter(Boolean);
}

// 根判定必须按「class token 恰好等于 tabbar/t-tab-bar/...」而不是子串：TDesign 编译产物里
// 根节点的 token 是 t-tab-bar，而它的项是 t-tab-bar-item；子串匹配会把项也当根。
function isTabBarRoot(node) {
  if (node.tabBarRoot === true || node.ariaRole === 'tabbar' || node.role === 'tabbar' || node.role === 'tablist') return true;
  return classTokens(node).some((token) => TAB_BAR_ROOT_TOKENS.has(token.toLowerCase()));
}

function isTabBarItem(node) {
  if (isTabBarRoot(node)) return false;
  if (node.ariaRole === 'tab' || node.role === 'tab') return true;
  const tokens = classTokens(node);
  if (tokens.some((token) => TAB_BAR_ITEM_TOKEN.test(token))) return true;
  return TAB_WORD.test(node.cls || '');
}

// 真实 DOM 里 tab 文案常在内层节点（如 t-tab-bar-item__text > bar-index--text），
// 项节点自身 text 为空；关联 pagePath 前必须取子树里第一段非空文案。
function firstText(node) {
  if (node.text) return node.text;
  if (node.contentDesc) return node.contentDesc;
  for (const child of node.children || []) {
    const text = firstText(child);
    if (text) return text;
  }
  return '';
}

function withItemText(node) {
  return node.text ? node : { ...node, text: firstText(node) };
}

function findTabBarItems(node, insideRoot = false) {
  const root = isTabBarRoot(node);
  const scoped = insideRoot || root;
  if (scoped && isTabBarItem(node)) return [withItemText(node)];
  return node.children.flatMap((child) => findTabBarItems(child, scoped));
}

// 配置文案与真实 DOM 文案可能不一致（示例项目配置「我的」、DOM「个人中心」）。
// linkTree 会把子树里所有同文案节点都打上 isTabBar/pagePath；对 tabBar 来说只有 item 本体
// 是可点单元，文字子节点再带一次标记会在树里重复出现多个「首页」，也可能抢走 switchTab 匹配。
function stripNestedTabFlags(node) {
  const { isTabBar, pagePath, ...rest } = node;
  return { ...rest, children: (node.children || []).map(stripNestedTabFlags) };
}

function keepTopLevelTabFlags(nodes) {
  return nodes.map((node) => ({ ...node, isTabBar: true, children: (node.children || []).map(stripNestedTabFlags) }));
}

// 项数量与配置一致时按顺序关联，比文案更可靠；数量不一致才退回文案匹配。
function linkItemsByOrder(nodes, items) {
  if (!nodes.length || nodes.length !== items.length) return keepTopLevelTabFlags(nodes);
  return keepTopLevelTabFlags(nodes.map((node, index) => ({
    ...node,
    resourceId: items[index].pagePath,
    pagePath: items[index].pagePath,
    isTabBar: true,
    clickable: true,
  })));
}

export function resolveTabBarNodes({ dom = null, config = null } = {}) {
  const items = normalizeItems(config);
  if (!dom || !items.length) return { source: 'none', nodes: [] };
  const source = Array.isArray(dom) ? dom : [dom];
  // tabBarRoot 是探针在真实 DOM 上确认的作用域标记，必须在 JSON→UiNode 映射前消费：
  // 零尺寸 root 会被几何过滤丢弃、普通 view 包装层不带任何 tab 类名，映射后无法再恢复作用域。
  // 探针在零尺寸 root 下多个直接子项时会合成无 bounds 的 tabbar-fragment；映射器会因父节点
  // 无几何而丢弃整棵子树，必须先把它展开成标记子项列表。
  const scopedSource = [];
  for (const node of source) {
    if (!node || typeof node !== 'object' || node.tabBarRoot !== true) continue;
    if (node.tag === 'tabbar-fragment' && Array.isArray(node.children)) scopedSource.push(...node.children);
    else scopedSource.push(node);
  }
  const linkedSource = (node) => {
    const children = Array.isArray(node.children) ? node.children.map(linkedSource) : [];
    const byText = items.find((item) => item.text && (item.text === node.text || item.text === node.ariaLabel));
    return byText ? { ...node, id: byText.pagePath, pagePath: byText.pagePath, children } : { ...node, children };
  };
  if (scopedSource.length) {
    const nodes = domJsonToUiNodes(scopedSource.map(linkedSource)).map((node) => linkTree(node, items));
    const scopedItems = linkItemsByOrder(nodes.flatMap((node) => findTabBarItems(node, true)), items);
    if (scopedItems.length) return { source: 'dom', nodes: scopedItems };
    return { source: 'none', nodes: [] };
  }
  const nodes = domJsonToUiNodes(source.map(linkedSource)).map((node) => linkTree(node, items));
  // 作用域必须从真正的 root 节点开始，不能用「某顶层子树包含 root」把整棵子树预算作用域，
  // 否则 root 之外的同文案 role=tab 会被误当 tabBar 项并关联成 switchTab 目标。
  const directItems = linkItemsByOrder(nodes.flatMap((node) => findTabBarItems(node, false)), items);
  if (directItems.length) return { source: 'dom', nodes: directItems };
  return { source: 'none', nodes: [] };
}
