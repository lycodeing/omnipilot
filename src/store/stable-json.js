// 键序稳定的 JSON 序列化（零依赖纯函数，与 store/query.js 同层同形态）。
//
// 用途：同一内容在不同环境/不同插入顺序下必须算出同一哈希。默认 JSON.stringify
// 依赖对象键插入顺序，用它做指纹会让「同内容不同构造路径」算出不同摘要。
//
// 键序按 code unit 排序（与默认 sort 等价），不用 localeCompare——后者会让同一
// 内容在不同 locale 下算出不同摘要。数组保序（顺序本身是语义）。
//
// 抽取原因：dataset.js 的 _id 去重、case 快照指纹两处都要「同内容同哈希」，
// 语义完全一致，故收敛到一处；本模块不 import 任何项目模块，跨层引用无循环风险。

// 键序必须跨环境稳定：按 code unit 排序，不用 localeCompare。
export const compareCodeUnits = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function isJsonOmitted(value) {
  return value === undefined || typeof value === 'function' || typeof value === 'symbol';
}

function toJsonValue(value) {
  if (value && typeof value === 'object' && typeof value.toJSON === 'function') {
    return value.toJSON();
  }
  return value;
}

/**
 * 键序稳定的序列化，保证同内容同哈希。
 * undefined / 函数 / symbol 按 JSON.stringify 口径处理：对象内省略、数组内转 null；
 * 序列化结果始终是合法 JSON。
 * @param {*} value 任意可序列化值
 * @returns {string|undefined} 稳定 JSON 串（顶层为 undefined/函数/symbol 时与 JSON.stringify 一样返回 undefined）
 */
export function stableJson(value) {
  const normalized = toJsonValue(value);
  if (isJsonOmitted(normalized)) return undefined;
  if (Array.isArray(normalized)) {
    return `[${normalized.map((item) => {
      const inner = toJsonValue(item);
      return isJsonOmitted(inner) ? 'null' : stableJson(inner);
    }).join(',')}]`;
  }
  if (normalized && typeof normalized === 'object') {
    const parts = [];
    for (const key of Object.keys(normalized).sort(compareCodeUnits)) {
      const inner = toJsonValue(normalized[key]);
      if (isJsonOmitted(inner)) continue;
      parts.push(`${JSON.stringify(key)}:${stableJson(inner)}`);
    }
    return `{${parts.join(',')}}`;
  }
  return JSON.stringify(normalized);
}
