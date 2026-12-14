// 截图密码框遮罩（Task 17）：password 节点 bounds 区域填充灰色，防凭据明文进报告截图。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { redactScreenshot } from '../src/device/screenshot-redact.js';
import { encodePng, decodePng } from '../src/image/png.js';

test('redactScreenshot：password 节点区域被填充', () => {
  const w = 10, h = 10;
  const px = Buffer.alloc(w * h * 4, 255); // 全白 RGBA
  const png = encodePng(w, h, px, 6);
  const nodes = [{ password: true, bounds: [2, 2, 5, 5] }];
  const out = redactScreenshot(png, nodes);
  const dec = decodePng(out);
  const i = (3 * w + 3) * 4;
  assert.equal(dec.pixels[i], 128, '遮罩区像素应为灰');
  const j = (0 * w + 0) * 4;
  assert.equal(dec.pixels[j], 255, '非遮罩区不变');
});

test('redactScreenshot：无 password 节点原样返回', () => {
  const px = Buffer.alloc(4 * 4 * 4, 200);
  const png = encodePng(4, 4, px, 6);
  assert.equal(redactScreenshot(png, []), png);
});

// encodePng 只支持输出 RGB(2)/RGBA(6)，造不出灰度 PNG；灰度样本手工构造（colorType=0、filter 0）。
// 守护：decodePng 支持灰度(0) 但 encodePng 不支持灰度重编码——遮罩若直接回传 colorType=0
// 会因 stride 按 3 通道计算而越界抛错。模块内部将灰度膨胀为 RGB 后再编码，遮罩仍生效。
function makeGrayPng(width, height, value) {
  const raw = Buffer.alloc(height * (width + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (width + 1)] = 0; // filter none
    for (let x = 0; x < width; x++) raw[y * (width + 1) + 1 + x] = value;
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
    return Buffer.concat([len, Buffer.from(type, 'ascii'), data, Buffer.alloc(4)]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 0; // 8 位灰度
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]);
}

test('redactScreenshot：灰度(0) 输入也能遮罩（encodePng 不支持灰度重编码的防御）', () => {
  const w = 4, h = 4;
  const gray = makeGrayPng(w, h, 255);
  const dec = decodePng(redactScreenshot(gray, [{ password: true, bounds: [1, 1, 3, 3] }]));
  assert.equal(dec.bpp, 3, '灰度输入遮罩后按 RGB 重新编码');
  assert.equal(dec.pixels[(1 * w + 1) * 3], 128, '遮罩区应填灰');
  assert.equal(dec.pixels[0], 255, '非遮罩区不变');
});

// —— R3 脱敏解码回归：编解码失败不得静默回传原图（安全告知而非静默泄露）——

/** 捕获 console.warn / console.debug 执行 fn */
function captureLogs(fn) {
  const warns = [];
  const origWarn = console.warn;
  const origDebug = console.debug;
  console.warn = (...a) => warns.push(a.join(' '));
  console.debug = (...a) => warns.push(a.join(' '));
  try { return { result: fn(), warns }; } finally { console.warn = origWarn; console.debug = origDebug; }
}

test('redactScreenshot：非 PNG 输入告警且不回传原图（不静默泄露）', () => {
  // 有 password 节点但输入不是合法 PNG：按非 PNG 处理（debug 级告警，不刷屏）
  const notPng = Buffer.from('this is not a png, secret pixels inside');
  const nodes = [{ password: true, bounds: [0, 0, 4, 4] }];
  const { result, warns } = captureLogs(() => redactScreenshot(notPng, nodes));
  assert.ok(warns.some((m) => m.includes('[redact]')),
    `应输出非 PNG 告警，实际 logs=${JSON.stringify(warns)}`);
  assert.ok(!result.equals(notPng), '不得把未脱敏的原图静默回传');
  // 安全口径：返回可解码的全灰占位图（凭据不可见），而非原字节
  const dec = decodePng(result);
  assert.ok(dec.width > 0 && dec.height > 0, '占位图应是合法 PNG');
  for (let i = 0; i < dec.pixels.length; i += dec.bpp) {
    assert.equal(dec.pixels[i], 128, '占位图应全灰（不含原图像素）');
  }
});

// 重编码失败分支（screenshot-redact.js 的 encodePng catch）无法在纯 ESM 单测中触发：
// encodePng 对任何合法解码结果（8 位、尺寸 ≤5000 万像素、bpp∈{1,3,4}）都不会抛错，
// t.mock.method 对 ESM 命名导出报 "Cannot redefine property"（Node 22 模块 mock 需
// --experimental-test-module-mocks 且仍不可改写已加载绑定）。该分支与解码失败共用
// 同一安全兜底函数 redactionFallback，行为由下方「解码失败」用例等价覆盖。

test('redactScreenshot：超尺寸伪造头（decodePng 抛错）同样告警并返回占位图', () => {
  const fakeHeader = Buffer.alloc(68);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(fakeHeader, 0);
  fakeHeader.writeUInt32BE(20000, 16); fakeHeader.writeUInt32BE(20000, 20);
  fakeHeader[24] = 8; fakeHeader[25] = 6;
  const nodes = [{ password: true, bounds: [0, 0, 4, 4] }];
  const { result, warns } = captureLogs(() => redactScreenshot(fakeHeader, nodes));
  assert.ok(warns.some((m) => m.includes('[redact]')), '应告警');
  assert.ok(!result.equals(fakeHeader), '不得回传原字节');
  assert.ok(decodePng(result).width > 0, '返回合法占位 PNG');
});

test('redactScreenshot：无 password 节点时解码失败也不告警不改动（无需脱敏）', () => {
  const notPng = Buffer.from('not a png');
  const { result, warns } = captureLogs(() => redactScreenshot(notPng, []));
  assert.equal(result, notPng, '无密码节点 → 原样返回（没有泄露面）');
  assert.equal(warns.length, 0, '无需脱敏时不打扰');
});
