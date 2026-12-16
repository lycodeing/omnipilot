// CLI 参数解析（§13.3）：无外部依赖，从 bin/ask.js 抽出以便单测。
// 规则：--flag value / --flag=value / 布尔 flag 表内不带值；非 -- 开头为位置参数。
// device/model 是"可选值"flag：`--device <serial>` 取值；裸 `--device`（doctor 检查默认设备）为 true。
// 短别名：-v → --version、-h → --help（B3：标准用法裸 -v/-h 此前被当命令 → 「未知命令」）。

export const BOOL_FLAGS = [
  'yes', 'json', 'quiet', 'vlm-locate', 'fresh-locate', 'fresh', 'keep', 'continue',
  'keep-data', 'strict', 'pregrant', 'help', 'version',
  // allow-coords：坐标步逃生口（DESIGN.md:449）。默认禁止把坐标写进用例。
  'allow-coords',
  // clean-data：初始化时清空应用数据（pm clear），适用于需要全新状态的测试。
  'clean-data',
  // headed：web 平台有头浏览器（调试用；缺省 headless）。
  'headed',
];

// 取值型 flag：--cdp <url> web 平台接管既有 Chrome（二期实现，接口留缝）。

// 可选值 flag：后面紧跟非 -- 参数则取其值，否则为 true（供 doctor 的"检查默认设备/模型"用法）
// probe-family：裸 `ask doctor --probe-family` 触发坐标家族探测（无需值）。
// events：进度事件流。取值形态 --events / --events=stdout|stderr|file：
//   裸 --events → true（消费方按 stdout 处理）；--events=stderr / --events file 取显式值。
//   用可选值而非布尔：三者都是合法模式，裸用必须合法（平台最常见的默认用法），
//   而布尔表会让 `--events stderr` 把 stderr 误当位置参数（用例文件名）。
export const OPTIONAL_VALUE_FLAGS = ['device', 'model', 'probe-family', 'events'];

// 短别名表：只映射全局布尔 flag（-v/-h），不引入取值型短 flag（避免与位置参数歧义）。
const SHORT_ALIASES = { '-v': '--version', '-h': '--help' };

// 归一化：短别名展开为长 flag；其余原样。positional 保留用户原文（任务文本可能以 - 开头）。
const normalizeArg = (a) => SHORT_ALIASES[a] ?? a;

export function parseArgv(argv) {
  // B3：裸 --version/-v/--help/-h 是标准 CLI 用法，不得被当作命令（此前 argv[0] 一律当 cmd）。
  // 首个参数是 flag 形态（-- 开头或短别名）时，命令缺省 help，全部参数走 flag 解析。
  const first = argv[0];
  const firstIsFlag = typeof first === 'string' && (first.startsWith('--') || Object.hasOwn(SHORT_ALIASES, first));
  const cmd = firstIsFlag ? 'help' : (first || 'help');
  const positional = [];
  const flags = {};
  const rest = (firstIsFlag ? argv : argv.slice(1)).map(normalizeArg);
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (!a.startsWith('--')) { positional.push(a); continue; }
    let name = a.slice(2);
    let value;
    const eq = name.indexOf('=');
    const isBool = BOOL_FLAGS.includes(name);
    const isOptional = OPTIONAL_VALUE_FLAGS.includes(name);
    const nextIsValue = i + 1 < rest.length && !rest[i + 1].startsWith('--');
    if (eq !== -1) {
      value = name.slice(eq + 1);
      name = name.slice(0, eq);
    } else if ((isOptional || !isBool) && nextIsValue) {
      value = rest[++i];
    } else if (!isBool && !isOptional) {
      // 取值型 flag 缺值（"--timeout --yes"）若静默取 true，消费方
      // Number(true)*1000 → 1000ms，整个 run 的超时预算会变成 1 秒且无报错。
      // 必须响亮失败。
      throw new Error(`--${name} 需要一个值（如 --${name} 60）`);
    } else {
      value = true;
    }
    flags[name] = value;
  }
  return { cmd, positional, flags };
}
