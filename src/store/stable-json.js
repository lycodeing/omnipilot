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

/**
 * 键序稳定的序列化，保证同内容同哈希。
 * undefined 与函数值按 JSON.stringify 口径处理（对象内省略、数组内转 null）。
 * @param {*} value 任意可序列化值
 * @returns {string} 稳定 JSON 串
 */
export function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort(compareCodeUnits)
      .map((k) => `${JSON.stringify(k)}:${stableJson(value[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}
