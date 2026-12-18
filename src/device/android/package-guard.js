// 包名/Activity 白名单（设备层安全边界）
//
// 这些值会进 adb shell 命令串，而 adb shell 是**设备端 /bin/sh -c** 执行的——
// 未校验时可携带 "; rm -rf /sdcard" 之类 shell 元字符，把"启动 App"变成任意命令执行。
// 触发路径：模型产出的 appId/expectedPackage（提示词注入面）。
//
// Android 包名只允许字母数字下划线与点分隔；Activity 名额外允许 $InnerClass，
// 以及相对类名形态（前导点，如 .MainActivity / .ui.MainActivity）——
// AOSP ComponentName.flattenToShortString 对「类名以包名开头」的组件输出 pkg/.Activity，
// 是 resolve-activity --brief 与手写 appId 的最常见形态（评审 D3）。
// 独立成模块（而非放 index.js）：state.js 与 index.js 都要用，index.js 会 import
// state.js —— 放 index.js 会造成循环依赖。

const PACKAGE_SEGMENT_RE = /^[A-Za-z]\w*$/;
const INNER_CLASS_RE = /^\w*$/;

function isPackageName(value) {
  const parts = String(value).split('.');
  return parts.length > 0 && parts.every((part) => PACKAGE_SEGMENT_RE.test(part));
}

// Activity：包名形态 + 末尾可选的 $InnerClass（$ 只允许出现在末尾）
function isActivityName(value) {
  let main = String(value);
  const dollar = main.indexOf('$');
  if (dollar >= 0) {
    const inner = main.slice(dollar + 1);
    if (!INNER_CLASS_RE.test(inner)) return false;
    main = main.slice(0, dollar);
  }
  return isPackageName(main);
}

export function assertSafePackage(pkg) {
  const p = String(pkg ?? '').trim();
  if (!isPackageName(p)) {
    throw new Error(`包名非法: "${pkg}"（只允许字母/数字/下划线与点分隔，如 com.example.app）`);
  }
  return p;
}

export function assertSafeActivity(activity) {
  const a = String(activity ?? '').trim();
  const relative = a.startsWith('.') ? a.slice(1) : a;
  if (!isActivityName(relative) || (a.startsWith('.') && !relative)) {
    throw new Error(`Activity 名非法: "${activity}"（只允许字母/数字/下划线与点分隔，或 .MainActivity 相对类名）`);
  }
  return a;
}

// getprop 属性名白名单：属性名同样会拼进 adb shell 命令串（getProps 还用 `;` 串联），
// 未校验时可携带 `; id` / `$(...)` / `|` 等元字符形成命令注入。
// Android 属性名形如 ro.build.version.release：首字符字母/下划线，其后字母/数字/下划线与点。
const PROP_RE = /^[A-Za-z_][\w.]*$/;

export function assertSafePropName(name) {
  const n = String(name ?? '').trim();
  if (!PROP_RE.test(n)) throw new Error(`属性名非法: "${name}"（只允许字母/数字/下划线与点）`);
  return n;
}

// 从 `dumpsys package <pkg>` 输出提取 versionName（plan-cache 跨版本失效用）。
// 纯函数放设备层，避免 device → cli 的反向依赖；cli/pregrant.js re-export 供既有 import 路径使用。
export function parsePackageVersion(dumpsysText) {
  const m = /versionName=(\S+)/.exec(String(dumpsysText ?? ''));
  return m ? m[1] : null;
}
