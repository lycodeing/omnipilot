// 小程序渲染层输入框回读：同时读取值、元素身份与几何，不触发输入或修改页面。
export const INPUT_VALUE_EXPR = `(() => {
  try {
    const el = document.activeElement;
    if (!el || !/^(INPUT|TEXTAREA)$/.test(el.tagName)) return { __omnipilotInputValue: { found: false } };
    const rect = el.getBoundingClientRect();
    const bounds = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
    const host = typeof el.closest === 'function' ? el.closest('wx-input,wx-textarea') : null;
    const hostRect = host && host !== el && host.getBoundingClientRect ? host.getBoundingClientRect() : null;
    const rawValue = String(el.value || '');
    const password = String(el.type || '').toLowerCase() === 'password'
      || Boolean(host && (host.getAttribute('password') === 'true' || host.getAttribute('password') === ''));
    return { __omnipilotInputValue: {
      found: true,
      // 密码框的明文绝不跨 CDP 边界返回，只回传长度供上层比对。
      value: password ? '' : rawValue,
      valueLength: rawValue.length,
      password,
      id: String(el.id || ''),
      tag: String(el.tagName || '').toLowerCase(),
      bounds: bounds,
      hostBounds: hostRect ? { x: hostRect.x, y: hostRect.y, width: hostRect.width, height: hostRect.height } : null,
    } };
  } catch (error) {
    return { __omnipilotInputValue: { found: false, error: String(error && error.message || error) } };
  }
})()`;

function validBounds(value) {
  return value && [value.x, value.y, value.width, value.height].every(Number.isFinite)
    && value.width > 0 && value.height > 0;
}

// 原生 input 的几何可能小于微信宿主热区；任一真实几何与定位目标有明显重叠才可接受。
function overlapsTarget(actual, target) {
  if (!validBounds(actual)) return false;
  const width = Math.min(actual.x + actual.width, target[2]) - Math.max(actual.x, target[0]);
  const height = Math.min(actual.y + actual.height, target[3]) - Math.max(actual.y, target[1]);
  if (width <= 0 || height <= 0) return false;
  const intersection = width * height;
  return intersection / Math.min(actual.width * actual.height, (target[2] - target[0]) * (target[3] - target[1])) >= 0.5;
}

function contains(outer, inner) {
  return validBounds(outer) && validBounds(inner)
    && outer.x <= inner.x && outer.y <= inner.y
    && outer.x + outer.width >= inner.x + inner.width
    && outer.y + outer.height >= inner.y + inner.height;
}

function intersects(actual, target) {
  if (!validBounds(actual)) return false;
  return Math.min(actual.x + actual.width, target[2]) - Math.max(actual.x, target[0]) > 0
    && Math.min(actual.y + actual.height, target[3]) - Math.max(actual.y, target[1]) > 0;
}

export function parseInputReadBack(value, targetBounds = null) {
  const result = value?.__omnipilotInputValue;
  if (!result || result.found !== true || typeof result.value !== 'string' || !validBounds(result.bounds)) return null;
  const hostBounds = result.hostBounds;
  if (hostBounds != null && !contains(hostBounds, result.bounds)) return null;
  // host 只能作为「原生几何过小」的补充证据：native 自身必须与目标有正交集，
  // 否则大 host 覆盖目标时会把聚焦在别处的输入框误判为命中。
  const matchesTarget = !Array.isArray(targetBounds)
    || (intersects(result.bounds, targetBounds)
      && (overlapsTarget(result.bounds, targetBounds) || (hostBounds != null && overlapsTarget(hostBounds, targetBounds))));
  const parsed = {
    password: result.password === true,
    id: String(result.id ?? ''),
    tag: String(result.tag ?? ''),
    bounds: result.bounds,
    matchesTarget,
  };
  if (parsed.password) {
    // 密码框不返回明文，只保留长度供上层比对；缺失长度视为不可校验（上层按失败处理）。
    const length = Number(result.valueLength);
    parsed.length = Number.isInteger(length) && length >= 0 ? length : null;
  } else {
    parsed.value = result.value;
  }
  return parsed;
}
