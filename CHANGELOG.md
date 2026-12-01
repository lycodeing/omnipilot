# Changelog

本项目遵循 [语义化版本 2.0.0](https://semver.org/lang/zh-CN/)。
当前处于 `0.y.z` 初始开发期：DSL / 报告契约尚未对外承诺稳定，破坏性变更升 minor。
变更按 commit type 分组（feat → 新功能，fix → 修复），完整历史见 `git log`。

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