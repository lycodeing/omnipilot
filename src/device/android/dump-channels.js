// UI 树抓取的通道策略：uia2（快）/ legacy 三通道 execout→shell→file（耐久）。
//
// 通道顺序、uia2 退避状态机与预算裁剪内聚于此：退避状态（uia2DeadUntil /
// lastUia2Error / lastUia2SlotFree）、粘性通道（dumpChannel）与 timeout 可用性
// （timeoutSupported）只服务于通道决策，index.js 的其余逻辑不读写。
// lastTreeHash 基线由 index.js 持有并在 dumpTree 成功后写入，本模块不感知。
import { classifyTransportError } from '../errors.js';

const UIA2_BACKOFF = { transientMs: 5_000, fatalMs: 60_000 };
// 动画 / WebView 重绘期 uiautomator idle 是间歇性失败（同屏立刻手动 dump 正常）。
// 单轮三通道不够：轮间渐进退避补试（600ms 抓"刚结束的动画"，1500ms 抓"更长的转场"）。
// 实录主形态是**慢失败**（失败步 1951~59535ms：通道挂满 cap 才报错），
// 此时预算已被吃光——若间隙/补试受剩余预算守卫，重试在真实场景下一次都不会触发。
// 故：间隙是纯等待、不占设备预算；预算耗尽后每通道仍有 MIN_CHANNEL_BUDGET_MS 地板，
// 保证重试真的发生。总超支有界：间隙 2.1s + 地板 500ms × 3 通道 × 2 轮。
const LEGACY_RETRY_GAPS_MS = [600, 1500];
const MIN_CHANNEL_BUDGET_MS = 500;
const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function createDumpChannels({ adb, uia2, sleep = defaultSleep }) {
  let dumpChannel = null; // 'execout' | 'shell' | 'file' | null(未探测)
  let uia2DeadUntil = 0;
  let lastUia2Error = '';
  let lastUia2SlotFree = false; // 上次失败是否意味着"槽空闲、legacy 可走"（protocol/ensure 失败 → true）
  let timeoutSupported = null; // 设备侧 timeout 可用性（null=未探测，false=降级无包裹）

  async function dumpXmlRaw({ budgetMs = null } = {}) {
    // 预算起点必须在 uia2 尝试之前：uia2 source 同样消耗本次预算。
    const dumpT0 = Date.now();
    // 两级策略（busy 弹窗态成功 dump 需 38-39s——uiautomator idle 等待本身很长）：
    // ① tty 快通道：设备侧 timeout 10s 快速失败（健康屏 ~2s 出结果；busy 屏不留孤儿——
    //    客户端超时只杀 adb，设备侧 uiautomator 会变孤儿继续持有 a11y 锁，毒化后续尝试）；
    // ② file 耐久通道：设备侧 50s 等满 idle 等待，&& 串联 cat（dump 失败非零退出不会 cat
    //    陈旧文件）。粘性通道记住上次成功的形态，健康屏仍走快通道。
    // 通道 0：uia2 server（busy 态 157-958ms vs 38-55s）。
    // 失败设退避状态后立刻 throw，上层切 VLM；下次调用在退避期内跳过 uia2。
    // uia2 与 legacy 返回的都是同一棵 a11y 树的原始 XML 字符串，上层解析/hash 无差别。
    //
    // 退避时长按错误类型区分：uia2 source 超时是 busy 页的**瞬时抖动**
    // （服务端内部仍要等一次 a11y idle），而 legacy 三通道在同类 busy 页会全败。
    // 传输类错误（超时/断连）只退避 5s（下一两次 dump 就回来），只有服务真的起不来才 60s。
    if (uia2 && Date.now() >= uia2DeadUntil) {
      try {
        // uia2 的 source 超时同样受本次 dump 预算约束（默认走 SDK 内部超时）
        const xml = await uia2.source(budgetMs != null ? { timeoutMs: budgetMs } : undefined);
        if (xml.includes('</hierarchy>')) {
          // 成功即解除退避守卫，让恢复后的快通道立即生效
          uia2DeadUntil = 0;
          lastUia2Error = '';
          return xml;
        }
        throw new Error('uia2 无 hierarchy');
      } catch (e) {
        lastUia2Error = String(e?.message ?? e).slice(0, 100);
        // 传输类判定：结构化 e.kind/e.code 优先（classifyTransportError），
        // message 正则仅兜底注入执行器/历史错误。e.status 非 undefined = HTTP 有应答
        // （服务活着），不是传输故障。
        const kind = classifyTransportError(e);
        const transient = e?.status === undefined && (kind === 'timeout' || kind === 'connection');
        // 槽空闲判定：protocol（HTTP 有应答但非 200，如 500）= 服务活着
        // 但 UiAutomation 没注册上 → 槽空闲；unavailable（ensure 失败）= 服务没起来 → 槽也空闲。
        // e.status 有值 = HTTP 有应答（兜底无 kind 的注入错误），同样视为槽空闲。
        // 其余（timeout/connection/无 hierarchy）= 服务活着持槽 → legacy 是死路。
        lastUia2SlotFree = kind === 'protocol' || kind === 'unavailable' || e?.status !== undefined;
        const backoffMs = transient ? UIA2_BACKOFF.transientMs : UIA2_BACKOFF.fatalMs;
        uia2DeadUntil = Date.now() + backoffMs;
        console.warn(`[uia2] 不可用（${lastUia2Error}），${Math.round(backoffMs / 1000)}s 内走 legacy dump 通道`);
      }
    }
    // UiTree 失败一次立刻放弃，不做 sleep+retry。
    // 退避状态已设置（下次调用跳过 uia2），但本次直接 throw 让上层切 VLM。
    // 原则：树模式是快路径，失败即转视觉；退避重试只属于 VLM 路径的容错。
    const slotHeldError = lastUia2Error && !lastUia2SlotFree;
    if (uia2 && slotHeldError) {
      throw new Error(`uia2 busy（${lastUia2Error}）；UiTree 失败一次立刻转 VLM，不等待退避重试`);
    }
    // 设备侧 timeout 可用性探测（旧镜像/redroid 老底可能无 toybox timeout）：
    // 缺失时降级为无包裹命令——放弃"到点自杀不留孤儿"，但至少能工作（否则三通道同因失败＝引擎全盲）
    if (timeoutSupported === null) {
      try {
        const w = await adb.shell('which timeout 2>/dev/null || echo NO', { timeoutMs: 5000 });
        timeoutSupported = !/NO\s*$/.test(String(w).trim()) && String(w).trim().length > 0;
        if (!timeoutSupported) console.warn('[warn] 设备无 timeout 命令：dump 降级为无包裹（客户端超时后可能残留孤儿 uiautomator 进程）');
      } catch { timeoutSupported = true; } // 探测失败按有处理（多数设备有）
    }
    // timeout 前缀（含秒数）：`timeout 10 <cmd>`；降级时为空串 → 直接 <cmd>
    const tw = (sec) => (timeoutSupported ? `timeout ${sec} ` : '');
    // 预算裁剪：预算必须**跨通道共享递减**，否则 3 通道 × 2 轮各取满预算
    // → budgetMs=10000 时最坏 61s（6 倍超支），"最多等 N 毫秒"的契约被击穿。
    // cap() 取当前**剩余**预算与通道固有上限的较小者；首轮剩余耗尽则直接失败。
    // 补试轮（retryFloor）例外：预算已被慢失败吃光时仍给每通道 MIN_CHANNEL_BUDGET_MS
    // 地板，否则重试在真实失败形态下一次都不会发生（见 LEGACY_RETRY_GAPS_MS 注释）。
    const remain = () => (budgetMs != null ? budgetMs - (Date.now() - dumpT0) : Infinity);
    let retryFloor = false;
    const cap = (ms) => {
      if (budgetMs == null) return ms;
      const r = remain();
      if (r <= 0) {
        if (retryFloor) return MIN_CHANNEL_BUDGET_MS;
        throw new Error(`dump 预算耗尽（${budgetMs}ms 内未取到树）`);
      }
      return Math.max(MIN_CHANNEL_BUDGET_MS, Math.min(ms, r));
    };
    const tryExecOut = async () => {
      const cmd = timeoutSupported
        ? ['exec-out', 'timeout', '10', 'uiautomator', 'dump', '/dev/tty']
        : ['exec-out', 'uiautomator', 'dump', '/dev/tty'];
      const buf = await adb.execOut(cmd, { timeoutMs: cap(15000), binary: false });
      const xml = buf.toString('utf8');
      if (!xml.includes('</hierarchy>')) throw new Error('exec-out 无 hierarchy');
      return xml;
    };
    const tryShell = async () => {
      const xml = await adb.shell(`${tw(10)}uiautomator dump /dev/tty`, { timeoutMs: cap(15000) });
      if (!String(xml).includes('</hierarchy>')) throw new Error('shell 无 hierarchy');
      return xml;
    };
    const tryFile = async () => {
      // 前置 rm -f：`uiautomator dump <不可写路径>` 仍打印成功且 exit 0，
      // 此时 && 不生效、cat 会吐上一轮残留的合法 XML（被当当前树用）——必须清旧文件
      const xml = await adb.shell(`rm -f /sdcard/ask-uidump.xml; ${tw(50)}uiautomator dump /sdcard/ask-uidump.xml && cat /sdcard/ask-uidump.xml`, { timeoutMs: cap(55000) });
      if (!String(xml).includes('</hierarchy>')) throw new Error('file 无 hierarchy');
      return String(xml);
    };
    const tryChannel = {
      execout: tryExecOut,
      shell: tryShell,
      file: tryFile,
    };
    // 粘性通道直走；失败则按 execout → shell → file 顺序重探。
    // WebView 模态态下 uiautomator idle 等待是**间歇性**失败（同一通道时好时坏），
    // 单轮全败后按 LEGACY_RETRY_GAPS_MS 渐进退避再补（file 形式绕开 tty pipe 限制，
    // 弹窗态稳定可用）。间隙是纯等待、不占设备预算；补试轮开 retryFloor，
    // 预算被慢失败吃光后仍给每通道最小地板——重试必须真的发生。
    if (dumpChannel) {
      try { return await tryChannel[dumpChannel](); } catch { dumpChannel = null; }
    }
    for (let pass = 0; ; pass++) {
      for (const ch of ['execout', 'shell', 'file']) {
        try {
          const xml = await tryChannel[ch]();
          dumpChannel = ch;
          return xml;
        } catch { /* 试下一通道 */ }
      }
      const gap = LEGACY_RETRY_GAPS_MS[pass];
      if (gap == null) break;
      await sleep(gap);
      retryFloor = true;
    }
    // 全败：客户端超时只会杀 adb 进程，设备侧 uiautomator 可能已成孤儿并**持有 a11y 锁**，
    // 毒化后续所有 dump（孤儿存在时 uia2 建会话报 "Got null UiAutomation"）。
    // 非 root 无法杀他人进程，但可杀**本 shell 用户**起的历史 uiautomator（同一 u0_aXXX uid 下
    // 新起的 dump 进程属同一 uid，pkill 只影响自己这一侧残留），尽力清理后交下一轮重试。
    try {
      await adb.shell('pkill -f "uiautomator dump" 2>/dev/null; true', { timeoutMs: 5000 });
    } catch { /* 清理失败不阻断错误上抛 */ }
    throw new Error('uiautomator dump 三通道（exec-out/shell/file）均无 hierarchy');
  }
  return dumpXmlRaw;
}
