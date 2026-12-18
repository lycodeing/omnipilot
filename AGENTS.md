# AGENTS.md — OmniPilot 项目工作准则（公共部分，随仓库分发）

本文件只放**对所有贡献者都适用**的项目约束。个人环境、内部业务信息一律写
`AGENTS.local.md`（已 gitignore，不入库）。agent 开工时两份都读；
冲突裁决：`AGENTS.local.md` > 本文件 > agent 全局默认规则。安全类与数据破坏类禁令不参与裁决。

## 语言

对话、文档、注释、日志、提交信息、测试描述一律简体中文。
代码标识符沿用既有命名约定（camelCase / ESM），不翻译。

## 项目事实（动手前先核对，不凭记忆假设）

- Node ≥22，纯 ESM（`"type": "module"`），测试用内置 `node --test`，无第三方测试框架。
- 运行时依赖 4 个：Pi SDK（agent 底座）、MCP SDK、typebox、playwright（Web 平台浏览器驱动，
  2026-12-01 经用户审批引入，仅 `src/device/web/` 消费）。**新增依赖须先说明理由并获确认**。
- 架构分层：`src/device/`（平台工厂 + android/web/miniprogram/wmpf 适配器）、`src/session/`、`src/tools/`、
  `src/store/` + `src/recorder/`、`src/cli/`。平台差异优先收敛在设备层适配器与平台包
  （`src/platform/<name>.js`）内；引擎/CLI 仅允许按平台包字段或 `platform.name` 做
  **薄分发**（如 web 豁免 adb、launch 参数校验分流），不得内联平台专有业务逻辑。
- 小程序只 attach 已开放的 CDP 端点；case 按规范化 runtime 独占、组内串行，不自动启动或多开开发者工具。真实 CDP/多项目隔离验证须单独确认。
- 用例 DSL 平台无关：步骤命令与 selector 不携带平台语义；坐标由设备层换算，
  **用例禁止写像素坐标**（lint 强制，行内豁免必须附理由）。
- 报告形状受契约约束：改 run.json / dump / HTML 任一端前先读 `report/CONTRACT.md`，三端同步改。

## 五条硬边界

| 禁止 | 改为 |
|---|---|
| 凭记忆断言 Pi SDK / MCP SDK / adb 的用法与版本行为 | 先查官方文档或 `node_modules` 内源码；查不到就标注「推断，未验证」 |
| 声称"已完成/已通过"却没有执行证据 | 先跑命令拿到输出再下结论；失败就贴失败输出 |
| 交付占位符、MVP、`TODO` 桩、空实现 | 一次做完整功能；做不完明确说哪部分没做，不留假完成 |
| commit message 出现 AI 署名（`Co-Authored-By`、`Generated with` 等） | 只写变更描述本身 |
| 把内部 App 业务用例、密钥、内部路径提交入库 | 业务用例放工作区；密钥走 `.env`（已忽略）；示例只用掘金公开场景 |

## 三条默认动作

1. **改动前先读现有实现**：至少看 3 个同类实现（如同类 tool、同类 lint 规则、同类设备适配器），
   复用已有接口与模式，不另起一套。
2. **改动最小化**：只做要求的范围。不顺手重构、不升级依赖、不改无关文件。
3. **验证只跑受影响子集**，全量留到提交前（见下）。

## 代码健壮性规范

依据（只借鉴设计，不搬代码）：阿里 [f2e-spec](https://github.com/alibaba/f2e-spec) JS/Node 规约、
[nodebestpractices](https://github.com/goldbergyoni/nodebestpractices)、
[clean-code-javascript](https://github.com/ryanmcdermott/clean-code-javascript)、
[Vue 官方风格指南](https://vuejs.org/style-guide/)。反例均为贴合本项目的示意写法。

### 单一职责与函数设计

- **一个函数只做一件事**；函数名承诺什么就只做什么，名实不符即拆分。
  圈复杂度 ≤10、认知复杂度 ≤15（阿里 f2e-spec 2.5.12 阈值），超了先拆再提交。

```js
// ❌ 反例：定位 + 点击 + 截图存证 + 写 run.json 挤在一个函数里，改任何一环都要动它
async function tapAndRecord(target) { /* 80 行混合逻辑 */ }
// ✅ 正例：locate() / tap() / recordStep() 各司其职，调用方编排
```

- **布尔 flag 参数是"函数做了两件事"的信号**，拆成两个函数（clean-code-js）。

```js
// ❌ 反例：flag 分叉出两条完全不同的路径
async function dumpUiTree(fast) { if (fast) { /* uia2 */ } else { /* legacy */ } }
// ✅ 正例：dumpViaUia2() / dumpViaLegacy()，降级策略由调用方决定
```

- **参数 ≤3 个，多了收拢为 options 对象**（f2e-spec 2.5.13）；有默认值的参数放最后。
- **不修改入参**（f2e-spec 2.5.10，no-param-reassign）：引用类型入参被就地改写，
  调用方的原对象跟着变，是最难排查的一类耦合。

```js
// ❌ 反例：调用方的 step 对象被悄悄污染，报告里多出莫名字段
function normalizeStep(step) { step.timeout ??= 30; step.name = step.name.trim(); return step; }
// ✅ 正例：返回新对象
const normalizeStep = (step) => ({ ...step, timeout: step.timeout ?? 30, name: step.name.trim() });
```

- **副作用集中一处**：写文件/写 run.json/发 adb 命令只允许经过各自的专职模块
  （recorder / store / device），不在工具函数里顺手落盘。纯计算函数不读全局可变状态。
- **重复三次以上才抽公共函数**，前两次直接复制；不为"以后可能用到"预留参数与抽象。

### 设计模式：用已有的缝，不另造框架

- 本项目已落地的模式就是扩展点，新能力优先挂进去而不是平行造一套：
  - **工厂 + 适配器**：新平台 = `createDevice({ platform })` 注册一个适配器，用例与报告零改动；
  - **策略**：VLM 坐标换算按模型家族选适配器，新家族 = 加一个策略实现，不改判定主流程；
  - **记录器**：执行证据统一走 recorder，禁止各 tool 自己拼 JSON 写文件。
- **对扩展开放、对修改关闭**：加分支能力时优先"新增一个实现 + 注册一行"，
  而不是在既有函数里堆 `if (platform === 'xxx')`。

```js
// ❌ 反例：每支持一个新平台就改一遍核心循环，散弹式修改
if (platform === 'android') { /* ... */ } else if (platform === 'ios') { /* ... */ }
// ✅ 正例：core 只依赖 device 接口，平台差异全部在适配器内
const device = createDevice({ platform });
```

- **组合优于继承**：共享逻辑用独立模块 + 组合（viewer 侧用 composable），
  不建三层以上的类继承树；继承只用于真正的 is-a 关系（如 Error 子类）。
- **契约边界处 fail fast**：外部输入（YAML 用例、MCP 参数、模型返回 JSON）在入口用
  typebox schema 校验，缺字段立即报中文错误，不让 undefined 渗透到深层再炸。

```js
// ❌ 反例：模型返回的坐标没校验就用，NaN 一路传到 adb 才报错，归因困难
const { x, y } = JSON.parse(modelReply);
await device.tap(x, y);
// ✅ 正例：入口校验 + 明确错误信息，报告能归因到"模型输出不合法"
const coord = parseCoordinate(modelReply); // 非法即抛 JsonParseError（带原文片段）
```

### 错误处理（Node）

- **只 throw Error 子类**，禁止 `throw '字符串'` / `throw { code }`（丢堆栈、破坏统一处理）。
  沿用项目既有模式：`CaseParseError` / `ModelConfigError` / `ScreenSizeError` 等按域建类。
- **区分操作性错误与程序错误**（nodebestpractices 2.3）：设备断连、模型超时、断言失败是
  操作性错误——捕获、给出中文原因、按退出码约定收尾；TypeError/ReferenceError 是程序错误——
  修代码，不许 catch 后吞掉继续跑。

```js
// ❌ 反例：空 catch 吞错，用例"看起来通过了"，实际断言根本没执行
try { await assertVisible(target); } catch {}
// ❌ 反例：catch 后只打日志继续跑，后续步骤在错误状态上叠加
catch (e) { console.log(e); }
// ✅ 正例：转成带上下文的域错误上抛，让报告归因
catch (e) { throw new LocateError(`定位「${target}」失败：${e.message}`, { cause: e }); }
```

- **异步一律 async/await + try-catch**，禁止回调地狱；`try` 块里返回 promise 用
  `return await`，否则本函数不出现在错误堆栈里（nodebestpractices 2.12）。
- **浮空 promise 零容忍**：每个 promise 要么 await、要么显式 `.catch()` 交代去向；
  `arr.forEach(async …)` 不会等待且不捕获 rejection，改用 `for...of` + await。

```js
// ❌ 反例：forEach 里的 async 回调没人等，截图还没写完报告就生成了
steps.forEach(async (s) => { await saveScreenshot(s); });
// ✅ 正例
for (const s of steps) { await saveScreenshot(s); }
```

- **EventEmitter / 流必须订阅 `'error'` 事件**：try-catch 罩不住它们，未订阅的 error
  会直接崩进程或变僵尸（nodebestpractices 2.13）。子进程（adb）同理要处理 spawn error。
- **CLI 入口注册 `unhandledRejection` / `uncaughtException` 兜底**：打印可归因的中文错误、
  清理设备锁后按约定退出码退出，不留孤儿锁（已落地：`bin/ask.js` crashExit，回归见
  `test/cli-crash-guard.test.js`）。
- **sync I/O 只许出现在启动/收尾路径**（读配置、CLI 一次性读写）；
  agent 循环、并发执行、watch 等热路径一律 `fs/promises` / 异步 spawn，不阻塞事件循环。
- **资源必释放**：设备锁、子进程、文件句柄用 try/finally 保证释放，异常路径也不例外。

### JS 语言层底线（违反即 bug 温床）

| ❌ 反例 | 为什么坏 | ✅ 改为 |
|---|---|---|
| `if (count == '3')` | 隐式转换，`'' == 0` 为 true | `===` 严格相等（f2e-spec 2.8.1） |
| `timeout = timeout \|\| 30` | `0` 是合法值却被吃掉 | `timeout ?? 30`（nullish 合并） |
| `parseInt(str)` | 进制歧义 | `parseInt(str, 10)` 或 `Number(str)` |
| `obj.hasOwnProperty(k)` | obj 无原型或有同名键时炸 | `Object.hasOwn(obj, k)` |
| `var` / 连续赋值 `a = b = 1` | 作用域泄漏 / 意外全局 | `const` 优先，需要重赋值才 `let` |
| 嵌套三元 `a ? b : c ? d : e` | 不可读（f2e-spec 2.8.4 强制禁止） | 提前 return 或查表 |
| `switch` 缺 `break`/`default` | 贯穿分支静默出错 | 每 case 收 break，必带 default |
| `eval` / `new Function` | 注入风险（f2e-spec 强制禁止） | 数据用 `JSON.parse`，逻辑写死 |
| 循环 import | ESM 下拿到未初始化的绑定 | 抽公共模块解开环（f2e-spec 2.7.6） |
| 魔数 `if (retry > 3)` 散落各处 | 语义不明、改一漏十 | 具名常量 `MAX_RETRY` 集中定义 |

### Vue（report/viewer，Vue 3 组合式）

- **props 必须详细定义**（官方 Essential）：类型 + required/default，禁止裸数组。

```js
// ❌ 反例：传错形状到渲染深处才炸，且看不出组件需要什么
defineProps(['step', 'data'])
// ✅ 正例
defineProps({ step: { type: Object, required: true }, index: { type: Number, default: 0 } })
```

- **单向数据流**：禁止直接改 props（含 `props.step.xxx = …` 就地改写）；
  需要变更就 `emit` 事件交还父级，或本地拷贝。父子通信只走 props down / events up，
  禁止 `$parent` / provide 偷改父状态这类隐式耦合（官方 Use with Caution）。
- **computed 必须是纯函数**：不做请求、不改外部状态、不写 DOM——副作用放 `watch` / 事件处理器。

```js
// ❌ 反例：computed 里发请求 + 改别的 ref，缓存语义被破坏，触发时机不可预测
const detail = computed(() => { fetchDump(step.id); selected.value = step.id; return cache[step.id]; });
// ✅ 正例：computed 只做派生；加载放 watch(selected, loadDump)
```

- **模板只放简单表达式**（官方 Strongly Recommended）：链式 map/filter/三元套娃移入
  computed；复杂 computed 再拆成多个具名小 computed（每个可单测）。
- **`v-for` 必带稳定 `:key`**（禁用 index 当 key，列表会重排）；**`v-if` 与 `v-for` 不同元素混用**，
  过滤逻辑前置到 computed。
- **组件单一职责**：一个组件只负责一块展示或一个交互；数据加载/回放控制等逻辑抽 composable
  （沿用 `useDump` / `useFramePlayer` 模式），组件超 ~300 行先考虑拆。
- **定时器 / 事件监听 / CDP 连接必须在 `onUnmounted` 清理**，切换步骤不残留上一轮的轮询。
- 样式一律 `scoped`；跨组件复用样式进 `styles/`，不用元素选择器穿透 scoped。

## 验证命令（全部本地执行，不外包给 CI 或人工）

```bash
node --test test/<相关模块>*.test.js   # 日常：只跑受影响子集
npm test                               # 提交前：全量（需真机的用例自动 skip）
node bin/ask.js lint cases/<改动用例>.yaml   # 改了用例必跑
npm run docs:drift                     # 改了工具数/lint 规则数/底座版本/契约路径必跑
npm run docs:check                     # 改了本地知识库 mermaid 图必跑
```

- 每次改动给出可重复的验证命令；任一失败立即停止提交。
- 无法验证的部分明确说出来并给补偿计划，不静默跳过、不说"应该没问题"。

## 提交规范

格式：`<type>(<scope>): <中文描述>`，与既有历史一致（如 `feat(dsl): …`、`fix(device): …`）。
本约定兼容 Angular / Conventional Commits 预设——type 直接决定发版级别（见「版本发布」），
不是随便写的前缀。

- type：`feat` / `fix` / `refactor` / `perf` / `test` / `docs` / `chore` / `build` / `ci` / `revert`
- scope：模块名（dsl / device / cli / session / tools / report / lint …）
- 描述动词开头，说清做了什么；重要改动带 body 说明动机。
- **破坏性变更必须在 footer 写 `BREAKING CHANGE: <说明>`**（或 type 后加 `!`，如 `feat(dsl)!:`），
  并给迁移路径。这是发 major 版本的唯一依据，漏写 = 用户升级即炸。

```
❌ 反例：删了 aiWaitFor 的旧参数形态，commit 只写 "refactor(dsl): 清理等待参数"
   → 工具按 refactor 不发版，用户拉新代码后旧用例静默失效
✅ 正例：
   feat(dsl)!: aiWaitFor 时长后缀统一为内联形态

   BREAKING CHANGE: 移除 timeoutMs 参数行，旧写法请改为 `aiWaitFor: 文本 5s`。
```

- revert 用 `revert: <被撤销 commit 的完整 header>`，body 写 `This reverts commit <hash>.`
- 一次 commit 一个逻辑变更；批量整改按「一批一类规则一 commit」拆。
- 提交前 `git status` + `git diff` 复核，精确路径 add，不用 `git add .`。

## 分支与 PR 合并规范

参照 Vue core 的贡献指南与维护手册（squash 合并 + 单主干），按单人/小团队裁剪：

- **分支命名**：`feat/<任务名>` / `fix/<任务名>` / `refactor/<任务名>`，与 worktree 目录同名。
  禁止直接在 main 上开发（typo/单文件小改除外）；main 永远保持可发布状态。
- **一个 PR 只做一件事**：修 bug 的 PR 不夹带重构与格式化（Vue 明文规则）；
  发现顺手想改的，另开分支。

```
❌ 反例：PR "fix(cli): 修复锁泄漏" 里顺手改了 12 个文件的缩进 + 升级了一个依赖
   → review 无法聚焦，回滚锁修复时把无关改动一起撤掉
✅ 正例：锁修复一个 PR；格式化单独 chore PR；依赖升级单独 build PR
```

- **PR 描述必须包含**：改了什么/为什么、验证命令与结果（测试数）、影响面。
  修 issue 的在标题带 `(fix #123)`；新功能先讨论确认再动手（对应本项目「构建型任务确认闭环」）。
- **合并方式：squash merge**（GitHub 上选 "Squash and merge"），合并后的单条 commit
  必须仍符合提交规范（type/scope/BREAKING CHANGE 不丢）。PR 内过程 commit 随意，
  squash 时统一整理。本地 worktree 流程合回 main 时用 `--no-ff` 保留任务边界（既有惯例）。
- **合并前置条件（缺一不可）**：全量 `npm test` 通过 + 受影响 lint/docs:drift 通过 +
  `git status` 干净。测试红的 PR 一律不合，没有例外。
- **合并后删源分支**（远程与本地），worktree 按 git-worktree-isolation 收尾。
- **禁止 force push 到 main**；自己的 feature 分支 rebase 后 force push 需确认无人共用。

```
❌ 反例：merge commit 消息是默认的 "Merge pull request #7 from ..."，
   changelog 工具读不出 type，这次修复在发布说明里消失
✅ 正例：squash 后消息为 "fix(cli): 崩溃兜底释放设备锁 (#7)"
```

## 版本发布（SemVer + tag）

遵循 [SemVer 2.0.0](https://semver.org/lang/zh-CN/)；tag 形态与 Vue/Vite 一致：**`v` 前缀 + 三段版本号**。
当前处于 `0.y.z` 初始开发期（package.json 0.1.0）：API 未定型，破坏性变更升 minor 即可；
发布 `1.0.0` 的标志是 DSL/报告契约对外承诺稳定，此后严格执行下表。

| 变更 | 版本递增 | 对应 commit |
|---|---|---|
| 不兼容的 API/DSL/契约改动 | MAJOR（x+1.0.0） | 带 `BREAKING CHANGE:` footer 或 `!` |
| 向下兼容的新功能 | MINOR（0.y+1.0） | `feat` |
| 向下兼容的 bug 修复 | PATCH（0.0.z+1） | `fix` / `perf` |
| 仅 docs/test/chore/refactor | **不发版** | 攒到下次 feat/fix 一起发 |

- **预发布版本**：大改动先发 `v0.2.0-beta.1` → `beta.2` → `rc.1` → 正式 `v0.2.0`
  （GitHub Release 勾选 pre-release）。预发布号只增不改。
- **发布检查单**（顺序执行，参照 Vue release 脚本裁剪；每步失败即停）：
  1. main 与远程同步、工作区干净（`git status`）
  2. 全量 `npm test` + `npm run docs:drift` 通过
  3. 改 `package.json` version（viewer 若独立发布则同步其 version）
  4. 更新 `CHANGELOG.md`：按 feat/fix/BREAKING 分组列出本版变更（从上个 tag 起的 commit 提取）
  5. 提交 `release: v<版本>`（专用 type，仅此场景使用）
  6. `git tag -a v<版本> -m "<一句话摘要>"`（附注 tag，不用轻量 tag）
  7. **确认后**推送：`git push origin main --follow-tags`
  8. GitHub Release：`gh release create v<版本> --notes-file <本版 CHANGELOG 段>`；
     预发布加 `--prerelease`
- **tag 不可变**：已推送的 tag 禁止删除重打、禁止 force push tag。发错了就发下一个补丁版本，
  并在 Release notes 标注问题版本（SemVer 官方口径：已发布内容不可改）。

```
❌ 反例：发现 v0.2.0 包里少了个文件 → git tag -d v0.2.0 && git push -f origin v0.2.0
   → 已拉取该 tag 的人拿到的是另一份代码，校验和全对不上
✅ 正例：发 v0.2.1，Release notes 写明 "v0.2.0 缺 X 文件，请勿使用"
```

- **发布是对外动作**：推送 tag / 创建 Release / npm publish 前必须向用户确认，不得自动执行。
- 本项目暂不引入 semantic-release/release-it 等自动发版工具（单人项目手动检查单足够；
  多人协作或发布频繁后再评估，届时 commit 规范已兼容，可无缝接入）。

## 入库红线（.gitignore 已兜底，但不得绕过）

以下内容永远不进版本库，也不得用 `git add -f` 强加：

- `docs/`（本地知识库）、`cases/` 中非公开示例（白名单见 `.gitignore`）、`原型/`
- `.env`、运行产物（`runs/` `datasets/` `sessions/` `.ask/` `dist/`）、`tmp/`
- AI 工具本地状态（`.pi/` `.zcode/`）、`.worktrees/`、`AGENTS.local.md`

## 需要停下等确认的场景

- **构建型任务**（新功能/新命令/新平台适配器）：理解需求 → 复述确认 → 设计 → 编码，逐步确认。
- **不可逆或对外动作**：删除数据、force push、发布、`npm link` 之外的全局安装。先确认再做。
- 例外：纯问答、typo、单文件小改直接执行。