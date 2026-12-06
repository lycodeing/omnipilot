// 会话历史截图治理的决策纯函数（§16）：占位符构造 / 单消息图片替换 / 图片计数。
//
// 背景：20 张 1080×2400 历史图 → prompt_tokens 达 67k、单轮往返 26s（1 张时仅 3.4k / 11s）。
// 策略：**只保留最近 N 张图**完整可见，更早的替换为 `[截图已省略: <标签> <尺寸>]` 文本。
//   - 模型仍知道"那里看过一张图 + 当时的标签"，只是不再重传像素
//   - 报告里的截图文件**不受影响**（原图仍落盘取证）
//
// 本模块只做纯计算，不读写会话状态。治理的执行路径在 context-governor.js：
// 经 appendContextEdit 对实际请求生效（SDK 请求前重建投影，原地改写 state.messages
// 会被覆盖），持久化历史保留原文。

export const PLACEHOLDER_PREFIX = '[截图已省略';

// 占位符构造（唯一来源）：replaceImagesWithPlaceholder / context-governor 共用
export function placeholderFor(block) {
  const kb = block?.data ? Math.round(String(block.data).length * 3 / 4 / 1024) : 0;
  return { type: 'text', text: `${PLACEHOLDER_PREFIX}: ${block?.mimeType || 'image'}${kb ? ' ~' + kb + 'KB' : ''}（历史步骤，已省略以省 token）]` };
}

// 把一条消息里的 image block 换成文字占位符；返回是否发生替换（不改入参，替换结果在 content 里）
export function replaceImagesWithPlaceholder(msg) {
  if (!msg || !Array.isArray(msg.content)) return { changed: false, count: 0 };
  let count = 0;
  const next = msg.content.map((block) => {
    if (block && block.type === 'image') {
      count++;
      return placeholderFor(block);
    }
    return block;
  });
  if (count === 0) return { changed: false, count: 0 };
  return { changed: true, count, content: next };
}

// 统计消息数组里的图片总数
export function countImages(messages) {
  let n = 0;
  for (const m of messages || []) {
    if (Array.isArray(m?.content)) n += m.content.filter((b) => b?.type === 'image').length;
  }
  return n;
}

// 旧工具结果截断的占位符前缀（context-governor.pruneToolResults 消费）：
// uitree/screen_diff/read 等工具结果单条可达 20-40KB，长 run 累积数 MB 进上下文，
// 部分网关/模型在长上下文下返回空消息。治理策略：保留最近 keepRecent 条完整，
// 更早的截断为前 N 字符摘要——模型仍知道"该步调用过、返回过大意"，只是不再重传全文。
export const TOOLRESULT_PLACEHOLDER = '[工具结果已截断';