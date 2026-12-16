// 进度事件流（零依赖）：把 recorder 的记账动作实时通知给外部平台。
//
// 背景：平台侧目前只能等进程退出后读 --json 终态，或轮询 run.json（500ms 去抖增量落盘）。
// 一条 run 可能跑 300s 以上，平台拿不到「当前第几步、这步在做什么、结果如何」，
// 也就做不出执行中体验。本模块提供只读事件通道填补这个缺口。
//
// 设计约束：
// - **只读**：事件只往外发，不含任何可写指令。单步取消/超时等双向协议留待后续，
//   避免把「只读事件」和「可写指令」混进同一个开关。
// - **不阻断 run**：写入失败（pipe 满、平台提前关闭管道、磁盘满）必须静默吞掉，
//   事件是旁路，run.json 才是权威结果。
// - **有序**：平台依赖 seq 发现丢行（进程被杀时末尾可能缺 run_end）。
// - **脱敏**：事件由 recorder 在 end() 脱敏之后发出，并再过一遍 buildRedactor 兜底，
//   防止 error/target 夹带明文 secret。
//
// 协议版本 v：后续给事件加字段时平台可据此判版本；不兼容改动需升版本号。

import fs from 'node:fs';

// 协议版本：不兼容改动（删字段/改语义）时递增。
export const EVENTS_PROTOCOL_VERSION = 1;

// 合法模式白名单：未知模式必须响亮失败，不能静默退化成 noop
// （静默退化会让平台以为事件流开了，实际一条都没收到）。
export const EVENT_SINK_MODES = ['ndjson-stdout', 'ndjson-stderr', 'jsonl-file'];

/**
 * 创建事件下沉通道。
 *
 * @param {object} [opts]
 * @param {string} [opts.mode] EVENT_SINK_MODES 之一；缺省/未知则抛错
 * @param {string} [opts.filePath] jsonl-file 模式必填
 * @returns {{write: (event: object) => void, close: () => Promise<void>}}
 * @throws {Error} 模式未知或 jsonl-file 缺 filePath
 */
export function createEventSink({ mode, filePath } = {}) {
  if (!EVENT_SINK_MODES.includes(mode)) {
    throw new Error(`未知事件模式 "${mode}"（可选: ${EVENT_SINK_MODES.join(' / ')}）`);
  }
  if (mode === 'jsonl-file') {
    if (typeof filePath !== 'string' || !filePath) {
      throw new Error('jsonl-file 模式需要 filePath');
    }
    return createFileSink(filePath);
  }
  return createStreamSink(mode === 'ndjson-stderr' ? process.stderr : process.stdout);
}

// 行缓冲写出：NDJSON 一行一个事件，平台按行读。
function writeLine(stream, event) {
  stream.write(`${JSON.stringify(event)}\n`);
}

/**
 * 写进程标准流（stdout / stderr）。
 * EPIPE（平台提前关管道）不能冒泡：订阅 error 事件兜底，write 本身也 try/catch。
 */
function createStreamSink(stream) {
  // 流错误（EPIPE 等）不经 try/catch，必须订阅 error 事件，否则会崩进程。
  const onError = () => { /* 管道断开：事件旁路失效，不影响 run */ };
  stream.on('error', onError);
  return {
    write(event) {
      try { writeLine(stream, event); } catch { /* 写失败不影响 run */ }
    },
    async close() {
      stream.off('error', onError);
      // 标准流由进程退出时自然冲刷，这里不主动 end（end 会关闭共享的 process.stdout）
    },
  };
}

/**
 * 追加写 jsonl 文件。
 *
 * 用 WriteStream 而非 appendFileSync：事件在 agent 循环热路径上发出，
 * 同步写盘会阻塞事件循环（AGENTS.md「热路径一律异步」）。流的写入顺序即发出顺序，
 * 平台按行读无需担心乱序。
 */
function createFileSink(filePath) {
  const stream = fs.createWriteStream(filePath, { flags: 'a' });
  let failed = false;
  // 必须订阅 error：未订阅的流错误会直接崩进程（AGENTS.md 硬性要求）。
  stream.on('error', () => { failed = true; });
  return {
    write(event) {
      if (failed) return; // 盘满/无权限后不再写入，避免每步都触发一次错误
      try { writeLine(stream, event); } catch { failed = true; }
    },
    close() {
      if (failed) return Promise.resolve();
      // 等缓冲落盘：否则 finish 后进程退出可能截断末尾事件（缺 run_end）。
      return new Promise((resolve) => {
        stream.end(() => resolve());
        stream.once('error', () => resolve());
      });
    },
  };
}
