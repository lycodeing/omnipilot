# Changelog

本项目遵循 [语义化版本 2.0.0](https://semver.org/lang/zh-CN/)。
当前处于 `0.y.z` 初始开发期：DSL / 报告契约尚未对外承诺稳定，破坏性变更升 minor。
变更按 commit type 分组（feat → 新功能，fix → 修复），完整历史见 `git log`。

## v0.5.0 — 2027-01-01

Web 浏览器能力补齐（10 项）、基础本地工具（4 个）与报告 YAML 步级展示。

### 新增

- **Web 浏览器能力**：设备门面 / 工具面 / DSL 接入 `hover`、`dialog`、`pages`、`upload`、`download`、`viewport`、
  `route`、`storage_state`、`frames` 9 个工具与 `key.modifiers` 组合键。
  - `dialog` 一次性策略窗口（accept/dismiss/promptText/list/auto）；`pages` 多标签 list/activate/close，新标签自动登记；
    `upload` 多文件一次性 `setInputFiles`（allowRoots + realpath 防符号链接逃逸）；`download` wait/list/save 游标消费；
    `viewport` mobile/tablet/desktop/自定义；`route` context 级网络 mock（fulfill/abort/clear/delayMs）；
    `storage_state` save/load/clear（`setStorageState`）。
  - iframe 节点坐标换算为主文档坐标（几何匹配优先配对、嵌套帧累加、zoom≠1 修正），iframe 内元素无需切帧直接操作。
  - 新增 `cases/web-s5-admin-crud.yaml` ～ `web-s19-storage.yaml` 共 15 份场景用例、17 个本地 fixture、
    `scripts/serve-web-scenarios.mjs` 伺服，以及 `skills/web-browser-capabilities.md` 使用套路。
- **基础本地工具**：`get_time` / `random` / `uuid` / `calc` 纯本地计算，不依赖设备；`LOCAL_ONLY_TOOLS` 跳过取证截图。
- **报告 YAML 步展示**：侧边栏按用例 YAML 步展示（序号 / 命令名 / 参数 / 耗时，多工具步可展开），步骤结果与提取结果落盘
  （run.json 新增 `caseStepResults` / `caseStepIndex`，旧报告退回工具步视图）。
- **报告契约**：新步骤类型的词表标签、图标分类与回放动作编排（hover / upload / dialog 等）。

### 修复

- Web 评审修复：数字键 `Digit*` 映射、带引号 JSON 参数解析、iframe 几何配对、多文件上传、storage_state
  改用 `setStorageState`、route 作用域改 context 级、testid 选择器、iframe zoom 修正。
- 二轮复查：`aiHover` / `aiUpload` 的 `target:` 参数行生效；路径约束收敛为共享 `path-guard.js`；
  组合键解析统一 `parseKeyComboText` 并清理死代码；文档 / 注释数量与语义对齐。
- 断言质量：断言输入图 900 → 1400px、压缩质量 70 → 82，消除表格小字误读。

### 测试

- 全量单测 `node --test`：1710 项 / 1671 通过 / 39 跳过 / 0 失败；真浏览器集成 27/27；
  S5–S19 端到端全部通过，`cases/web-s*.yaml` lint 0 findings。

## v0.4.3 — 2026-12-21

微信小程序适配器遗漏逻辑集中修复：滚动方向、输入脱敏、长按触控、写动作基线、等待超时、手势与导航缓存。

### 修复

- **滚动与手势**：小程序 `scroll` 支持中文方向描述（向上/向下/向左/向右），不再静默兜底成 `down`；
  `swipe` 校验起终点纵向偏差，前置异常与手势层失败统一结构化返回，并在滑动后轮询等待异步渲染变化。
- **隐私与输入**：`data=` 深层脱敏超限返回 `[Truncated]` 不再原样返回，补充
  `email`/`openid`/`unionid`/`address` 等敏感 key，共享引用不再误标 `[Circular]`；长按增加渲染层
  合成 TouchEvent 路径并保留 IDE 鼠标兜底，投递未知时不二次触发；输入框 placeholder 参与定位（密码框置空）。
- **状态与超时**：`longPress`/`inputText`/`key`/`launch`/`swipe` 写动作后统一失效
  `lastTreeHash` 滚动基线；`waitIdle` 资源/网络读取与滚动位置读取受超时预算约束。
- **CDP 与导航**：`CDP_SEND_FAILED`/`CDP_SOCKET_NOT_OPEN` 读命令重连重试；逻辑层重连重置网络跟踪
  可用态；`ensureRenderTarget` 在路由与页面栈深度未变时短路 `/json/list`，路由变化、同路由压栈
  或导航 API 后重新探测；坐标映射 clamp 上界改为 `vw-1`/`vh-1`。
- **工具与提示词**：页面路径校验抽为共享模块并放宽为不强制字面 `pages/`（支持
  `packageA/foo/index`）；同步小程序 `input` 默认清空语义及 `key`/`launch` 平台工具描述。

### 测试

- 新增小程序审计修复回归测试；全量 `npm test`：1635 项 / 1606 通过 / 29 跳过 / 0 失败。

## v0.4.2 — 2026-12-21

WMPF 平台功能补齐与断言强制截图、最近一轮代码评审问题统一修复、PR 门禁加固，以及报告与提示词口径修正。

### 修复

- **WMPF**：`input` 默认先全选清空再输入；密码框回读按等长掩码返回，明文不进入上下文与报告；
  视口每次从当前渲染层读取（换页不复用旧尺寸），暴露 `vlmCache` 并在 `invalidateCache` 同步清空；
  只读命令超时或断连时主动关闭失效连接后重连；`scroll` 拖拽终点钳制在视口内；
  `wait_element` / `wait_any_element` 超时保留最后一次读取错误。
- **断言必须基于截图**：`aiAssert` 判定前必须取得当前屏幕截图，截图或压缩失败、chat 兜底截图失败
  均以步骤 `error` 收口，不再无图猜测判定；同步系统提示词断言口径。
- **Web / 动作校验**：展开/收起类目标的 `verifyEffect` 以动作前树 hash 为基线，避免动作已生效后
  重定位二次点击；上传文件增加 `realpath` 校验，阻断允许根内符号链接指向根外路径，文件不存在显式报错。
- **小程序**：`swipe` 滑动前记录树 hash 基线，修复 `changed` 恒为 false；渲染层写命令（清空按键、
  文本插入、回车、合成点击/滑动、页面滚动）统一投递语义——仅确认未发出时重连重试，投递未知抛
  `ACTION_COMMIT_UNCERTAIN` 不重放；合成点击投递未知时不再补发 IDE click。
- **CLI 设备**：`wmpf` 平台支持默认端点 `127.0.0.1:62000`、`ASK_WMPF_DEVICE` 发现与
  `wmpf:host:port` 运行标识归一。
- **报告**：合并多份报告时总时长与模型往返总账跨组汇总，各执行组挂所属 run 时长，
  总览耗时环图、标题与侧栏分组耗时口径一致。
- **CI 门禁**：补齐 PR 审批门禁工作流与必需状态检查；受保护路径检查覆盖重命名前后路径；
  审批判定收敛为单一实现，collaborators 接口不可用时 fail-closed；`pull_request` 事件下
  门禁脚本从 base commit 检出运行，避免 PR 篡改门禁逻辑。
- **其他**：修正短信解析 Tab 转义；lint 精确匹配 `allowCoords` 键名，裸像素坐标对恢复逗号要求
  避免数字误报；稳定 JSON 序列化按 `JSON.stringify` 口径省略 undefined/函数并保证输出合法 JSON；
  用例快照指纹改用 sha256（仍取前 10 位）。

### 文档与工程

- README 重写为项目介绍并美化；更新 WMPF 平台状态、端点前置条件与案例说明。
- 新增评审修复回归测试；全量 `npm test`：1618 项 / 1589 通过 / 29 跳过 / 0 失败。

## v0.4.1 — 2026-12-20

Agent 调用过程的效率优化（系统提示词净化、动作后附图、final 提前结束、上下文治理攒批改写）、
两处显示/诊断修复、一轮全量代码评审的修复（窗口折叠边界、final 成功判据、落库目标校验等），
以及 Android 中文输入 yadb 推送路径修复。

### 性能

- **资源加载边界**：测试 agent 不再加载运行机器的编码助手环境——全局与项目的 AGENTS.md、
  全局技能（含与包内技能同名的全局技能）、settings.json 登记的扩展包（实测系统提示词 52.9KB 里
  46.6KB 来自这些，全局扩展还把 subagent 工具注册进了测试 agent）。系统提示词 52.9KB → 7.7KB，
  技能 30 → 2（只留包内），工具 29 → 28。
- **动作后附图**：动作/等待类工具（tap/key/input/swipe/scroll/long_press/wait_element/
  wait_idle/launch/terminate）的结果附动作后的截图，与取证共用同一次截屏；模型不必再调
  screen（实测一次运行 10 次 screen 占总耗时 15%）。web/wmpf/miniprogram 默认开（平台包
  fastUi），android 默认关（adb 截屏慢，ASK_ACTION_SHOT=1/0 可覆盖）；同轮并行多个调用只给
  最后一个会附图的调用附；screen 工具入档复用自己截的图。
- **final 提前结束**：可确认目标达成的工具（wait_element/wait_idle/data_store/data_extract/
  data_query/auto_flow/tap_each_row/web_form_flow）加可选 final；成功且带 final 时结果带
  terminate:true，SDK 循环直接结束，不再发收尾轮（实测 11 轮 25.7 秒、占 13%）；失败照常继续。
  成功判据排除未完成/未达成：done:false、data_extract 提取 0 行或剔除全空行、带 warning 都不算成功；
  aiAssert 不走 final 提前结束（断言交付物是判定文本）；aiQuery(name) 的 final 若非落库调用命中，
  仍校验结果已落到该数据集。
- **上下文治理攒批改写**：图片剪枝与步骤窗口折叠攒到两倍阈值再一次性处理（提示词缓存按前缀
  命中，历史深处每改一次、其后缓存全失效）；折叠历史工具轮时直接删掉 toolCall 消息（有正文只留
  正文），不再转写成「[调用工具 …]」/「此前已执行的工具调用：…」这类会被模型照抄的调用样式文本；
  窗口折叠按投影幸存条数（每步消息 id 集）取保留边界，折叠删掉 toolCall/toolResult 后仍准确
  （原始 delta 求和会越界、欠折叠）。
- **平台工具面裁剪**：web/wmpf/miniprogram 不给在该平台必然失败的工具（net_profile、sms_read、
  wmpf 的 launch/terminate、小程序的 terminate、非 web 的 web_form_flow）；wait_element 默认
  超时轻量平台 6 秒、android 10 秒。
- **步首附图复用 / 断言附图 JPEG 化**：上一步刚附过画面且 ≤1.5s 时步骤开始直接复用；断言输入图
  给模型的那份改用压缩器按体积选格式（PNG 单张 ~240KB → JPEG ~56KB），入档仍是 PNG。

### 修复

- **控制台逐步耗时/标记**：打印本步墙钟时长，不再是最后一个工具步的耗时（24 秒的 ai 步曾显示
  337ms）；✓/✗ 按步骤最终结果判定（步内最后一个工具步失败但步骤 pass 不再误标 ✗）。
- **模型接口报错显式化**：接口报错（stopReason=error）打日志并判 run 终态 error，不再被当成
  「模型空轮」重试 3 次后继续；transcript 的 agent_turn 补 errorMessage。
- **「只说不做」彻底治理**：折叠历史工具轮时直接删掉 toolCall 消息（上下文里不再有可照抄的调用
  样式文本）；判定改为措辞无关——正文出现「工具名 + 参数括号」（如 tap({"target":"x"})）或动作步
  零工具却声称「已点击/已打开…」即纠偏；`ai`/`aiAct` 步纠偏后仍零工具一律判失败（不再静默通过；
  `BLOCKED:` 是合法逃生口且只认行首，正文夹带不算）；`aiQuery` 带 name 催报后仍未把结果落到
  指定数据集（按 data_store/data_extract 的实际目标名核对，写错名/漏传 name 不算）同样判失败；
  `final` 命中发生在纠偏轮时不再多催一轮（v3 实测多花一轮的回归）。
- **工具执行串行化**：模型可见工具统一 `executionMode: 'sequential'`（同批调用按序执行、不再并行），
  批次附图「只给最后一个」、final 命中与步骤耗时的记账不再有并行竞态；观察截屏计入所在步骤耗时。
- **非 recorder 路径与报错**：`ask` 只读路径不做动作后观察图、screen 结果不挂原始 buffer；
  `ask` 的模型接口报错与 run 共用 `assertModelOk` 显式失败；aiWaitFor 中途异常以 error 收口并写原因。
- **提示词同步**：规则 1/4/7c/7d 与行为对齐——动作后附图可能已带（不必再调 screen）、网络任务仅当
  工具面提供 net_profile、final 仅标在成功即代表达成的工具且同轮多调用须全部带 final 或单独一轮、
  没调工具不算执行（只读确认带 final 或 BLOCKED；aiQuery(name) 须落库且 name 写对）。
- **Android 中文输入（yadb 推送路径）**：yadb 默认本地路径少退一层（解析成 `src/vendor/yadb`，
  文件不存在），首次自动推送永远失败——设备上没有预置 yadb 时中文输入静默失败
  （`inputText` 返回 `ok:false` / `readBack:null`）。修正为包根 `vendor/yadb`，
  `package.json` 的 `files` 补上 `vendor/`（缺包时安装后同样不可用）。

### 测试

- 新增 session-resource-loader、tools-observation、tools-completion 测试；run-loop 补
  final、步首附图复用、断言附图 JPEG、墙钟日志、接口报错失败、「只说不做」清零失败等用例。
- device-input 补两条守卫：yadb 默认本地路径必须存在且位于包根 `vendor/` 下、打包清单必须含 `vendor/`。
- 全量 `npm test`：1572 项 / 1543 通过 / 29 跳过 / 0 失败（跳过项均需真机或真浏览器）。

## v0.4.0 — 2026-12-19

WMPF（PC 微信小程序）平台接入、小程序横向手势，Web/Android 评审修复与插件集成面，
以及设备层正确性、证据链路、报告模型耗时与测试卫生的加固。

### 新功能

- **WMPF 平台（PC 微信小程序）**：新增 `wmpf` 设备平台（`src/device/wmpf/`、`src/platform/wmpf.js`、
  `prompts/system.wmpf.md`），经第三方 WMPFDebugger 代理的标准 CDP 接入 PC 微信 Linux 小程序：
  iframe 渲染层 DOM 树感知、CSS 视口坐标、渲染层合成 TouchEvent 动作（tap/longPress/swipe）与
  `Input.insertText` 输入回读；不接 appservice 逻辑层（`data=` 显式降级 ok:false）；
  `key(home)` 走 `wx.reLaunch` 一键回首页（`ASK_WMPF_HOME`），enter/back 直达渲染层；
  CDP 断线自动重连 + 命令级重试。感知层复用 miniprogram 的 DOM 遍历与树转换模块。
- **小程序横向手势**：`scroll` 新增 `left`/`right` 方向；`swipe` 横向拖拽与 tap/文本输入改走渲染层
  合成 TouchEvent，修复 IDE 输入桥丢弃 press+move 拖拽序列、uni-app `@tap` 不响应 IDE click、
  `Input.insertText` 到不了渲染层原生 input 等问题；`ASK_MP_PROJECT_PATH` 支持多项目窗口消歧。
- **插件集成面（PR #7）**：新增进度事件流 `--events [stdout|stderr|file]`，NDJSON 逐行发
  run_start / step_start / step_end / assert / network / rollback / run_end，协议带 `v/runId/seq/at`，
  事件脱敏后发出、写入失败静默降级不阻断 run；run.json 顶层新增用例快照指纹
  `caseSnapshot{source,sha,stepCount,steps}`（sha 只覆盖 `steps[]`，改名/注释/空行不改指纹，缺省不落键）。
- **Web 平台增强**：输入框按 placeholder 定位（含「只有 placeholder」「label+placeholder」两种形态）、
  文件上传（Playwright `setInputFiles`，默认工作区相对路径约束 + 多控件歧义报错）、
  侧边栏展开/菜单语义、截图遮罩修复、输入回读与定位顺序优化、`aiWaitFor` 稳定判定加变化观察窗口。

### 修复

- **run-loop 伪执行纠偏**：模型把上下文里折叠的工具轮渲染格式当调用语法照抄进正文并宣称已执行，
  动作步零工具记账也曾判完成；现在零工具执行且正文含伪调用时先纠偏催促，纠偏耗尽判 `engineFailed`
  并留证，零断言用例不再假通过。
- **Web / run-loop 评审修复**：`aiWaitFor` 证据核对假通过（否定动词残留、词尾只剥一个、失败页命中成功词、
  启发式词无字面证据）与上传沙箱 Windows 反斜杠路径绕过；label 文本定位输入框优先可点控件、
  不可点缓存 hint 失效重选；定位 MISS/等待不假通过；「等待X完成」按「等待」优先抽取，避免得到「待X」，
  input 工具 details 透传 error 诊断。
- **Android**：uni-app WebView 空回读按焦点兜底放行，但兜底限定 WebView 壳内，原生控件假成功防线
  不被绕过；`input` 响应透传 `verified`/`strategy`。
- **设备层 dump**：legacy dump 三通道加时间维度重试（600/1500ms 渐进退避）；慢失败下间隙不占预算、
  补试轮保留 500ms 地板，保证重试真正发生且超支有界。
- **断言图**：改用 640 宽 PNG，避免 Web 1280 视口被缩到 320 或 JPEG 压缩丢失小字。
- **代码质量**：清理 SonarQube 全部 bug/漏洞/异味（正则改手动解析、弱哈希换 sha256、Promise 显式处理）。
- **测试**：临时目录清理容忍异步写入未落盘，消除 ENOTEMPTY flaky。
- **设备层正确性**：WMPF 写命令投递结果未知（命令可能已送达、只是响应丢了）时不再自动重发，
  抛 `ACTION_COMMIT_UNCERTAIN` 交上层裁决，对齐小程序的 delivery 三态；触摸兜底在 press 投递未知时
  补发 release 释放按下态。小程序门面自报 `platform`，报告端据此识别 miniprogram/wmpf 舞台；
  web/wmpf 的 `screenDiffHash` 强制 fresh 取树，避免缓存吞掉画面变化。
- **证据链路**：`run` 把三层提示词 `contextLayers` 写入 run.json（此前装配了但没登记）；
  `ui_dump` 落盘后登记到 `artifacts.uiDumps`（此前文件写了但不记账，平台侧无从得知）。
- **报告模型耗时**：修复「模型往返」几乎恒为 0 的两层原因。`aiAssert` 此前等模型判定完成才记账，
  一次数秒的断言显示 0～1ms；现在从步骤开头开记，覆盖判定输入截图、模型判定与催答兜底，判定过程
  抛错以 `error` 收口。agent 每轮调工具前的模型耗时此前不落在任何步骤上（实测一次 117 秒的运行
  模型调用合计 68.2 秒，报告显示 2ms）；现在 `RunRecorder.recordModelTurn` 记账，数据源为 agent
  每轮响应的 `durationMs` 与小模型 HTTP 调用的墙钟耗时，落到 `steps[].modelMs`（步骤计时窗口外的
  部分另记 `modelOutsideMs`）与 run 级 `modelStats`。报告与页面读取新字段：耗时分析环图改为
  「模型往返 / 引擎操作 / 等待 / 其他开销」四段、各段之和等于总时长，步骤详情显示模型往返，
  总览显示模型调用次数与合计；旧报告沿用按类型归类的口径渲染不变（契约 §7 已登记）。
- **文档**：README 平台表补 WMPF、示例数与测试数对齐实测；平台清单注释补 wmpf；小程序提示词
  纠正「不支持 `swipe`」（已支持横向拖动）；`--vlm-locate` 说明纠正为只对 `ask` 生效。
  `docs/` 未入库时文档对账与 mermaid 校验不再报错。

### 重构

- WMPF 适配器分层拆分：766 行单闭包 → constants / util / targets / render-scripts / session /
  gestures / input 7 模块，门面只做装配。
- tools 公共代码去重：JSON 围栏解析抽公共模块、文档对账计数逻辑合并。
- `scenario.js`（1335 行）把 Web 快路径迁出到 `web-form-flow.js`，通用引擎回到 672 行。
- 删除 run.json 里恒空的 `extracts` 字段与 `setExtracts`（契约 §7 已登记）。

### 测试

- 全量 `npm test`：1523 项 / 1494 通过 / 29 跳过 / 0 失败（跳过项均需真机或真浏览器）。
- 新增 recorder-model-turns（模型往返归属、agent 与小模型两条采集接线）、donut-data（环图四段
  与总时长对平）测试；补 aiAssert 耗时覆盖模型判定、抛错以 error 收口的回归用例。
- 新增 device-wmpf、recorder-events、session-case-snapshot 等测试；补慢失败 dump、CDP 重连、
  伪执行纠偏等回归用例。
- 新增 device-stage（报告端舞台识别）、session-evidence-wiring（证据链接线）、WMPF 投递三态等测试。
- 临时目录清理根因修复：新增 `cleanupDirAsync`，删目录前先排空 RunRecorder 的在途写盘；
  此前 7 个测试文件直接 `rmSync`、16 个有临时目录却不清理，现在全量跑完零残留。
- `device-facade` 用 mock 时钟取代真实等待：单文件 71.7s → 1.7s，全量 78s → 43s。
- 抽取共用假件 `test/helpers/fakes.js`；viewer 测试在依赖缺失时明确跳过。
- 新增 GitHub Actions CI（push 到 main 与 PR：安装依赖、构建 viewer、全量测试）；
  sonar 把 `report/` 下的测试目录登记为测试代码。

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