// 渲染层普通 JSON → UiNode。此模块不接触 DOM 或 CDP，便于离线验证。
export const DEFAULT_MAX_NODES = 400;
const INTERACTIVE_ROLES = new Set(['button', 'link', 'tab', 'menuitem', 'option', 'checkbox', 'radio', 'switch', 'textbox', 'searchbox', 'combobox']);
const INTERACTIVE_TAGS = new Set(['button', 'wx-button', 'input', 'wx-input', 'textarea', 'wx-textarea', 'select', 'wx-select', 'switch', 'checkbox', 'radio']);
// item 只在带额外修饰词时出现；通用 item 容器与普通 navigation 容器不算可点。
const SPECIFIC_CLASS = /(^|[-_\s])(btn|button|entry|link|tab|action|cell|option|switch|checkbox|radio|menu|card|close|submit|confirm|add|more|select)([-_\s]|$)/i;
const COMPOUND_ITEM_CLASS = /(?:^|[-_\s])(?:item|nav)(?:__|[-_])/i;

function textValue(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

function readBounds(value) {
  const source = value?.bounds ?? value;
  if (Array.isArray(source) && source.length === 4 && source.every((part) => Number.isFinite(Number(part)))) {
    const bounds = source.map(Number);
    const rect = { x: bounds[0], y: bounds[1], width: bounds[2] - bounds[0], height: bounds[3] - bounds[1] };
    return rect.width > 0 && rect.height > 0 ? rect : null;
  }
  if (source == null || typeof source !== 'object') return null;
  const hasCoordinate = source.x != null || source.left != null;
  const hasSize = source.width != null || source.w != null;
  const hasHeight = source.height != null || source.h != null;
  const x = Number(hasCoordinate ? (source.x ?? source.left) : 0);
  const y = Number(hasCoordinate ? (source.y ?? source.top) : 0);
  const width = Number(hasSize ? (source.width ?? source.w) : 0);
  const height = Number(hasHeight ? (source.height ?? source.h) : 0);
  if (![x, y, width, height].every(Number.isFinite)) return null;
  if (width <= 0 || height <= 0) return null;
  return { x, y, width, height };
}

function intersectsViewport(rect, viewport) {
  if (!viewport) return true;
  const width = Number(viewport.width ?? viewport.w);
  const height = Number(viewport.height ?? viewport.h);
  if (!(width > 0) || !(height > 0)) return true;
  return rect.x < width && rect.y < height && rect.x + rect.width > 0 && rect.y + rect.height > 0;
}

function normalizedClass(node) {
  return textValue(node.className ?? node.class ?? node.cls);
}

export function isPasswordInput(node) {
  const tag = String(node?.tag ?? '').toLowerCase();
  const type = String(node?.type ?? '').toLowerCase();
  return (tag === 'input' || tag === 'wx-input' || tag === 'textarea' || tag === 'wx-textarea')
    && (type === 'password' || node?.password === true || node?.password === 'true');
}

export function inferClickable(node) {
  if (!node || typeof node !== 'object') return false;
  const tag = String(node.tag ?? '').toLowerCase();
  const role = String(node.ariaRole ?? node.role ?? node['aria-role'] ?? '').toLowerCase();
  const hoverClass = normalizedClass({ className: node.hoverClass ?? node['hover-class'] });
  const cls = normalizedClass(node);
  if (INTERACTIVE_ROLES.has(role) || INTERACTIVE_TAGS.has(tag)) return true;
  if (hoverClass && hoverClass !== 'none') return true;
  // 渲染层 bindtap 已被剥离；即使意外出现在 JSON 中也不拿它推断可点。
  if (SPECIFIC_CLASS.test(cls)) return true;
  return COMPOUND_ITEM_CLASS.test(cls);
}

function mapNode(source, index, state, options, parent) {
  if (state.count >= state.maxNodes || !source || typeof source !== 'object') return null;
  if (source.visible === false || source.hidden === true || source.disabledVisibility === true) return null;
  const rect = readBounds(source);
  if (!rect || !intersectsViewport(rect, options.viewport)) return null;
  const password = isPasswordInput(source);
  const bounds = [rect.x, rect.y, rect.x + rect.width, rect.y + rect.height];
  const tag = String(source.tag ?? '').toLowerCase();
  const className = normalizedClass(source);
  const node = {
    index,
    text: password ? '' : textValue(source.text || source.label || source.value),
    cls: className ? `${tag} ${className}` : tag,
    resourceId: String(source.id ?? ''),
    ariaRole: textValue(source.ariaRole ?? source.role ?? source['aria-role']),
    role: textValue(source.role),
    contentDesc: textValue(source.ariaLabel ?? source['aria-label']),
    // placeholder 是输入框唯一的可见锚之一：与 Web 同口径参与 text=/text*= 定位，密码框必须置空。
    placeholder: password ? '' : textValue(source.placeholder ?? source['placeholder']),
    clickable: inferClickable(source) || source.cursor === 'pointer',
    enabled: source.disabled !== true && source.disabled !== 'true' && source.ariaDisabled !== 'true',
    password,
    bounds,
    center: [Math.floor((bounds[0] + bounds[2]) / 2), Math.floor((bounds[1] + bounds[3]) / 2)],
    children: [],
  };
  if (parent) Object.defineProperty(node, 'parent', { value: parent, enumerable: false, configurable: true });
  state.count += 1;
  const children = Array.isArray(source.children) ? source.children : [];
  for (let childIndex = 0; childIndex < children.length && state.count < state.maxNodes; childIndex++) {
    const child = mapNode(children[childIndex], childIndex, state, options, node);
    if (child) node.children.push(child);
  }
  return node;
}

function normalizedLimit(value) {
  if (value === undefined) return DEFAULT_MAX_NODES;
  if (!Number.isInteger(value) || value < 1) throw new RangeError('maxNodes 必须是正整数');
  return value;
}

export function domJsonToUiNodes(input, { maxNodes, viewport } = {}) {
  const source = Array.isArray(input) ? input : input?.nodes;
  if (!Array.isArray(source)) return [];
  const state = { count: 0, maxNodes: normalizedLimit(maxNodes) };
  const options = { viewport: viewport ?? input?.viewport ?? null };
  const roots = [];
  for (let index = 0; index < source.length && state.count < state.maxNodes; index++) {
    const node = mapNode(source[index], index, state, options, null);
    if (node) roots.push(node);
  }
  return roots;
}
