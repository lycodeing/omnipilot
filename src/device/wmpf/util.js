// WMPF 适配器 Node 侧共享小工具（无状态、无依赖）。

export const sleep = (ms) => (ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve());

export function errorMessage(error) {
  return String(error?.message ?? error);
}

// 点位归一：4 点 bounds 取中心（floor），2 点 [x,y] 直接取整；非法输入响亮报错。
export function centerOf(bounds) {
  if (Array.isArray(bounds) && bounds.length === 4 && bounds.every(Number.isFinite)) {
    return [Math.floor((bounds[0] + bounds[2]) / 2), Math.floor((bounds[1] + bounds[3]) / 2)];
  }
  if (Array.isArray(bounds) && bounds.length === 2 && bounds.every(Number.isFinite)) {
    return [Math.round(bounds[0]), Math.round(bounds[1])];
  }
  throw new Error(`wmpf 点位必须是 [x,y] 或 [left,top,right,bottom]，实际: ${JSON.stringify(bounds)}`);
}
