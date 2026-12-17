// uiautomator dump XML → 结构化 UiNode（契约 §1.1 形状）
// 解析规则：bounds="[l,t][r,b]" → 数组；/dev/tty 输出按 </hierarchy> 截断去杂质（§5.0.1）
import { createHash } from 'node:crypto';

const ENTITIES = { lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decodeXml(s) {
  if (!s || !s.includes('&')) return s;
  return s
    .replace(/&(lt|gt|quot|apos|nbsp|#x?[0-9a-fA-F]+);/g, (m, code) => {
      if (code[0] === '#') {
        const n = code[1] === 'x' || code[1] === 'X' ? Number.parseInt(code.slice(2), 16) : Number.parseInt(code.slice(1), 10);
        return Number.isFinite(n) ? String.fromCodePoint(n) : m;
      }
      return ENTITIES[code] ?? m;
    })
    .replace(/&amp;/g, '&');
}

// 按 </hierarchy> 截断，并去掉 "UI hierchary dumped to: ..." 等首尾杂质。
// file 回退通道会把 uiautomator dump 的 stdout 提示行拼在 XML 前面，落盘前必须从
// <?xml 或 <hierarchy 开始截取，否则产出的文件不是合法 XML。
export function truncateAtHierarchyEnd(text) {
  const s = String(text ?? '');
  const end = s.indexOf('</hierarchy>');
  if (end === -1) return s;
  const xmlDecl = s.indexOf('<?xml');
  const hierarchy = s.indexOf('<hierarchy');
  const start = xmlDecl !== -1 && (hierarchy === -1 || xmlDecl < hierarchy) ? xmlDecl : hierarchy;
  return s.slice(start === -1 ? 0 : start, end + '</hierarchy>'.length);
}

export function parseBounds(s) {
  const m = /^\[\s*(-?\d+)\s*,\s*(-?\d+)\s*\]\s*\[\s*(-?\d+)\s*,\s*(-?\d+)\s*\]$/.exec(String(s ?? ''));
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
}

function makeNode(attrs) {
  const bounds = parseBounds(attrs.bounds) ?? [0, 0, 0, 0];
  return {
    index: Number.parseInt(attrs.index ?? '0', 10) || 0,
    text: decodeXml(attrs.text ?? ''),
    cls: attrs.class ?? '',
    resourceId: attrs['resource-id'] ?? '',
    contentDesc: decodeXml(attrs['content-desc'] ?? ''),
    clickable: attrs.clickable === 'true',
    enabled: attrs.enabled !== 'false',
    // 密码框：uiautomator 的 password="true" 标记。凭据图像面（截图遮罩）与
    // 回读面（readTextAt 掩码）靠它识别；缺省/非 "true" 一律 false。
    password: attrs.password === 'true',
    // 输入焦点：uni-app WebView 输入文本不进 a11y 树，回读恒空；focused 标记
    // 是「输入确实落在目标框」的唯一树侧证据（祖先链也认，WebView 常把焦点挂容器上）。
    focused: attrs.focused === 'true',
    // 状态类属性：复选框/单选项/按钮的选中与可用状态变化不进 text，但必须能改变树 hash，
    // 否则 wait_idle/screen_diff 会把"只勾选了一个框"误判为画面未变。
    checked: attrs.checked === 'true',
    selected: attrs.selected === 'true',
    scrollable: attrs.scrollable === 'true',
    // 附加字段（契约 §1.1 之外的增量）：节点所属包名。uiautomator XML 每节点自带 package=，
    // 根节点 package 即前台应用包——供弹窗检测从树派生前台，省一次 dumpsys 往返（性能审计 #2）。
    pkg: attrs.package ?? '',
    bounds,
    center: [Math.floor((bounds[0] + bounds[2]) / 2), Math.floor((bounds[1] + bounds[3]) / 2)],
    children: [],
  };
}

const TAG_RE = /<(\/?)([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*"[^"]*")*)\s*(\/?)>/g;
// 手动解析属性串 `name="value" ...`：避免正则回溯，语义与 XML 设备输出一致
export function parseXmlAttributes(attrBlob) {
  const attrs = {};
  const source = String(attrBlob ?? '');
  let i = 0;
  while (i < source.length) {
    while (i < source.length && (source.charAt(i) === ' ' || source.charAt(i) === '\t' || source.charAt(i) === '\n' || source.charAt(i) === '\r')) i += 1;
    const nameStart = i;
    while (i < source.length) {
      const ch = source.charAt(i);
      if (ch === '=' || ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') break;
      i += 1;
    }
    const name = source.slice(nameStart, i);
    if (!name) { i += 1; continue; }
    while (i < source.length && (source.charAt(i) === ' ' || source.charAt(i) === '\t')) i += 1;
    if (source.charAt(i) !== '=') continue;
    i += 1;
    while (i < source.length && (source.charAt(i) === ' ' || source.charAt(i) === '\t')) i += 1;
    if (source.charAt(i) !== '"') continue;
    i += 1;
    const valueStart = i;
    while (i < source.length && source.charAt(i) !== '"') i += 1;
    attrs[name] = source.slice(valueStart, i);
    if (source.charAt(i) === '"') i += 1;
  }
  return attrs;
}

// 返回 hierarchy 的顶层节点数组；parent 以非枚举属性挂在子节点上（不影响深比较/序列化）
export function parseXmlDump(xmlText) {
  const roots = [];
  const stack = [{ pseudo: true, children: roots }];
  TAG_RE.lastIndex = 0;
  let m;
  while ((m = TAG_RE.exec(String(xmlText ?? '')))) {
    const [, close, name, attrBlob, selfClose] = m;
    if (close) {
      const top = stack.pop();
      if (top?.pseudo && stack.length) stack[stack.length - 1].children.push(...top.children);
      continue;
    }
    if (name === 'hierarchy') {
      if (!selfClose) stack.push({ pseudo: true, children: [] });
      continue;
    }
    const attrs = attrBlob ? parseXmlAttributes(attrBlob) : {};
    const node = makeNode(attrs);
    const parent = stack[stack.length - 1];
    if (!parent.pseudo) Object.defineProperty(node, 'parent', { value: parent, enumerable: false, configurable: true });
    parent.children.push(node);
    if (!selfClose) stack.push(node);
  }
  return roots;
}

// 深度优先扁平数组
export function flattenNodes(nodes) {
  const out = [];
  const walk = (list) => {
    for (const n of list ?? []) {
      out.push(n);
      walk(n.children);
    }
  };
  walk(nodes);
  return out;
}

// 稳定 hash：对 (text, resourceId, cls, clickable, bounds) 五元组 + 非默认状态位做摘要。
// 该值仅用于同会话内的树变化判定（缓存/差分），不是安全用途；算法取 sha256 以避免弱哈希告警
// （旧 sha1 口径的兼容期已结束，无外部消费者）。
// checked 支持 web 的 true/false/mixed 三态。
export function treeHash(nodes) {
  const h = createHash('sha256');
  for (const n of flattenNodes(nodes)) {
    let extra = '';
    if (n.checked === true || n.checked === 'true' || n.checked === 'mixed') extra += `\u0001${String(n.checked)}`;
    if (n.selected === true || n.selected === 'true' || n.selected === 'mixed') extra += `\u0001s:${String(n.selected)}`;
    if (n.scrollable === true || n.scrollable === 'true') extra += '\u0001sc:1';
    if (n.contentDesc) extra += `\u0001d:${n.contentDesc}`;
    if (n.enabled === false) extra += '\u0001e:0';
    if (n.password) extra += '\u0001p:1';
    if (n.focused) extra += '\u0001f:1';
    h.update(`${n.text}\u0001${n.resourceId}\u0001${n.cls}\u0001${n.clickable ? 1 : 0}\u0001${n.bounds.join(',')}${extra}\u0002`);
  }
  return h.digest('hex').slice(0, 16);
}

// identity 快照（§14.2.1 / hint 校验 R2 用）
export function nodeIdentity(node) {
  return {
    text: node?.text ?? '',
    contentDesc: node?.contentDesc ?? '',
    resourceId: node?.resourceId ?? '',
    cls: node?.cls ?? '',
    clickable: Boolean(node?.clickable),
  };
}

// ─── WebView 零面积 bounds 统一判定 ───────────────────────────────────────
// uni-app / WebView 壳 App 的可见元素经常报 bounds=[0,0][0,0]（零面积），
// 这是渲染器特性而非「隐藏节点」。以下三个函数是零面积/WebView 判定的
// 共享实现，几何过滤点应优先复用，避免各处口径漂移（waitFor 能等到、locate 却点不到）；
// 个别热点路径（android matchOnScreen、tap-each-row isAreaValid）仍有同语义内联判定。
//
// 核心原则：
//   - 纯原生树里零面积 = 隐藏节点 → 严格过滤（不放行）
//   - WebView 壳内零面积 = 几何未知 → 放行，但标记 inWebView，
//     下游消费方须走 VLM / 视觉确认获取真实坐标，不可直接用 center=[0,0] 点击
//   - 排序时零面积节点 area=0 必须排最后，防止「最小面积优先」误选

/**
 * 判断节点 bounds 是否为零面积（无效或宽高 ≤ 0）。
 * 用于替代各处内联的 `bounds[2]-bounds[0]>0 && bounds[3]-bounds[1]>0` 判断。
 */
export function isZeroAreaBounds(node) {
  const bounds = node?.bounds;
  if (!Array.isArray(bounds) || bounds.length !== 4) return true;
  return bounds[2] <= bounds[0] || bounds[3] <= bounds[1];
}

/**
 * 判断扁平节点列表中是否存在 WebView 壳容器。
 * 判据与 matchOnScreen 一致：cls 含 "WebView"（不区分大小写）。
 * 只有存在 WebView 壳时，零面积才被视为「几何未知」而非「隐藏」。
 */
export function hasWebViewContainer(flatNodes) {
  return (flatNodes ?? []).some((node) => /WebView/i.test(node.cls || ''));
}

/**
 * 组合判定：该节点的零面积 bounds 是否应被放行。
 * 仅当「零面积 + WebView 壳」同时成立时返回 true。
 * 调用方据此决定跳过面积过滤，并在结果中标记 inWebView=true。
 */
export function shouldAllowZeroAreaNode(node, flatNodes) {
  return isZeroAreaBounds(node) && hasWebViewContainer(flatNodes);
}
