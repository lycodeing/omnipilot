// a11y 树 → UiNode[]（契约 §1.1 形状）+ 稳定 hash（web 平台设计 §3.2）。
// 主通道 page.ariaSnapshotJSON({ mode:'ai', boxes:true })（playwright 1.65.1，spike 已验证）：
//   - ai 模式带 ref/cursor:pointer/box（一次往返取全部 boundingBox，满足 P95<500ms 预算，
//     不逐节点 boundingBox N 次往返）；default 模式无 ref/cursor（tmp/web-probe/probe.mjs 实测）。
//   - box 为 viewport 坐标系 CSS 像素、Math.round 取整（playwright-core renderAriaTreeAsJSON 源码核实）。
// resourceId/contentDesc/password 补采：一次 page.evaluate 取 DOM 锚点
// （[id]/[data-testid]/[aria-label]/input 等），按 box 四元组全等对齐到 a11y 节点
// （tmp/web-probe/probe4.mjs 实测两侧取整口径一致）。SPA 重渲染后 bounds 全变但
// resourceId 不变——identity 锚提升策略链与 R2 校验命中率（§4.2，不绕过 bounds 全等约束）。
// 易变属性不入 hash：焦点态（active）与 ref 序号在映射时剥离；bounds 入 hash 与 Android
// 同口径，滚动后 hash 变化是预期行为（页面确实变了）。
// a11y 缺失的节点（canvas/自定义控件）树里没有就是没有，locate 策略链自然落到 VLM 兜底。

import { treeHash } from '../uitree.js';

/** cls 前缀：与 Android 类名（android.*）区分 */
export const WEB_CLASS_PREFIX = 'web.';

/** 可交互 role 集合（§3.2：clickable 判定之一；另一判据是 cursor:pointer） */
const CLICKABLE_ROLES = new Set([
  'button', 'link', 'checkbox', 'radio', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio',
  'option', 'switch', 'searchbox', 'textbox', 'combobox', 'slider', 'spinbutton', 'treeitem',
]);

/** 纯容器 role：无 name/text 且不可点时不进树（减噪；有文本/可点的 generic 保留） */
const CONTAINER_ROLES = new Set(['generic', 'none', 'presentation']);

/** 值型控件 role：DOM value 即内容语义（playwright 把 input.value 放进 children，源码核实） */
const VALUE_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton']);

/**
 * 勾选态 role 集合（与 playwright-core kAriaCheckedRoles 同源，1.65.1 coreBundle 源码核实）。
 * renderAriaTreeAsJSON 只在 checked===true 或 'mixed' 时输出该字段（false 被省略），
 * 因此这些 role 的节点缺省按未勾选处理——否则「勾选生效」在树文本/hash 上零变化，
 * 模型看不到已勾选会反复 toggle 回退（S4 知情同意页振荡根因）。
 */
const CHECKABLE_ROLES = new Set(['checkbox', 'menuitemcheckbox', 'option', 'radio', 'switch', 'menuitemradio', 'treeitem']);

/**
 * 密码掩码：等长 • 串，与 android/input.js readTextAt 回读脱敏同口径。
 * 长度保留 → 输入前后（长度变化）hash 仍变（screen_diff/waitIdle 基础）；明文不入树。
 */
function maskPasswordValue(value) {
  return '•'.repeat(String(value ?? '').length);
}

/** 行内文本 role：高亮/强调等不阻断文本流的子节点（拼接父 text 时计入） */
const INLINE_TEXT_ROLES = new Set([`${WEB_CLASS_PREFIX}emphasis`, `${WEB_CLASS_PREFIX}strong`, `${WEB_CLASS_PREFIX}code`, `${WEB_CLASS_PREFIX}mark`]);

/**
 * box({x,y,width,height}) → bounds 四元组 [l,t,r,b]（整数，viewport 坐标系）。
 * 缺 box（a11y 节点无对应元素几何）返回零面积 [0,0,0,0]——Web 树无 WebView 壳概念，
 * 零面积节点会被共享 inScreen 严格过滤（隐藏语义），与 Android 纯原生树同口径。
 */
export function boxToBounds(box) {
  if (!box || typeof box !== 'object') return [0, 0, 0, 0];
  const x = Math.round(Number(box.x) || 0);
  const y = Math.round(Number(box.y) || 0);
  const w = Math.round(Number(box.width) || 0);
  const h = Math.round(Number(box.height) || 0);
  return [x, y, x + w, y + h];
}

/** bounds 四元组的对齐键（DOM 锚点与 a11y box 全等匹配用） */
function boundsKey(bounds) {
  return bounds.join(',');
}

/**
 * DOM 锚点列表 → 按 boundsKey 索引的 Map（每键保留全部锚点，对齐时再择优）。
 * 同 bounds 多锚点常见：块级容器与其唯一行内子元素共享同一 box
 * （playwright a11y 对无名 generic 会折叠到子内容，box 取的是容器 rect）。
 */
export function indexDomAnchors(anchors) {
  const byBounds = new Map();
  for (const anchor of anchors ?? []) {
    const key = boundsKey(boxToBounds(anchor.box));
    const list = byBounds.get(key);
    if (list) list.push(anchor);
    else byBounds.set(key, [anchor]);
  }
  return byBounds;
}

/**
 * 锚点文本与节点文本一致性判定：全等，或双向前缀匹配。
 * 锚点 textContent 采集时截断 120 字符（防大容器拖慢序列化），长文本容器
 * 截断串永不等于完整节点文本——前缀匹配保住长文本场景的 identity 锚择优。
 * 反向（节点文本是锚点文本前缀）覆盖 a11y name 被规范化截短的情形。
 */
function anchorTextMatches(anchorText, nodeText) {
  const a = String(anchorText ?? '').trim();
  const n = String(nodeText ?? '').trim();
  if (!a || !n) return false;
  return a === n || a.startsWith(n) || n.startsWith(a);
}

/**
 * 同 bounds 多锚点择优：识别信息量优先（id > testid > ariaLabel），
 * a11y 节点文本与锚点元素文本一致者加权（容器折叠场景：div#zone 与 span#count
 * 同 box，节点文本来自 span → 选 span）。
 */
function pickAnchor(candidates, nodeText) {
  if (!candidates?.length) return null;
  if (candidates.length === 1) return candidates[0];
  const score = (a) => {
    let s = (a.id ? 4 : 0) + (a.testid ? 2 : 0) + (a.ariaLabel ? 1 : 0);
    if (anchorTextMatches(a.textContent, nodeText)) s += 8;
    return s;
  };
  return candidates.reduce((best, a) => (score(a) > score(best) ? a : best), candidates[0]);
}

/** 包含式锚点判定的 box 包含容差（像素），语义见 findContainingAnchor */
const CONTAIN_TOLERANCE_PX = 2;

/**
 * 包含式锚点兜底：a11y 无名 generic 折叠到子内容时 box 取的是容器 rect，
 * 真实内容锚（带 id/testid 的行内子元素）box 更小且文本一致
 * （实测：div#spa-zone 全宽 vs span#spa-count 文本宽）。
 * 在「被节点 box 包含（容差 2px）、面积更小、文本一致」的锚点中选面积最小者。
 * 仅对文本非空节点启用；有精确命中也参与比较——容器 id 不如内容 id 贴近定位语义。
 */
function findContainingAnchor(anchorsByBounds, bounds, nodeText) {
  if (!nodeText) return null;
  const [l, t, r, b] = bounds;
  const nodeArea = Math.max(1, (r - l) * (b - t));
  let best = null;
  let bestArea = Infinity;
  for (const [key, candidates] of anchorsByBounds) {
    const [al, at, ar, ab] = key.split(',').map(Number);
    if (al < l - CONTAIN_TOLERANCE_PX || at < t - CONTAIN_TOLERANCE_PX
      || ar > r + CONTAIN_TOLERANCE_PX || ab > b + CONTAIN_TOLERANCE_PX) continue;
    const anchorArea = Math.max(1, (ar - al) * (ab - at));
    if (anchorArea >= nodeArea) continue;
    for (const anchor of candidates) {
      if (!anchor.id && !anchor.testid) continue;
      if (!anchorTextMatches(anchor.textContent, nodeText)) continue;
      if (anchorArea < bestArea) { best = anchor; bestArea = anchorArea; }
    }
  }
  return best;
}

/**
 * 按「节点中心点落在锚点 box 内」找语义锚点（空文本图标按钮用）。
 * 取面积最小的命中锚点（最贴近的那层容器/元素）。只认带 textContent 语义名的锚点，
 * 避免把整屏容器锚点当成按钮。
 */
function findAnchorByCenter(anchorsByBounds, bounds) {
  const [l, t, r, b] = bounds;
  const cx = (l + r) / 2;
  const cy = (t + b) / 2;
  let best = null;
  let bestArea = Infinity;
  for (const [key, candidates] of anchorsByBounds) {
    const [al, at, ar, ab] = key.split(',').map(Number);
    if (cx < al || cx > ar || cy < at || cy > ab) continue;
    const area = Math.max(1, (ar - al) * (ab - at));
    for (const anchor of candidates) {
      if (!String(anchor.textContent ?? '').trim()) continue;
      if (area < bestArea) { best = anchor; bestArea = area; }
    }
  }
  return best;
}

/**
 * 单个 a11y JSON 节点 → UiNode（契约形状）。剥离 active/ref 等易变字段。
 * text 语义：值型控件（textbox 等）text=DOM value（输入内容即变化信号，
 * name 是标签文本归 contentDesc）；其余节点 text=a11y name 优先、独生文本子节点兜底。
 * @param {object} ariaNode - ariaSnapshotJSON 节点 { role, name?, text?, children?, box?, cursor?, disabled?, ... }
 * @param {Map<string,object>} anchorsByBounds - DOM 锚点索引
 * @param {number} index - 兄弟序号（class=...#index=N 的 index 语义）
 * @returns {object|null} UiNode；纯容器且无文本/不可点时返回 null（子节点上提由调用方处理）
 */
export function mapAriaNode(ariaNode, anchorsByBounds, index = 0) {
  const role = String(ariaNode?.role ?? '');
  if (!role || role === 'text') return null; // 静态文本片段由 convertList 归并，不单独成节点
  const bounds = boxToBounds(ariaNode.box);
  const name = String(ariaNode.name ?? '');
  const isValueRole = VALUE_ROLES.has(role);
  // 图标菜单项的 aria text 常夹带图标字体字符（私用区 U+E000–U+F8FF）与零宽字符，
  // 会让判空和 text= 精确匹配都失败，先归一成纯文字。
  const stripInvisible = (s) => String(s ?? '')
    .replace(/[\u200b-\u200f\u2028\u2029\ufeff]/g, '')
    .replace(/[\uE000-\uF8FF]/g, '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const displayText = isValueRole ? name : (name || String(ariaNode.text ?? ''));
  const displayTextVisible = stripInvisible(displayText);
  // 锚点对齐：精确命中与包含式兜底（更小的同文本内容元素）择优。
  // 容器折叠场景 div#zone 精确命中但真实内容锚是行内 span#count——取面积更小者。
  const exact = pickAnchor(anchorsByBounds.get(boundsKey(bounds)), displayText);
  const containing = findContainingAnchor(anchorsByBounds, bounds, displayText);
  // 空文本可点节点（图标按钮）按「中心点落在哪个锚点 box 内」取语义锚点，取面积最小者
  const likelyClickable = CLICKABLE_ROLES.has(role) || ariaNode.cursor === 'pointer';
  const centerAnchor = (!displayTextVisible && likelyClickable)
    ? findAnchorByCenter(anchorsByBounds, bounds)
    : null;
  const anchor = centerAnchor ?? containing ?? exact;
  // text：值型控件取 DOM value（锚点已采集；a11y children 里的 value 字符串同源于此），
  // 输入前后 value 变化 → hash 变化（screen_diff/waitIdle 的变化判定基础）。
  // password 框一律等长掩码（W2：uitree/ui_dump/readText 不得带出明文密码）。
  // 其余节点 name 优先、独生文本子节点 text 兜底；裸字符串子节点由 convertList 归并。
  // password 判定：DOM 锚点标记优先；锚点未对齐（SPA 重渲染 box 漂移）时，无名 textbox
  // 保守按密码框处理——coreBundle 对 input[type=password] 兜底 role=textbox 且
  // children=[element.value]（明文），无 name 即无标签可区分，宁可多掩码不可漏明文。
  const isPassword = Boolean(anchor?.password) || (role === 'textbox' && !name && !anchor);
  // 非值型控件文本：a11y name 优先，皆空时用 DOM 锚点 textContent 兜底
  // （Element Plus 折叠菜单、图标按钮在 a11y 里常无文本）。归一后再判，避免图标字符短路。
  const domText = String(anchor?.textContent ?? '').trim();
  const cleanName = stripInvisible(name);
  const ariaOwnText = stripInvisible(ariaNode.text);
  const text = isValueRole
    ? (isPassword ? maskPasswordValue(anchor?.value ?? ariaNode.text) : String(anchor?.value ?? ''))
    : (cleanName || ariaOwnText || domText);
  const clickable = CLICKABLE_ROLES.has(role) || ariaNode.cursor === 'pointer';
  // 纯容器减噪：generic/none/presentation 无文本且不可点 → 不产出节点（children 上提）
  if (CONTAINER_ROLES.has(role) && !text && !clickable) return null;
  const ariaLabel = anchor?.ariaLabel ?? '';
  const placeholder = String(anchor?.placeholder ?? '').trim();
  // contentDesc：值型控件的 name（标签文本）也是描述语义；aria-label 与显示文本不同时填。
  // placeholder 不并入 contentDesc：并入会把「标签 + placeholder」拼成一串，text=/desc=
  // 的精确/包含语义都被污染（label+placeholder 的框用 placeholder 反而命中不到）。
  // placeholder 独立成字段，由定位匹配链（text=/text*=/re:）单独认账。
  const descCandidate = isValueRole ? (ariaLabel || name) : ariaLabel;
  const node = {
    index,
    text,
    cls: `${WEB_CLASS_PREFIX}${role}`,
    // resourceId：DOM id 优先，data-testid 兜底（§4.2 identity 锚）
    resourceId: String(anchor?.id || anchor?.testid || ''),
    // placeholder：Web 输入框最常用的可见定位锚（常无 id/aria-label/label）。
    // 独立字段而非塞进 contentDesc，使「只有 placeholder」与「label+placeholder」两种框
    // 都能用 text=<placeholder> 命中（见 locate.js findByExactText/findByContains）。
    placeholder,
    contentDesc: descCandidate && descCandidate !== text ? descCandidate : '',
    clickable,
    enabled: ariaNode.disabled !== true,
    // 勾选态（仅可勾选 role）：'true'/'false'/'mixed' 字符串。playwright JSON 只输出
    // true/mixed，缺省=false；入 hash（treeHash checked 段），勾选生效即树变化。
    // DOM 锚点 selected 兜底：自定义控件（S4 dd-opt）无 aria-checked，class selected 即选中。
    ...(CHECKABLE_ROLES.has(role) ? { checked: ariaNode.checked === 'mixed' ? 'mixed' : ((ariaNode.checked === true || ariaNode.checked === 'true' || anchor?.selected) ? 'true' : 'false') } : {}),
    // 展开态（playwright JSON 只在 expanded===true 时输出）：下拉触发钮的确定性开合信号。
    // 非枚举挂载不入 hash（开合本身已伴随选项节点增删改 hash；与 parent/_hasAriaName 同约定）。
    password: isPassword,
    bounds,
    center: [Math.floor((bounds[0] + bounds[2]) / 2), Math.floor((bounds[1] + bounds[3]) / 2)],
    children: [],
  };
  // 有 a11y name 的节点不参与行内文本拼接（name 是规范可访问名，拼接会污染语义）；
  // 非枚举挂载，不入 hash/序列化（与 parent 同约定）。
  if (name) Object.defineProperty(node, '_hasAriaName', { value: true, enumerable: false, configurable: true });
  // iframe 归属（applyFrameOffsets 在 aria 树上标记，非枚举）：供诊断/报告区分节点来自哪个 frame。
  if (ariaNode.__frameId) Object.defineProperty(node, 'frameId', { value: ariaNode.__frameId, enumerable: false, configurable: true });
  // 展开态（playwright JSON 只在 expanded===true 时输出）：下拉触发钮的确定性开合信号。
  // 非枚举挂载不入 hash（开合已伴随选项节点增删改 hash；供护栏判定「已展开勿再点」）。
  if (ariaNode.expanded === true) Object.defineProperty(node, 'expanded', { value: true, enumerable: false, configurable: true });
  return node;
}

/**
 * iframe 子节点 box 坐标系换算（2026-12-31 能力补齐）：Playwright ariaSnapshotJSON 给的
 * iframe 子树 box 是**相对 iframe 内容框**（含 border/padding 之前）的坐标，不是主文档坐标。
 * 直接按它点击会命中主文档同坐标的别的元素，inScreen 也会误判（iframe 滚出视口后子节点仍判在屏内）。
 * 本函数把 iframe 子树每个节点的 box 加「累加内容原点偏移」转成主文档坐标（实测
 * tmp/probe/iframe-box-formula.mjs：iframe rect(300,200)+border5+padding7 → 内容原点(312,212)，
 * 子按钮 box(20,20) → 主文档 (332,232) 与真实 rect 全等；嵌套 iframe 逐层累加）。
 *
 * frames 参数：collectFrameGeoms 的产物，每项描述该 iframe 在主文档中的位置：
 *   { url, offset:{x,y}, box:{x,y,width,height}|null, zoom }
 * 配对方式（2027-01 评审修复 C2）：**几何匹配优先**——aria 树里的 iframe 节点 box 与
 * 帧的 boundingBox（主文档坐标）在父内容原点换算后全等，用它匹配，匹配不到才退回
 * 顺序配对。顺序配对会被「aria 树中不存在的帧」（空 iframe、visibility:hidden 帧）
 * 挤占位置，导致后续可见帧整体错位（评审实测：空帧在前时可见帧坐标偏到空帧上，
 * 点击静默命中错误元素）。几何匹配不消费这些帧，天然免疫。
 * 嵌套帧：aria 内层 iframe 的 box 相对父帧内容框，换算后与主文档 boundingBox 匹配。
 * 返回新数组（不修改入参）；无 frames 时原样返回（零成本，现有调用方不受影响）。
 * @param {object[]} ariaNodes - ariaSnapshotJSON 产物（或已处理的子集）
 * @param {Array<object>} [frames=[]]
 * @returns {object[]} 换算后的 aria 树（iframe 节点挂非枚举 __frameId）
 */
/** 几何匹配容差（像素）：boundingBox 取整与 aria box 有 ±1 级误差，2px 足够且不会被误配 */
const FRAME_GEOM_TOLERANCE_PX = 2;

/** 给 iframe 子树节点换算坐标：box 先加内容原点偏移，再按帧缩放因子放大（zoom≠1）。
 * aria box 是 CSS px（缩放前的逻辑尺寸），而帧的 border/padding 是缩放后的物理尺寸，
 * 内容原点 offset 已乘过 zoom，子节点 box 需同步乘 zoom 才对应主文档像素（评审 I4）。 */
function applyFrameBox(copy, offset, zoom) {
  if (!copy.box) return copy;
  copy.box = {
    x: copy.box.x * zoom + offset.x,
    y: copy.box.y * zoom + offset.y,
    width: copy.box.width * zoom,
    height: copy.box.height * zoom,
  };
  return copy;
}

export function applyFrameOffsets(ariaNodes, frames = []) {
  if (!Array.isArray(frames) || frames.length === 0) return ariaNodes;
  // 帧表副本：几何匹配消费过的帧（box 置 null）不再参与后续匹配，避免同帧重复配对。
  const pool = frames.map((f) => ({ ...f }));
  let cursor = 0;
  const matchGeom = (nodeBox, offset) => {
    if (!nodeBox) return null;
    const px = offset.x + nodeBox.x;
    const py = offset.y + nodeBox.y;
    return pool.find((f) => f.box && Math.abs(f.box.x - px) <= FRAME_GEOM_TOLERANCE_PX
      && Math.abs(f.box.y - py) <= FRAME_GEOM_TOLERANCE_PX) ?? null;
  };
  const walk = (list, offset, zoom = 1) => list.map((node) => {
    if (!node || typeof node !== 'object') return node;
    const copy = { ...node };
    if (Array.isArray(copy.children)) {
      if (copy.role === 'iframe') {
        // 几何匹配（zoom=1 时 aria box 与主文档坐标全等；zoom≠1 时换算失真，退回顺序配对）
        const nodeZoom = copy.box && Number(copy.box.zoom);
        const geom = nodeZoom === 1
          ? matchGeom(copy.box, offset)
          : (pool[cursor++] ?? null);
        if (geom && geom.box) geom.box = null; // 消费，避免重复配对
        const base = geom?.offset ?? {
          x: offset.x + (Number(geom?.rect?.x) || 0) + (Number(geom?.border?.left) || 0) + (Number(geom?.padding?.left) || 0),
          y: offset.y + (Number(geom?.rect?.y) || 0) + (Number(geom?.border?.top) || 0) + (Number(geom?.padding?.top) || 0),
        };
        const scale = (geom?.zoom ?? 1) || zoom;
        copy.children = walk(copy.children, base, scale);
        // 子节点标记 frameId（诊断/报告用；非枚举，不进 hash/序列化）
        markFrameId(copy.children, geom?.url ?? null);
      } else {
        copy.children = walk(copy.children, offset, zoom);
      }
    }
    // 当前 iframe 内的节点（含嵌套 iframe 自身）：box 换算为主文档坐标（缩放+偏移）
    return applyFrameBox(copy, offset, zoom);
  });
  return walk(ariaNodes, { x: 0, y: 0 });
}

/** 给 iframe 子树的节点挂非枚举 __frameId（mapAriaNode 读取后转挂到 UiNode.frameId）。
 * 只在未设置时写入：嵌套场景外层先递归标记会覆盖内层已打的 frameId（评审 M1）。 */
function markFrameId(nodes, frameId) {
  if (!frameId) return;
  for (const n of nodes ?? []) {
    if (n && typeof n === 'object') {
      if (!n.__frameId) Object.defineProperty(n, '__frameId', { value: frameId, enumerable: false, configurable: true });
      if (Array.isArray(n.children)) markFrameId(n.children, frameId);
    }
  }
}

/**
 * a11y JSON 数组 → UiNode[]（顶层节点数组，children 保持 a11y 层级）。
 * 纯容器被剪枝时其子节点上提到父层（保持文本/可点节点不丢）。
 * parent 以非枚举属性挂载（与 parseXmlDump 同约定，resolveClickable 向上找可点祖先用）。
 *
 * 文本子节点两种真实形态（playwright 1.65.1 coreBundle renderAriaTreeAsJSON 源码核实）：
 *   - 顶层字符串包成 { role:'text', text }；children 内多子节点的文本以**裸字符串**原样保留
 *     （单文本子节点才折叠进 node.text）。实证 tmp/spike-web/juejin-aria.json 含 57 处裸字符串。
 *   - 归并规则：父节点 text 为空时取首个非空文本片段；后续片段不丢弃——合成独立文本节点
 *     （bounds 继承父 box，cls=web.text），保证「内容变 hash 必变」（契约 §1.1 变化判定基础）。
 * @param {object[]} ariaNodes - ariaSnapshotJSON 产物
 * @param {object[]} [domAnchors=[]] - page.evaluate 补采的 DOM 锚点
 * @returns {object[]} UiNode[]
 */
export function mapAriaTree(ariaNodes, domAnchors = []) {
  const anchorsByBounds = indexDomAnchors(domAnchors);
  const attachParent = (node, parent) => {
    if (parent) Object.defineProperty(node, 'parent', { value: parent, enumerable: false, configurable: true });
  };
  // 文本片段 → 独立文本节点（父 text 已被占用时的溢出片段；bounds 继承父几何）
  const makeTextNode = (str, parent, index) => ({
    index,
    text: str,
    cls: `${WEB_CLASS_PREFIX}text`,
    resourceId: '',
    contentDesc: '',
    clickable: false,
    enabled: true,
    password: false,
    bounds: parent ? [...parent.bounds] : [0, 0, 0, 0],
    center: parent ? [...parent.center] : [0, 0],
    children: [],
  });
  const convertList = (list, parent) => {
    const out = [];
    // password 父节点（W2）：playwright 把 input.value 放进 children（coreBundle 源码核实），
    // 文本子片段即明文密码——归并/拼接一律换等长掩码，明文不进树、不入 hash。
    const parentIsPassword = Boolean(parent?.password);
    // 归并文本片段到父节点：父 text 空则填充，否则合成独立文本节点（不丢内容）
    const mergeText = (raw) => {
      const str = String(raw ?? '').trim();
      if (!str) return;
      const safeStr = parentIsPassword ? maskPasswordValue(str) : str;
      if (parent && !parent.text) {
        parent.text = safeStr;
        return;
      }
      const node = makeTextNode(safeStr, parent, out.length);
      attachParent(node, parent);
      out.push(node);
    };
    for (const ariaNode of list ?? []) {
      // 裸字符串子节点（多子节点元素的真实形态）
      if (typeof ariaNode === 'string') {
        mergeText(ariaNode);
        continue;
      }
      // 静态文本片段对象形态（顶层字符串的包装）
      if (ariaNode?.role === 'text') {
        mergeText(ariaNode.text);
        continue;
      }
      const mapped = mapAriaNode(ariaNode, anchorsByBounds, out.length);
      const childNodes = convertList(ariaNode?.children, mapped ?? parent);
      if (mapped) {
        mapped.children = childNodes;
        for (const child of childNodes) attachParent(child, mapped);
        attachParent(mapped, parent);
        out.push(mapped);
      } else {
        // 剪枝容器：子节点上提，index 重排由 out.length 天然保证
        for (const child of childNodes) {
          child.index = out.length;
          attachParent(child, parent);
          out.push(child);
        }
      }
    }
    // 行内文本拼接（实测教训）：搜索高亮把标题拆成 ['为什么', em(Rust), '是开发者中…']，
    // 旧映射父 text 只取首段'为什么'，text=完整标题 必 miss → data_extract 产 null。
    // DOM textContent 语义是全部后代文本拼接（探针实证父 A 元素 textContent=完整标题）。
    // 真实结构：link(无name) > generic(无name, 同box, 被剪枝上提) > ['为什么', em, '尾段']——
    // 首段'为什么'已归并父 text，emphasis/尾段成直接子节点；故拼接=父 text + 行内子片段。
    // 有 name 的节点不动——name 是规范可访问名，拼接反而污染。
    // 防重复：剪枝上提会让中间层与孙层对同一 parent 各走一次结尾，用非枚举标记保证只拼一次。
    if (parent && !parent._hasAriaName && !parent._inlineMerged && parent.text && out.length) {
      const parts = [];
      for (const child of out) {
        if (child._hasAriaName) continue;
        if (child.cls === `${WEB_CLASS_PREFIX}text` || INLINE_TEXT_ROLES.has(child.cls)) {
          if (child.text) parts.push(child.text);
        }
      }
      // 存在后续行内片段才拼接（单片段父 text 已完整，保持原样）
      if (parts.length >= 1) {
        parent.text = [parent.text, ...parts].join(' ');
        Object.defineProperty(parent, '_inlineMerged', { value: true, enumerable: false, configurable: true });
      }
    }
    return out;
  };
  return convertList(ariaNodes, null);
}

/**
 * 页面内 DOM 锚点采集函数（page.evaluate 注入执行，须自包含）。
 * 只取带识别属性的元素与表单控件（数量级 ~几十，非全量 DOM），一次往返。
 * box 取整口径与 playwright renderAriaTreeAsJSON 一致（Math.round(getBoundingClientRect)）。
 */
export function collectDomAnchorsInPage() {
  const out = [];
  const seen = new Set();
  // 采集范围要覆盖「a11y 有 role 但语义靠 DOM 兜底」的控件，含只有语义 class 的
  // 侧边栏展开/收起按钮（既无 id/role/aria-label，也不是 button/li）
  const SELECTOR = '[id],[data-testid],[aria-label],[role],input,textarea,select,button,a,li,[class*="collapse"],[class*="hamburger"],[class*="unfold"],[class*="fold"],[class*="menu-toggle"],[class*="sider"]'
  for (const el of document.querySelectorAll(SELECTOR)) {
    if (seen.has(el)) continue;
    seen.add(el);
    const r = el.getBoundingClientRect();
    // 零尺寸节点不采集（不可见/未布局）
    if (r.width <= 0 || r.height <= 0) continue;
    const isTextInput = el.tagName === 'INPUT' || el.tagName === 'TEXTAREA';
    const isPassword = el.tagName === 'INPUT' && String(el.type).toLowerCase() === 'password';
    out.push({
      id: el.id || '',
      testid: el.getAttribute('data-testid') || '',
      ariaLabel: el.getAttribute('aria-label') || '',
      // placeholder：Web 输入框最常用的可见定位锚（常无 id/aria-label），映射到 contentDesc。
      placeholder: String(el.getAttribute('placeholder') || '').trim(),
      // 自定义控件选中态（class selected/active/checked，S4 dd-opt 无 aria-checked）：
      // a11y checked 缺失时的 DOM 兜底信号，mapAriaNode 对齐后补 checked='true'。
      selected: /\b(selected|active|checked)\b/.test(String(el.className ?? '')),
      password: isPassword,
      // password 框采集侧即掩码：evaluate 返回值是跨进程边界，明文不出页面；
      // 等长 • 与 android/input.js readTextAt 同口径，长度变化仍驱动树 hash 变化。
      value: isTextInput ? (isPassword ? '•'.repeat(String(el.value ?? '').length) : String(el.value ?? '')) : null,
      // 元素自身可见文本（截断防大容器拖慢序列化）。无文本但有语义 class 的图标按钮
      // （侧边栏展开/收起、汉堡菜单）补一个中文语义名，否则模型只能靠视觉猜坐标。
      // 注意：evaluate 只序列化本函数，helper 必须内联。
      // 用 innerText 而非 textContent：textContent 会把 display:none 的隐藏子树文字也拼进来
      // （实测：hover 菜单 display:none 时容器 anchor textContent='悬停我编辑删除'，hover 前后
      // 树无差异）；innerText 只取渲染可见文本（隐藏子树不参与），hover 菜单显示后才进入。
      textContent: (() => {
        const cls = String(el.className ?? '') + ' ' + String(el.querySelector?.('i,[class*="icon"]')?.className ?? '')
        const raw = String(el.innerText ?? '').trim()
        if (raw) return raw.slice(0, 120)
        if (/collapse-btn|hamburger|sider-trigger|menu-fold|menu-unfold/i.test(cls)) return '展开侧边栏'
        if (/el-icon-s-unfold|el-icon-s-fold/i.test(cls)) return '展开侧边栏'
        if (/el-icon-fold|el-icon-s-unfold/i.test(cls)) return '展开侧边栏'
        return ''
      })(),
      box: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) },
    });
  }
  return out;
}

/**
 * 带硬时限的 Promise 竞速：Page.evaluate 签名无 timeout 选项（types.d.ts:6010 查证，
 * 客户端通道调用传 kNoTimeout），busy 页面 JS 长任务可让 evaluate 悬挂远超预算。
 * 超时即抛错（底层 evaluate 无法取消，但调用方按 dump 失败处理，不再阻塞等待契约）。
 */
function withDeadline(promise, timeoutMs, label) {
  let timer = null;
  const deadline = new Promise((unusedResolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} 超时（>${timeoutMs}ms）：页面 busy 或渲染器无响应`)), timeoutMs);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

/**
 * 从真实页面提取 UiNode[] + hash（dumpTree 的 fresh 路径）。
 * 两步各一次往返：ariaSnapshotJSON(ai+boxes) → evaluate(DOM 锚点)。
 * 总预算 timeoutMs 覆盖两步：第一步用剩余预算做 API 级 timeout，
 * 第二步 evaluate 无 timeout 参数，用 withDeadline 竞速兜底（剩余预算耗尽即抛错）。
 * @param {object} page - Playwright Page
 * @param {object} [options]
 * @param {number} [options.timeoutMs=8000] - 本次提取总预算（毫秒）
 * @returns {Promise<{nodes: object[], hash: string}>}
 */
export async function extractTree(page, { timeoutMs = 8_000 } = {}) {
  const startedAt = Date.now();
  const ariaNodes = await page.ariaSnapshotJSON({ mode: 'ai', boxes: true, timeout: timeoutMs });
  const remainingMs = Math.max(1, timeoutMs - (Date.now() - startedAt));
  const domAnchors = await withDeadline(page.evaluate(collectDomAnchorsInPage), remainingMs, 'DOM 锚点采集');
  // iframe 子节点 box 换算为主文档坐标（2026-12-31 能力补齐）：ariaSnapshotJSON 对 iframe
  // 子树给的 box 相对 iframe 内容框，不加回偏移会点错位置/inScreen 误判。几何采集失败
  // 不阻断树构建（退回旧行为：相对坐标）。
  let frameGeoms = [];
  try { frameGeoms = await withDeadline(collectFrameGeoms(page), remainingMs, 'iframe 几何采集'); } catch { frameGeoms = []; }
  const offsetNodes = applyFrameOffsets(Array.isArray(ariaNodes) ? ariaNodes : [], frameGeoms);
  const nodes = mapAriaTree(offsetNodes, domAnchors);
  // 语义锚点补丁：把「DOM 有明确语义名、但 a11y 树里没有对应文本」的图标按钮补成独立节点。
  // 依赖 mapAriaNode 的对齐在真实嵌套树里并不可靠（父节点先归并文本会吃掉子节点），
  // 所以这里直接按覆盖面积判断树里已无该文本节点时补一条，保证模型能按 text= 定位到
  // 这类无名图标按钮（侧边栏展开/收起、汉堡菜单等）。
  try {
    appendSemanticAnchorNodes(nodes, domAnchors);
  } catch { /* 补丁失败不阻断树构建 */ }
  return { nodes, hash: treeHash(nodes) };
}

/**
 * 采集当前 page 所有**可见** iframe 的几何（主文档视口坐标）。`frameElement().boundingBox()`
 * 由 Playwright 在浏览器侧换算成主文档坐标（实测 tmp/probe/frame-bbox-probe.mjs：嵌套/跨域
 * iframe 均可用），加 computedStyle 的 border + padding 即内容框原点。
 *
 * **隐藏 iframe 必须跳过**（2026-12-31 评审发现）：`display:none` 的 iframe 的
 * `boundingBox()` 为 null；2027-01 评审 C2 补充：`visibility:hidden` 的 iframe 有
 * `boundingBox()` 但**不进入 aria 树**——两种都必须跳过，否则按顺序配对时会让后续可见帧
 * 整体错位（评审实测：隐藏帧挤占第 1 个位置，可见帧坐标偏到隐藏帧的偏移上，点击静默命中
 * 错误元素）。判定用 `el.checkVisibility()`（Chrome 105+，headless 可用）。
 * 某可见帧几何取不到（分离/未加载）时返回 {url, offset:null, box:null}（applyFrameOffsets
 * 退回不加偏移）。box 为主文档坐标的 boundingBox（几何匹配用），zoom 为该帧的缩放因子
 * （zoom≠1 时 aria box 与主文档坐标换算失真，几何匹配不适用，见 I4）。
 * @param {object} page - Playwright Page
 * @returns {Promise<Array<{url:string, offset:{x:number,y:number}|null, box:{x,y,width,height}|null, zoom:number}>>}
 */
async function collectFrameGeoms(page) {
  const out = [];
  const walk = async (frame) => {
    for (const child of frame.childFrames()) {
      let offset = null;
      let box = null;
      let zoom = 1;
      try {
        const el = await child.frameElement();
        // visibility:hidden / display:none 的 iframe 不进 aria 树 → 跳过（几何匹配仍可能被消费）
        const visible = await el.evaluate((node) => {
          if (typeof node.checkVisibility === 'function') return node.checkVisibility();
          const cs = getComputedStyle(node);
          return cs.visibility !== 'hidden' && cs.display !== 'none';
        }).catch(() => true);
        if (!visible) continue;
        const bb = await el.boundingBox();
        if (!bb) continue; // 隐藏/零布局 iframe（display:none）不进 aria 树 → 跳过，避免后续按顺序错位
        box = { x: Math.round(bb.x), y: Math.round(bb.y), width: Math.round(bb.width), height: Math.round(bb.height) };
        const style = await el.evaluate((node) => {
          const cs = getComputedStyle(node);
          return {
            borderLeft: parseFloat(cs.borderLeftWidth) || 0,
            borderTop: parseFloat(cs.borderTopWidth) || 0,
            paddingLeft: parseFloat(cs.paddingLeft) || 0,
            paddingTop: parseFloat(cs.paddingTop) || 0,
            zoom: parseFloat(cs.zoom) || 1,
          };
        }).catch(() => ({ borderLeft: 0, borderTop: 0, paddingLeft: 0, paddingTop: 0, zoom: 1 }));
        zoom = style.zoom || 1;
        offset = {
          // border/padding 是逻辑 CSS 值，bb 是物理像素 → 内容原点 = bb + (border+padding)×zoom
          // （评审 I4 实测：zoom=1.5、border=4、padding=6、bb.x=150 → 内容原点 150+10×1.5=165）。
          x: bb.x + (style.borderLeft + style.paddingLeft) * zoom,
          y: bb.y + (style.borderTop + style.paddingTop) * zoom,
        };
      } catch { /* 几何不可得 → 退回不加偏移 */ }
      out.push({ url: child.url(), offset, box, zoom });
      await walk(child);
    }
  };
  await walk(page.mainFrame());
  return out;
}

// 把语义锚点（collectDomAnchorsInPage 用 class 推断出的「展开侧边栏」等）补成 clickable 节点。
// 必须只补「a11y 树里完全没有这段文本」的锚点：DOM 侧几乎所有元素都有 textContent，全补会
// 把整页重复一遍。真正需要补的是 a11y 丢了文字、只有 DOM class 语义的图标按钮。
function appendSemanticAnchorNodes(nodes, domAnchors) {
  const flat = [];
  const walk = (list) => {
    for (const node of list) {
      flat.push(node);
      if (Array.isArray(node.children)) walk(node.children);
    }
  };
  walk(nodes);
  const hasText = (label) => flat.some((node) => String(node.text || '').includes(label));
  for (const anchor of domAnchors) {
    const label = String(anchor.textContent || '').trim();
    if (!label) continue;
    if (hasText(label)) continue; // 树里已有该文本，不重复补
    const box = anchor.box;
    if (!box || box.width <= 0 || box.height <= 0) continue;
    const node = {
      index: nodes.length,
      text: label,
      cls: `${WEB_CLASS_PREFIX}button`,
      resourceId: anchor.id || anchor.testid || '',
      contentDesc: '',
      clickable: true,
      enabled: true,
      password: false,
      bounds: [box.x, box.y, box.x + box.width, box.y + box.height],
      center: [Math.round(box.x + box.width / 2), Math.round(box.y + box.height / 2)],
      children: [],
    };
    nodes.push(node);
    flat.push(node);
  }
}