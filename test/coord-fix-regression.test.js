// 评审修复回归（D-坐标批）：D1 压缩图坐标还原 / D13 toNumbers 盲抓键名数字 /
// D11+S4+D12 家族识别与推断兜底 / D14 探测缓存模型标识。
// 全部纯函数或注入 fake（假 chat/假 vlm/临时目录），不触网、不执行 adb。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toNumbers, AbsolutePixel } from '../src/device/coord/strategy.js';
import { resolveStrategy, inferFamilyFromModelName, resolveStrategyForModel } from '../src/device/coord/registry.js';
import { loadProbeFamily, saveProbeFamily, probeFamily } from '../src/device/coord/probe.js';
import { buildVlmLocate } from '../src/vlm/locate-factory.js';
import { createLocator } from '../src/device/locate.js';
import { encodePng } from '../src/image/png.js';
import { cleanupDirAsync } from './helpers/cleanup.js';

const SIZE = { w: 1080, h: 2400 };

// ─── D13：toNumbers 优先解析 JSON 键值，仅纯文本回退数字提取 ────────────────
test('D13：toNumbers 对 {"bbox_2d":[...]} 不得把键名里的 2 当坐标', () => {
  assert.deepEqual(toNumbers('{"bbox_2d": [331, 297, 672, 381]}'), [331, 297, 672, 381]);
  assert.deepEqual(toNumbers('{"box_2d": [331, 297, 672, 381]}'), [331, 297, 672, 381]);
  assert.deepEqual(toNumbers('{"bbox": [331, 297, 672, 381]}'), [331, 297, 672, 381]);
  assert.deepEqual(toNumbers('{"point": [500, 600]}'), [500, 600]);
  // 已解析对象同样按键提取
  assert.deepEqual(toNumbers({ bbox_2d: [1, 2, 3, 4] }), [1, 2, 3, 4]);
  // markdown 围栏 + 前后解释文字包裹的 JSON
  assert.deepEqual(toNumbers('```json\n{"bbox_2d": [10, 20, 30, 40]}\n```'), [10, 20, 30, 40]);
  // 纯文本仍回退数字提取（向后兼容）
  assert.deepEqual(toNumbers('[270, 600, 540, 1200]'), [270, 600, 540, 1200]);
  assert.deepEqual(toNumbers('270 600 540 1200'), [270, 600, 540, 1200]);
  // 既有对象形态不受影响
  assert.deepEqual(toNumbers({ x1: 0, y1: 0, x2: 500, y2: 500 }), [0, 0, 500, 500]);
  assert.deepEqual(toNumbers({ x: 3, y: 4 }), [3, 4]);
});

test('D13：toNumbers 对 NOT_FOUND / 空数组回复不得抓出数字（not-found 出口）', () => {
  assert.deepEqual(toNumbers('NOT_FOUND'), [], '纯文本 NOT_FOUND 无数字');
  // 适配器 JSON 协议的 not-found 形态：主键空数组 + error 文案——不得回退盲抓 error 里的数字
  assert.deepEqual(toNumbers('{"bbox_2d": [], "error": "Target not found on screen."}'), []);
  assert.deepEqual(toNumbers({ bbox: [], error: 'Target not found on screen.' }), []);
  // 带数字的 error 文案同样不得污染坐标
  assert.deepEqual(toNumbers('{"bbox_2d": [], "error": "no match in 3 retries"}'), []);
  // 批量接地协议 {"i":n,"bbox":null}：主键 null 是显式 not-found，不得把 null→0 或抓 i/error 的数字
  assert.deepEqual(toNumbers('{"bbox_2d": null, "error": "3 retries"}'), []);
  assert.deepEqual(toNumbers({ i: 2, bbox: null }), []);
});

test('D13：策略 toPixels 吃 JSON 键值回复不再错位（qwen-vl xy1000）', () => {
  const strategy = resolveStrategy('qwen-vl');
  const r = strategy.toPixels('{"bbox_2d": [250, 500, 500, 1000]}', SIZE);
  assert.deepEqual(r.center, [405, 1800], '键名里的 2 不得混入坐标');
  assert.deepEqual(r.bounds, [270, 1200, 540, 2400]);
});

// ─── D11：家族匹配区分 qwen2.5-vl / qwen-vl-max（legacy 绝对像素）──────────
test('D11：inferFamilyFromModelName 区分 qwen 世代（legacy=绝对像素）', () => {
  assert.equal(inferFamilyFromModelName('qwen2.5-vl-72b-instruct'), 'qwen-legacy');
  assert.equal(inferFamilyFromModelName('qwen2.5-vl-7b-instruct'), 'qwen-legacy');
  assert.equal(inferFamilyFromModelName('qwen-vl-max'), 'qwen-legacy');
  assert.equal(inferFamilyFromModelName('qwen-vl-max-latest'), 'qwen-legacy');
  assert.equal(inferFamilyFromModelName('qwen-vl-plus'), 'qwen-legacy');
  assert.equal(inferFamilyFromModelName('qwen3-vl-plus'), 'qwen-vl');
  assert.equal(inferFamilyFromModelName('qwen3.8-flash'), 'qwen');
  assert.equal(inferFamilyFromModelName('glm-5.3'), 'glm');
  assert.equal(inferFamilyFromModelName('gpt-4o'), 'gpt');
  assert.equal(inferFamilyFromModelName('openai/gpt-4o'), 'gpt');
});

test('D11：resolveStrategy 按最长前缀匹配（qwen2.5-vl → absolute_pixel）', () => {
  assert.equal(resolveStrategy('qwen2.5-vl').name, 'absolute_pixel');
  assert.equal(resolveStrategy('qwen2.5-vl-72b-instruct').name, 'absolute_pixel');
  assert.equal(resolveStrategy('qwen-legacy').name, 'absolute_pixel');
  assert.equal(resolveStrategy('qwen-vl-max').name, 'absolute_pixel');
  assert.equal(resolveStrategy('qwen3-vl').name, 'normalized_1000_xy');
  assert.equal(resolveStrategy('qwen-vl').name, 'normalized_1000_xy');
  assert.equal(resolveStrategy('qwen').name, 'normalized_1000_xy');
});

// ─── S4/D12：family 未配置/未登记时按模型名推断兜底（与 createModel 一致）──
test('S4/D12：resolveStrategy 空 family 返回 null（调用方走 probe），未登记 family 不猜', () => {
  assert.equal(resolveStrategy(''), null);
  assert.equal(resolveStrategy(null), null);
  assert.equal(resolveStrategy('acme-vl'), null);
});

test('D12：resolveStrategyForModel 统一兜底入口（batchGroundTargets/visual-answer 消费）', () => {
  // 显式 family 优先
  assert.equal(resolveStrategyForModel('glm', 'gpt-4o').name, 'normalized_1000_xy');
  // family 空 → 按模型名推断（与 createModel/buildVlmLocate 同口径）
  assert.equal(resolveStrategyForModel('', 'qwen3-vl-plus').name, 'normalized_1000_xy');
  assert.equal(resolveStrategyForModel('', 'qwen2.5-vl-72b-instruct').name, 'absolute_pixel');
  assert.equal(resolveStrategyForModel(null, 'gpt-4o').name, 'absolute_pixel');
  // family 未登记 → 也按模型名兜底
  assert.equal(resolveStrategyForModel('acme-vl', 'gemini-2.0-flash').name, 'normalized_1000_yx');
  // 两者都解析不出 → null（不猜）
  assert.equal(resolveStrategyForModel('', 'unknown-model'), null);
  assert.equal(resolveStrategyForModel('acme-vl', ''), null);
});

test('S4：buildVlmLocate 未配置 family 时返回推断 family（不再空串）', async () => {
  const chat = async () => '[250, 500, 500, 1000]';
  const vlm = await buildVlmLocate({ chat }, { family: '', name: 'qwen3-vl-plus', url: 'https://example.invalid/v1' });
  const out = await vlm({ png: encodePng(8, 8, Buffer.alloc(8 * 8 * 4, 255), 6), target: '登录按钮' });
  assert.equal(out.family, 'qwen-vl', 'family 须与 inferFamilyFromModelName/createModel 同款推断');
});

test('S4：family 未配置 + 无 probe 缓存 → locate VLM 兜底成功（不再恒 VLM_FAILED）', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ask-coord-fix-'));
  t.after(() => cleanupDirAsync(dir));
  const png = encodePng(SIZE.w, SIZE.h, Buffer.alloc(SIZE.w * SIZE.h * 4, 255), 6);
  const chat = async () => '[250, 500, 500, 1000]';
  const vlm = await buildVlmLocate({ chat }, { family: '', name: 'qwen3-vl-plus', url: 'https://example.invalid/v1' });
  const locate = createLocator({
    getTree: async () => ({ nodes: [], hash: 'h1', dumpMs: 1, fromCache: false }),
    getSize: async () => SIZE,
    screencap: async () => png,
    probeFile: join(dir, 'family-probe.json'),
  });
  const res = await locate('登录按钮', { vlm });
  assert.equal(res.ok, true, `应定位成功，实际 error=${res.error}`);
  // 压缩图（540 宽）上 floor 取整后回放大，与设备直算差 ≤1px 属正常量化误差
  assert.ok(Math.abs(res.center[0] - 405) <= 1 && Math.abs(res.center[1] - 1800) <= 1, `center≈[405,1800]，实际 ${JSON.stringify(res.center)}`);
});

// ─── D1：绝对像素族坐标按 压缩图→设备 缩放比还原 ────────────────────────────
// 假 chat「完美模型」：按收到的图的真实尺寸回答中心块 bbox（压缩图坐标系）。
function perfectChat() {
  const calls = [];
  const chat = async (prompt, opts = {}) => {
    const buf = Buffer.from(opts.images?.[0]?.data ?? '', 'base64');
    // PNG IHDR 宽高（compressForContext 可能回 PNG 或 JPEG，两种都认）
    let w; let h;
    if (buf.subarray(1, 4).toString('latin1') === 'PNG') {
      w = buf.readUInt32BE(16); h = buf.readUInt32BE(20);
    } else {
      let o = 2;
      while (o + 9 < buf.length) {
        if (buf[o] !== 0xff) { o++; continue; }
        const m = buf[o + 1];
        if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) { h = buf.readUInt16BE(o + 5); w = buf.readUInt16BE(o + 7); break; }
        o += 2 + buf.readUInt16BE(o + 2);
      }
    }
    const answer = JSON.stringify([Math.round(w / 2) - 100, Math.round(h / 2) - 50, Math.round(w / 2) + 100, Math.round(h / 2) + 50]);
    calls.push({ prompt, system: opts.system, w, h, answer });
    return answer;
  };
  return { chat, calls };
}

test('D1：gpt 绝对像素族——压缩图坐标经 locate 还原为设备像素（center=[540,1200]）', async () => {
  const png = encodePng(SIZE.w, SIZE.h, Buffer.alloc(SIZE.w * SIZE.h * 4, 255), 6);
  const { chat, calls } = perfectChat();
  const vlm = await buildVlmLocate({ chat }, { family: 'gpt', name: 'gpt-4o', url: 'https://example.invalid/v1' });
  const locate = createLocator({
    getTree: async () => ({ nodes: [], hash: 'h1', dumpMs: 1, fromCache: false }),
    getSize: async () => SIZE,
    screencap: async () => png,
  });
  const res = await locate('红色方块', { vlm });
  assert.equal(res.ok, true, `应定位成功，实际 error=${res.error}`);
  assert.ok(calls[0].w < SIZE.w, '截图应被压缩后发模型');
  assert.deepEqual(res.center, [540, 1200], `压缩图坐标须按缩放比还原，实际 ${JSON.stringify(res.center)}`);
  assert.deepEqual(res.bounds, [340, 1100, 740, 1300]);
});

test('D1：qwen2.5-vl（qwen-legacy 绝对像素）同样按压缩比还原', async () => {
  const png = encodePng(SIZE.w, SIZE.h, Buffer.alloc(SIZE.w * SIZE.h * 4, 255), 6);
  const { chat } = perfectChat();
  const vlm = await buildVlmLocate({ chat }, { family: '', name: 'qwen2.5-vl-72b-instruct', url: 'https://example.invalid/v1' });
  const locate = createLocator({
    getTree: async () => ({ nodes: [], hash: 'h1', dumpMs: 1, fromCache: false }),
    getSize: async () => SIZE,
    screencap: async () => png,
  });
  const res = await locate('红色方块', { vlm });
  assert.equal(res.ok, true, `应定位成功，实际 error=${res.error}`);
  assert.deepEqual(res.center, [540, 1200]);
});

test('D1：vlm 回传 imageSize 时 locate 按其还原；未回传保持原行为（向后兼容）', async () => {
  const strategy = new AbsolutePixel();
  // 直接验证策略层：压缩图坐标 × 设备/压缩图 比例
  const compressed = { w: 540, h: 1200 };
  const coords = toNumbers('[170, 550, 370, 650]');
  const base = strategy.toPixels(coords, compressed);
  const scaleX = SIZE.w / compressed.w;
  const scaleY = SIZE.h / compressed.h;
  assert.deepEqual(
    [Math.round(base.center[0] * scaleX), Math.round(base.center[1] * scaleY)],
    [540, 1200],
  );
});

// ─── D13：system 提示与 user 提示不再互相矛盾 ───────────────────────────────
test('D13：适配器路径 chat 收到 system 提示（JSON 协议），user 提示不再要求 ONLY numbers', async () => {
  const { chat, calls } = perfectChat();
  const vlm = await buildVlmLocate({ chat }, { family: 'gpt', name: 'gpt-4o', url: 'https://example.invalid/v1' });
  await vlm({ png: encodePng(8, 8, Buffer.alloc(8 * 8 * 4, 255), 6), target: '按钮' });
  assert.equal(calls.length, 1);
  assert.ok(typeof calls[0].system === 'string' && calls[0].system.length > 0, '适配器路径须显式传 system 提示');
  assert.match(calls[0].system, /JSON/i, 'system 提示应约定 JSON 响应');
  assert.doesNotMatch(calls[0].prompt, /ONLY the numbers/, 'user 提示不得与 JSON 协议矛盾');
});

// ─── D14：探测缓存带模型标识，换模型不复用旧 family ─────────────────────────
test('D14：probeFamily 透传 modelIdentifier 落盘；换模型读取拒绝旧缓存', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ask-coord-fix-'));
  t.after(() => cleanupDirAsync(dir));
  const file = join(dir, 'family-probe.json');
  const vlm = async () => ({ raw: [67, 75] }); // glm 风格（720×1280 下命中左上角）
  const size = { w: 720, h: 1280 };
  const known = { target: '返回箭头', bounds: [44, 92, 52, 100] };
  const r = await probeFamily({ vlm, png: null, size, known, file, modelIdentifier: 'model-A::aaaa1111' });
  assert.equal(r.family, 'glm');
  const record = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(record.modelIdentifier, 'model-A::aaaa1111', '探测结果须带模型标识落盘');
  assert.equal(loadProbeFamily(file, 'model-A::aaaa1111'), 'glm');
  assert.equal(loadProbeFamily(file, 'model-B::bbbb2222'), null, '换模型后不得复用旧 family');
});

test('D14：locate 读 probe 缓存按 vlm 回传的 modelIdentifier 校验', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ask-coord-fix-'));
  t.after(() => cleanupDirAsync(dir));
  const probeFile = join(dir, 'family-probe.json');
  // 缓存属于 model-A；当前 vlm 是 model-B → 不得沿用 glm
  writeFileSync(probeFile, JSON.stringify({ family: 'glm', probedAt: new Date().toISOString(), modelIdentifier: 'model-A::aaaa1111' }));
  const locate = createLocator({
    getTree: async () => ({ nodes: [], hash: 'h1', dumpMs: 1, fromCache: false }),
    getSize: async () => SIZE,
    screencap: async () => Buffer.alloc(8),
    probeFile,
  });
  const vlmB = async () => ({ raw: [250, 300, 500, 600], family: null, modelIdentifier: 'model-B::bbbb2222' });
  const res = await locate('蓝色圆形按钮', { vlm: vlmB });
  assert.equal(res.ok, false, '换模型后旧缓存 family 不得生效');
  assert.match(res.error, /坐标策略/);
  // 同模型标识 → 缓存生效
  const vlmA = async () => ({ raw: [250, 300, 500, 600], family: null, modelIdentifier: 'model-A::aaaa1111' });
  const ok = await locate('蓝色圆形按钮', { vlm: vlmA });
  assert.equal(ok.ok, true, `同模型标识应复用缓存，实际 error=${ok.error}`);
});

test('D14：buildVlmLocate 回传 modelIdentifier（name::baseUrlHash）', async () => {
  const chat = async () => '[250, 500, 500, 1000]';
  const vlm = await buildVlmLocate({ chat }, { family: 'qwen-vl', name: 'qwen3-vl-plus', url: 'https://example.invalid/v1' });
  const out = await vlm({ png: encodePng(8, 8, Buffer.alloc(8 * 8 * 4, 255), 6), target: 'x' });
  assert.match(out.modelIdentifier, /^qwen3-vl-plus::[0-9a-f]{8}$/, '须带 模型名::端点哈希 标识');
});