// Web 树映射单测（无浏览器）：a11y JSON fixture → UiNode 映射 / hash 稳定性 / DOM 锚点对齐。
// fixture 形状取自 tmp/web-probe/probe.mjs 实测产物（playwright 1.65.1 ariaSnapshotJSON ai+boxes）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mapAriaTree, mapAriaNode, boxToBounds, indexDomAnchors, WEB_CLASS_PREFIX, applyFrameOffsets } from '../src/device/web/tree.js';
import { treeHash, flattenNodes } from '../src/device/uitree.js';

// —— fixture：仿掘金首页结构（banner/navigation/list/link + 输入框 + 自定义可点区 + 屏外按钮）——
const ARIA_FIXTURE = [
  {
    role: 'generic', ref: 'e1', active: true,
    box: { x: 0, y: 0, width: 1280, height: 2400 },
    children: [
      { role: 'heading', name: '稀土掘金', level: 1, ref: 'e2', box: { x: 8, y: 21, width: 200, height: 45 } },
      {
        role: 'navigation', ref: 'e3', box: { x: 0, y: 66, width: 1280, height: 40 },
        children: [
          { role: 'link', name: '首页', url: '/', ref: 'e4', cursor: 'pointer', box: { x: 8, y: 70, width: 48, height: 22 } },
          { role: 'link', name: '沸点', url: '/pins', ref: 'e5', cursor: 'pointer', box: { x: 60, y: 70, width: 48, height: 22 } },
        ],
      },
      { role: 'textbox', name: '搜索框', placeholder: '探索更多', ref: 'e6', box: { x: 300, y: 70, width: 200, height: 24 } },
      { role: 'button', name: '登录', ref: 'e7', box: { x: 1100, y: 70, width: 60, height: 28 } },
      { role: 'generic', ref: 'e8', cursor: 'pointer', text: '自定义可点区域', box: { x: 8, y: 120, width: 300, height: 22 } },
      { role: 'paragraph', ref: 'e9', text: '普通段落文字', box: { x: 8, y: 150, width: 1264, height: 22 } },
      { role: 'button', name: '屏外按钮', ref: 'e10', box: { x: 8, y: 2300, width: 80, height: 28 } },
    ],
  },
];

// DOM 锚点 fixture（page.evaluate 补采形态，box 与 a11y 四元组全等对齐）
const DOM_ANCHORS = [
  { id: 'logo', testid: '', ariaLabel: '', password: false, value: null, box: { x: 8, y: 21, width: 200, height: 45 } },
  { id: 'search-input', testid: 'kw-input', ariaLabel: '搜索框', password: false, value: '', box: { x: 300, y: 70, width: 200, height: 24 } },
  { id: 'login-btn', testid: '', ariaLabel: '', password: false, value: null, box: { x: 1100, y: 70, width: 60, height: 28 } },
  { id: 'custom-area', testid: '', ariaLabel: '', password: false, value: null, box: { x: 8, y: 120, width: 300, height: 22 } },
  { id: 'far-btn', testid: '', ariaLabel: '', password: false, value: null, box: { x: 8, y: 2300, width: 80, height: 28 } },
];

test('boxToBounds：{x,y,width,height} → [l,t,r,b] 整数四元组；缺 box 零面积', () => {
  assert.deepEqual(boxToBounds({ x: 8, y: 21, width: 200, height: 45 }), [8, 21, 208, 66]);
  assert.deepEqual(boxToBounds({ x: 1.4, y: 2.6, width: 3.5, height: 4.4 }), [1, 3, 5, 7]); // Math.round 口径
  assert.deepEqual(boxToBounds(null), [0, 0, 0, 0]);
  assert.deepEqual(boxToBounds(undefined), [0, 0, 0, 0]);
});

test('mapAriaTree：UiNode 契约形状齐全（index/text/cls/resourceId/contentDesc/clickable/enabled/password/bounds/center/children）', () => {
  const nodes = mapAriaTree(ARIA_FIXTURE, DOM_ANCHORS);
  const flat = flattenNodes(nodes);
  assert.ok(flat.length > 0);
  for (const node of flat) {
    for (const field of ['index', 'text', 'cls', 'resourceId', 'contentDesc', 'clickable', 'enabled', 'password', 'bounds', 'center', 'children']) {
      assert.ok(field in node, `缺字段 ${field}`);
    }
    assert.equal(node.bounds.length, 4);
    assert.equal(node.center.length, 2);
    assert.ok(node.cls.startsWith(WEB_CLASS_PREFIX), `cls 须带 web. 前缀: ${node.cls}`);
  }
});

test('mapAriaTree：role→cls、name→text、DOM id→resourceId、aria-label≠name→contentDesc', () => {
  const flat = flattenNodes(mapAriaTree(ARIA_FIXTURE, DOM_ANCHORS));
  const heading = flat.find((n) => n.text === '稀土掘金');
  assert.equal(heading.cls, 'web.heading');
  assert.equal(heading.resourceId, 'logo');
  const search = flat.find((n) => n.cls === 'web.textbox');
  assert.equal(search.resourceId, 'search-input'); // DOM id 优先于 data-testid
  // 值型控件：text=DOM value（空），name（标签文本）归 contentDesc——输入内容变化才能进 hash
  assert.equal(search.text, '');
  assert.equal(search.contentDesc, '搜索框');
  const login = flat.find((n) => n.text === '登录');
  assert.equal(login.resourceId, 'login-btn');
  assert.equal(login.cls, 'web.button');
});

test('mapAriaTree：clickable 判定（role 集合 ∪ cursor:pointer）', () => {
  const flat = flattenNodes(mapAriaTree(ARIA_FIXTURE, DOM_ANCHORS));
  assert.equal(flat.find((n) => n.text === '首页').clickable, true); // link
  assert.equal(flat.find((n) => n.text === '登录').clickable, true); // button
  assert.equal(flat.find((n) => n.cls === 'web.textbox').clickable, true); // textbox
  assert.equal(flat.find((n) => n.text === '自定义可点区域').clickable, true); // generic + cursor:pointer
  assert.equal(flat.find((n) => n.text === '普通段落文字').clickable, false); // paragraph
  assert.equal(flat.find((n) => n.text === '稀土掘金').clickable, false); // heading
});

test('mapAriaTree：纯容器剪枝（无名 generic 不产出节点，子节点上提不丢）', () => {
  const nodes = mapAriaTree(ARIA_FIXTURE, DOM_ANCHORS);
  const flat = flattenNodes(nodes);
  // 根 generic（无 name/text、不可点）被剪枝，顶层直接是 heading/navigation 等
  assert.ok(!flat.some((n) => n.cls === 'web.generic' && !n.text && !n.clickable));
  assert.ok(flat.some((n) => n.text === '稀土掘金'), '剪枝后代节点不丢');
  assert.ok(flat.some((n) => n.text === '自定义可点区域'), '有文本的 generic 保留');
});

test('mapAriaTree：焦点态（active）与 ref 序号不入映射产物（hash 稳定性前提）', () => {
  const withFocus = structuredClone(ARIA_FIXTURE);
  const withoutFocus = structuredClone(ARIA_FIXTURE);
  // 模拟聚焦切换：根 active 移除、textbox 加 active；ref 全部重编号
  delete withFocus[0].active;
  const findTextbox = (ns) => { for (const n of ns ?? []) { if (n.role === 'textbox') return n; const r = findTextbox(n.children); if (r) return r; } return null; };
  findTextbox(withFocus).active = true;
  let seq = 100;
  const renumber = (ns) => { for (const n of ns ?? []) { if (n.ref) n.ref = `e${seq++}`; renumber(n.children); } };
  renumber(withoutFocus);
  const h1 = treeHash(mapAriaTree(withFocus, DOM_ANCHORS));
  const h2 = treeHash(mapAriaTree(withoutFocus, DOM_ANCHORS));
  assert.equal(h1, h2, '焦点态/ref 变化不得影响树 hash');
});

test('hash 稳定性：同 fixture 重复映射 hash 全等；内容变化 hash 必变', () => {
  const h1 = treeHash(mapAriaTree(ARIA_FIXTURE, DOM_ANCHORS));
  const h2 = treeHash(mapAriaTree(structuredClone(ARIA_FIXTURE), structuredClone(DOM_ANCHORS)));
  assert.equal(h1, h2);
  assert.match(h1, /^[0-9a-f]{16}$/); // 共享 uitree.treeHash 口径（sha256 前 16 位）
  const changed = structuredClone(ARIA_FIXTURE);
  changed[0].children.push({ role: 'button', name: '新按钮', ref: 'e99', box: { x: 8, y: 400, width: 60, height: 28 } });
  assert.notEqual(treeHash(mapAriaTree(changed, DOM_ANCHORS)), h1);
});

test('hash：bounds 入 hash（滚动后页面确实变了，与 Android 同口径）', () => {
  const scrolled = structuredClone(ARIA_FIXTURE);
  const shift = (ns) => { for (const n of ns ?? []) { if (n.box) n.box.y -= 500; shift(n.children); } };
  shift(scrolled);
  const anchorsShifted = DOM_ANCHORS.map((a) => ({ ...a, box: { ...a.box, y: a.box.y - 500 } }));
  assert.notEqual(
    treeHash(mapAriaTree(scrolled, anchorsShifted)),
    treeHash(mapAriaTree(ARIA_FIXTURE, DOM_ANCHORS)),
  );
});

test('SPA 重渲染 identity 锚：bounds 全变但 resourceId 不变（§4.2 借鉴①）', () => {
  const rerendered = structuredClone(ARIA_FIXTURE);
  const shift = (ns) => { for (const n of ns ?? []) { if (n.box) { n.box.x += 3; n.box.y += 7; } shift(n.children); } };
  shift(rerendered);
  const anchorsShifted = DOM_ANCHORS.map((a) => ({ ...a, box: { ...a.box, x: a.box.x + 3, y: a.box.y + 7 } }));
  const before = flattenNodes(mapAriaTree(ARIA_FIXTURE, DOM_ANCHORS)).find((n) => n.text === '登录');
  const after = flattenNodes(mapAriaTree(rerendered, anchorsShifted)).find((n) => n.text === '登录');
  assert.notDeepEqual(before.bounds, after.bounds);
  assert.equal(before.resourceId, after.resourceId); // identity 锚稳定
  assert.equal(after.resourceId, 'login-btn');
});

test('data-testid 兜底：无 DOM id 时 resourceId 取 testid', () => {
  const anchors = [{ id: '', testid: 'only-testid', ariaLabel: '', password: false, value: null, box: { x: 1100, y: 70, width: 60, height: 28 } }];
  const flat = flattenNodes(mapAriaTree(ARIA_FIXTURE, anchors));
  assert.equal(flat.find((n) => n.text === '登录').resourceId, 'only-testid');
});

test('password 标记：DOM 锚点 password=true 对齐到输入框节点', () => {
  const aria = [{ role: 'textbox', name: '密码', ref: 'e1', box: { x: 10, y: 10, width: 150, height: 20 } }];
  const anchors = [{ id: 'pwd', testid: '', ariaLabel: '密码', password: true, value: '秘密', box: { x: 10, y: 10, width: 150, height: 20 } }];
  const node = mapAriaTree(aria, anchors)[0];
  assert.equal(node.password, true);
  assert.equal(node.resourceId, 'pwd');
});

test('disabled→enabled=false；缺省 enabled=true', () => {
  const aria = [
    { role: 'button', name: '可用', ref: 'e1', box: { x: 0, y: 0, width: 50, height: 20 } },
    { role: 'button', name: '禁用', disabled: true, ref: 'e2', box: { x: 0, y: 30, width: 50, height: 20 } },
  ];
  const nodes = mapAriaTree(aria, []);
  assert.equal(nodes.find((n) => n.text === '可用').enabled, true);
  assert.equal(nodes.find((n) => n.text === '禁用').enabled, false);
});

test('静态文本片段（role:text）归并到父节点文本，不单独成节点', () => {
  const aria = [{ role: 'generic', ref: 'e1', cursor: 'pointer', box: { x: 0, y: 0, width: 100, height: 20 }, children: [{ role: 'text', text: '片段文字' }] }];
  const nodes = mapAriaTree(aria, []);
  assert.equal(nodes.length, 1);
  assert.equal(nodes[0].text, '片段文字');
  assert.equal(nodes[0].children.length, 0);
});

test('parent 非枚举挂载：resolveClickable 可向上找可点祖先', () => {
  const aria = [{
    role: 'link', name: '外层链接', ref: 'e1', cursor: 'pointer', box: { x: 0, y: 0, width: 200, height: 40 },
    children: [{ role: 'paragraph', ref: 'e2', text: '内层文字', box: { x: 4, y: 4, width: 100, height: 20 } }],
  }];
  const nodes = mapAriaTree(aria, []);
  const inner = nodes[0].children[0];
  assert.equal(inner.parent, nodes[0]);
  assert.ok(!Object.keys(inner).includes('parent'), 'parent 不得 enumerable（序列化/hash 不受影响）');
  assert.equal(JSON.parse(JSON.stringify(nodes))[0].children[0].parent, undefined);
});

test('indexDomAnchors：同 bounds 多锚点按文本一致性择优（容器折叠场景）', () => {
  // div#zone 与 span#count 共享 box（playwright 无名 generic 折叠到子内容）
  const anchors = [
    { id: 'spa-zone', testid: '', ariaLabel: '', textContent: '计数 1', box: { x: 8, y: 31, width: 1264, height: 22 } },
    { id: 'spa-count', testid: 'spa-count', ariaLabel: '', textContent: '计数 1', box: { x: 8, y: 31, width: 1264, height: 22 } },
  ];
  const aria = [{ role: 'generic', ref: 'e1', text: '计数 1', box: { x: 8, y: 31, width: 1264, height: 22 } }];
  const node = mapAriaTree(aria, anchors)[0];
  // 两者文本一致时按信息量：spa-count 带 testid 胜出
  assert.equal(node.resourceId, 'spa-count');
  // 文本不一致时：与节点文本一致的锚点优先（即使另一锚点有 id）
  const anchors2 = [
    { id: 'outer', testid: '', ariaLabel: '', textContent: '外层全文', box: { x: 0, y: 0, width: 100, height: 20 } },
    { id: '', testid: 'inner', ariaLabel: '', textContent: '内层文字', box: { x: 0, y: 0, width: 100, height: 20 } },
  ];
  const aria2 = [{ role: 'generic', ref: 'e1', text: '内层文字', box: { x: 0, y: 0, width: 100, height: 20 } }];
  assert.equal(mapAriaTree(aria2, anchors2)[0].resourceId, 'inner');
});

test('mapAriaNode：缺 box 节点零面积（共享 inScreen 会严格过滤，隐藏语义）', () => {
  const node = mapAriaNode({ role: 'button', name: '无几何' }, new Map(), 0);
  assert.deepEqual(node.bounds, [0, 0, 0, 0]);
  assert.deepEqual(node.center, [0, 0]);
});

test('canvas 无 a11y 节点：树里没有就是没有（VLM 兜底路径前提，§3.2）', () => {
  // probe 实测：canvas 元素不出现在 ariaSnapshotJSON 产物中
  const aria = [{ role: 'heading', name: '标题', ref: 'e1', box: { x: 0, y: 0, width: 100, height: 30 } }];
  const flat = flattenNodes(mapAriaTree(aria, []));
  assert.ok(!flat.some((n) => /canvas/i.test(n.cls)));
});

test('长文本锚点：textContent 截断 120 字符后仍按前缀匹配择优（identity 锚不打折）', () => {
  const longText = '热榜标题'.repeat(60); // 240 字符，远超采集截断 120
  const truncated = longText.slice(0, 120);
  // 容器折叠场景：div#row（全宽、截断文本）与 span#title（内容宽、截断文本）同文本
  const aria = [{ role: 'generic', ref: 'e1', text: longText, box: { x: 0, y: 0, width: 1200, height: 24 } }];
  const anchors = [
    { id: 'row', testid: '', ariaLabel: '', textContent: truncated, box: { x: 0, y: 0, width: 1200, height: 24 } },
    { id: 'title', testid: 'hot-title', ariaLabel: '', textContent: truncated, box: { x: 0, y: 0, width: 900, height: 24 } },
  ];
  const node = mapAriaTree(aria, anchors)[0];
  // 包含式兜底：面积更小的内容锚胜出（截断串是节点文本前缀 → 匹配成立）
  assert.equal(node.resourceId, 'title');
  // 同 bounds 多锚点：文本前缀匹配加权仍生效（截断锚 vs 无关短文本锚）
  const anchors2 = [
    { id: 'other', testid: '', ariaLabel: '', textContent: '无关文本', box: { x: 0, y: 0, width: 1200, height: 24 } },
    { id: '', testid: 'long-anchor', ariaLabel: '', textContent: truncated, box: { x: 0, y: 0, width: 1200, height: 24 } },
  ];
  const node2 = mapAriaTree(aria, anchors2)[0];
  assert.equal(node2.resourceId, 'long-anchor', '前缀匹配加权须胜过纯信息量（id 4 分 < 匹配 8 分）');
});

// —— 评审修复回归：裸字符串子节点（playwright 真实产物形态，juejin-aria.json 实证 57 处）——

test('裸字符串子节点：父 name/text 均空时归并为父文本（navigation『排行榜』形态）', () => {
  // 真实形态：children 内多子节点的文本以裸字符串保留（coreBundle renderAriaTreeAsJSON）
  const aria = [{ role: 'navigation', ref: 'e1', box: { x: 0, y: 0, width: 200, height: 30 }, children: ['排行榜'] }];
  const nodes = mapAriaTree(aria, []);
  const flat = flattenNodes(nodes);
  assert.ok(flat.some((n) => n.text === '排行榜'), '裸字符串文本不得丢失');
});

test('裸字符串子节点：listitem 热度数字（『20k』形态）不丢，内容变 hash 必变', () => {
  const aria = [{
    role: 'list', ref: 'e1', box: { x: 0, y: 0, width: 300, height: 100 },
    children: [
      { role: 'listitem', ref: 'e2', box: { x: 0, y: 0, width: 300, height: 30 }, children: ['20k'] },
      { role: 'listitem', ref: 'e3', box: { x: 0, y: 30, width: 300, height: 30 }, children: ['103'] },
    ],
  }];
  const nodes = mapAriaTree(aria, []);
  const flat = flattenNodes(nodes);
  assert.ok(flat.some((n) => n.text === '20k'));
  assert.ok(flat.some((n) => n.text === '103'));
  // 变化方向（契约 §1.1 树 hash 语义基础）：20k→21k 必须 hash 变化
  const mutated = structuredClone(aria);
  mutated[0].children[0].children[0] = '21k';
  assert.notEqual(treeHash(mapAriaTree(mutated, [])), treeHash(nodes), '内容变 hash 必变');
});

test('裸字符串多片段：行内拼接为父完整文本（DOM textContent 语义），溢出片段仍独立可查', () => {
  const aria = [{
    role: 'listitem', ref: 'e1', box: { x: 0, y: 0, width: 300, height: 30 },
    children: ['20k', ' / ', '103'],
  }];
  const nodes = mapAriaTree(aria, []);
  const flat = flattenNodes(nodes);
  // 行内文本拼接（M1 修复）：父 text = 全部片段按序拼接（与 DOM textContent 一致）
  assert.equal(nodes[0].text, '20k / 103');
  assert.ok(flat.some((n) => n.text === '103'), '溢出片段不丢（独立节点仍可查）');
  assert.ok(flat.some((n) => n.cls === 'web.text'), '溢出片段为独立文本节点');
  // 溢出片段变化同样进 hash
  const mutated = structuredClone(aria);
  mutated[0].children[2] = '104';
  assert.notEqual(treeHash(mapAriaTree(mutated, [])), treeHash(nodes));
});

test('行内高亮拆节点：link>generic>多片段 拼接为完整标题（M1 验收实锤）', () => {
  // 真实掘金搜索页结构（tmp 探针实证）：搜索词 <em> 高亮把标题拆成多片段，
  // 旧映射父 text 只取首段 → text=完整标题 必 miss → data_extract 产 null。
  const aria = [{
    role: 'link', ref: 'e1', url: '/post/1', cursor: 'pointer',
    box: { x: 184, y: 216, width: 652, height: 20 },
    children: [{
      role: 'generic', ref: 'e2', box: { x: 184, y: 216, width: 652, height: 20 },
      children: ['为什么', { role: 'emphasis', ref: 'e3', text: 'Rust', box: { x: 238, y: 216, width: 36, height: 20 } }, '是开发者中最受欢迎的语言？'],
    }],
  }];
  const nodes = mapAriaTree(aria, []);
  assert.equal(nodes[0].text, '为什么 Rust 是开发者中最受欢迎的语言？');
  // 有 a11y name 的节点不拼接（name 是规范可访问名）
  const named = [{ role: 'link', name: '规范名', ref: 'e1', box: { x: 0, y: 0, width: 100, height: 20 }, children: ['片段甲', { role: 'emphasis', text: '乙', box: { x: 0, y: 0, width: 10, height: 20 } }] }];
  assert.equal(mapAriaTree(named, [])[0].text, '规范名');
});

test('裸字符串与对象形态混合：link 带 name + 裸字符串尾缀不丢', () => {
  const aria = [{
    role: 'link', name: '首页', url: '/', ref: 'e1', cursor: 'pointer',
    box: { x: 0, y: 0, width: 100, height: 22 }, children: ['首页', ' (热)'],
  }];
  const flat = flattenNodes(mapAriaTree(aria, []));
  assert.ok(flat.some((n) => n.text === '首页'));
  assert.ok(flat.some((n) => n.text === '(热)'), 'trim 后的尾缀片段不丢');
});

test('真实掘金快照回归：mapAriaTree 后「排行榜」「20k」可见，20k→21k hash 变化', async () => {
  // spike 落盘的真实产物转正式 fixture（test/fixtures/web-aria-juejin.json，
  // default 模式无 box/ref，但裸字符串形态与 ai 模式一致——coreBundle 同一 visit 函数产出）
  const { readFileSync } = await import('node:fs');
  const aria = JSON.parse(readFileSync(new URL('./fixtures/web-aria-juejin.json', import.meta.url), 'utf8'));
  const nodes = mapAriaTree(aria, []);
  const flat = flattenNodes(nodes);
  assert.ok(flat.some((n) => n.text.includes('排行榜')), '真实快照「排行榜」不得丢失');
  assert.ok(flat.some((n) => n.text.includes('20k')), '真实快照热度「20k」不得丢失');
  const mutated = JSON.parse(JSON.stringify(aria));
  let replaced = 0;
  const mutate = (list) => {
    for (const n of list ?? []) {
      if (typeof n === 'string' || !Array.isArray(n.children)) continue;
      for (let i = 0; i < n.children.length; i++) {
        if (n.children[i] === '20k') { n.children[i] = '21k'; replaced++; }
      }
      mutate(n.children);
    }
  };
  mutate(mutated);
  assert.ok(replaced >= 1, '快照中应存在 20k 裸字符串');
  assert.notEqual(treeHash(mapAriaTree(mutated, [])), treeHash(nodes), '真实快照内容变 hash 必变');
});

// —— 评审修复回归：值型控件 text=DOM value（输入前后 hash 必变）——

test('textbox：text=DOM value 而非 name；输入前后 hash 变化（aria-label 输入框场景）', () => {
  const aria = [{ role: 'textbox', name: '搜索输入框', ref: 'e1', box: { x: 8, y: 10, width: 153, height: 21 }, placeholder: '关键词' }];
  const anchorEmpty = [{ id: 'kw', testid: 'kw-input', ariaLabel: '搜索输入框', password: false, value: '', textContent: '', box: { x: 8, y: 10, width: 153, height: 21 } }];
  const anchorFilled = [{ ...anchorEmpty[0], value: '已输入的关键词' }];
  const before = mapAriaTree(aria, anchorEmpty);
  const after = mapAriaTree(aria, anchorFilled);
  assert.equal(before[0].text, '');
  assert.equal(before[0].contentDesc, '搜索输入框'); // 标签归 contentDesc（desc= 可定位）
  assert.equal(after[0].text, '已输入的关键词');
  assert.notEqual(treeHash(after), treeHash(before), '输入后 hash 必变（screen_diff/waitIdle 基础）');
});

test('textbox：playwright children:[value] 形态与 DOM 锚点 value 同源，不重复计入', () => {
  // coreBundle 源码：HTMLInputElement → result.children=[element.value] → singleTextChild → node.text=value
  const aria = [{ role: 'textbox', name: '搜索输入框', text: '已输入', ref: 'e1', box: { x: 8, y: 10, width: 153, height: 21 } }];
  const anchors = [{ id: 'kw', testid: '', ariaLabel: '搜索输入框', password: false, value: '已输入', textContent: '', box: { x: 8, y: 10, width: 153, height: 21 } }];
  const node = mapAriaTree(aria, anchors)[0];
  assert.equal(node.text, '已输入'); // 取锚点 value，不被 name 覆盖
  assert.equal(node.children.length, 0);
});

test('textbox：无 DOM 锚点时 text 为空（value 不可知），name 仍归 contentDesc', () => {
  const aria = [{ role: 'textbox', name: '孤框', ref: 'e1', box: { x: 0, y: 0, width: 100, height: 20 } }];
  const node = mapAriaTree(aria, [])[0];
  assert.equal(node.text, '');
  assert.equal(node.contentDesc, '孤框');
});

// —— 评审修复回归（W2）：password 框明文不得进树（uitree/ui_dump/readText 泄露面）——
// 口径对齐 android/input.js:93：等长 • 掩码；掩码长度入 hash，输入前后变化判定不丢。

test('password 节点：text 为等长 • 掩码，不落 DOM 明文（W2）', () => {
  const aria = [{ role: 'textbox', name: '密码', ref: 'e1', box: { x: 10, y: 10, width: 150, height: 20 } }];
  const anchors = [{ id: 'pwd', testid: '', ariaLabel: '密码', password: true, value: 'S3cret!Pwd#2026', box: { x: 10, y: 10, width: 150, height: 20 } }];
  const node = mapAriaTree(aria, anchors)[0];
  assert.equal(node.password, true);
  assert.equal(node.text, '•'.repeat('S3cret!Pwd#2026'.length), 'password 节点 text 须是等长掩码');
  assert.ok(!JSON.stringify(node).includes('S3cret'), '序列化产物（ui_dump/uitree 同源）不得含明文');
});

test('password 节点：a11y children 携带明文 value 时同样掩码（playwright 把 input.value 放进 children）', () => {
  // coreBundle：HTMLInputElement → children=[element.value]；无 DOM 锚点对齐时明文会经
  // 裸字符串归并/行内拼接进父 text——password 节点的文本子片段必须一并掩码。
  const aria = [{ role: 'textbox', name: '密码', ref: 'e1', box: { x: 10, y: 10, width: 150, height: 20 }, children: ['明文密码XYZ'] }];
  const anchors = [{ id: 'pwd', testid: '', ariaLabel: '密码', password: true, value: '明文密码XYZ', box: { x: 10, y: 10, width: 150, height: 20 } }];
  const nodes = mapAriaTree(aria, anchors);
  assert.ok(!JSON.stringify(nodes).includes('明文密码XYZ'), '整棵树序列化不得含明文');
  assert.equal(nodes[0].text, '•'.repeat('明文密码XYZ'.length));
});

test('password 节点：锚点未对齐（box 漂移）时按 role+name 启发式识别，children 明文片段仍掩码', () => {
  // SPA 重渲染瞬间 a11y box 与 DOM 锚点 box 可能错位 → password 标记丢失；
  // playwright coreBundle：input[type=password] 无专用 role 映射 → 兜底 textbox，
  // 且 children=[element.value]（明文）。无名 textbox 的文本子片段即输入值——
  // 无法区分密码框与普通框时保守掩码（宁可多掩码，不可漏明文）。
  const aria = [{ role: 'textbox', ref: 'e1', box: { x: 10, y: 10, width: 150, height: 20 }, children: ['孤儿明文ABC'] }];
  const nodes = mapAriaTree(aria, []);
  assert.ok(!JSON.stringify(nodes).includes('孤儿明文ABC'), '无锚点时明文片段须丢弃或掩码，不得原样进树');
});

test('password 掩码长度入 hash：输入前后（长度变化）hash 必变，等长换值 hash 不变（不泄长度外信息）', () => {
  const aria = [{ role: 'textbox', name: '密码', ref: 'e1', box: { x: 10, y: 10, width: 150, height: 20 } }];
  const mk = (value) => [{ id: 'pwd', testid: '', ariaLabel: '密码', password: true, value, box: { x: 10, y: 10, width: 150, height: 20 } }];
  const empty = treeHash(mapAriaTree(aria, mk('')));
  const short = treeHash(mapAriaTree(aria, mk('abc')));
  const long = treeHash(mapAriaTree(aria, mk('abcdef')));
  const sameLenOther = treeHash(mapAriaTree(aria, mk('xyz')));
  assert.notEqual(short, empty, '空→有输入 hash 必变（waitIdle/screen_diff 基础）');
  assert.notEqual(long, short, '长度变化 hash 必变');
  assert.equal(sameLenOther, short, '等长掩码串相同 → hash 相同（明文不入 hash）');
});

test('非 password 值型控件不受影响：text 仍是 DOM 明文 value（只脱敏密码框）', () => {
  const aria = [{ role: 'textbox', name: '搜索', ref: 'e1', box: { x: 8, y: 10, width: 153, height: 21 } }];
  const anchors = [{ id: 'kw', testid: '', ariaLabel: '搜索', password: false, value: '普通关键词', box: { x: 8, y: 10, width: 153, height: 21 } }];
  assert.equal(mapAriaTree(aria, anchors)[0].text, '普通关键词');
});

// collectDomAnchorsInPage 是 page.evaluate 注入函数（自包含），用最小假 DOM 直接执行验证采集侧。
function withFakeDom(elements, fn) {
  const previous = globalThis.document;
  globalThis.document = { querySelectorAll: () => elements };
  try { return fn(); } finally {
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  }
}

function fakeInput({ id = '', type = 'text', value = '', rect = { x: 10, y: 10, width: 150, height: 20 } } = {}) {
  return {
    tagName: 'INPUT', id, type, value,
    getAttribute: () => null,
    getBoundingClientRect: () => rect,
    textContent: '',
  };
}

test('collectDomAnchorsInPage：password 输入框采集侧即掩码，明文不出页面（W2 源头脱敏）', async () => {
  const { collectDomAnchorsInPage } = await import('../src/device/web/tree.js');
  const anchors = withFakeDom([
    fakeInput({ id: 'pwd', type: 'password', value: 'S3cret!Pwd#2026' }),
    fakeInput({ id: 'user', type: 'text', value: 'alice' }),
  ], () => collectDomAnchorsInPage());
  const pwd = anchors.find((a) => a.id === 'pwd');
  const user = anchors.find((a) => a.id === 'user');
  assert.equal(pwd.password, true);
  assert.equal(pwd.value, '•'.repeat('S3cret!Pwd#2026'.length), '采集侧 value 须是等长掩码（evaluate 返回值即跨进程边界）');
  assert.ok(!JSON.stringify(anchors).includes('S3cret'), '锚点表整体不得含明文');
  assert.equal(user.password, false);
  assert.equal(user.value, 'alice', '非密码框不受影响');
});

test('collectDomAnchorsInPage：type 大小写不敏感（PASSWORD/Password 同样掩码）', async () => {
  const { collectDomAnchorsInPage } = await import('../src/device/web/tree.js');
  const anchors = withFakeDom([
    fakeInput({ id: 'p1', type: 'PASSWORD', value: '秘密甲' }),
    fakeInput({ id: 'p2', type: 'Password', value: '秘密乙' }),
  ], () => collectDomAnchorsInPage());
  for (const a of anchors) {
    assert.equal(a.password, true);
    assert.equal(a.value, '•'.repeat(3));
  }
});
// —— 勾选态采集（S4 知情同意页 checkbox toggle 振荡根因修复）——
// fixture 形状按 playwright-core 1.65.1 renderAriaTreeAsJSON 源码核实：
// checked 只在 ===true 或 'mixed' 时输出（false 被省略），布尔 true 非字符串。

test('mapAriaNode：checkbox 未勾选（playwright 省略 checked 字段）→ checked="false"', () => {
  const node = mapAriaNode({ role: 'checkbox', name: '我已阅读并同意', box: { x: 10, y: 10, width: 20, height: 20 } }, new Map(), 0);
  assert.equal(node.checked, 'false');
  assert.equal(node.clickable, true);
});

test('mapAriaNode：checkbox 已勾选（checked:true 布尔）→ checked="true"；mixed → "mixed"', () => {
  const on = mapAriaNode({ role: 'checkbox', name: '我已阅读并同意', checked: true, box: { x: 10, y: 10, width: 20, height: 20 } }, new Map(), 0);
  assert.equal(on.checked, 'true');
  const mixed = mapAriaNode({ role: 'checkbox', name: '全选', checked: 'mixed', box: { x: 10, y: 10, width: 20, height: 20 } }, new Map(), 0);
  assert.equal(mixed.checked, 'mixed');
});

test('mapAriaNode：radio/switch/menuitemcheckbox 同样采集；非勾选 role（button/textbox）不带 checked 键', () => {
  for (const role of ['radio', 'switch', 'menuitemcheckbox', 'menuitemradio', 'option', 'treeitem']) {
    const node = mapAriaNode({ role, name: '选项甲', box: { x: 0, y: 0, width: 10, height: 10 } }, new Map(), 0);
    assert.equal(node.checked, 'false', `${role} 缺省未勾选`);
  }
  const btn = mapAriaNode({ role: 'button', name: '进入问卷', disabled: true, box: { x: 0, y: 0, width: 80, height: 30 } }, new Map(), 0);
  assert.ok(!('checked' in btn), 'button 不得带 checked（哈希向后兼容前提）');
  const tb = mapAriaNode({ role: 'textbox', name: '日期', box: { x: 0, y: 0, width: 100, height: 24 } }, new Map(), 0);
  assert.ok(!('checked' in tb));
});

test('treeHash：勾选生效（checked false→true）hash 必变——有效勾选算进展的确定性信号', () => {
  // S4 知情同意页真实形态：checkbox「我已阅读并同意」+ 前进钮「进入问卷」（disabled 随勾选切换）。
  // 即使按钮 disabled 标记不变（纯 checkbox 场景），勾选本身也必须改 hash。
  const mkConsent = (checked) => [{
    role: 'generic', box: { x: 0, y: 0, width: 800, height: 600 },
    children: [
      { role: 'checkbox', name: '我已阅读并同意', ...(checked ? { checked: true } : {}), box: { x: 20, y: 100, width: 20, height: 20 } },
      { role: 'button', name: '进入问卷', box: { x: 20, y: 160, width: 100, height: 36 } },
    ],
  }];
  const off = treeHash(mapAriaTree(mkConsent(false), []));
  const on = treeHash(mapAriaTree(mkConsent(true), []));
  assert.notEqual(on, off, '勾选前后树文本相同但 hash 必须不同（checked 段入 hash）');
});

test('treeHash：无 checked 节点的树哈希口径稳定（sha256 前 16 位）', async () => {
  const { createHash } = await import('node:crypto');
  // 手工构造与五元组同形的节点，验证追加段只在 checked!=null 时出现
  const legacyNodes = [{ index: 0, text: '登录', resourceId: 'login-btn', cls: 'web.button', clickable: true, enabled: true, bounds: [1100, 70, 1160, 98], center: [1130, 84], children: [] }];
  const h = treeHash(legacyNodes);
  // 口径参照：sha256("text\u0001resourceId\u0001cls\u0001clickable\u0001bounds\u0002") 前 16 位
  const legacyRef = createHash('sha256').update('登录\u0001login-btn\u0001web.button\u00011\u00011100,70,1160,98\u0002').digest('hex').slice(0, 16);
  assert.equal(h, legacyRef, '无 checked 节点哈希须与五元组口径逐字节一致');
});

test('mapAriaNode：expanded=true 采集为非枚举属性（下拉触发开合确定性信号）；false/缺省不挂载', () => {
  const open = mapAriaNode({ role: 'button', name: '使用频率下拉选择', expanded: true, box: { x: 0, y: 0, width: 100, height: 40 } }, new Map(), 0);
  assert.equal(open.expanded, true);
  assert.ok(!Object.keys(open).includes('expanded'), '非枚举（不入 hash/序列化，与 parent 同约定）');
  const closed = mapAriaNode({ role: 'button', name: '使用频率下拉选择', box: { x: 0, y: 0, width: 100, height: 40 } }, new Map(), 0);
  assert.equal(closed.expanded, undefined);
});

test('mapAriaNode：DOM 锚点 selected 兜底 checked（自定义控件无 aria-checked，S4 dd-opt 形态）', () => {
  const anchors = [{ id: 'q2-opt-每天', testid: '', ariaLabel: '每天', password: false, value: null, selected: true, textContent: '每天', box: { x: 298, y: 444, width: 684, height: 41 } }];
  const node = mapAriaNode({ role: 'option', name: '每天', box: { x: 298, y: 444, width: 684, height: 41 } }, indexDomAnchors(anchors), 0);
  assert.equal(node.checked, 'true', 'class selected 兜底为已选中');
  const unselected = mapAriaNode({ role: 'option', name: '每周几次', box: { x: 298, y: 485, width: 684, height: 41 } }, indexDomAnchors([{ ...anchors[0], id: 'q2-opt-每周几次', ariaLabel: '每周几次', selected: false, textContent: '每周几次', box: { x: 298, y: 485, width: 684, height: 41 } }]), 0);
  assert.equal(unselected.checked, 'false');
});

// —— iframe 坐标换算（2026-12-31 能力补齐）：aria box 相对 iframe 内容框 → 加累加偏移成主文档坐标 ——
test('applyFrameOffsets：iframe 子节点 box 加内容原点偏移（border+padding+rect）转主文档坐标', () => {
  // 实测形态（tmp/probe/iframe-box-formula.mjs）：iframe rect(300,200) border 5 padding 7 → 内容原点 (312,212)
  const aria = [{
    role: 'generic', box: { x: 0, y: 0, width: 1280, height: 800 },
    children: [
      { role: 'button', name: '主文档按钮', box: { x: 10, y: 10, width: 80, height: 30 } },
      {
        role: 'iframe', ref: 'e3', box: { x: 300, y: 200, width: 400, height: 300 },
        children: [
          { role: 'button', name: '内嵌按钮', box: { x: 20, y: 20, width: 120, height: 44 } },
          { role: 'textbox', name: '内嵌输入', box: { x: 10, y: 83, width: 208, height: 46 } },
        ],
      },
    ],
  }];
  const frames = [{ url: 'http://x/', rect: { x: 300, y: 200 }, border: { left: 5, top: 5 }, padding: { left: 7, top: 7 }, zoom: 1 }];
  const out = applyFrameOffsets(structuredClone(aria), frames);
  const flat = flattenNodes(mapAriaTree(out, []));
  const inner = flat.find((n) => n.text === '内嵌按钮');
  // 20+312=332, 20+212=232, 宽 120 高 44
  assert.deepEqual(inner.bounds, [332, 232, 452, 276]);
  assert.deepEqual(inner.center, [392, 254]);
  const outer = flat.find((n) => n.text === '主文档按钮');
  assert.deepEqual(outer.bounds, [10, 10, 90, 40], 'iframe 外节点不动');
});

test('applyFrameOffsets：嵌套 iframe 逐层累加偏移（f2 在 f1 内）', () => {
  const aria = [{
    role: 'generic', box: { x: 0, y: 0, width: 1280, height: 900 },
    children: [
      {
        role: 'iframe', box: { x: 100, y: 100, width: 420, height: 220 },
        children: [
          { role: 'button', name: '中层按钮', box: { x: 20, y: 60, width: 100, height: 30 } },
          {
            role: 'iframe', box: { x: 150, y: 20, width: 204, height: 84 },
            children: [{ role: 'button', name: '深层按钮', box: { x: 10, y: 10, width: 80, height: 30 } }],
          },
        ],
      },
    ],
  }];
  // 帧表按 DOM 顺序：main→[f1]（rect 100,100 border 4 padding 6）、f1→[f2]（相对 f1：150,20 border 3 padding 4）
  const frames = [
    { url: 'http://x/one', rect: { x: 100, y: 100 }, border: { left: 4, top: 4 }, padding: { left: 6, top: 6 }, zoom: 1 },
    { url: 'http://x/two', rect: { x: 150, y: 20 }, border: { left: 3, top: 3 }, padding: { left: 4, top: 4 }, zoom: 1 },
  ];
  const out = applyFrameOffsets(structuredClone(aria), frames);
  const flat = flattenNodes(mapAriaTree(out, []));
  const mid = flat.find((n) => n.text === '中层按钮');
  assert.deepEqual(mid.bounds, [110 + 20, 110 + 60, 110 + 120, 110 + 90], 'f1 内容原点 (110,110)');
  const deep = flat.find((n) => n.text === '深层按钮');
  // f2 内容原点 = f1原点(110,110)+ (150+3+4, 20+3+4) = 267,137；深层按钮 +10,+10
  assert.deepEqual(deep.bounds, [277, 147, 357, 177]);
});

test('applyFrameOffsets：无 iframe 的树原样返回（零成本）', () => {
  const out = applyFrameOffsets(structuredClone(ARIA_FIXTURE), []);
  assert.deepEqual(out, ARIA_FIXTURE);
});

test('applyFrameOffsets：隐藏 iframe 不参与配对（frames 已跳过它，后续帧不偏移错位）', () => {
  // 评审发现（tmp/probe/iframe-pair-mismatch.mjs）：display:none 的 iframe 不进 aria 树，
  // 但 childFrames() 含它 → collectFrameGeoms 跳过它（boundingBox null）后，frames 只剩
  // 可见的两个。此处验证：frames 列表 = 可见帧（2 项）时，aria 树的 2 个 iframe 各自对齐。
  const aria = [{
    role: 'generic', box: { x: 0, y: 0, width: 1280, height: 800 },
    children: [
      { role: 'iframe', box: { x: 100, y: 88, width: 200, height: 80 }, children: [{ role: 'button', name: '可见帧一', box: { x: 0, y: 0, width: 80, height: 24 } }] },
      { role: 'iframe', box: { x: 400, y: 88, width: 200, height: 80 }, children: [{ role: 'button', name: '可见帧二', box: { x: 0, y: 0, width: 80, height: 24 } }] },
    ],
  }];
  const frames = [
    { url: 'http://x/inner-1', offset: { x: 100, y: 88 } },
    { url: 'http://x/inner-2', offset: { x: 400, y: 88 } },
  ];
  const out = applyFrameOffsets(structuredClone(aria), frames);
  const flat = flattenNodes(mapAriaTree(out, []));
  assert.deepEqual(flat.find((n) => n.text === '可见帧一').bounds, [100, 88, 180, 112]);
  assert.deepEqual(flat.find((n) => n.text === '可见帧二').bounds, [400, 88, 480, 112]);
});

test('iframe 节点挂非枚举 frameId（不进 hash/序列化）', () => {
  const aria = [{ role: 'iframe', box: { x: 0, y: 0, width: 100, height: 100 }, children: [{ role: 'button', name: '内嵌按钮', box: { x: 0, y: 0, width: 50, height: 20 } }] }];
  const frames = [{ url: 'http://x/frame', rect: { x: 0, y: 0 }, border: { left: 0, top: 0 }, padding: { left: 0, top: 0 }, zoom: 1 }];
  const out = applyFrameOffsets(structuredClone(aria), frames);
  const flat = flattenNodes(mapAriaTree(out, []));
  const btn = flat.find((n) => n.text === '内嵌按钮');
  assert.equal(btn.frameId, 'http://x/frame', 'iframe 子节点带 frameId（非枚举可读）');
  assert.ok(!Object.keys(btn).includes('frameId'), 'frameId 非枚举，不进序列化/hash');
});
