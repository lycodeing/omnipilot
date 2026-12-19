// 纯 JS PNG 下采样（§16：截图压缩，无需外部库——契约禁止 npm install，用 Node 内置 zlib）。
//
// 用途：截图进模型上下文前降尺寸，减少 prompt tokens（20 张 1080×2400 图 → 67k tokens、单轮 26s）。
// 只处理 screencap 产出的标准 PNG：8 位、颜色类型 6(RGBA)/2(RGB)/0(灰度)、非隔行、filter 0-4。
// 降采样用「块平均」（2×向下取整），生成新的真彩 PNG。

import zlib from 'node:zlib';

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_PIXELS = 50_000_000;

// PNG filter 反解（每行首字节是 filter 类型）
function unfilter(raw, width, height, bpp) {
  const stride = width * bpp;
  const out = Buffer.alloc(stride * height);
  let pos = 0;
  for (let y = 0; y < height; y++) {
    const ft = raw[pos++];
    const row = out.subarray(y * stride, (y + 1) * stride);
    const src = raw.subarray(pos, pos + stride);
    const prev = y > 0 ? out.subarray((y - 1) * stride, y * stride) : null;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? row[x - bpp] : 0;
      const b = prev ? prev[x] : 0;
      const c = prev && x >= bpp ? prev[x - bpp] : 0;
      let v = src[x];
      if (ft === 1) v += a;
      else if (ft === 2) v += b;
      else if (ft === 3) v += (a + b) >> 1;
      else if (ft === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v += (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c);
      }
      row[x] = v & 0xff;
    }
    pos += stride;
  }
  return out;
}

// 每行加 filter=0 前缀（不预测，最简单，配合 zlib 仍能压得不错）
function filterNone(pixels, stride, height) {
  const out = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    out[y * (stride + 1)] = 0;
    pixels.copy(out, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  return out;
}

function crc32(buf) {
  let c;
  const table = crc32.table ?? (crc32.table = (() => {
    const t = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c;
    }
    return t;
  })());
  c = -1;
  for (let i = 0; i < buf.length; i++) c = table[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

// 解析 PNG → { width, height, bpp, pixels(RGBA/RGB/灰度 连续字节) }
export function decodePng(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24 || !buf.subarray(0, 8).equals(PNG_SIG)) {
    throw new Error('不是 PNG 文件');
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const bitDepth = buf[24];
  const colorType = buf[25];
  const interlace = buf[28];
  if (bitDepth !== 8) throw new Error(`仅支持 8 位 PNG（实际 ${bitDepth}）`);
  if (interlace !== 0) throw new Error('不支持隔行 PNG');
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 0 ? 1 : 0;
  if (!bpp) throw new Error(`仅支持 RGBA(6)/RGB(2)/灰度(0) PNG（实际颜色类型 ${colorType}）`);
  // 尺寸上限：width/height 来自文件头，是不可信输入。unfilter 会按 stride*height
  // 分配像素缓冲——一个 68 字节的伪造 PNG 头声明 20000×20000 就能触发 1.5GB 分配
  // （可成功分配）→ 进程 OOM。截图来源虽是 adb screencap，但本模块是通用解析器。
  if (width === 0 || height === 0) throw new Error(`PNG 尺寸非法: ${width}×${height}`);
  if (width * height > MAX_PIXELS) {
    throw new Error(`PNG 尺寸过大: ${width}×${height}（上限 ${MAX_PIXELS} 像素）`);
  }

  const idats = [];
  let off = 8;
  while (off + 12 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.subarray(off + 4, off + 8).toString('latin1');
    // chunk 长度校验：不校验时 subarray 越界会静默截断（读到不完整的 chunk 数据）
    if (off + 12 + len > buf.length) throw new Error(`PNG chunk 越界: ${type}`);
    if (type === 'IHDR' && len < 13) throw new Error('PNG IHDR 长度非法');
    if (type === 'IDAT') idats.push(buf.subarray(off + 8, off + 8 + len));
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idats));
  const pixels = unfilter(raw, width, height, bpp);
  return { width, height, bpp, colorType, pixels };
}

// RGBA/RGB/灰度 像素 → PNG Buffer
export function encodePng(width, height, pixels, colorType = 6) {
  // 按实际 colorType 取步长：灰度(0)=1 字节/像素。此前一律按 ≥3 通道算 stride，
  // 灰度缓冲被 filterNone 越界拷贝（sourceStart out of range）→ 缩放灰度图必炸（D16 关联）。
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 0 ? 1 : 0;
  if (!bpp) throw new Error(`encodePng 仅支持 RGBA(6)/RGB(2)/灰度(0)（实际颜色类型 ${colorType}）`);
  const stride = width * bpp;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;          // bit depth
  ihdr[9] = colorType;
  ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const idat = zlib.deflateSync(filterNone(pixels, stride, height), { level: 6 });
  return Buffer.concat([PNG_SIG, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

// 块平均降采样（factor>=2 的整数倍）——从**已解码像素**出发（避免重复 decode）
export function downscalePixels({ width, height, bpp, colorType, pixels }, { factor = 2 } = {}) {
  const f = Math.max(2, Math.floor(factor));
  const nw = Math.max(1, Math.floor(width / f));
  const nh = Math.max(1, Math.floor(height / f));
  const out = Buffer.alloc(nw * nh * bpp);
  for (let y = 0; y < nh; y++) {
    for (let x = 0; x < nw; x++) {
      const acc = new Array(bpp).fill(0);
      let n = 0;
      for (let dy = 0; dy < f; dy++) {
        const sy = y * f + dy;
        if (sy >= height) break;
        for (let dx = 0; dx < f; dx++) {
          const sx = x * f + dx;
          if (sx >= width) break;
          const i = (sy * width + sx) * bpp;
          for (let k = 0; k < bpp; k++) acc[k] += pixels[i + k];
          n++;
        }
      }
      const o = (y * nw + x) * bpp;
      for (let k = 0; k < bpp; k++) out[o + k] = Math.round(acc[k] / n);
    }
  }
  return { width: nw, height: nh, bpp, colorType, pixels: out };
}

export function downscale(png, { factor = 2 } = {}) {
  const dec = decodePng(png);
  const small = downscalePixels(dec, { factor });
  return { buffer: encodePng(small.width, small.height, small.pixels, small.colorType), width: small.width, height: small.height };
}

function assertPositiveIntegerSize(width, height) {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) {
    throw new RangeError(`PNG 目标宽高必须是正整数，实际: ${width}×${height}`);
  }
  if (width * height > MAX_PIXELS) throw new RangeError(`PNG 目标尺寸过大: ${width}×${height}（上限 ${MAX_PIXELS} 像素）`);
}

// 任一支持的输入格式统一展开为 RGBA，保证裁剪/缩放不会把通道偏移当成像素值。
function decodeRgba(png) {
  const { width, height, bpp, pixels } = decodePng(png);
  const rgba = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const src = i * bpp;
    const dst = i * 4;
    if (bpp === 1) {
      rgba[dst] = pixels[src];
      rgba[dst + 1] = pixels[src];
      rgba[dst + 2] = pixels[src];
    } else {
      rgba[dst] = pixels[src];
      rgba[dst + 1] = pixels[src + 1];
      rgba[dst + 2] = pixels[src + 2];
    }
    rgba[dst + 3] = bpp === 4 ? pixels[src + 3] : 255;
  }
  return { width, height, pixels: rgba };
}

export function cropPng(png, { left, top, width, height } = {}) {
  assertPositiveIntegerSize(width, height);
  if (!Number.isFinite(left) || !Number.isFinite(top)) throw new RangeError('PNG 裁剪 left/top 必须是有限数');
  const source = decodeRgba(png);
  const startX = Math.trunc(left);
  const startY = Math.trunc(top);
  const out = Buffer.alloc(width * height * 4);
  const copyLeft = Math.max(0, startX);
  const copyTop = Math.max(0, startY);
  const copyRight = Math.min(source.width, startX + width);
  const copyBottom = Math.min(source.height, startY + height);
  for (let y = copyTop; y < copyBottom; y++) {
    const targetStart = ((y - startY) * width + copyLeft - startX) * 4;
    const sourceStart = (y * source.width + copyLeft) * 4;
    source.pixels.copy(out, targetStart, sourceStart, sourceStart + (copyRight - copyLeft) * 4);
  }
  return encodePng(width, height, out, 6);
}

export function resizePng(png, { width, height } = {}) {
  assertPositiveIntegerSize(width, height);
  const source = decodeRgba(png);
  const out = Buffer.alloc(width * height * 4);
  const scaleX = source.width / width;
  const scaleY = source.height / height;
  const pixelAt = (x, y, channel) => source.pixels[(y * source.width + x) * 4 + channel];
  for (let y = 0; y < height; y++) {
    const sourceY = (y + 0.5) * scaleY - 0.5;
    const y0 = Math.max(0, Math.min(source.height - 1, Math.floor(sourceY)));
    const y1 = Math.max(0, Math.min(source.height - 1, y0 + 1));
    const fy = Math.max(0, Math.min(1, sourceY - y0));
    for (let x = 0; x < width; x++) {
      const sourceX = (x + 0.5) * scaleX - 0.5;
      const x0 = Math.max(0, Math.min(source.width - 1, Math.floor(sourceX)));
      const x1 = Math.max(0, Math.min(source.width - 1, x0 + 1));
      const fx = Math.max(0, Math.min(1, sourceX - x0));
      const target = (y * width + x) * 4;
      for (let channel = 0; channel < 4; channel++) {
        const topValue = pixelAt(x0, y0, channel) * (1 - fx) + pixelAt(x1, y0, channel) * fx;
        const bottomValue = pixelAt(x0, y1, channel) * (1 - fx) + pixelAt(x1, y1, channel) * fx;
        out[target + channel] = Math.round(topValue * (1 - fy) + bottomValue * fy);
      }
    }
  }
  return encodePng(width, height, out, 6);
}

// 便捷：按目标最大宽度降采样（选 2 的幂因子，返回原图或缩小图）。
// 附带返回解码像素（pixels/bpp/colorType），供 compressForContext 直通 JPEG 编码，
// 避免"decode→encode→再 decode"的重复解码（每张截图 3 次 decode ≈300ms）。
export function shrinkPng(png, { maxWidth = 540 } = {}) {
  const dec = decodePng(png);
  if (dec.width <= maxWidth) {
    return { buffer: png, width: dec.width, height: dec.height, scaled: false, ...dec };
  }
  let factor = 1;
  while (Math.floor(dec.width / factor) > maxWidth) factor *= 2;
  const small = downscalePixels(dec, { factor });
  return {
    buffer: encodePng(small.width, small.height, small.pixels, small.colorType),
    width: small.width, height: small.height, scaled: true, factor, ...small,
  };
}

// —— 截图的统一"进上下文"压缩入口（§17）——
// 目标：base64 后体积最小，且模型仍能看清。
// 540×1200：PNG 194KB → JPEG(q70) ~75KB（省 61%）；模型对 JPEG 无感（能准确读图内文字）。
// 策略：单次 decode → 降采样 → 直通 JPEG 编码（不再二次/三次解码）。
// 省掉无谓 PNG 重编码：JPEG 几乎总是更小，无需每张先编一次 540px PNG
// 再比较丢弃（~24ms/张）。改为先编 JPEG；仅当 JPEG 明显偏大（> 原 PNG 的 60%）才回头编
// 降采样 PNG 做精确比较（小图/纯色图上 PNG 可能更优的路径仍保留）。
// preferPng=true：强制 PNG 输出（R3 脱敏链路用——redactScreenshot 只解 PNG，
// 判定输入图要按 password 节点遮罩后落盘，JPEG 无法像素级改写；体积换安全）。
export async function compressForContext(png, { maxWidth = 540, quality = 70, preferPng = false } = {}) {
  const small = shrinkPng(png, { maxWidth });
  if (preferPng) {
    const pngBuf = small.scaled ? encodePng(small.width, small.height, small.pixels, small.colorType) : small.buffer;
    return { buffer: pngBuf, mimeType: 'image/png', width: small.width, height: small.height, format: 'png', originalBytes: png.length };
  }
  const { encodeJpeg } = await import('./jpeg.js');
  const jpg = encodeJpeg(small.width, small.height, small.pixels, { quality, bpp: small.bpp });
  const pngCandidate = small.scaled ? null : small.buffer; // 未缩放时原 PNG 即候选，零成本
  const jpgLooksBig = jpg.length > png.length * 0.6;
  let pngBuf = pngCandidate;
  if (pngBuf === null && jpgLooksBig) {
    pngBuf = encodePng(small.width, small.height, small.pixels, small.colorType);
  }
  if (pngBuf && pngBuf.length <= jpg.length) {
    return { buffer: pngBuf, mimeType: 'image/png', width: small.width, height: small.height, format: 'png', originalBytes: png.length };
  }
  return { buffer: jpg, mimeType: 'image/jpeg', width: small.width, height: small.height, format: 'jpeg', originalBytes: png.length };
}

/**
 * 一次缩放同时产出两份压缩图：PNG 版（证据落盘/遮罩用）与「按体积择优」的模型图（JPEG/PNG 较小者）。
 * 断言路径此前对同一张图调两次 compressForContext，各解码缩放一次（CPU 翻倍）；这里共用一次 shrinkPng。
 * @returns {Promise<{ png: {buffer: Buffer, mimeType: string, width: number, height: number},
 *   best: {buffer: Buffer, mimeType: string, width: number, height: number} }>}
 */
export async function compressForDual(png, { maxWidth = 540, quality = 70 } = {}) {
  const small = shrinkPng(png, { maxWidth });
  const pngBuf = small.scaled ? encodePng(small.width, small.height, small.pixels, small.colorType) : small.buffer;
  const { encodeJpeg } = await import('./jpeg.js');
  const jpg = encodeJpeg(small.width, small.height, small.pixels, { quality, bpp: small.bpp });
  let bestBuf = pngBuf; let bestMime = 'image/png';
  const pngCandidate = small.scaled ? (jpg.length > png.length * 0.6 ? pngBuf : null) : small.buffer;
  if (!(pngCandidate && pngCandidate.length <= jpg.length)) { bestBuf = jpg; bestMime = 'image/jpeg'; }
  const dims = { width: small.width, height: small.height };
  return {
    png: { buffer: pngBuf, mimeType: 'image/png', ...dims },
    best: { buffer: bestBuf, mimeType: bestMime, ...dims },
  };
}
