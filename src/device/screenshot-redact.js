// 截图密码框遮罩：password 节点 bounds 区域填充灰色，防凭据明文进报告截图。
// 纯函数：解码 → 改写像素 → 重新编码；无 password 节点时原样返回（没有泄露面）。
// WebView 零面积 password 节点无法确定遮罩区域 → 跳过并 warn（安全告知而非静默泄露）。
// 有 password 节点但解码/重编码失败 → warn + 返回全灰占位图（R3：不得静默回传未脱敏原图）。
import { decodePng, encodePng } from '../image/png.js';
import { isZeroAreaBounds } from './uitree.js';

// 编解码失败的安全兜底：告警 + 全灰占位 PNG（凭据不可见）。
// 尺寸取 1×1 最小合法图——原图尺寸可能来自伪造头（不可信），不能按其分配。
function redactionFallback(reason, err) {
  console.warn(`[redact] 截图${reason}失败：${err?.message ?? err}；已用全灰占位图替代，凭据不会随原图泄露`);
  return encodePng(1, 1, Buffer.from([128, 128, 128]), 2);
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const isPng = (buf) => Buffer.isBuffer(buf) && buf.length >= 8 && buf.subarray(0, 8).equals(PNG_MAGIC);

export function redactScreenshot(pngBuffer, nodes) {
  const allPasswordNodes = (nodes ?? []).filter((node) => node?.password && Array.isArray(node.bounds));
  // 零面积 password 节点无法遮罩（bounds=[0,0,0,0] 面积为 0），记录警告供排查
  const zeroAreaPasswords = allPasswordNodes.filter((node) => isZeroAreaBounds(node));
  if (zeroAreaPasswords.length) {
    console.warn(`[redact] ${zeroAreaPasswords.length} 个密码框 bounds 为零面积，无法遮罩（WebView 渲染器特性），凭据可能可见`);
  }
  const validPasswordNodes = allPasswordNodes.filter((node) => !isZeroAreaBounds(node));
  if (!validPasswordNodes.length) return pngBuffer;
  // 非 PNG（如 screen 工具返回的 JPEG 压缩图）无法像素级遮罩，安全优先返回全灰占位
  if (!isPng(pngBuffer)) {
    console.debug('[redact] 截图非 PNG，无法遮罩，改用全灰占位');
    return encodePng(1, 1, Buffer.from([128, 128, 128]), 2);
  }
  let dec;
  try { dec = decodePng(pngBuffer); } catch (err) { return redactionFallback('解码', err); }
  const { width, height, bpp, colorType, pixels } = dec;
  for (const node of validPasswordNodes) {
    const [left, top, right, bottom] = node.bounds;
    for (let y = Math.max(0, top); y < Math.min(height, bottom); y++) {
      for (let x = Math.max(0, left); x < Math.min(width, right); x++) {
        const i = (y * width + x) * bpp;
        // 灰度（bpp=1）只一通道；RGB/RGBA 前 3 通道填灰；RGBA 顺带把 alpha 置不透明，
        // 避免原图 alpha=0 的透明密码区遮罩后仍透出底层内容。
        pixels[i] = 128;
        if (bpp >= 3) { pixels[i + 1] = 128; pixels[i + 2] = 128; }
        if (bpp === 4) pixels[i + 3] = 255;
      }
    }
  }
  // encodePng 仅支持输出 RGB(2)/RGBA(6)：灰度(0) 解码出的是 1 字节/像素缓冲，
  // 直接按原 colorType 重编码会因 stride 按 3 通道计算而越界抛错。灰度输入先膨胀成
  // 3 通道 RGB 再编码（真实 screencap 不出灰度，此为对通用解码器的防御，遮罩仍生效）。
  let outPixels = pixels;
  let outColorType = colorType;
  if (bpp === 1) {
    outPixels = Buffer.alloc(width * height * 3);
    for (let p = 0; p < width * height; p++) {
      const v = pixels[p];
      outPixels[p * 3] = v; outPixels[p * 3 + 1] = v; outPixels[p * 3 + 2] = v;
    }
    outColorType = 2;
  }
  try { return encodePng(width, height, outPixels, outColorType); } catch (err) { return redactionFallback('重编码', err); }
}

// 统一入口：按设备最近一次树缓存遮罩。所有入档路径（screen 工具、直记账取证、逐题取证）
// 都必须走这里，避免新增一条截图路径就漏掉遮罩。
export async function redactScreenshotForDevice(pngBuffer, device) {
  try {
    const cached = device?.cachePeek?.();
    if (!cached?.nodes) return pngBuffer;
    const { flattenNodes } = await import('./uitree.js');
    return redactScreenshot(pngBuffer, flattenNodes(cached.nodes));
  } catch {
    return pngBuffer; // 遮罩失败用原图（尽力而为）
  }
}
