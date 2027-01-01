// 循环原语共享件（场景循环工具层设计 §7：从 run-loop.js 抽出，供 L1 会话编排与
// L2 场景工具（auto_flow/web_form_flow）复用，避免 L2 依赖会话编排产生循环依赖）。
//
// 边界：本模块只放"无编排状态"的原语——压缩截图、until 终态确定性检测、催促话术构造。
// 外部依赖（device/session/gov）一律由调用方注入；不 import run-loop.js / tools/index.js。
// 话术文本与 run-loop 原实现逐字节一致（test/session-run-loop.test.js 有子串断言锁住）。

import { MARATHON_MARKER_WAIT_MS } from '../device/locate-policy.js';

// 随 prompt 附屏的通用压缩参数（降级/续作/催答共用；降级输入体积小优先，75 已足够可读）。
// 断言专用更高分辨率：aiAssert 要判断「证件图/图表/小字」这类细节，540 宽在 1440 视口下
// 砍掉 62%，证件图只剩 ~70px 不可辨认，模型会误判「未见」。断言只跑一次、不进多轮上下文，
// 给 1400 宽（约原图 97%）换判得准；质量 82 让表格/小字细线（角色列、toast 提示）清晰可辨。
// 输出格式（PNG/JPEG）由压缩器按体积决定。
export const PROMPT_IMAGE_MAX_WIDTH = 540;
export const PROMPT_IMAGE_QUALITY = 75;
export const ASSERT_IMAGE_MAX_WIDTH = 1400;
// 断言输入压缩质量（82，比通用 75 略高）：角色列/toast 等 10px 级细字在质量 70 下会糊成块，
// 让模型误读「运营」为「管理员」。900→1400 分辨率 + 82 质量 实测 S5 断言误判修复。
export const ASSERT_IMAGE_QUALITY = 82;

/**
 * 截取当前屏幕并压缩为可随 prompt 附带的小图（省一轮模型调 screen 的往返）。
 * 任何失败（取图/压缩/模块加载）都返回 null，由调用方决定退回无图路径。
 * @param {object} device 设备句柄
 * @param {{ maxWidth: number, quality: number, preferPng?: boolean }} options 压缩参数
 *   （preferPng：判定输入图要落盘脱敏，强制 PNG——redactScreenshot 只解 PNG）
 * @returns {Promise<{ buffer: Buffer, data: string, mimeType: string, width: number, height: number } | null>}
 */
export async function captureCompressedScreen(device, { maxWidth, quality, preferPng = false }) {
  try {
    const { compressForContext } = await import('../image/png.js');
    const screenshot = await device.screencap();
    const compressed = await compressForContext(screenshot.buffer, { maxWidth, quality, preferPng });
    // 压缩图尺寸随结果回传——绝对像素族模型回的是压缩图坐标，消费方须按
    // 设备/压缩图 缩放比还原（与 locate-factory imageSize 同口径）。
    return { buffer: compressed.buffer, data: compressed.buffer.toString('base64'), mimeType: compressed.mimeType, width: compressed.width, height: compressed.height };
  } catch {
    return null;
  }
}

/**
 * until 终态确定性检测：终止标记元素已可见 → 任务完成。
 * device.waitForElement 的薄包装——检测失败（超时/异常）一律按"未出现"处理，
 * 由调用方决定继续催促还是收束（与 run-loop 马拉松循环原行为一致）。
 * @param {object} device 设备门面（只需 waitForElement）
 * @param {string} marker 终止标记 selector/文本
 * @param {{ timeoutMs?: number }} [options] 单次检测预算（缺省 MARATHON_MARKER_WAIT_MS）
 * @returns {Promise<boolean>} true=终态已可见
 */
export async function waitUntilMarker(device, marker, { timeoutMs = MARATHON_MARKER_WAIT_MS } = {}) {
  if (!marker) return false;
  try {
    const markerResult = await device.waitForElement(marker, { timeoutMs });
    return markerResult?.appeared === true;
  } catch {
    return false; /* 检测失败按未出现，继续催 */
  }
}

/**
 * 催促话术构造（续作循环每轮重发）：按形态分流——batch=true 用并行话术；
 * false（显式缺省）= 逐个处理（避免把"依次逐个"类任务催成整屏并行点击）。
 * 两形态共用护栏：① toggle 式下拉/弹层选项收起时不进 a11y 树，必须先展开再选，
 *   并行点击触发与选项会点空（实测分页问卷 Q2 漏填绕路 ~55s）；② 翻页/提交前确认本页
 *   必填已答完，被校验拦回（报错/停留原页）先补全再翻，勿重复空点翻页。
 * 文本与 run-loop 原实现逐字节一致，不得改写（既有测试子串断言 + 实跑基线依赖此话术）。
 * @param {boolean} loopBatch 是否批量并行形态
 * @param {string} promptText 原任务文本（重发给模型）
 * @returns {string} 完整催促 prompt
 */
export function buildNudgeText(loopBatch, promptText) {
  return loopBatch
    ? `任务尚未完成（终止条件未满足）。继续执行：${promptText}\n（高效做法：一次 uitree 看清当前屏全部待处理项，然后**一轮并行 tap** 处理完本屏所有项，再滚动看下一屏；但下拉/弹层等状态控件须先点开触发、待选项展开后再选，切勿把触发与选项并行点击；翻页/提交前确认本页必填项均已作答，若出现必填报错或仍停留原页，先补全漏答题再翻页，不要重复空点翻页；若终止条件已满足回复”完成”，无法继续回复”BLOCKED: 原因”）`
    : `任务尚未完成（终止条件未满足）。继续执行：${promptText}\n（逐个处理：每轮只处理**一个**待办项——先 uitree 看清当前屏，定位并操作下一项，完成即结束本轮回复；下拉/弹层先点开触发、待选项展开后再选下一项；翻页/提交前确认本页必填项均已作答，若出现必填报错或仍停留原页，先补全漏答题再翻页，不要重复空点翻页；需要看更多内容就滚动后下一轮再处理；若终止条件已满足回复”完成”，无法继续回复”BLOCKED: 原因”）`;
}