// 全文兜底脱敏公共模块（§19.7）：recorder 写 run.json 与 report 生成 HTML 共用同一份实现。
// 抽离动机（评审循环 import 硬伤）：原先定义在 src/recorder/index.js，report/recorder.js
// 动态 import 它做兜底扫描，而 index.js 的 finish() 又动态 import report/recorder.js 写
// HTML 报告——双向依赖成环。本模块零依赖（不 import 任何项目模块），两侧都可安全引入。

// 全文兜底：深遍历所有字符串，替换已登记 secret 值。
// 性能：secrets 为空直接短路（绝大多数 run 无 secret）；非空时把 K 个值合成单个交替
// 正则一次扫描，避免 O(字符串数 × secret 数) 的重复 replaceAll。
export function buildRedactor(secrets) {
  const usable = (secrets ?? []).filter((s) => s && s.value);
  if (!usable.length) return null;
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(usable.map((s) => esc(String(s.value))).join('|'), 'g');
  const byValue = new Map(usable.map((s) => [String(s.value), `[REDACTED:${s.provider}:${s.key}]`]));
  return (s) => s.replace(re, (m) => byValue.get(m) ?? m);
}

export function redactDeep(node, redact) {
  if (typeof node === 'string') return redact(node);
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) node[i] = redactDeep(node[i], redact);
    return node;
  }
  if (node && typeof node === 'object') {
    for (const k of Object.keys(node)) node[k] = redactDeep(node[k], redact);
    return node;
  }
  return node;
}