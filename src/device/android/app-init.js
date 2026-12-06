// APP 初始化：确保目标应用在首页干净状态。
// 平台无关接口，Android 通过 adb 命令实现；后续小程序/桌面端各自扩展。
//
// 两种模式：
//   clearData=false（默认）：device.launch 切到前台，不杀进程，保留 uia2。
//   clearData=true：force-stop → pm clear → launch → resetUia2，全量重置。
//
// 等待机制：pollUntil 条件轮询（前台包名匹配），非固定盲等。

import { pollUntil } from '../poll.js';

/** 启动后默认最大等待时间（毫秒），用例可通过 appInit.launchWaitMs 覆盖 */
const DEFAULT_LAUNCH_WAIT_MS = 5000;

/**
 * 初始化目标应用。
 *
 * @param {object} device - 设备门面
 * @param {object} options
 * @param {string} options.packageName - 目标包名
 * @param {boolean} [options.clearData=false] - 是否清空应用数据（pm clear + force-stop）
 * @param {number} [options.launchWaitMs] - 启动后等待首页渲染的时间
 * @param {Function} [options.dismissPopups] - 清弹窗函数
 * @param {Function} [options.resetAccessibility] - 重置无障碍服务（仅 clearData 时需要）
 * @returns {Promise<{ok: boolean, error?: string, steps: string[]}>}
 */
export async function initializeApp(device, {
  packageName,
  clearData = false,
  launchWaitMs = DEFAULT_LAUNCH_WAIT_MS,
  dismissPopups = null,
  resetAccessibility = null,
}) {
  const executedSteps = [];

  if (clearData) {
    // 全量重置模式：force-stop → pm clear → launch → resetUia2
    const stopResult = await device.terminate(packageName);
    if (!stopResult.ok) {
      return { ok: false, error: `force-stop 失败: ${stopResult.error}`, steps: executedSteps };
    }
    executedSteps.push('force-stop');

    const clearResult = await device.clearAppData(packageName);
    if (!clearResult.ok) {
      return { ok: false, error: `pm clear 失败: ${clearResult.error}`, steps: executedSteps };
    }
    executedSteps.push('pm-clear');

    const launchResult = await device.launch(packageName);
    if (!launchResult.ok) {
      return { ok: false, error: `launch 失败: ${launchResult.error}`, steps: executedSteps };
    }
    executedSteps.push('launch');
  } else {
    // 轻量模式：不 force-stop、不清数据，保留登录态和 uia2 instrumentation。
    // 用 am start + CLEAR_TOP|NEW_TASK 强制回到 launcher entry（首页），
    // 而非 monkey（monkey 只切前台不清栈，App 可能停在深层页面）。
    const launchResult = await device.launch(packageName);
    if (!launchResult.ok) {
      return { ok: false, error: `启动失败: ${launchResult.error}`, steps: executedSteps };
    }
    executedSteps.push('relaunch');
  }

  // 条件轮询等待首页就绪（前台包名匹配），非固定盲等
  let ready = await pollUntil(
    async () => {
      try {
        const foreground = await device.foreground();
        return foreground?.package === packageName;
      } catch { return false; }
    },
    { maxWaitMs: launchWaitMs, initialIntervalMs: 500 },
  );

  // 首轮 poll 超时兜底：再调一次 device.launch（与上面同一条 am start CLEAR_TOP 路径）
  // 并重等一轮——冷启动慢/首启弹窗吃掉首轮预算时，重发 intent 可把 App 拉回前台。
  if (!ready) {
    executedSteps.push(`poll-timeout-${launchWaitMs}ms`);
    try {
      // device.launch(packageName) 内部走 cmd package resolve-activity → am start CLEAR_TOP，
      // 比自行正则解析 dumpsys 更可靠（避免取到非 LAUNCHER filter / $InnerClass 匹配失败）
      const fallbackLaunch = await device.launch(packageName);
      if (fallbackLaunch.ok) {
        executedSteps.push('am-start-fallback');
        ready = await pollUntil(
          async () => {
            try {
              const fg = await device.foreground();
              return fg?.package === packageName;
            } catch { return false; }
          },
          { maxWaitMs: launchWaitMs, initialIntervalMs: 500 },
        );
      }
    } catch { /* resolve 失败不阻断，后续步骤会自行报错 */ }
  }
  executedSteps.push(ready ? 'poll-ready' : 'poll-failed');

  // 仅 clearData 模式需要重置无障碍服务（force-stop 杀了 uia2）
  if (clearData && resetAccessibility) {
    try {
      const ready = await resetAccessibility();
      executedSteps.push(ready ? 'reset-a11y-ok' : 'reset-a11y-fallback');
    } catch {
      executedSteps.push('reset-a11y-skipped');
    }
  }

  // 清弹窗
  if (dismissPopups) {
    try {
      await dismissPopups();
      executedSteps.push('dismiss-popups');
    } catch {
      executedSteps.push('dismiss-popups-skipped');
    }
  }

  return { ok: true, steps: executedSteps };
}
