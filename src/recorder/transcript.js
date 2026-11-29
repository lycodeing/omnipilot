// 模型交互 transcript 落盘：每次 LLM 请求/响应追加一行 JSON 到 <runDir>/transcript.jsonl。
// 覆盖两条路径：
//   1. createChatClient（VLM定位/doctor/cmdAsk）—— HTTP 级完整记录
//   2. session.subscribe（agent 主循环）—— message_end 事件提取 assistant 消息
// run 结束后文件保留，供排查 prompt/response/token 用量/耗时；写入失败由调用方吞掉，不阻断主流程。
// 安全：检测到 secretCalls 时 finalizeRun 会删除本文件（与会话文件同口径，§19.7）。

import { appendFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

/**
 * 创建 transcript 写入器。
 * @param {string} runDir - run 目录路径（不存在时自动创建）
 * @returns {(entry: object) => void} transcriptWriter(entry)：每条记录序列化为一行 JSON 追加
 */
export function createTranscriptWriter(runDir) {
  const filePath = join(runDir, 'transcript.jsonl');
  mkdirSync(runDir, { recursive: true });
  appendFileSync(filePath, JSON.stringify({
    type: 'meta',
    note: '覆盖 createChatClient（VLM/doctor）+ agent 主循环（session.subscribe message_end）两条路径的全部模型交互。',
  }) + '\n');
  const writer = (entry) => {
    try { appendFileSync(filePath, JSON.stringify(entry) + '\n'); } catch { /* 写入失败不阻断 */ }
  };
  writer.filePath = filePath; // 供 finalizeRun 删除用
  return writer;
}

/**
 * 删除 transcript 文件（凭据安全：检测到 secret_get/sms_read 调用时与会话文件同删）。
 * @param {string} runDir - run 目录路径
 */
export function removeTranscript(runDir) {
  try { rmSync(join(runDir, 'transcript.jsonl'), { force: true }); } catch { /* 删除失败不阻断 */ }
}

/**
 * 订阅 agent session 事件，将每轮 assistant 回复写入 transcript。
 * 捕获 message_end 事件中的 AssistantMessage（含 usage/model/durationMs/content）。
 * @param {object} session - AgentSession 实例（需有 subscribe 方法）
 * @param {(entry: object) => void} writer - transcriptWriter
 * @param {object} [ctx] - 运行上下文（取 currentStepIndex 关联步骤）
 * @returns {() => void} unsubscribe 函数
 */
export function subscribeAgentTranscript(session, writer, ctx = {}) {
  if (!session || typeof session.subscribe !== 'function' || !writer) return () => {};
  let turnStartTs = 0;
  let turnStepIndex = null; // turn_start 时快照 stepIndex，避免 message_end 时已切到下一步
  const unsubscribe = session.subscribe((event) => {
    try {
      if (event.type === 'turn_start') {
        turnStartTs = Date.now();
        turnStepIndex = ctx.currentStepIndex ?? null;
      }
      if (event.type === 'message_end' && event.message && event.message.role === 'assistant') {
        const msg = event.message;
        const textParts = (msg.content || [])
          .filter((c) => c.type === 'text')
          .map((c) => c.text)
          .join('\n');
        const toolCalls = (msg.content || [])
          .filter((c) => c.type === 'toolCall')
          .map((c) => ({ name: c.name, args: c.arguments }));
        writer({
          type: 'agent_turn',
          timestamp: new Date().toISOString(),
          stepIndex: turnStepIndex,
          model: msg.model || null,
          responseModel: msg.responseModel || null,
          durationMs: msg.durationMs ?? (turnStartTs ? Date.now() - turnStartTs : null),
          usage: msg.usage || null,
          stopReason: msg.stopReason || null,
          text: textParts || null,
          toolCalls: toolCalls.length ? toolCalls : null,
          thinkingLevel: msg.thinkingLevel || null,
        });
      }
    } catch { /* transcript 写入失败不阻断 agent 循环 */ }
  });
  return unsubscribe;
}