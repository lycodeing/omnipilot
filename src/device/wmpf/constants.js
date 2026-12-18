// WMPF 适配器常量集中管理（此前散落在门面闭包顶部，多个模块各取所需时无处复用）。

export const DEFAULT_DUMP_TIMEOUT_MS = 8000;
export const DEFAULT_WAIT_TIMEOUT_MS = 10000;
export const DEFAULT_POLL_INTERVAL_MS = 100;
export const DEFAULT_SCROLL_MAX = 5;
export const DEFAULT_SCROLL_DISTANCE_PCT = 60;
export const DEFAULT_SWIPE_DURATION_MS = 300;
export const DEFAULT_LONG_PRESS_MS = 800;

// 断线重连（小程序重载 / 调试器随 WMPF 主进程重启都会关闭根连接；
// miniapp 重连会替换旧连接，客户端 ws 被连带关闭）：
// 重连尝试次数 / 间隔，以及「重连后重试一次」的 CDP 错误码。
export const RECONNECT_ATTEMPTS = 6;
export const RECONNECT_DELAY_MS = 2000;
export const RETRYABLE_CDP_CODES = new Set(['WMPF_CDP_CLOSED', 'WMPF_CDP_TIMEOUT', 'WMPF_CDP_SEND_FAILED']);

// 有副作用的 CDP 命令：触摸/按键/文本输入一旦送达就会改变页面状态。
// 投递状态未知（超时/断连未确认）时命令可能已执行、只是响应丢了，自动重发会造成
// 双次触摸、文本重复插入；只有确认未发出（NOT_SENT_CDP_CODES，如 ws.send 抛异常）
// 才允许重连重试（对齐 miniprogram cdp-client 的 delivery 三态口径）。
export const SIDE_EFFECT_CDP_PREFIXES = ['Input.'];
export const NOT_SENT_CDP_CODES = new Set(['WMPF_CDP_SEND_FAILED']);
