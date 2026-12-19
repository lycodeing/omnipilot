// 会话/集成测试共用假件：fakeSession（按轮消费 answers）+ fakeDevice（全能力门面）
// + 极简记账门面（只满足截图落盘/记账断言）。
//
// 抽自 session-run-loop / integration-fix-regression / tools-recording 三份复制品
//（recorder-run.test.js 里同名的 fakeDevice 形状不同——只有 serial/model/screenSize，
// 供 RunRecorder 的设备快照用——不是同一份假件，未并入）。
// 差异用参数表达：serial 由第二个参数注入，其余定制行为全部经 over 覆盖，
// 调用方原有 `fakeDevice({ ... })` 逐字段覆盖语义不变。
import { encodePng } from '../../src/image/png.js';

// 最小合法 RGB PNG（screenSignature/captureCompressedScreen 需要真可解码的截图）
export function makeTestPng(w, h, rgb) {
  const pixels = Buffer.alloc(w * h * 3);
  for (let i = 0; i < w * h; i++) { pixels[i * 3] = rgb[0]; pixels[i * 3 + 1] = rgb[1]; pixels[i * 3 + 2] = rgb[2]; }
  return encodePng(w, h, pixels, 2);
}

// 假会话：prompts 记录文本；agent.state.messages 供空轮/催答判定；answers 按轮消费，
// 耗尽后回 ''（模拟持续空响应）。
export function fakeSession({ answers = [] } = {}) {
  let i = 0;
  const messages = [];
  const prompts = [];
  return {
    prompts,
    agent: { state: { messages } },
    async prompt(text, opts) {
      prompts.push(text);
      messages.push({ role: 'user', content: [{ type: 'text', text }] });
      const ans = answers[Math.min(i++, answers.length - 1)] ?? '';
      messages.push({ role: 'assistant', content: [{ type: 'text', text: ans }] });
    },
    dispose() {},
  };
}

// 全能力假设备门面（android 口径：screenSize 720x1280、serial 可注入）。
// screencap 返回真可解码 PNG：captureCompressedScreen 需要 decodePng 成功，
// 4 字节假魔数会让视觉确认走「截图失败→直接放行」分支，测不到模型判定路径。
export function fakeDevice(over = {}, { serial = 'fake-001' } = {}) {
  return {
    serial,
    screencap: async () => ({ buffer: makeTestPng(64, 128, [128, 128, 128]), size: { w: 64, h: 128 } }),
    dumpTree: async () => ({ nodes: [], hash: 'h1', dumpMs: 1, fromCache: false }),
    locate: async () => ({ ok: true, bounds: [0, 0, 100, 100], center: [50, 50], strategy: 'exact_text', treeCacheHit: false, vlmCacheHit: false, dumpMs: 1, identity: null, error: null }),
    tap: async () => ({ ok: true, latencyMs: 10, error: null }),
    longPress: async () => ({ ok: true, latencyMs: 10, error: null }),
    inputText: async (b, t) => ({ ok: true, readBack: t, error: null }),
    scroll: async () => ({ scrolls: 1, changed: true }),
    key: async () => ({ ok: true }),
    launch: async () => ({ ok: true, error: null }),
    terminate: async () => ({ ok: true }),
    waitIdle: async () => ({ stable: true, dumps: 1 }),
    waitForElement: async () => ({ appeared: true, dumps: 1 }),
    screenSize: async () => ({ w: 720, h: 1280 }),
    foreground: async () => ({ package: 'com.demo', activity: '.Main', resumedActivity: '.Main' }),
    netStatus: async () => ({ profile: 'off' }),
    netSetProfile: async (p) => ({ ok: true, profile: p, error: null }),
    vlmCache: new Map(),
    invalidateCache() {}, markDirty() {},
    close: async () => {},
    ...over,
  };
}

// 极简记账门面（tools-recording 用）：只提供工具记账/截图落盘断言所需能力。
// screencap 只要求文件存在性，故用 PNG 魔数前缀即可（不用真可解码图）。
export function fakeRecordingDevice() {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]); // PNG 魔数前缀即可，落盘文件存在性是断言点
  return {
    serial: 'fake-001',
    async screencap() {
      return { buffer: png, size: { w: 720, h: 1280 } };
    },
    async locate() {
      return {
        ok: true, bounds: [100, 200, 300, 400], center: [200, 300], strategy: 'exact_text',
        treeCacheHit: false, vlmCacheHit: false, dumpMs: 5, identity: { text: '电子相册' }, error: null,
      };
    },
    async tap() {
      return { ok: true, latencyMs: 10, error: null };
    },
    async foreground() {
      return { package: 'com.demo', activity: 'com.demo.MainActivity', resumedActivity: 'com.demo/.MainActivity' };
    },
    async screenSize() {
      return { w: 720, h: 1280 };
    },
    async waitIdle() {
      return { stable: true, dumps: 2 };
    },
    async close() {},
  };
}
