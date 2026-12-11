# Changelog

本项目遵循 [语义化版本 2.0.0](https://semver.org/lang/zh-CN/)。
当前处于 `0.y.z` 初始开发期：DSL / 报告契约尚未对外承诺稳定，破坏性变更升 minor。
变更按 commit type 分组（feat → 新功能，fix → 修复），完整历史见 `git log`。

## v0.3.0 — 2026-12-11

微信小程序平台接入，并在合并 Web 平台后统一修复功能评审发现的问题。

### 新功能

- **微信小程序平台**：新增 `miniprogram` 设备平台，基于开发者工具 CDP 三 target
  （IDE 顶层窗 / `__pageframe__` 渲染层 / appservice 逻辑层）实现 DOM 感知、
  CSS 视口坐标动作、tabBar 解析、滚动策略、输入回读与截图空间换算。
- **CLI/runtime 调度**：`--device cdp:host:port`、按规范化 runtimeKey 独占锁；
  单项目串行，只有不同 CDP 端点才形成独立 runtime；`--parallel` 按归一化资源数校验。
- **报告接入**：小程序 run 复用既有报告链路，覆盖操作截图、定位命中与断言证据。

### 修复

- 功能性评审 29 项：并发写动作串行化、同路由多页面 target 选择、逻辑层导航
  超时重放、`wait_idle` 逻辑层网络、缓存路由校验、`switchTab`/`reLaunch` 语义、
  appservice target 重发现、实时视口吸附、滚动落点、零高度视口、data 字段脱敏、
  tabBar 去重、class/index selector。
- Android/跨平台：零面积 WebView 不再点 `[0,0]`、VLM point `center` 可直接点击、
  `wm size` Override 优先、uia2 预算、截图先脱敏再压缩、dump 前导行、写命令断连不重放、
  `terminate` 退出码、offline 设备快速失败、密码文本掩码、`treeHash` 状态字段、
  `screen_diff` fresh dump、`aiWaitFor` 终态、密码输入 secret 登记、ask 设备清理。

### 质量

- 合并后全量测试 1381 个：1352 通过，0 失败，29 跳过（既有 skip）。
- 合并前 SonarQube 扫描 0 Bug / 0 Vulnerability / 0 Code Smell；合并新增的 Web 代码
  需在 CI 另行复扫。

## v0.2.1 — 2026-12-07

修复批次 + 场景循环工具层。全量评审（bug/健壮性双镜头）→ 修复 → 3 轮开发评审循环
（124 条发现独立复核）→ Web 三级验证全绿（真浏览器集成 20 项 / 设备层 173 项 /
5 个 Web 用例真实模型实跑全 pass）。

### 新功能

- **场景循环工具层**（工具面 26→28）：`auto_flow` 通用跨端引擎（一句话场景 →
  matchScenario 识别 → 端快路径分发 → 失败回退通用 LLM 循环 → until/terminal
  确定性终态停）+ `web_form_flow` Web 表单/问卷自主作答快路径（a11y 树+DOM 锚点、
  下拉先展开再选/校验拦回先补全等确定性护栏、屏外过滤、多路收束计数）；
  YAML 新引擎步 `autoFlow`，S4 问卷用例一句话化（实测 71.5s/29 步）
- **profiles 场景知识包**：questionnaire/form 扩 identify/strategy/terminal/platforms
  字段 + `$ASK_PROFILE_DIR` 自定义目录扫描进自动识别；tap_each_row 视觉模式注入
  profile.strategy（无 profile 时 prompt 逐字节不变）
- 循环原语共享件 `loop-primitives`（截图压缩/until 检测/催促话术），马拉松话术逐字节不变

### 修复

- **全量代码评审修复批次**：session 假通过与会话治理（终态判定/视觉确认/数据集断言/
  判词口径）、device 坐标换算/家族识别/设备边界/Web 脱敏/图像编码、mcp 环境变量泄露/
  孤儿子进程/浮空 promise、cli 平台解析/版本/并发约束/锁原子性/json 输出、
  report 判词口径/日志映射/按值脱敏/循环 import
- **web a11y 树采集勾选态并入 hash**：checkbox/radio checked 入树入 hash，
  消除模型看不到勾选态反复 toggle 的振荡盲区（S4 端到端实测根因）
- **马拉松催促护栏**：状态控件先展开再选 + 翻页前确认必填，消除分页表单
  batch:true 并行误点绕路（153.4s/75 步 → 126.1s/59 步）
- **questionnaire 终态语义**：只留完成页共性文案，移除中间页「提交成功」与
  App 专有「+50 积分」（多阶段流程提前收束根因）

### 重构

- 场景循环三主编排函数职责拆分（行为保持）：runWebFormFlow 285→96 行、
  runGenericLoop 245→106 行、runAutoFlow 回退段去重；护栏/执行/收束各自单一职责段

### 测试

- 新增 scenario-profiles / tools-scenario 等测试文件，全量 1198 项 0 fail；
  test 脚本限定三目录 glob 防误扫 .worktrees
- 多页面问卷长链路示例 fixture（欢迎/同意/分页问卷/全量数据/追评/完成）入库

## v0.2.0 — 2026-12-01

### 新功能

- **Web 平台**（Chromium 先行）：Playwright 浏览器门面 + a11y 树映射（`src/device/web/`），
  `--platform web` 全链路（run/do/ask、lint、doctor、HTML 报告）；公开示例用例 ×3
  （HN 榜单/掘金导航/掘金搜索）；web 豁免 adb 设备清单；设计见
  `docs/superpowers/specs/2026-11-30-web-platform-design.md`
- selector DSL 共享层统一认 `resourceId=` 驼峰（与 `id=`/`resource-id=` 同义，跨端一致）

### 测试

- test(device): 补齐 web action/state 层单测（48 项），与 Android 端测试覆盖对齐；
  注入假 page 记录 mouse/keyboard/evaluate 调用序列，无浏览器依赖

### 已知限制（Web）

- tapEachRow Web 版、弱网档位、Firefox/WebKit、connectOverCDP 实现（接口已留缝）、
  `--parallel` 多 context 并发：首期不做，响亮报错或预期降级

## v0.1.0 — 2026-11-30

首个标记版本：自然语言驱动的跨端 UI 测试 agent 完整落地（Android）。
229 个提交、44 项 feat、103 项 fix 的阶段性快照；单元测试 694 通过 / 0 失败。

### 核心能力

- **用例 DSL**：`aiTap` / `aiInput` / `aiScroll` / `aiWaitFor`（内联时长后缀）/ `aiAssert` /
  `aiQuery` / `aiTapEach`（逐行批量作答）等步骤命令；自然语言即用例，禁裸坐标（lint 强制）
- **混合执行**：显式命令走确定性引擎直执行（0 模型往返），自由任务交 agent 自主决策；
  快路径优先，UiTree 失败一次立刻转 VLM 视觉兜底
- **CLI**：`omnipilot` / `op` 全局命令（npm link 可发布包形态）；
  `run` / `do` / `ask` / `data` / `lint` / `doctor` / `mcp` 子命令；
  多机并发 `--parallel N --devices a,b`，设备独占锁 + shared 读锁
- **设备层（Android）**：adb 双通道（shell / exec-out）、uia2 快通道 + legacy 回退、
  断连自动重连、APP 初始化（force-stop → launch → 清弹窗）、系统弹窗自愈（zh/en）、
  弱网档位切换与收尾还原、屏幕像素签名快通道
- **VLM 坐标适配**：10 个声明式模型适配器（qwen-vl / gpt / gemini / glm / doubao /
  kimi / minimax / hy4 / deepseek 等），CoordinateSpec + Codec 统一编解码，
  思考控制按 family + 端点方言翻译；family 探测缓存
- **证据链报告**：run.json 增量落盘（崩溃留 partial）、每步截图 / 定位策略 / 模型思考 /
  断言判定 / 网络时间线；Vue 3 查看器（总览仪表盘 + 逐步回放 + 双主题）
- **安全**：secret 调用触发 transcript / 会话文件自动销毁、密码框截图遮罩与掩码回读、
  包名白名单校验防注入
- **MCP 桥**：外部工具经 MCP 接入，写操作确认钩子（`--yes` 直通 CI）
- **静态校验**：`omnipilot lint` 9 条规则，行内豁免须附理由
- **会话治理**：上下文压缩（保近摘要远）、动作计划缓存、坐标探测缓存

### 近期修复（本快照收尾阶段）

- fix(cli): 进程级崩溃兜底——unhandledRejection / uncaughtException 清理设备锁与
  共享桥后按码 2 退出，中文归因（含 7 项免真机回归测试）
- fix(device): WebView 壳零面积 bounds 放行口径修正（纯原生树保持严格过滤）
- fix(compat): 堵死 VLM 编造坐标与 ai 步静默空转；马拉松步续作循环
- fix(recorder): SIGINT 路径排空在途截图写盘

### 工程规范

- docs(agents): AGENTS.md 项目工作准则（公共/本地分层）——代码健壮性、
  PR squash 合并、SemVer 发布检查单与 tag 不可变约束

### 已知限制

- iOS / 桌面平台：架构缝已就绪（createDevice 工厂），实现未落地（Web 已落地，见「未发布」）
- 多机并发已实现但未在真实多机环境实测
- 弱网档位依赖设备侧 `/system/bin/net` 脚本（redroid 自带）；uia2 快通道依赖预装 server APK