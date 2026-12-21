// 生成可直接交给 Runtime.evaluate 的渲染层遍历函数源码；不在这里执行或连接 CDP。
import { DEFAULT_MAX_NODES } from './dom-to-uitree.js';

export function buildDomTraversalScript({ maxNodes = DEFAULT_MAX_NODES } = {}) {
  if (!Number.isInteger(maxNodes) || maxNodes < 1) throw new RangeError('maxNodes 必须是正整数');
  // 生成独立函数：window 由调用方显式传入，便于离线 DOM 验证；默认根为 document.body。
  return `function(rootWindow, traversalRoot) {
  const doc = rootWindow.document;
  const root = traversalRoot || doc.body || doc.documentElement;
  const viewport = { width: rootWindow.innerWidth || 0, height: rootWindow.innerHeight || 0 };
  const state = { count: 0, limit: ${maxNodes}, truncated: false };
  function directText(el) {
    let value = '';
    for (const child of el.childNodes || []) {
      if (child.nodeType === 3) value += child.nodeValue || '';
    }
    return value.replace(/\\s+/g, ' ').trim();
  }
  function geometry(el) {
    if (!el.getBoundingClientRect) return null;
    const rect = el.getBoundingClientRect();
    const result = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
    if (!(result.width > 0 && result.height > 0)) return null;
    if (result.x >= viewport.width || result.y >= viewport.height || result.x + result.width <= 0 || result.y + result.height <= 0) return null;
    return result;
  }
  function styleOf(el) {
    try { return rootWindow.getComputedStyle(el) || null; } catch (e) { return null; }
  }
  function visit(el, inheritedPassword) {
    if (state.count >= state.limit) { state.truncated = true; return []; }
    const style = styleOf(el);
    // display:none / opacity:0 / hidden 整棵子树不渲染；visibility:hidden 允许子元素用
    // visibility:visible 覆盖，故只丢弃自身节点、继续下探子节点。
    if (el.hidden || el.getAttribute('hidden') !== null || el.getAttribute('aria-hidden') === 'true') return [];
    if (style && (style.display === 'none' || style.opacity === '0')) return [];
    const selfHidden = Boolean(style && (style.visibility === 'hidden' || style.visibility === 'collapse'));
    const bounds = geometry(el);
    const tag = String(el.tagName || '').toLowerCase();
    const type = String(el.getAttribute('type') || '').toLowerCase();
    const isInputHost = tag === 'wx-input' || tag === 'wx-textarea';
    const passwordAttr = el.getAttribute('password');
    const ownPassword = (tag === 'input' || isInputHost || tag === 'textarea')
      && (type === 'password' || passwordAttr === 'true' || passwordAttr === '');
    const password = inheritedPassword || ownPassword;
    const nestedPassword = isInputHost ? ownPassword : inheritedPassword;
    const visitChildren = () => {
      const nested = [];
      for (const child of el.children || []) {
        if (state.count >= state.limit) { state.truncated = true; break; }
        nested.push(...visit(child, nestedPassword));
      }
      return nested;
    };
    if (!bounds || selfHidden) return visitChildren();
    const node = {
      tag: tag,
      id: el.id || '',
      className: typeof el.className === 'string' ? el.className : String(el.className && el.className.baseVal || ''),
      text: password ? '' : (directText(el) || ((tag === 't-tab-bar-item' || tag === 'wx-tab-bar-item' || el.getAttribute('role') === 'tab') ? el.getAttribute('text') || '' : '')),
      ariaRole: el.getAttribute('aria-role') || el.getAttribute('role') || '',
      role: el.getAttribute('role') || '',
      ariaLabel: password ? '' : (el.getAttribute('aria-label') || ''),
      label: password ? '' : (el.getAttribute('label') || ''),
      placeholder: password ? '' : (el.getAttribute('placeholder') || ''),
      hoverClass: el.getAttribute('hover-class') || '',
      type: type,
      password: password,
      disabled: el.getAttribute('disabled') !== null,
      bounds: bounds,
      cursor: rootWindow.getComputedStyle(el).cursor || '',
      children: [],
    };
    if (!password && (tag === 'input' || tag === 'wx-input' || tag === 'textarea' || tag === 'wx-textarea')) {
      node.text = String(el.value || '');
    }
    state.count += 1;
    node.children = visitChildren();
    return [node];
  }
  const nodes = root ? visit(root, false) : [];
  return { nodes: nodes, viewport: viewport, count: state.count, truncated: state.truncated };
}`;
}
