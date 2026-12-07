// 纯 JS PNG 下采样（§16 截图压缩）单测：编解码往返 + 降采样正确性 + 体积收益
import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { decodePng, encodePng, downscale, shrinkPng } from '../src/image/png.js';

// 造一张测试 PNG（w×h，RGBA，纯色+渐变，filter=0）
function makePng(w, h, colorFn) {
  const px = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const [r, g, b, a] = colorFn(x, y);
      const i = (y * w + x) * 4;
      px[i] = r; px[i + 1] = g; px[i + 2] = b; px[i + 3] = a;
    }
  }
  return encodePng(w, h, px, 6);
}

test('encodePng/decodePng 往返：像素完全一致', () => {
  const png = makePng(8, 6, (x, y) => [x * 30, y * 40, 128, 255]);
  const d = decodePng(png);
  assert.equal(d.width, 8);
  assert.equal(d.height, 6);
  assert.equal(d.bpp, 4);
  // 抽查几个像素
  const at = (x, y) => [...d.pixels.subarray((y * 8 + x) * 4, (y * 8 + x) * 4 + 4)];
  assert.deepEqual(at(0, 0), [0, 0, 128, 255]);
  assert.deepEqual(at(7, 5), [210, 200, 128, 255]);
});

test('decodePng：拒绝非 PNG / 非法参数', () => {
  assert.throws(() => decodePng(Buffer.from('not a png')), /不是 PNG/);
  assert.throws(() => decodePng(Buffer.alloc(100)), /不是 PNG/);
});

test('downscale：2× 降采样，尺寸减半、块平均色正确', () => {
  // 4×4，每 2×2 块一种颜色
  const png = makePng(4, 4, (x, y) => {
    const block = (Math.floor(x / 2) + Math.floor(y / 2) * 2);
    return [block * 60, 0, 0, 255];
  });
  const r = downscale(png, { factor: 2 });
  assert.equal(r.width, 2);
  assert.equal(r.height, 2);
  const d = decodePng(r.buffer);
  const at = (x, y) => [...d.pixels.subarray((y * 2 + x) * 4, (y * 2 + x) * 4 + 4)];
  assert.deepEqual(at(0, 0), [0, 0, 0, 255], '左上块=0');
  assert.deepEqual(at(1, 0), [60, 0, 0, 255], '右上块=60');
  assert.deepEqual(at(0, 1), [120, 0, 0, 255], '左下块=120');
  assert.deepEqual(at(1, 1), [180, 0, 0, 255], '右下块=180');
});

test('downscale：混合色块取平均（不丢信息）', () => {
  // 2×2 全不同色 → 降为 1×1 应为平均
  const png = makePng(2, 2, (x, y) => {
    if (x === 0 && y === 0) return [0, 0, 0, 255];
    if (x === 1 && y === 0) return [100, 0, 0, 255];
    if (x === 0 && y === 1) return [0, 200, 0, 255];
    return [0, 0, 40, 255];
  });
  const r = downscale(png, { factor: 2 });
  assert.equal(r.width, 1);
  const d = decodePng(r.buffer);
  assert.deepEqual([...d.pixels.subarray(0, 4)], [25, 50, 10, 255], '四色平均');
});

test('shrinkPng：宽度未超阈值时原样返回', () => {
  const png = makePng(20, 10, () => [10, 20, 30, 255]);
  const r = shrinkPng(png, { maxWidth: 540 });
  assert.equal(r.scaled, false);
  assert.equal(r.buffer, png, '未缩放应返回同一 Buffer');
});

test('shrinkPng：超阈值时按 2 的幂降采样到 ≤maxWidth', () => {
  const png = makePng(1080, 2400, (x, y) => [x % 256, y % 256, 100, 255]);
  const r = shrinkPng(png, { maxWidth: 540 });
  assert.equal(r.scaled, true);
  assert.equal(r.width, 540, '1080 → 540');
  assert.equal(r.height, 1200);
  assert.ok(r.buffer.length < png.length, `缩小后应更小（${r.buffer.length} < ${png.length}）`);
});

test('shrinkPng：极窄阈值也能收敛（1080→270）', () => {
  const png = makePng(1080, 2400, () => [1, 2, 3, 255]);
  const r = shrinkPng(png, { maxWidth: 300 });
  assert.ok(r.width <= 300, `宽度 ${r.width} 应 ≤300`);
  assert.equal(r.factor, 4);
});

test('体积收益：纯色大图缩小后显著变小', () => {
  const big = makePng(1080, 2400, () => [200, 100, 50, 255]);
  const r = shrinkPng(big, { maxWidth: 540 });
  assert.ok(r.buffer.length < big.length * 0.6, `应显著缩小（${r.buffer.length} vs ${big.length}）`);
});

// —— 尺寸上限（防伪造头致巨额分配）——

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// 构造最小 PNG 头（声明尺寸，不含实际像素数据）
function fakeHeader(width, height) {
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write('IHDR', 4, 'latin1');
  ihdr.writeUInt32BE(width, 8);
  ihdr.writeUInt32BE(height, 12);
  ihdr[16] = 8;    // bit depth
  ihdr[17] = 6;    // color type RGBA
  ihdr[18] = 0; ihdr[19] = 0; ihdr[20] = 0;
  return Buffer.concat([PNG_SIG, ihdr]);
}

test('decodePng：尺寸超上限时抛错（防伪造头致巨额分配）', () => {
  // 守护：width/height 来自文件头（不可信输入），unfilter 按 stride*height
  // 分配像素缓冲——68 字节的伪造头声明 20000×20000 就能触发 1.5GB 分配，须拒绝。
  assert.throws(() => decodePng(fakeHeader(20000, 20000)), /尺寸过大/);
});

test('decodePng：零尺寸抛错', () => {
  assert.throws(() => decodePng(fakeHeader(0, 100)), /尺寸非法/);
});

test('decodePng：灰度（colorType=0）支持，bpp=1', () => {
  // 构造 2×2 灰度 PNG（filter 0）
  const w = 2, h = 2;
  const raw = Buffer.from([0, 10, 20, 0, 30, 40]); // 每行 filter byte + 2 灰度像素
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 0; ihdr[12] = 0; // colorType 0
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
    return Buffer.concat([len, Buffer.from(type, 'ascii'), data, Buffer.alloc(4)]);
  };
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]);
  const dec = decodePng(png);
  assert.equal(dec.bpp, 1);
  assert.equal(dec.colorType, 0);
  assert.deepEqual([...dec.pixels], [10, 20, 30, 40]);
});

// —— D16 关联回归：灰度(colorType=0) 编码/缩放链路不得按 RGB 步长越界 ——
// encodePng 此前 bpp 只认 6→4、其余→3，灰度 1 字节/像素缓冲按 stride=w*3 拷贝
// → filterNone 的 pixels.copy sourceStart 越界抛错；shrinkPng/downscale 缩放灰度
// 大图必炸（compressForContext 的 PNG 候选与 preferPng 路径都经过它）。

// 造 w×h 灰度 PNG（colorType=0、filter 0），像素值由 fn(x,y) 给出
function makeGrayPng(w, h, fn) {
  const raw = Buffer.alloc((w + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w + 1)] = 0; // filter none
    for (let x = 0; x < w; x++) raw[y * (w + 1) + 1 + x] = fn(x, y);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 0;
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
    return Buffer.concat([len, Buffer.from(type, 'ascii'), data, Buffer.alloc(4)]);
  };
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]);
}

test('encodePng：灰度(colorType=0) 按 1 字节/像素编码，往返一致', () => {
  const w = 8, h = 8;
  const gray = Buffer.alloc(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) gray[y * w + x] = y * 32;
  const png = encodePng(w, h, gray, 0);
  const dec = decodePng(png);
  assert.equal(dec.bpp, 1, '灰度输出仍应是 1 通道');
  assert.equal(dec.colorType, 0);
  assert.ok(dec.pixels.equals(gray), '灰度编解码往返像素应完全一致');
});

test('shrinkPng：灰度大图缩放不抛错且块平均正确（D16 关联）', () => {
  // 1200×8 灰度渐变（宽超 540 触发 factor=4 缩放）；旧实现 encodePng 按 RGB
  // stride 拷贝 1 通道缓冲 → sourceStart 越界抛错。
  const png = makeGrayPng(1200, 8, (x, y) => (x + y * 16) % 256);
  const r = shrinkPng(png, { maxWidth: 540 });
  assert.equal(r.scaled, true);
  assert.equal(r.width, 300, '1200 → 300（factor=4）');
  assert.equal(r.bpp, 1, '缩放后仍是灰度');
  const dec = decodePng(r.buffer);
  assert.equal(dec.bpp, 1);
  // 抽查左上 4×4 块平均：x∈[0,4), y∈[0,4) → mean((x+16y)%256)
  let sum = 0;
  for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) sum += (x + y * 16) % 256;
  assert.equal(dec.pixels[0], Math.round(sum / 16), '块平均灰度应正确');
});

test('downscale：灰度输入 2× 降采样不抛错（D16 关联）', () => {
  const png = makeGrayPng(4, 4, (x, y) => (Math.floor(x / 2) + Math.floor(y / 2) * 2) * 60);
  const r = downscale(png, { factor: 2 });
  assert.equal(r.width, 2);
  const dec = decodePng(r.buffer);
  assert.equal(dec.bpp, 1);
  assert.deepEqual([...dec.pixels], [0, 60, 120, 180], '四块灰度值应保持');
});

test('compressForContext：灰度大图 preferPng 与缺省路径都不抛错（D16/R3 链路）', async () => {
  const { compressForContext } = await import('../src/image/png.js');
  // 噪声灰度大图：JPEG 显著小于 PNG，缺省路径会走「PNG 候选比较」分支
  let seed = 42;
  const png = makeGrayPng(1200, 800, () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % 256; });
  const forced = await compressForContext(png, { maxWidth: 540, preferPng: true });
  assert.equal(forced.format, 'png', 'preferPng 强制 PNG（脱敏链路只解 PNG）');
  assert.equal(decodePng(forced.buffer).bpp, 1, '灰度保持 1 通道');
  const auto = await compressForContext(png, { maxWidth: 540, quality: 70 });
  assert.ok(['png', 'jpeg'].includes(auto.format), `缺省路径应正常产出，实际 ${auto.format}`);
  assert.equal(auto.width, 300);
});
