// 上下文治理执行后端：四道治理经 appendContextEdit 对 Pi 1.6.0 的
// **实际请求上下文**生效——SDK 每次请求前用 buildSessionProjection() 重建消息数组
// （agent-session._installAgentRequestProjection），原地改写 state.messages 会被覆盖。
// 本模块把治理决策落到会话树的 context_edit / custom_message entry 上：投影可见、
// 持久化历史保留原文（append-only，不污染取证）。
//
// 三语义：
//   - 删除：appendContextEdit(id, null) → 该 entry 不再贡献模型可见消息
//   - 替换：appendContextEdit(id, {content}) → 只换 content，role/metadata 不动
//     （toolResult 的 role 不可改 → 折叠须"null 删除 + custom user 摘要注入"两步）
//   - 注入：appendCustomMessageEntry(type, [{type:'text',text}], false) → LLM 侧转 user
// system 消息不可 edit（SDK 抛错）→ 治理跳过；重复 edit 同一 target 最新生效（幂等）。

import { countImages, placeholderFor, TOOLRESULT_PLACEHOLDER } from './image-prune.js';
import { STEP_DIGEST_PREFIX } from './context-window.js';

// 折叠结果摘要的前缀：工具返回的文本摘要注入成 user 消息。
// 旧版还会把 assistant 的 toolCall 转写成「[调用工具 tap {…}]」文本放进上下文——模型会照着
// 这个样式把调用写进回复正文（只说不做；本步零工具执行，实测多次、每次白付一轮纠偏往返）。
// 现在折叠时直接删掉 toolCall 消息（有正文只留正文），上下文里不再有任何「工具名 + 参数」的调用样式文本。
export const FOLDED_RESULT_PREFIX = '工具结果摘要：';

export function createContextGovernor({ sessionManager }) {
  function projection() { return sessionManager.buildSessionProjection(); }

  // 一次投影 → entryId 数组（与 proj.messages 一一对应，不可 edit 的 entry 为 null）。
  // SDK 有 edit 的 entry 每次投影返回新对象，故不能按引用相等匹配 id；proj.messages 是
  // entries[].messages 的 flatMap（顺序一致、分段长度已知），按位置对齐回源 entry.id。
  // id 一旦取得即稳定（appendContextEdit 只认 id），后续批量 edit 不受投影重建换对象影响；
  // 一次构建 O(n)，无需逐条重扫投影。
  function resolveIds(proj) {
    const ids = [];
    for (const entry of proj.entries) {
      if (entry.messages.length === 0) continue;
      const t = entry.sourceEntry.type;
      // 可 edit 面与 SDK appendContextEdit 校验一致：user/assistant/toolResult 消息 + custom_message；
      // system 消息与 compaction/branch_summary 投影不可 edit → null（调用方跳过）。
      const editable = t === 'custom_message'
        || (t === 'message' && ['user', 'assistant', 'toolResult'].includes(entry.sourceEntry.message?.role));
      for (let k = 0; k < entry.messages.length; k++) ids.push(editable ? entry.sourceEntry.id : null);
    }
    return ids;
  }

  function editContentById(id, content) {
    if (!id) return false;
    try { sessionManager.appendContextEdit(id, { content }); return true; }
    catch { return false; }
  }

  function omitById(id) {
    if (!id) return false;
    try { sessionManager.appendContextEdit(id, null); return true; }
    catch { return false; }
  }

  function injectUserText(customType, text) {
    sessionManager.appendCustomMessageEntry(customType, [{ type: 'text', text }], false);
  }

  // 清理投影里仍可见的同类 custom 注入（仅 digest 用）。digest 是"替换"语义：
  // 每步重放时旧注入必须先删，否则窗口折叠每次执行都追加一条新 digest（累积后 tail 计数
  // 错位会把保留段原文也删光）。已 null 删除的 entry 投影 messages 为空，天然跳过 → 重复执行幂等。
  // 注意：折叠摘要（ask-folded-tool-result）**不走这里**——它是增量语义，
  // 清旧会把早期步/轮的摘要永久丢掉，见 foldToolRound。
  function omitCustomType(customType) {
    for (const entry of projection().entries) {
      if (entry.sourceEntry.type === 'custom_message' && entry.sourceEntry.customType === customType && entry.messages.length > 0) {
        try { sessionManager.appendContextEdit(entry.sourceEntry.id, null); } catch { /* 不可 edit 则跳过 */ }
      }
    }
  }

  // threshold：图片总数超过它才剪，一次剪到只剩最近 keepRecent 张。缺省等于 keepRecent（每多
  // 一张就剪一张）。调用方可放宽（如 keepRecent 的 2 倍）攒批：每次剪枝改写的是历史深处的
  // 消息，其后所有内容的提示词缓存都会失效——攒批把「每步一次缓存未命中」摊成「几步一次」。
  function pruneImages({ keepRecent = 3, threshold = keepRecent } = {}) {
    const proj = projection();
    const msgs = proj.messages;
    const ids = resolveIds(proj);
    const total = countImages(msgs);
    if (total <= threshold) return { total, kept: total, replaced: 0, changed: false };
    const keep = new Set();
    let seen = 0;
    for (let mi = msgs.length - 1; mi >= 0 && seen < keepRecent; mi--) {
      const c = msgs[mi]?.content;
      if (!Array.isArray(c)) continue;
      for (let bi = c.length - 1; bi >= 0 && seen < keepRecent; bi--) {
        if (c[bi]?.type === 'image') { keep.add(`${mi}:${bi}`); seen++; }
      }
    }
    let replaced = 0;
    for (let mi = 0; mi < msgs.length; mi++) {
      const c = msgs[mi]?.content;
      if (!Array.isArray(c)) continue;
      let n = 0;
      const next = c.map((b, bi) => {
        if (b?.type === 'image' && !keep.has(`${mi}:${bi}`)) { n++; return placeholderFor(b); }
        return b;
      });
      // M1：以 editContent 实际成功为准（与 pruneToolResults 同款），失败不虚报 replaced
      if (n > 0 && editContentById(ids[mi], next)) replaced += n;
    }
    return { total, kept: total - replaced, replaced, changed: replaced > 0 };
  }

  function pruneToolResults({ keepRecent = 6, keepChars = 300 } = {}) {
    const proj = projection();
    const msgs = proj.messages;
    const ids = resolveIds(proj);
    let replaced = 0;
    let seen = 0;
    for (let mi = msgs.length - 1; mi >= 0; mi--) {
      const m = msgs[mi];
      if (m?.role !== 'toolResult') continue;
      seen++;
      if (seen <= keepRecent) continue;
      const c = m.content;
      if (typeof c === 'string') {
        if (c.length > keepChars && !c.startsWith(TOOLRESULT_PLACEHOLDER)) {
          if (editContentById(ids[mi], `${TOOLRESULT_PLACEHOLDER}: 原 ${c.length} 字符] ${c.slice(0, keepChars)}…`)) replaced++;
        }
      } else if (Array.isArray(c)) {
        let changed = false;
        const next = c.map((b) => {
          if (b?.type === 'text' && typeof b.text === 'string' && b.text.length > keepChars && !b.text.startsWith(TOOLRESULT_PLACEHOLDER)) {
            changed = true;
            return { ...b, text: `${TOOLRESULT_PLACEHOLDER}: 原 ${b.text.length} 字符] ${b.text.slice(0, keepChars)}…` };
          }
          return b;
        });
        if (changed && editContentById(ids[mi], next)) replaced++;
      }
    }
    return { replaced, changed: replaced > 0 };
  }

  // 工具轮折叠：assistant toolCall 消息整条删除（有正文只留正文 → 请求侧无 tool_calls，也不留可照抄的
  // 调用样式文本）；toolResult → null 删除 + user 摘要注入（role 不可改，只能删后补）。
  // ids 与 msgs 来自同一次投影（resolveIds 位置对齐），批量 appendContextEdit 只认 id，
  // 不受"每次 edit 后投影重建换对象"影响（评审 C1）。
  function foldToolRound(msgs, ids, fromIdx, toIdx) {
    let folded = 0;
    const summaries = [];
    for (let i = fromIdx; i < toIdx; i++) {
      const m = msgs[i];
      if (m?.role === 'assistant' && Array.isArray(m.content) && m.content.some((b) => b?.type === 'toolCall')) {
        // 不再把 toolCall 转写成任何调用样式的文本：整条消息删掉，有正文则只留正文。
        const texts = m.content.filter((b) => b?.type === 'text').map((b) => b.text ?? '').join('').trim();
        const removed = texts ? editContentById(ids[i], [{ type: 'text', text: texts }]) : omitById(ids[i]);
        if (removed) folded++;
      } else if (m?.role === 'toolResult') {
        const c = m.content;
        const txt = Array.isArray(c) ? c.filter((b) => b?.type === 'text').map((b) => b.text ?? '').join(' ') : String(c ?? '');
        // 摘要先收集、omit 成功才计入（失败不注入孤儿摘要）
        if (omitById(ids[i])) {
          summaries.push(`${FOLDED_RESULT_PREFIX}${txt.slice(0, 300)}${txt.length > 300 ? '…' : ''}`);
          folded++;
        }
      }
    }
    // 摘要按原顺序注入（每条 toolResult 一条 custom user 消息，保持时序）。
    // **增量语义（评审 I1）**：不清旧摘要——已折叠 tr 被 null 删除后不再出现在投影，
    // 重复折叠时本范围 summaries 为空、folded=0，不注入 → 天然幂等不累积；
    // 而清旧会把早期步/马拉松早期轮的摘要永久删掉（第 3 轮起模型失去第 1 轮记忆）。
    // 旧原地版摘要本就原位保留（image-prune.js m.role='user'），此处对齐该语义。
    for (const s of summaries) injectUserText('ask-folded-tool-result', s);
    return folded;
  }

  function pruneToolHistory({ keepRecent = 1 } = {}) {
    const proj = projection();
    const msgs = proj.messages;
    const ids = resolveIds(proj);
    const assistantToolIdx = [];
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i];
      if (m?.role === 'assistant' && Array.isArray(m.content) && m.content.some((b) => b?.type === 'toolCall')) assistantToolIdx.push(i);
    }
    const keepFrom = keepRecent === 0 ? msgs.length
      : (assistantToolIdx.length > keepRecent ? assistantToolIdx[assistantToolIdx.length - keepRecent] : 0);
    const folded = foldToolRound(msgs, ids, 0, keepFrom);
    return { folded, changed: folded > 0 };
  }

  function foldToolHistory() { return pruneToolHistory({ keepRecent: 0 }); }

  // 当前投影里计入步骤窗口的非 custom 消息 entry id（与下方 msgs/ids 同口径）：
  // run-loop 每步尾记录「归本步的 id 集」，窗口折叠据此按投影里实际幸存的条数取边界。
  function stepMessageIds() {
    const proj = projection();
    const allIds = resolveIds(proj);
    const out = [];
    for (let i = 0; i < proj.messages.length; i++) {
      if (proj.messages[i]?.role === 'custom') continue;
      out.push(allIds[i]);
    }
    return out;
  }

  // 何时折叠由调用方决定（run-loop 攒批：保留原文步数 > 两倍窗口才折）。
  // stepIdSets（可选，与 stepCounts 等长）：各步归属的投影消息 id 集。给了就以「投影里实际幸存的条数」
  // 求和 tail——折叠会删掉 toolCall/toolResult，原始 stepCounts delta 仍把它们算进去，tail 偏大 →
  // keepFrom 偏小、欠折叠甚至直接不折（评审 Critical：真实工具步下窗口治理失效）。
  function pruneStepHistory(stepCounts, { keepSteps = 3, digest = '', stepIdSets = null } = {}) {
    const proj = projection();
    // stepCounts 按步内真实消息 delta 记账（state.messages），不含治理注入的 custom
    // 消息（digest 占位、折叠摘要 ask-folded-tool-result）。分段计算前先把**全部
    // custom 注入**从视图里剔除，否则它们各占一格使 keepFrom = 总数 - tail 偏大，
    // 多删保留段头部原文（评审 S5；旧版只剔 digest，折叠摘要累积后同样错位）。
    // ids 同步过滤，保持与 msgs 位置对齐（resolveIds 契约）。
    const isCustomInjection = (m) => m?.role === 'custom';
    const allIds = resolveIds(proj);
    const msgs = [];
    const ids = [];
    for (let i = 0; i < proj.messages.length; i++) {
      if (isCustomInjection(proj.messages[i])) continue;
      msgs.push(proj.messages[i]);
      ids.push(allIds[i]);
    }
    if (!Array.isArray(stepCounts)) return { removed: 0, changed: false };
    const k = stepCounts.length;
    if (k <= keepSteps) return { removed: 0, changed: false };
    let tail = 0;
    if (Array.isArray(stepIdSets) && stepIdSets.length === k) {
      const present = new Set(ids.filter(Boolean));
      for (let i = k - keepSteps; i < k; i++) {
        for (const id of stepIdSets[i] || []) if (present.has(id)) tail++;
      }
    } else {
      for (let i = k - keepSteps; i < k; i++) {
        const c = Number(stepCounts[i]);
        if (!Number.isFinite(c) || c < 0) return { removed: 0, changed: false };
        tail += c;
      }
    }
    const keepFrom = msgs.length - tail;
    const start = msgs[0]?.role === 'system' ? 1 : 0;
    if (keepFrom >= msgs.length || keepFrom <= start) return { removed: 0, changed: false };
    let removed = 0;
    for (let i = start; i < keepFrom; i++) {
      if (omitById(ids[i])) removed++;
    }
    // 替换语义：先删旧 digest 再注入新 digest（整体描述每步更新，只保留最新一条）
    const hadDigest = proj.messages.some((m) => m?.role === 'custom' && m?.customType === 'ask-step-digest');
    omitCustomType('ask-step-digest');
    // 幂等守卫：无原文可删且无旧 digest 可换（同一参数重复执行）→ 不注入，消息数稳定
    if (removed === 0 && !hadDigest) return { removed: 0, changed: false };
    const text = String(digest || '').trim() || `${STEP_DIGEST_PREFIX}更早步骤的原文已按上下文窗口策略省略。`;
    injectUserText('ask-step-digest', text);
    return { removed, keptSteps: keepSteps, changed: removed > 0 || hadDigest };
  }

  return { pruneImages, pruneToolResults, pruneToolHistory, pruneStepHistory, foldToolHistory, stepMessageIds };
}
