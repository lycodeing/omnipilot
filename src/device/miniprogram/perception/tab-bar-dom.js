// 真实 tabBar DOM 探针：只报告实际存在且有几何的标签，不用配置推算位置。
import { buildDomTraversalScript } from './traversal-script.js';

// expectedTexts：配置里的 tab 文案（可选）。通用 [role="tabbar"] 兜底必须同时满足
// 「≥2 个 item」「所有有文案的 item 都在配置文案集合内」「item 位于视口下半部」，
// 避免业务页的分类/榜单 tab 栏被当成底部导航并触发错误 switchTab。
export function buildTabBarDomScript({ expectedTexts = [] } = {}) {
  const texts = JSON.stringify((Array.isArray(expectedTexts) ? expectedTexts : []).map((text) => String(text ?? '').trim()).filter(Boolean));
  return `function(rootWindow) {
    const traverse = (${buildDomTraversalScript({ maxNodes: 80 })});
    const doc = rootWindow.document;
    // 明确的自定义 tabBar 组件优先；[role="tabbar"] 过于宽泛，只在没有专用组件时作为兜底。
    const preferred = Array.from(doc.querySelectorAll('t-tab-bar, wx-tab-bar, custom-tab-bar, .custom-tab-bar, .t-tab-bar'));
    const generic = Array.from(doc.querySelectorAll('[role="tabbar"]')).filter((el) => !preferred.includes(el));
    const candidates = preferred.map((el) => ({ el, strict: false }))
      .concat(generic.map((el) => ({ el, strict: true })));
    // 与 tab-bar.js isTabBarItem 同一判据：aria/role=tab 或 tab/tab-bar-item 类名。
    const isItem = (node) => node.ariaRole === 'tab' || node.role === 'tab'
      || /(?:^|[-_\\s])tab(?:[-_\\s]|$)/i.test(node.className || '') || /tab-bar-item/i.test(node.className || '');
    const hasItem = (nodes) => nodes.some((node) => isItem(node) || hasItem(node.children || []));
    const collectItems = (nodes, out = []) => { for (const node of nodes) { if (isItem(node)) out.push(node); collectItems(node.children || [], out); } return out; };
    const expected = new Set(${texts});
    const allTextsAllowed = (items) => Array.from(expected).length > 0
      && items.every((item) => { const text = String(item.text || item.ariaLabel || '').trim(); return !text || expected.has(text); });
    const nearBottom = (items, viewport) => {
      const tops = items.map((item) => (Array.isArray(item.bounds) ? item.bounds[1] : null)).filter(Number.isFinite);
      if (!tops.length) return true;
      const minTop = Math.min(...tops);
      return minTop >= viewport.height * 0.55;
    };
    for (const { el, strict } of candidates) {
      const snapshot = traverse(rootWindow, el);
      // 空占位 root（可见但无任何 item）不得阻断后续真实 root 的探测。
      if (!snapshot.nodes.length || !hasItem(snapshot.nodes)) continue;
      if (strict) {
        const items = collectItems(snapshot.nodes);
        if (items.length < 2) continue;
        if (!allTextsAllowed(items)) continue;
        if (!nearBottom(items, snapshot.viewport || { height: 0 })) continue;
      }
      return snapshot.nodes.length === 1 ? { ...snapshot.nodes[0], tabBarRoot: true } : { tag: 'tabbar-fragment', tabBarRoot: true, children: snapshot.nodes };
    }
    return null;
  }`;
}