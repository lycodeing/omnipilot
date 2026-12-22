// run 循环编排的纯函数/闭包工厂（从 bin/ask.js 下沉）。
// 本模块只放无编排状态的小工具：读会话末条文本、取证截图闭包、网关折叠闭包。
// 闭包所需的外部依赖（device/recorder/gov）由调用方注入，便于 fake session/device 单测。

// 取会话里最近一条**含文本**的 assistant 消息（thought 归因 + ask 回答回显共用）
// 兼容两种读取路径：SDK 新版的 session.agent.state.messages 与旧版 session.messages。
// 注意：assistant 消息可能是纯 toolCall（无 text）——必须继续往前扫，
// 否则模型用工具回应断言时会把"无文本"误判成"模型无输出"。
export function lastAssistantText(session) {
  try {
    const msgs = session?.agent?.state?.messages ?? session?.messages ?? [];
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      // 只在本轮（最后一次 user 消息之后）内找文本，避免取到上一步的陈旧 thought
      if (m?.role === 'user') break;
      if (m?.role !== 'assistant') continue;
      const parts = Array.isArray(m.content)
        ? m.content.filter((c) => c?.type === 'text').map((c) => c.text ?? '')
        : (typeof m.content === 'string' ? [m.content] : []);
      const text = parts.join('\n').trim();
      if (text) return text;
    }
  } catch { /* 会话不可读则无 thought */ }
  return null;
}

/**
 * 本步**最终** assistant 响应的文本：只认当前轮最后一条 assistant 消息且必须含文本。
 * 与 lastAssistantText 的区别：后者为 thought 归因会继续向前扫到更早的文本，
 * 纯工具调用收尾时会把**中间推理**当成最终回答（报告「AI 回答」错位）。
 * 本函数在最后一条 assistant 是纯 toolCall 时返回 null——没有收尾文本就是没有 AI 回答。
 * @param {object} session
 * @returns {string|null}
 */
export function finalAssistantText(session) {
  try {
    const msgs = session?.agent?.state?.messages ?? session?.messages ?? [];
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (m?.role === 'user') break;
      if (m?.role !== 'assistant') continue;
      const parts = Array.isArray(m.content)
        ? m.content.filter((c) => c?.type === 'text').map((c) => c.text ?? '')
        : (typeof m.content === 'string' ? [m.content] : []);
      const text = parts.join('\n').trim();
      return text || null;
    }
  } catch { /* 会话不可读则无最终回答 */ }
  return null;
}

// 非 tool 路径（aiWaitFor 等直记账的步）的报告取证截图：fire-and-forget，
// 与工具层同款模式（serial 队列保证时序、失败不阻断、finish 前统一排空）。
// R3：入档前与工具步 withRecording → redactShot 同口径遮罩——用最近一次 dumpTree
// 的缓存树（device.cachePeek()）找 password 节点 bounds 填灰；无缓存树/遮罩失败
// 一律用原图（尽力而为，不额外 dump、不阻断取证）。
export function makeAttachStepShot(device, recorder) {
  return (stepIndex) => {
    try {
      const chain = device.screencap()
        // 直记账截图不能绕过密码遮罩：与工具层统一走设备缓存树遮罩入口。
        .then(async (shot) => {
          let buffer = shot.buffer;
          try {
            const { redactScreenshotForDevice } = await import('../device/screenshot-redact.js');
            buffer = await redactScreenshotForDevice(buffer, device);
          } catch { /* 遮罩失败用原图 */ }
          return recorder.attachScreenshot(stepIndex, buffer);
        })
        .catch(() => { /* 取证截图失败不影响 */ });
      recorder.trackPending?.(chain);
    } catch { /* 截图失败不影响 */ }
  };
}

// 步内第 2 轮起的 prompt（催答/续作/视觉确认）自带本轮原始 role:'toolResult' 历史，
// 网关对 role:tool 历史返回 400 → 每次追加 prompt 前先同步全折叠为纯文本。
// governor 落 appendContextEdit：SDK 请求前重建投影时折叠必然生效（原地改写会被投影覆盖）。
export function makeFoldForGateway(gov) {
  return () => { try { gov.foldToolHistory(); } catch { /* 折叠失败不阻断 */ } };
}

// 本轮（最后一次 user 消息之后）最后一条 assistant 消息若是模型接口报错（stopReason 为
// error/aborted），返回 { stopReason, error }；否则 null。SDK 把接口错误编码成 stopReason:'error'
// 的 assistant 消息（原因在 errorMessage）——不读它，引擎会把报错当「模型空轮」重试后继续。
export function lastAssistantFailure(session) {
  try {
    const msgs = session?.agent?.state?.messages ?? session?.messages ?? [];
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (!m) continue;
      if (m.role === 'user') break;
      if (m.role === 'toolResult') continue; // 工具结果往前找发起它的 assistant
      if (m.role !== 'assistant') continue;
      if (m.stopReason === 'error' || m.stopReason === 'aborted') {
        return { stopReason: m.stopReason, error: String(m.errorMessage || m.error || m.stopReason) };
      }
      return null; // 本轮有正常回复 → 不是接口报错
    }
  } catch { /* 会话不可读 */ }
  return null;
}

// 模型接口报错 → 显式打日志并抛错（run 终态 error / ask 立即失败）。SDK 把接口错误编码成
// stopReason:'error' 的 assistant 消息（errorMessage 带原因）；不读它，引擎会把报错当「模型空轮」
// 重试 3 次后继续下一步，最终以断言失败收场，真实原因（如 403 Token 额度不足）全程看不到。
export function assertModelOk(session) {
  const failure = lastAssistantFailure(session);
  if (!failure) return;
  console.error(`[error] 模型调用失败（${failure.stopReason}）：${failure.error}`);
  throw new Error(`模型调用失败：${failure.error}`);
}

// 订阅 session 事件，记下当前这轮 assistant 消息里的工具调用清单（id + name）到 ctx，
// 供动作后观察包装判断「同批后面还有没有会附图的调用」（并行批量动作只给最后一张附图）。
// message_end 在工具执行之前发出（SDK agent 循环时序）；同时清掉上一批的 final 命中标记
//（模型接口报错、工具批次未全部终止而继续下一轮时，旧标记不能留到下一步）。
// 假会话/无 subscribe 的会话为空操作：没有批次信息时观察包装按「最后一个」处理。
export function subscribeTurnToolCalls(session, ctx) {
  if (!session || typeof session.subscribe !== 'function' || !ctx) return () => {};
  return session.subscribe((event) => {
    try {
      if (event?.type !== 'message_end' || event.message?.role !== 'assistant') return;
      const content = Array.isArray(event.message.content) ? event.message.content : [];
      ctx._turnToolCalls = content
        .filter((c) => c?.type === 'toolCall' && c?.id)
        .map((c) => ({ id: c.id, name: c.name }));
      ctx.stepFinalHit = null;
    } catch { /* 记账失败不阻断主流程 */ }
  });
}
