// 小程序感知层：仅使用离线 JSON 夹具，不连接开发者工具或 CDP。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { TreeCache } from '../src/device/cache.js';
import { domJsonToUiNodes, inferClickable } from '../src/device/miniprogram/perception/dom-to-uitree.js';
import { buildDomTraversalScript } from '../src/device/miniprogram/perception/traversal-script.js';
import { buildTabBarDomScript } from '../src/device/miniprogram/perception/tab-bar-dom.js';
import { composeTabBarNodes, resolveTabBarNodes } from '../src/device/miniprogram/perception/tab-bar.js';
import { INPUT_VALUE_EXPR, parseInputReadBack } from '../src/device/miniprogram/perception/input-readback.js';
import { createTreeDump } from '../src/device/miniprogram/perception/tree-dump.js';
import { flattenNodes, treeHash } from '../src/device/uitree.js';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/miniprogram/dom-tree.json', import.meta.url), 'utf8'));

function evaluateTraversal(documentText, options) {
  const dom = new JSDOM(documentText, { pretendToBeVisual: true, runScripts: 'outside-only' });
  const { window } = dom;
  window.eval('HTMLElement.prototype.getBoundingClientRect = function() { if (this.id === "zero") return { x: 0, y: 0, width: 0, height: 0 }; const index = this.id.startsWith("n") ? Number(this.id.slice(1)) : 0; return { x: 0, y: index * 10, width: 390, height: 40 }; };');
  window.eval(`const traverse = (${buildDomTraversalScript(options)}); window.__omnipilotDomSnapshot = traverse(window);`);
  return structuredClone(window.__omnipilotDomSnapshot);
}

test('零尺寸和视口外容器自身不输出，但其可见后代仍保留且上限确定', () => {
  const dom = new JSDOM('<!doctype html><body><div id="zero"><div id="outside"><button id="kept">保留后代</button></div></div></body>', { pretendToBeVisual: true, runScripts: 'outside-only' });
  dom.window.eval('HTMLElement.prototype.getBoundingClientRect = function() { if (this.id === "zero") return { x: 0, y: 0, width: 0, height: 0 }; if (this.id === "outside") return { x: -100, y: 0, width: 10, height: 10 }; return { x: 10, y: 10, width: 100, height: 30 }; };');
  dom.window.eval(`window.__omnipilotSnapshot = (${buildDomTraversalScript({ maxNodes: 20 })})(window);`);
  const result = structuredClone(dom.window.__omnipilotSnapshot);
  const flat = [];
  const walk = (nodes) => nodes.forEach((node) => { flat.push(node.id); walk(node.children); });
  walk(result.nodes);
  assert.ok(flat.includes('kept'));
  assert.equal(flat.includes('zero'), false);
  assert.equal(flat.includes('outside'), false);
});

test('密码语义继承最近 wx-input/wx-textarea 宿主，子树任何文本和值均不泄露', () => {
  for (const hostTag of ['wx-input', 'wx-textarea']) {
    const snapshot = evaluateTraversal(`<!doctype html><body><${hostTag} id="host" password="true"><span>秘密标签</span><input id="secret" value="秘密值"></${hostTag}></body>`, { maxNodes: 20 });
    const serialized = JSON.stringify(snapshot);
    assert.equal(serialized.includes('秘密标签'), false);
    assert.equal(serialized.includes('秘密值'), false);
    const secret = snapshot.nodes[0].children[0].children.find((node) => node.id === 'secret');
    assert.equal(secret.password, true);
    assert.equal(secret.text, '');
  }
});

test('输入回读表达式识别宿主 password，密码不得进入解析返回值', () => {
  const dom = new JSDOM('<!doctype html><body><wx-input password="true"><input id="secret" type="text" value="秘密值"></wx-input></body>', { pretendToBeVisual: true, runScripts: 'outside-only' });
  const input = dom.window.document.getElementById('secret');
  dom.window.eval('HTMLElement.prototype.getBoundingClientRect = function() { return { x: 20, y: 20, width: 200, height: 40 }; };');
  Object.defineProperty(dom.window.document, 'activeElement', { configurable: true, value: input });
  input.focus();
  const result = dom.window.eval(INPUT_VALUE_EXPR);
  assert.equal(JSON.stringify(result).includes('秘密值'), false, '密码明文不得跨 CDP 边界返回');
  const readBack = parseInputReadBack(result, [0, 0, 300, 100]);
  assert.equal(readBack.password, true);
  assert.equal(readBack.length, 3, '密码框只回传长度供校验');
  assert.equal(Object.hasOwn(readBack, 'value'), false, '密码值不得通过解析结果返回');
  assert.equal(JSON.stringify(readBack).includes('秘密值'), false);
});

test('宿主几何必须与原生输入相连，分离或仅 host 与目标重叠均失败', () => {
  const nativeBounds = { x: 20, y: 300, width: 40, height: 30 };
  const hostBounds = { x: 20, y: 100, width: 200, height: 40 };
  const result = { __omnipilotInputValue: { found: true, value: 'x', password: false, id: 'wrong', tag: 'input', bounds: nativeBounds, hostBounds } };
  assert.equal(parseInputReadBack(result, [20, 100, 220, 140]), null, '宿主与原生几何分离时整条回读无效');
  assert.equal(parseInputReadBack({ __omnipilotInputValue: { ...result.__omnipilotInputValue, bounds: null } }, [20, 100, 220, 140]), null);
  const containingHost = { x: 10, y: 90, width: 230, height: 70 };
  const containedNative = { x: 20, y: 100, width: 200, height: 40 };
  const valid = { __omnipilotInputValue: { ...result.__omnipilotInputValue, bounds: containedNative, hostBounds: containingHost } };
  assert.equal(parseInputReadBack(valid, [20, 100, 220, 140]).matchesTarget, true);
});

test('tabBar 在 virtualHost 任意深度递归找真实 item，普通同文案与根容器不冒充', () => {
  const dom = {
    tag: 'view', bounds: { x: 0, y: 0, width: 390, height: 844 }, text: '普通页面我的', children: [
      { tag: 't-tab-bar', cls: 't-tab-bar', ariaRole: 'tabbar', text: '我的', bounds: { x: 0, y: 744, width: 390, height: 100 }, children: [
        { tag: 'view', bounds: { x: 0, y: 744, width: 390, height: 100 }, children: [
          { tag: 'view', bounds: { x: 0, y: 744, width: 390, height: 100 }, children: [
            { tag: 'view', role: 'tab', ariaLabel: '我的', bounds: { x: 195, y: 744, width: 195, height: 100 }, children: [] },
          ] },
        ] },
      ] },
    ],
  };
  const result = resolveTabBarNodes({ dom, config: fixture.tabBarConfig });
  assert.equal(result.source, 'dom');
  assert.equal(result.nodes.length, 1);
  assert.equal(result.nodes[0].pagePath, 'pages/profile/profile');
  assert.deepEqual(result.nodes[0].bounds, [195, 744, 390, 844]);
  assert.notEqual(result.nodes[0].cls, 't-tab-bar t-tab-bar');
});

test('tabBar 局部遍历不受全页 80 节点截断影响，零尺寸 root 仍发现可见后代', () => {
  const noise = Array.from({ length: 100 }, (_, index) => `<div>${index}</div>`).join('');
  const dom = new JSDOM(`<!doctype html><body>${noise}<t-tab-bar id="bar" role="tabbar"><view><view><view role="tab" text="我的"><span>我的</span></view></view></view></t-tab-bar></body>`, { pretendToBeVisual: true, runScripts: 'outside-only' });
  dom.window.eval('HTMLElement.prototype.getBoundingClientRect = function() { if (this.id === "bar") return { x: 0, y: 744, width: 0, height: 0 }; if (this.getAttribute("role") === "tab") return { x: 195, y: 744, width: 195, height: 100 }; return { x: 0, y: 0, width: 10, height: 10 }; };');
  const raw = dom.window.eval(`(${buildTabBarDomScript()})(window)`);
  assert.ok(raw, '不能因 root 零尺寸或全页截断返回 null');
  assert.equal(JSON.stringify(raw).includes('sourceElement'), false, 'JSON 输出不得含 DOM 引用');
  const snapshot = structuredClone(raw);
  const result = resolveTabBarNodes({ dom: snapshot, config: fixture.tabBarConfig });
  assert.equal(result.nodes.length, 1);
  assert.deepEqual(result.nodes[0].bounds, [195, 744, 390, 844]);
  assert.equal(result.nodes[0].pagePath, 'pages/profile/profile');
});

test('tabBar 探针跳过无 item 的空 root，命中后续真实 root', () => {
  const dom = new JSDOM('<!doctype html><body><t-tab-bar id="empty" role="tabbar"></t-tab-bar><t-tab-bar id="real" role="tabbar"><view role="tab" text="我的"><span>我的</span></view></t-tab-bar></body>', { pretendToBeVisual: true, runScripts: 'outside-only' });
  dom.window.eval('HTMLElement.prototype.getBoundingClientRect = function() { if (this.getAttribute("role") === "tab") return { x: 195, y: 744, width: 195, height: 100 }; return { x: 0, y: 744, width: 390, height: 100 }; };');
  const raw = structuredClone(dom.window.eval(`(${buildTabBarDomScript()})(window)`));
  assert.ok(raw, '空占位 root 不得阻断后续真实 root 探测');
  const result = resolveTabBarNodes({ dom: raw, config: fixture.tabBarConfig });
  assert.equal(result.source, 'dom');
  assert.equal(result.nodes.length, 1);
  assert.equal(result.nodes[0].pagePath, 'pages/profile/profile');
  assert.deepEqual(result.nodes[0].bounds, [195, 744, 390, 844]);
});

test('tabBar 作用域标记只在映射前消费：普通同文案子树不冒充，UiNode 契约不含内部标记', () => {
  const ordinary = { tag: 'view', bounds: { x: 0, y: 0, width: 390, height: 844 }, children: [
    { tag: 'view', role: 'tab', text: '我的', bounds: { x: 10, y: 10, width: 100, height: 40 }, children: [] },
  ] };
  assert.deepEqual(resolveTabBarNodes({ dom: ordinary, config: fixture.tabBarConfig }), { source: 'none', nodes: [] }, '无真实 tabBar root 时普通页面 role=tab 同文案不得冒充');
  const marked = { tag: 'view', tabBarRoot: true, bounds: { x: 0, y: 744, width: 390, height: 100 }, children: [
    { tag: 'view', role: 'tab', text: '我的', bounds: { x: 195, y: 744, width: 195, height: 100 }, children: [] },
  ] };
  const mixed = resolveTabBarNodes({ dom: [ordinary, marked], config: fixture.tabBarConfig });
  assert.equal(mixed.nodes.length, 1, '混合输入只取标记 root 子树内的 item');
  assert.deepEqual(mixed.nodes[0].bounds, [195, 744, 390, 844]);
  for (const node of flattenNodes(mixed.nodes)) {
    assert.equal(Object.hasOwn(node, 'tabBarRoot'), false, '内部作用域标记不得进入 UiNode 公共契约');
  }
  const emptyMarked = { tag: 'view', tabBarRoot: true, bounds: { x: 0, y: 744, width: 390, height: 100 }, children: [] };
  assert.deepEqual(resolveTabBarNodes({ dom: [ordinary, emptyMarked], config: fixture.tabBarConfig }), { source: 'none', nodes: [] }, '标记 root 无 item 时不得回退到未标记子树');
});

test('DOM 映射输出契约字段，保留直接文本并过滤隐藏与零尺寸节点', () => {
  const nodes = domJsonToUiNodes(fixture.nodes, { viewport: fixture.tabBarLayout.viewport });
  assert.equal(nodes.length, 1);
  const page = nodes[0];
  assert.deepEqual(page.bounds, [0, 0, 390, 844]);
  assert.deepEqual(page.center, [195, 422]);
  assert.deepEqual(page.children.map((node) => node.resourceId), ['toolbar', 'submit', 'keyword', 'credential']);
  assert.equal(page.text, '');
  assert.equal(page.children[0].text, '工具栏');
  assert.equal(page.children[0].children[0].text, '示例页面');
  assert.equal(page.children[1].text, '提交', '祖先 text 不得拼接后代文本');
  assert.equal(page.children[1].children[0].text, '确认');
  assert.equal(page.children[1].contentDesc, '提交订单');
  assert.equal(page.children[1].enabled, true);
  assert.equal(page.children[2].password, false);
  assert.equal(page.children[3].password, true);
  assert.equal(page.children[3].text, '', '密码框不得暴露输入明文');
  for (const node of flattenNodes(nodes)) {
    assert.equal(typeof node.index, 'number');
    assert.equal(typeof node.cls, 'string');
    assert.equal(typeof node.clickable, 'boolean');
    assert.ok(Array.isArray(node.children));
    assert.equal(node.bounds.length, 4);
    assert.equal(node.center.length, 2);
  }
});

test('兄弟序号稳定，映射不修改输入且相同输入树 hash 一致', () => {
  const original = structuredClone(fixture.nodes);
  const first = domJsonToUiNodes(fixture.nodes, { viewport: fixture.tabBarLayout.viewport });
  const second = domJsonToUiNodes(fixture.nodes, { viewport: fixture.tabBarLayout.viewport });
  assert.deepEqual(first, second);
  assert.deepEqual(fixture.nodes, original);
  assert.deepEqual(flattenNodes(first).map((node) => node.index), [0, 0, 0, 1, 0, 2, 3]);
  assert.equal(treeHash(first), treeHash(second));
  assert.match(treeHash(first), /^[0-9a-f]{16}$/);
  const changed = structuredClone(fixture.nodes);
  changed[0].children[0].text = '工具栏已更新';
  assert.notEqual(treeHash(domJsonToUiNodes(changed, { viewport: fixture.tabBarLayout.viewport })), treeHash(first));
});

test('clickable 使用语义与约定信号，不把普通 item 或祖先文本误报为可点', () => {
  const byId = Object.fromEntries(flattenNodes(domJsonToUiNodes(fixture.nodes, { viewport: fixture.tabBarLayout.viewport })).map((node) => [node.resourceId, node]));
  assert.equal(byId.toolbar.clickable, false);
  assert.equal(byId.submit.clickable, true);
  assert.equal(byId.keyword.clickable, true);
  assert.equal(byId.credential.clickable, true);
  assert.equal(inferClickable({ tag: 'view', className: 'product-item', visible: true }), false);
  assert.equal(inferClickable({ tag: 'view', className: 'navigation', visible: true }), false);
  assert.equal(inferClickable({ tag: 'view', className: 'submit-button', visible: true }), true);
  assert.equal(inferClickable({ tag: 'view', hoverClass: 'none', visible: true }), false);
  assert.equal(inferClickable({ tag: 'view', hoverClass: 'pressed', visible: true }), true);
  assert.equal(inferClickable({ tag: 'view', bindtap: 'onTap', visible: true }), false);
  assert.equal(inferClickable({ tag: 'view', role: 'tab', visible: true }), true);
});

test('缺几何映射必须丢弃零尺寸节点，显式 viewport 才启用视口裁剪', () => {
  const nodes = [{ tag: 'view', bounds: [0, 0, 0, 20], text: '零尺寸', children: [] }, { tag: 'view', bounds: [0, 0, 10, 20], text: '可见', children: [] }, { tag: 'view', bounds: [0, 900, 10, 920], text: '下方', children: [] }];
  assert.deepEqual(domJsonToUiNodes(nodes).map((node) => node.text), ['可见', '下方']);
  assert.deepEqual(domJsonToUiNodes(nodes, { viewport: { w: 390, h: 844 } }).map((node) => node.text), ['可见']);
  const result = domJsonToUiNodes(fixture, { viewport: fixture.tabBarLayout.viewport });
  assert.equal(flattenNodes(result).some((node) => node.resourceId === 'outside'), false);
  assert.throws(() => domJsonToUiNodes([], { maxNodes: 0 }), /正整数/);
});

test('config 合成 tabBar 节点使用显式视口和高度，保留导航元数据', () => {
  const nodes = composeTabBarNodes(fixture.tabBarConfig, fixture.tabBarLayout);
  assert.equal(nodes.length, 2);
  assert.deepEqual(nodes[0].bounds, [0, 744, 195, 844]);
  assert.deepEqual(nodes[1].bounds, [195, 744, 390, 844]);
  assert.deepEqual(nodes[1].center, [292, 794]);
  assert.equal(nodes[1].text, '我的');
  assert.equal(nodes[1].pagePath, 'pages/profile/profile');
  assert.equal(nodes[1].isTabBar, true);
  assert.equal(nodes[1].clickable, true);
  assert.deepEqual(composeTabBarNodes(fixture.tabBarConfig), []);
});

test('tabBar 只接受真实 DOM 几何；无可靠坐标来源时不合成节点', () => {
  const direct = resolveTabBarNodes({ dom: fixture.tabBarDom, config: fixture.tabBarConfig, layout: fixture.tabBarLayout });
  assert.equal(direct.source, 'dom');
  assert.equal(direct.nodes.length, 1);
  assert.equal(direct.nodes[0].pagePath, 'pages/profile/profile', '按文案关联配置页路径');
  assert.equal(direct.nodes[0].text, '我的');
  assert.equal(direct.nodes[0].contentDesc, '账户');
  const fallback = resolveTabBarNodes({ config: fixture.tabBarConfig, layout: fixture.tabBarLayout });
  assert.deepEqual(fallback, { source: 'none', nodes: [] }, '配置和猜测高度不能冒充真实 tabBar 几何');
  assert.deepEqual(resolveTabBarNodes({}), { source: 'none', nodes: [] });
});

test('缓存适配支持 fresh、timeoutMs 与 cachedAt，并透传真实 TreeCache 三态', async () => {
  let now = 1000;
  const calls = [];
  // 用真实实现验证适配，不用测试替身代替缓存语义。
  const realCache = new TreeCache({ now: () => now });
  const dump = createTreeDump({
    cache: realCache,
    now: () => now,
    readDom: async ({ timeoutMs }) => {
      calls.push(timeoutMs);
      return fixture.nodes;
    },
  });
  const first = await dump({ timeoutMs: 300 });
  assert.equal(first.fromCache, false);
  assert.equal(first.cachedAt, 1000);
  assert.equal(first.hash, treeHash(first.nodes));
  const cached = await dump({ timeoutMs: 400 });
  assert.equal(cached.fromCache, true);
  assert.equal(cached.cachedAt, 1000);
  assert.equal(cached.dumpMs, 0);
  assert.deepEqual(cached.hash, first.hash);
  now += 4001;
  const expired = await dump();
  assert.equal(expired.fromCache, false);
  assert.equal(expired.cachedAt, 5001);
  assert.equal(realCache.state, 'fresh');
  realCache.markDirty();
  assert.equal(realCache.state, 'dirty');
  const afterDirty = await dump();
  assert.equal(afterDirty.fromCache, false);
  assert.equal(afterDirty.cachedAt, 5001);
  const fresh = await dump({ fresh: true });
  assert.equal(fresh.fromCache, false);
  assert.equal(realCache.state, 'fresh');
  assert.deepEqual(calls, [300, undefined, undefined, undefined]);
  assert.deepEqual(realCache.stats(), { dumps: 4, hits: 1, misses: 4, dirtyResets: 1 });
});

test('缓存适配支持门面预生成 tabBar，避免重复读取与节点丢失', async () => {
  let reads = 0;
  const dump = createTreeDump({
    readDom: async () => {
      reads++;
      return { ...fixture, tabBar: composeTabBarNodes(fixture.tabBarConfig, fixture.tabBarLayout) };
    },
  });
  const tree = await dump();
  assert.equal(reads, 1);
  assert.equal(tree.nodes.length, 3);
  assert.equal(tree.nodes.at(-1).pagePath, 'pages/profile/profile');
  assert.equal(tree.hash, treeHash(tree.nodes));
});

test('真实 tabBar DOM 探针从当前页面读取项几何，不把匹配文本误认为标签', () => {
  const dom = new JSDOM('<!doctype html><body><div id="ordinary">我的</div><t-tab-bar id="bar" role="tabbar"><t-tab-bar-item role="tab" text="首页"><span>首页</span></t-tab-bar-item><t-tab-bar-item role="tab" text="我的"><span>我的</span></t-tab-bar-item></t-tab-bar></body>', { pretendToBeVisual: true, runScripts: 'outside-only' });
  dom.window.eval('HTMLElement.prototype.getBoundingClientRect = function() { if (this.id === "ordinary") return { x: 20, y: 100, width: 60, height: 40 }; if (this.id === "bar") return { x: 0, y: 744, width: 390, height: 100 }; const index = this.tagName === "T-TAB-BAR-ITEM" && this.getAttribute("text") === "我的" ? 1 : 0; return { x: index * 195, y: 744, width: 195, height: 100 }; };');
  dom.window.eval(`window.__omnipilotTabBar = (${buildTabBarDomScript()})(window);`);
  const domSnapshot = structuredClone(dom.window.__omnipilotTabBar);
  const result = resolveTabBarNodes({ dom: domSnapshot, config: fixture.tabBarConfig });
  assert.equal(result.source, 'dom');
  assert.equal(result.nodes.length, 2);
  assert.deepEqual(result.nodes[1].bounds, [195, 744, 390, 844]);
  assert.equal(result.nodes[1].pagePath, 'pages/profile/profile');
  assert.equal(JSON.stringify(result.nodes).includes('ordinary'), false, '普通同名文案不能冒充 tabBar 项');
});

test('非 tabBar 页面不提供底部虚构节点', () => {
  const dom = new JSDOM('<!doctype html><body><main>详情页</main></body>', { pretendToBeVisual: true, runScripts: 'outside-only' });
  dom.window.eval(`window.__omnipilotTabBar = (${buildTabBarDomScript()})(window);`);
  assert.equal(dom.window.__omnipilotTabBar, null);
  assert.deepEqual(resolveTabBarNodes({ config: fixture.tabBarConfig, layout: fixture.tabBarLayout }), { source: 'none', nodes: [] });
});

test('输入回读校验真实身份、几何与目标包含关系，密码明文不进入返回值', () => {
  const result = { __omnipilotInputValue: { found: true, value: '秘密', password: true, id: 'keyword', tag: 'input', bounds: { x: 25, y: 105, width: 190, height: 30 } } };
  const readBack = parseInputReadBack(result, [20, 100, 220, 140]);
  assert.equal(readBack.matchesTarget, true);
  assert.equal(readBack.id, 'keyword');
  assert.equal(readBack.tag, 'input');
  assert.equal(parseInputReadBack(result, [20, 300, 220, 340]).matchesTarget, false);
  assert.equal(parseInputReadBack({ __omnipilotInputValue: { found: true, value: 'x', bounds: null } }, [20, 100, 220, 140]), null);
});

test('遍历脚本只收集可见非零尺寸节点，直接文本不混入子节点', () => {
  const snapshot = evaluateTraversal('<!doctype html><body><div id="root">父文本<button id="save" aria-label="保存" aria-role="button" hover-class="pressed">子文本</button><span id="hidden" hidden>隐藏</span><span id="zero">零尺寸</span></div></body>', { maxNodes: 20 });
  const root = snapshot.nodes[0].children[0];
  assert.equal(root.text, '父文本');
  assert.equal(root.children[0].text, '子文本');
  assert.equal(root.children[0].ariaLabel, '保存');
  assert.equal(root.children[0].ariaRole, 'button');
  assert.equal(root.children[0].hoverClass, 'pressed');
  assert.equal(root.children.some((node) => node.id === 'hidden'), false);
  assert.equal(root.children.some((node) => node.id === 'zero'), false);
  assert.equal(snapshot.truncated, false);
  assert.equal(snapshot.viewport.width, 1024);
  assert.equal(snapshot.viewport.height, 768);
});

test('遍历脚本可离线执行输入与密码框识别，且密码值不进入快照', () => {
  const snapshot = evaluateTraversal('<!doctype html><body><input id="account" type="text" value="user"><input id="secret" type="password" value="credential"><wx-input id="legacy" password="true"></wx-input></body>', { maxNodes: 20 });
  const nodes = snapshot.nodes[0].children;
  assert.deepEqual(nodes.map((node) => [node.id, node.password, node.text]), [
    ['account', false, 'user'],
    ['secret', true, ''],
    ['legacy', true, ''],
  ]);
  assert.equal(JSON.stringify(snapshot).includes('credential'), false);
});

test('遍历与映射提取输入框 placeholder 参与定位，密码框占位文案不泄露', () => {
  const snapshot = evaluateTraversal('<!doctype html><body><input id="account" placeholder="请输入手机号"><input id="secret" type="password" placeholder="请输入密码"><wx-input id="legacy" placeholder="请输入内容"></wx-input></body>', { maxNodes: 20 });
  const nodes = snapshot.nodes[0].children;
  assert.deepEqual(nodes.map((node) => [node.id, node.placeholder]), [
    ['account', '请输入手机号'],
    ['secret', ''],
    ['legacy', '请输入内容'],
  ]);
  assert.equal(JSON.stringify(snapshot).includes('请输入密码'), false, '密码框 placeholder 不得进入快照');
  const mapped = domJsonToUiNodes({
    nodes: [
      { tag: 'input', id: 'account', placeholder: '请输入手机号', bounds: { x: 0, y: 0, width: 300, height: 40 }, children: [] },
      { tag: 'input', id: 'secret', type: 'password', placeholder: '明文占位', bounds: { x: 0, y: 50, width: 300, height: 40 }, children: [] },
    ],
    viewport: { width: 390, height: 844 },
  });
  assert.equal(flattenNodes(mapped)[0].placeholder, '请输入手机号');
  assert.equal(flattenNodes(mapped)[1].placeholder, '');
  assert.equal(JSON.stringify(mapped).includes('明文占位'), false);
});

test('遍历脚本节点上限按文档序确定性截断，重复运行结果一致', () => {
  const documentText = `<!doctype html><body><main>${Array.from({ length: 30 }, (_, index) => `<span id="n${index}">${index}</span>`).join('')}</main></body>`;
  const first = evaluateTraversal(documentText, { maxNodes: 5 });
  const second = evaluateTraversal(documentText, { maxNodes: 5 });
  assert.deepEqual(first, second);
  assert.equal(first.count, 5);
  assert.equal(first.truncated, true);
  const texts = [];
  const walk = (nodes) => nodes.forEach((node) => { texts.push(node.text); walk(node.children); });
  walk(first.nodes);
  assert.deepEqual(texts, ['', '', '0', '1', '2']);
  assert.equal(first.nodes[0].children[0].children.length, 3, '仅保留上限内的前三个列表项');
});

test('长列表 JSON 映射同样设置确定性上限，重复映射幂等', () => {
  const longList = [{ tag: 'view', bounds: { x: 0, y: 0, width: 390, height: 844 }, children: Array.from({ length: 200 }, (_, index) => ({ tag: 'text', text: String(index), bounds: { x: 0, y: index * 10, width: 50, height: 10 }, children: [] })) }];
  const first = domJsonToUiNodes(longList, { maxNodes: 8 });
  const second = domJsonToUiNodes(longList, { maxNodes: 8 });
  assert.deepEqual(first, second);
  assert.equal(flattenNodes(first).length, 8);
  assert.deepEqual(flattenNodes(first).slice(1).map((node) => node.text), ['0', '1', '2', '3', '4', '5', '6']);
  assert.equal(first[0].children.length, 7);
});

test('零尺寸 tabBar root 合成的 fragment 必须展开，不得整棵子树丢弃', () => {
  const result = resolveTabBarNodes({
    config: { list: [
      { text: '首页', pagePath: 'pages/home/home' },
      { text: '我的', pagePath: 'pages/usercenter/index' },
    ] },
    dom: {
      tag: 'tabbar-fragment', tabBarRoot: true, children: [
        { tag: 'view', className: 't-tab-bar-item', text: '首页', bounds: { x: 0, y: 800, width: 195, height: 44 }, children: [] },
        { tag: 'view', className: 't-tab-bar-item', text: '我的', bounds: { x: 195, y: 800, width: 195, height: 44 }, children: [] },
      ],
    },
  });
  assert.equal(result.source, 'dom', '有 item 的 marked fragment 不得被判 none');
  assert.equal(result.nodes.length, 2);
  assert.deepEqual(result.nodes.map((node) => node.pagePath), ['pages/home/home', 'pages/usercenter/index']);
});

test('未标记树只在真实 tabBar root 作用域内收集 item，root 外同文案 role=tab 不得入选', () => {
  const result = resolveTabBarNodes({
    config: { list: [{ text: '首页', pagePath: 'pages/home/home' }, { text: '我的', pagePath: 'pages/usercenter/index' }] },
    dom: [
      { tag: 'view', className: 'page-content', text: '我的', ariaRole: 'tab', bounds: { x: 10, y: 10, width: 100, height: 40 }, children: [] },
      { tag: 't-tab-bar', className: 't-tab-bar', bounds: { x: 0, y: 800, width: 390, height: 44 }, children: [
        { tag: 'view', className: 't-tab-bar-item', text: '首页', bounds: { x: 0, y: 800, width: 195, height: 44 }, children: [] },
      ] },
    ],
  });
  assert.equal(result.source, 'dom');
  assert.equal(result.nodes.length, 1, '只允许 root 内 item 入选');
  assert.equal(result.nodes[0].pagePath, 'pages/home/home');
});

test('tabBar 探针优先专用组件，正文里的 role=tabbar 不得冒充', () => {
  const dom = new JSDOM(`<!doctype html><body>
    <view role="tabbar" id="fake" aria-label="业务按钮组"><view role="tab" id="fake-1">我的</view><view role="tab" id="fake-2">首页</view></view>
    <custom-tab-bar id="real"><view class="t-tab-bar-item" role="tab" id="real-1">首页</view><view class="t-tab-bar-item" role="tab" id="real-2">我的</view></custom-tab-bar>
  </body>`, { pretendToBeVisual: true, runScripts: 'outside-only' });
  dom.window.eval(`HTMLElement.prototype.getBoundingClientRect = function() {
    if (this.id === 'fake' || this.id === 'fake-1' || this.id === 'fake-2') return { x: 0, y: 0, width: 390, height: 40 };
    return { x: 0, y: 600, width: 390, height: 44 };
  };`);
  dom.window.eval(`window.__omnipilotTabBar = (${buildTabBarDomScript()})(window);`);
  const snapshot = structuredClone(dom.window.__omnipilotTabBar);
  const resolved = resolveTabBarNodes({ dom: snapshot, config: { list: [
    { text: '首页', pagePath: 'pages/home/home' },
    { text: '我的', pagePath: 'pages/usercenter/index' },
  ] } });
  assert.equal(resolved.source, 'dom');
  assert.equal(resolved.nodes.length, 2);
  assert.ok(resolved.nodes.every((node) => node.bounds[1] >= 500), '必须取真实 custom-tab-bar 的几何');
});

test('通用 role=tabbar 兜底要求文案匹配且位于底部，业务 tab 栏不得冒充', () => {
  const build = (top) => {
    const dom = new JSDOM(`<!doctype html><body><view role="tabbar" id="fake"><view role="tab" id="f1">热榜</view><view role="tab" id="f2">新品</view></view></body>`, { pretendToBeVisual: true, runScripts: 'outside-only' });
    dom.window.eval(`HTMLElement.prototype.getBoundingClientRect = function() { return { x: 0, y: ${top}, width: 390, height: 44 }; };`);
    dom.window.eval(`window.__snapshot = (${buildTabBarDomScript({ expectedTexts: ['首页', '我的'] })})(window);`);
    return structuredClone(dom.window.__snapshot);
  };
  assert.equal(build(600), null, '文案不在配置内不得冒充');
  const bottom = new JSDOM(`<!doctype html><body><view role="tabbar" id="fake"><view role="tab" id="f1">首页</view><view role="tab" id="f2">我的</view></view></body>`, { pretendToBeVisual: true, runScripts: 'outside-only' });
  bottom.window.eval('HTMLElement.prototype.getBoundingClientRect = function() { return { x: 0, y: 600, width: 390, height: 44 }; };');
  bottom.window.eval(`window.__snapshot = (${buildTabBarDomScript({ expectedTexts: ['首页', '我的'] })})(window);`);
  assert.ok(structuredClone(bottom.window.__snapshot), '文案与位置都符合时允许兜底');
});
