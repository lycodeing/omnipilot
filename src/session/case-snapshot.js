// 用例快照指纹（零依赖纯函数）：让 run.json 能自证「我跑的是哪版用例」。
//
// 背景：用例文件被改后，历史 run.json 只有 caseName，无法回答「这条报告对应哪版用例」。
// 平台侧做趋势/flaky 分析、复现历史失败时，必须能比对「报告 vs 当前用例」。
//
// 指纹口径：
// - 只哈希解析后的 steps[]（不含 name/source/warnings）——用例改名、挪位置不该被判为内容变更，
//   而注释/空行/缩进本就影响不了 steps[]，自然稳定。
// - 用 stableJson 序列化后再 sha256 取前 10 位（长度与 plan-cache.js 的 planKey 一致），
//   避免默认 JSON.stringify 因键插入顺序不同算出不同摘要。
// - do/纯文本形态（caseFromText）没有文件原文，哈希解析后的 steps 让两种形态口径统一。

import { createHash } from 'node:crypto';
import { stableJson } from '../store/stable-json.js';

// 与 plan-cache.js planKey 的步骤摘要同长度（10 位 hex）。
const SHA_LENGTH = 10;

/**
 * 计算步骤序列的内容指纹。
 * @param {object[]} steps 解析后的步骤数组
 * @returns {string} 10 位十六进制摘要；steps 非数组时返回空串
 */
export function caseSha(steps) {
  if (!Array.isArray(steps)) return '';
  return createHash('sha256').update(stableJson(steps)).digest('hex').slice(0, SHA_LENGTH);
}

/**
 * 构造落 run.json 顶层的 caseSnapshot。
 *
 * steps 做深拷贝：快照必须与运行期被 interpolate/参数补写污染的步骤对象解耦，
 * 否则同一份用例在「装载后立即快照」与「跑完再快照」会得到不同内容。
 *
 * @param {object} caseObj parseCaseText / caseFromText 的返回值
 * @returns {{source: string|null, sha: string, stepCount: number, steps: object[]}|null}
 *   caseObj 非对象时返回 null（调用方据此不落该键，保持旧 run.json 形状）
 */
export function buildCaseSnapshot(caseObj) {
  if (!caseObj || typeof caseObj !== 'object') return null;
  const steps = Array.isArray(caseObj.steps) ? caseObj.steps : [];
  return {
    source: typeof caseObj.source === 'string' ? caseObj.source : null,
    sha: caseSha(steps),
    stepCount: steps.length,
    steps: structuredClone(steps),
  };
}
