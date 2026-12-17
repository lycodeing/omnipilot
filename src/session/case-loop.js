// 循环计划与等待文本语义（从 case.js 抽出）。
//
// 抽出的理由：resolveLoopPlan（显式 loop 声明 + legacy 关键词路径）、
// waitSelectorFromText（散文提取 selector）与 extractWaitTimeout（内联时长后缀）
// 属"步骤语义"单元，与用例文本解析分离。

// aiWaitFor 内联时长后缀提取（装载期纯函数）：
//   '等「热榜」出现 12s' → { text: '等「热榜」出现', timeoutMs: 12000 }
//   '页面显示确认弹窗 90秒' → { text: '页面显示确认弹窗', timeoutMs: 90000 }
//   '等「倒计时 3s」出现' → 不提取（3s 在引号内，是目标文案的一部分）
// 规则：只认尾部"数字+显式单位"（s/秒/ms/毫秒），不猜裸数字（避免 sleep 的秒/毫秒歧义坑）；
// 引号（「」/“”/直引号）内的内容一律不提取——目标文案本身含数字+单位时不被误吞。
// 返回 { text, timeoutMs }；无后缀时 timeoutMs=null、text 原样。
// 解析尾部「数字+显式单位」后缀；返回 { value, unit, index } 或 null。
// 只认 -?\d+(\.\d+)?，且整数部分必须存在（拒绝 ".5s"）。
function parseTrailingTimeout(text) {
  let unit = null;
  for (const candidate of ['毫秒', 'ms', '秒', 's']) {
    if (text.endsWith(candidate)) { unit = candidate; break; }
  }
  if (!unit) return null;
  let i = text.length - unit.length;
  while (i > 0 && (text.charAt(i - 1) === ' ' || text.charAt(i - 1) === '\t')) i -= 1;
  let j = i;
  let dotSeen = false;
  while (j > 0) {
    const ch = text.charAt(j - 1);
    if (ch >= '0' && ch <= '9') { j -= 1; continue; }
    if (ch === '.' && !dotSeen) { dotSeen = true; j -= 1; continue; }
    break;
  }
  const numberText = text.slice(j, i);
  if (!numberText || !(numberText.charAt(0) >= '0' && numberText.charAt(0) <= '9')) return null;
  if (dotSeen) {
    const segments = numberText.split('.');
    if (segments.length !== 2 || !segments[0] || !segments[1]) return null;
  }
  return { value: Number(numberText), unit, index: j };
}

export function extractWaitTimeout(text) {
  const t = String(text ?? '').trim();
  const m = parseTrailingTimeout(t);
  if (!m) return { text: t, timeoutMs: null };
  // 引号保护：后缀起点之前若存在未闭合的开引号，说明后缀落在引号内 → 不提取
  const before = t.slice(0, m.index);
  const opens = (before.match(/[「“]/g) || []).length;
  const closes = (before.match(/[」”]/g) || []).length;
  const straightQuotes = (before.match(/["']/g) || []).length;
  if (opens > closes || straightQuotes % 2 === 1) return { text: t, timeoutMs: null };
  const timeoutMs = (m.unit === 's' || m.unit === '秒') ? Math.round(m.value * 1000) : Math.round(m.value);
  return { text: before.trim(), timeoutMs };
}

// 从"等待"文本里解析出可定位的元素 selector（§21）：
//   '热榜列表第一项出现' → 无明确文本 → null（退回等树稳定）
//   '等「加载完毕」出现' → text=加载完毕
//   '等 text=提交 出现' → text=提交（显式 selector 原样用）
// 返回 selector 字符串或 null（null = 无法解析，调用方退回 waitIdle）。
export function waitSelectorFromText(text) {
  const t = String(text ?? '').trim();
  if (!t) return null;
  // 已是显式 selector（text=/text*=/resourceId=/class=）
  const explicit = /(?:^|\s)((?:text|resourceId|resource-id|id|class|type|desc|re)=[^\s，。]+)/.exec(t);
  if (explicit) return explicit[1];
  // 引号里的文本：「xxx」/'xxx'/“xxx”/直引号 'xxx'（外部框架常用直引号）
  const quoted = /[「“"']([^」”"']{1,40})[」”"']/.exec(t);
  if (quoted) return quoted[1]; // 裸文本（device 层 auto 链：精确→包含）
  // 形如 '等 XXX 出现' / '等 XXX 加载' / 'XXX 可见'
  // 「等待」必须排在「等」前，否则「等待登录完成」会被捕获成「待登录」。
  const m = /(?:等待|等)\s*([^\s，。]{1,30}?)\s*(?:出现|加载|显示|可见|就绪|完成)/.exec(t);
  if (m) {
    const kw = m[1].replace(/^(页面|界面|列表|元素)/, '').trim();
    // 明显的「状态描述」尾巴（内容/数据/标签页内容）不是页面上真实存在的字面文本：
    // 「等待申请信息标签页内容加载完成」会抽出「申请信息标签页内容」，而页面上只有
    // 「申请信息」标签和具体字段，等这个字面串必然超时。这类改走稳定判定（返回 null）。
    if (!kw || /(内容|数据|标签页内容)$/.test(kw)) return null;
    return kw; // 裸文本（device 层 auto 链）
  }
  return null;
}

// 马拉松续作计划（bin/ask.js ai/aiAct 续作循环用，纯函数）：显式步级参数优先，
// 散文关键词仅作存量用例兼容——引擎只读字段不猜词。
//
// 显式形态（推荐）：ai 步挂 until/maxRounds/batch 参数行：
//   - ai: 逐题作答直到出现提交按钮
//     until: text=立即提交   # 终止标记：显式 selector 或可见文本（确定性检测，不依赖模型自报）
//     maxRounds: 8           # 催促轮数上限（缺省 10）
//     batch: false           # false=逐个处理（显式缺省，防"依次逐个"被催成整屏并行误点）；true=每轮并行
//
// 兼容形态（DEPRECATED，仅为存量用户用例保留，不删除）：步骤文本含
// 直到/重复/逐题/每一题/依次 触发，批量催促 + "直到…「xxx」"引号提取标记。
// 英文用例静默不触发、"依次"类任务被误催成并行，均为已知缺陷。交付用例（c3/m1 等）
// 已全部迁移为显式 until/maxRounds/batch；新用例一律用显式参数，勿再依赖关键词猜测。
export function resolveLoopPlan(step, stepText) {
  const text = String(stepText ?? '');
  const s = step || {};
  const hasExplicit = s.until != null || s.maxRounds != null || s.batch != null;
  // DEPRECATED：keyword 路径只作存量用例兼容，见上方说明；新用例请挂显式参数。
  const keyword = /直到|重复|逐题|每一题|依次/.test(text);
  if (!hasExplicit && !keyword) return null;
  // 终止标记：显式 until 优先（显式 selector 原样、裸文本直接作 auto 链 selector）；
  // keyword 兼容路径维持"直到…「xxx」"引号提取。
  let marker = null;
  if (s.until != null && String(s.until).trim()) {
    marker = waitSelectorFromText(String(s.until)) || String(s.until).trim();
  } else if (!hasExplicit) {
    marker = waitSelectorFromText((/直到[^，。；]*?[「“"']([^」”"']{1,20})[」”"']/.exec(text) || [null, null])[1] || '');
  }
  // batch 缺省：显式声明 → 逐个（保守）；keyword 兼容路径 → 维持历史批量行为（存量语义不变）
  const batch = s.batch != null
    ? !/^(false|no|off|0)$/i.test(String(s.batch))
    : (hasExplicit ? false : true);
  const maxRounds = Math.max(1, Math.trunc(Number(s.maxRounds ?? 10)) || 10);
  return { marker, batch, maxRounds, source: hasExplicit ? 'explicit' : 'keyword' };
}
