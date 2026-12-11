// 平台选择缝：平台知识包集中注册，新增 iOS/Web/桌面也在此接入。
import { androidPlatform } from './android.js';
import { miniprogramPlatform } from './miniprogram.js';

const PLATFORMS = { android: androidPlatform, miniprogram: miniprogramPlatform };

// 缺省 android（向后兼容）；未知平台名报错（不静默回退）。
export function resolvePlatform(name = 'android') {
  const p = PLATFORMS[String(name).toLowerCase()];
  if (!p) throw new Error(`未知平台: ${name}（当前支持: ${Object.keys(PLATFORMS).join(', ')}）`);
  return p;
}

export function listPlatforms() { return Object.keys(PLATFORMS); }
