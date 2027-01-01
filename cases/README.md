# cases/ — 稀土掘金验证用例集

> 目标设备：Android 系列为 emulator-5554（Android 15，1080×2400），掘金包名 `com.daimajia.gold`（已登录）；
> Web 系列为本机 Chromium（问卷 fixture 由 `scripts/serve-survey.mjs` 伺服；S5–S19 场景 fixture 由 `scripts/serve-web-scenarios.mjs` 伺服）。
> 两种格式：`*.yaml`（`omnipilot run` 执行）与 `nl-cases.md`（`omnipilot do` / `omnipilot ask` 执行）。
> 分级：简单 3-5 页（S1/S2）、中等 5-10 页（M1/M2）、复杂 10-20 页（C1/C2）。

## 步骤命令

OmniPilot 的步骤 DSL：`ai*` 前缀命令按执行方式分三类——agent 自主（`ai`）、模型判定（`aiAssert`）、引擎直执行（`aiTap`/`aiScroll`/…，0 模型往返）。未知命令装载期报错并提示可用形态。

| 命令 | 执行方式 | 说明 |
|---|---|---|
| `ai` / `aiAct` | agent 自主 | 自由任务，agent 自己决定用哪些工具 |
| `aiAssert` | 模型判定 | 断言，只看当前屏幕可见元素 |
| `aiQuery` + `name:` | agent + 落库提示 | 查询/提取；带 `name:` 时提示写入数据集 |
| `aiWaitFor` + 内联时长 / `timeout:` | 引擎 + 可选判定 | 等画面稳定；有文本条件时再让模型判一次。超时两种写法等效：内联后缀 `- aiWaitFor: 等「热榜」出现 12s`（推荐，单位显式 s/秒/ms/毫秒；引号内的数字+单位是目标文案，不提取）或参数行 `timeout: 12000`（毫秒）；同写时参数行优先并 warn |
| `aiTap` | **引擎直执行** | 定位并点击（等价 tap 工具） |
| `aiInput` + `value:` | **引擎直执行** | 定位输入框并输入（等价 input 工具） |
| `aiLongPress` + `durationMs:` | **引擎直执行** | 长按 |
| `aiKeyboardPress` + `keyName:` / `modifiers:` | **引擎直执行** | 按键（enter/back/home/recent）；组合键 `aiKeyboardPress: ctrl+a` 或 `modifiers: [ctrl, shift]`（web 平台；ctrl 自动映射 ControlOrMeta） |
| `aiScroll` + `direction:`/`distancePct:`/`until:` | **引擎直执行** | 滚动（距离/边界/目标 selector，见下；direction 为内容语义：down=前进） |
| `aiTapEach` + `rows:`/`tap:`/`stopWhen:`/`maxRounds:`/`verify:`/`verifyColor:` | **引擎直执行** | 逐行批量点击（问卷/表单作答；每轮 1 tap + 双信号验证） |
| `autoFlow` + `scenario:`/`until:`/`maxRounds:` | **引擎直执行** | 通用跨端自主流程（等价 auto_flow 工具）：步文本即 goal，自动识别场景加载策略预设，端快路径+通用循环回退，until/终态确定性停 |
| `aiHover` + `target:` | **引擎直执行** | 悬停目标中心（hover 菜单/tooltip 需悬停才进树；web）；目标写在步文本或 `target:` 参数行均可 |
| `aiDialog` + `action:`/`promptText:` | **引擎直执行** | 设定下一次原生 alert/confirm/prompt 策略（accept/dismiss/auto/list；须先设后触发；web） |
| `aiPages` + `action:`/`index:` | **引擎直执行** | 多标签管理（list/activate/close；web） |
| `aiUpload` + `target:`/`filePaths:` | **引擎直执行** | 给 input[type=file] 设置文件（filePaths 内联数组 `[a.txt]` 或逗号分隔；`target:` 指定输入框描述，缺省用页面唯一 file input；web） |
| `aiDownload` + `action:`/`timeoutMs:`/`saveTo:`/`index:` | **引擎直执行** | 下载：wait 等下载事件 / list 列出 / save 另存（web） |
| `aiViewport` + `preset:`/`width:`/`height:` | **引擎直执行** | 响应式视口（mobile/tablet/desktop 或 `375x667`；web） |
| `aiMock` + `pattern:`/`action:`/`status:`/`body:`/`headers:`/`delayMs:` | **引擎直执行** | 网络 mock（Playwright glob；fulfill/abort/clear；body/headers 支持 JSON 字面量；web） |
| `aiStorage` + `action:`/`path:` | **引擎直执行** | 登录态复用（save/load/clear；path 限 run 目录内；web） |
| `uiDump` + `path:` | **引擎直执行** | 落盘 UI 树 XML 取证（c1/c3 在用） |
| `launch` / `terminate` | **引擎直执行** | 启动/强停 App |
| `tap` + `{ x:, y: }` | **引擎直执行** | 坐标点击。**默认禁止**，须顶层 `allowCoords: true`（见下） |
| `net` / `sleep` | 特殊 | 网络档位 / 等待秒数 |

### 坐标点击：`allowCoords` 逃生口

把坐标写进用例违反 2026-09-24 裁定（`docs/DESIGN.md:978`），**默认仍被拒绝**。
确有需要（如绕开 VLM 对"屏幕最底部导航栏"的系统性坐标偏差）时，用例顶层显式声明：

```yaml
name: 学习进行时和每日推荐
allowCoords: true            # 必须写在 steps: / flow: 之前；理由建议写在注释里
flow:
  - tap: { x: 405, y: 2115 } # 底部四标签等分：x ≈ 135/405/675/945，y ≈ 2115
```

- CLI `--allow-coords` 等效，且优先级高于 YAML（YAML 写 `false` 也压得住）。
- 未声明就写坐标步 → **装载期报错**（不再是旧行为：整行被当自然语言任务静默喂给模型，
  点击从未发生却无任何告警）。
- 其他坐标形态命令（`longpress: { x, y }` 等）同样报"未知步骤命令"，不静默降级。
- 模型工具面**不含**坐标工具（`point_tap` 仅引擎直执行用），模型仍被禁止给像素坐标。
- `omnipilot lint` 的 `pixel-coords`（error）对本形态同样生效；声明 `allowCoords: true` 后该用例放行。

**步骤上下文窗口**（顶层 `context:` 键）：保留最近 N 步原文 + 一条确定性"整体描述"（进度/最近步骤/断言计数/已落库数据集/变量），
更早步骤原文折叠删除——上下文不随步数线性膨胀。默认 N=3；`context: all` 保留全部；CLI `--context-steps=<n|all>` 优先。
设计依据见 `docs/CONTEXT-COMPRESSION-RESEARCH.md`（Cline/Claude Code"保近摘要远"共识 + Manus 前缀稳定 + OpenHands 确定性压缩）。

**目标平台**（顶层 `platform:` 键）：当前注册 `android` / `web` / `miniprogram` / `wmpf`；iOS/桌面仍按同一缝扩展。
缺省 android（向后兼容）；CLI `--platform <name>` 优先。未知平台在连接设备前响亮报错（退出码 2），单次 run 不支持混合平台 case。
Web 用 `--platform web`（本机 Chrome/chromium，无需 adb）；小程序使用 `ASK_MP_HOST/ASK_MP_PORT` 或 `--device cdp:host:port` 指向已手动开放远程调试的端点，不自动启动开发者工具。
WMPF（PC 微信小程序）使用 `--platform wmpf` 连接 WMPFDebugger 的 CDP 代理（默认 `127.0.0.1:62000`，可用 `--device host:port` 或 `ASK_WMPF_DEVICE` 指定），小程序由外部 `wmpfctl launch <AppID>` 拉起；多页面 target 需 `ASK_WMPF_APPID` 消歧，`key(home)` 回首页需 `ASK_WMPF_HOME`。
平台决定三件事：设备实现工厂（`src/device/<平台>/`）、L2 系统提示词（`prompts/system.<平台>.md`）、平台知识包（`src/platform/<平台>.js`）。

**混合执行的意义**：`aiTap` 这类显式命令由引擎直接调用对应工具（不经 agent 选工具），更快、更省 token、
结果可复现；`ai:` 保留 agent 自主决策能力。执行后会把 `[engine] aiTap「热榜」→ 成功` 注入上下文，保持 agent 不失忆。

多行参数写法（缩进续行）：

```yaml
steps:
  - aiInput: 搜索框
    value: Android          # 参数
  - aiScroll: down
    distancePct: 75         # 0.75 屏
  - aiScroll:
    until: edge             # 滚到最底部
  - aiQuery: 提取热榜前3名标题
    name: hotlist           # 落库到数据集 hotlist
```

**长任务步：显式 loop 参数**（ai / aiAct 步）。模型对长任务（"逐题作答直到…"）常做一两个动作
就收尾，引擎检测到未完成会按轮催促。新用例**必须用显式参数**声明循环：

```yaml
steps:
  - ai: 逐题作答直到出现提交按钮
    until: text=立即提交    # 终止标记：显式 selector 或可见文本（引擎确定性检测，不依赖模型自报）
    maxRounds: 8            # 催促轮数上限（缺省 10）
    batch: false            # false=逐个处理（缺省）；true=每轮并行处理本屏全部项
```

- `batch` 缺省 false：催促话术按形态分流——并行话术曾把"依次逐个"类任务催成整屏并行误点。
- 不写参数时的**兼容路径**：步骤文本含 直到/重复/逐题/每一题/依次 关键词仍会触发循环
  （批量话术 + 从"直到…「xxx」"提取终止标记）——英文用例不触发，属已知缺陷，仅为存量
  用例保留，新用例勿依赖。

## 用例一览

| 用例 | 级别 | 页面数 | 主验证点 |
|---|---|---|---|
| s1-hotlist.yaml | 简单 | 3-5 | launch、screen、assert_no_crash、tap、swipe、scroll、data_extract(ui)、data_query、screen_diff |
| s2-profile.yaml | 简单 | 3-5 | uitree(clickable)、readText、locate、key(back/home)、截图 |
| m1-search.yaml | 中等 | 7-10 | input(yadb 中文输入+回读)、data_extract(ui)、发现页二级导航、返回链路 |
| m2-tabs-net.yaml | 中等 | 6-10 | net_status、net_profile(容错)、data_store、多Tab巡检、签到区查看 |
| c1-grand-tour.yaml | 复杂 | 12-18 | 全站导航、ui_dump 落盘、data_extract(ai)、页面计数、崩溃监控 |
| c2-data-pipeline.yaml | 复杂 | 12-16 | collection 采集、data_query(orderBy/limit)、data_store(upsert)、terminate/launch、processAlive、secret_get/sms_read 不可用路径、${var} 插值 |
| nl-cases.md | 同上 | 同上 | 同上功能点的自然语言形态（do ×6 + ask ×2） |

## Web 系列（`--platform web`）

> 首期 Chromium 先行；Web 用例与 Android 用例共用同一 DSL 与报告契约，站点核实时点见各文件头注释。

| 用例 | 级别 | 页面数 | 主验证点 |
|---|---|---|---|
| web-s1-hotlist.yaml | 简单 | 3-4 | HN 榜单速览：launch(URL)、aiWaitFor、aiScroll、aiTap 顶部导航、aiQuery 落库、aiAssert |
| web-s2-nav.yaml | 简单 | 4-5 | 掘金首页导航巡检：顶部导航、课程排序 tab、滚动、数据落库 |
| web-m1-search.yaml | 中等 | 5-7 | 掘金搜索全流程：搜索框定位输入、回车、结果类型筛选、数据提取 |
| web-s3-survey.yaml | 复杂 | 6 个页面状态 | 多页面问卷长链路：单选/多选/自定义下拉/滑块/矩阵/文本/日期、全量数据核验（先 `node scripts/serve-survey.mjs 8791`） |
| web-s4-survey-auto.yaml | 复杂（探针） | 6 个页面状态 | `autoFlow` 单条引擎步自主完成同一问卷（对照 S3 的逐步硬编码），终态 until 确定性停 |

> S5–S9 与 S10–S19 均在 `scripts/serve-web-scenarios.mjs` 的本地 fixture 上运行：
> `node scripts/serve-web-scenarios.mjs 8792`（端口 8792，路径名即场景名），再 `omnipilot run cases/web-sN-*.yaml --yes`。

| 用例 | 级别 | 页面数 | 主验证点 |
|---|---|---|---|
| web-s5-admin-crud.yaml | 复杂 | 6 个页面状态 | 后台管理 CRUD：登录校验、表格、弹窗表单校验、自定义下拉、复选、搜索/筛选/排序、`within=` 行内定位、删除确认、分页、空态、退出 |
| web-s6-shop-checkout.yaml | 复杂 | 7 个页面状态 | 电商下单：搜索/分类 tab、SKU 弹窗、数量步进、购物车改量、地址/配送单选、优惠券、金额联动、支付、订单查询 |
| web-s7-auth-session.yaml | 复杂 | 7 个页面状态 | 登录与会话：密码登录/图形验证码错误、短信验证码倒计时、找回密码、会话过期、个人中心改昵称/改密、注销确认 |
| web-s8-rich-editor.yaml | 中等 | 3 个页面状态 | 富文本：contenteditable 输入、工具栏加粗/引用/撤销、字数统计、预览、发布、写新文章 |
| web-s9-dashboard.yaml | 中等 | 1 个页面状态 | 数据看板：KPI、DOM 柱状图、Canvas 饼图（VLM 视觉断言）、筛选联动、刷新、导出 |
| web-s10-dialog.yaml | 中等 | 1 个页面状态 | 原生 confirm/prompt：默认 dismiss、`aiDialog accept`、promptText、`aiDialog dismiss` |
| web-s11-hover.yaml | 简单 | 1 个页面状态 | hover 悬停菜单：悬停前菜单不在树 → `aiHover` 后进树 → 点菜单项 |
| web-s12-keycombo.yaml | 简单 | 1 个页面状态 | 组合键：`aiKeyboardPress: ctrl+a` 全选、输入替换、重置、ctrl+a + delete 清空 |
| web-s13-iframe.yaml | 中等 | 1 个页面状态 | iframe 内嵌表单：不切帧直接 `aiInput`/`aiTap`/`aiAssert`（bounds 已换算主文档坐标） |
| web-s14-upload.yaml | 简单 | 1 个页面状态 | 文件上传：`aiUpload` filePaths 塞 input[type=file]、文件列表、提交 |
| web-s15-download.yaml | 简单 | 1 个页面状态 | 文件下载：点击触发 → `aiDownload wait` 捕获 download 事件（链接 + 按钮两次） |
| web-s16-tabs.yaml | 中等 | 3 个标签页 | 多标签：target=_blank → `aiPages list/activate/close` 切换、关闭 |
| web-s17-viewport.yaml | 简单 | 1 个页面状态 | 响应式视口：`aiViewport mobile/desktop` 切换布局（侧边栏/移动导航） |
| web-s18-mock.yaml | 中等 | 1 个页面状态 | 网络 mock：`aiMock` 500 / 空数组 / clear 复用真实响应 |
| web-s19-storage.yaml | 中等 | 1 个页面状态 | 登录态：`aiStorage save/load/clear`（cookie + localStorage 恢复/清除） |

> Web 平台约束：不支持 `tapEachRow`（响亮报错）、弱网档位；`key` 无 home/recent 浏览器对应物。

## P 系列（参数族用例，2026-10-28 追加）

> 目标：把**每个步骤命令的每种参数形态**至少跑一遍（旧系列覆盖功能点，P 系列覆盖参数面）。
> 对应自然语言形态见 `nl-p-cases.md`（NLP-1…NLP-7）。

| 用例 | 级别 | 页面数 | 参数验证点 |
|---|---|---|---|
| s3-engine-params.yaml | 简单 | 3-5 | aiScroll 四形态（distancePct 50/100、until:edge、direction:up+until:top+max、max:1）、aiWaitFor(timeout)、sleep、aiKeyboardPress(keyName)、launch 文本形态、assert_no_crash(expectedPackage) |
| s4-perception-params.yaml | 简单 | 3-4 | uitree clickable 双对照、locate(strategy/bounds)、readText(selector=text= 与 index=)、screen_diff、wait_idle(timeoutMs)、ui_dump、aiQuery+name 落库 |
| m3-input-action.yaml | 中等 | 7-9 | aiInput(value + 显式 resource-id 定位)、aiKeyboardPress(enter)、aiLongPress(durationMs)、swipe(区域名+durationMs)、data_extract(container+fields)、data_query(select/limit)、引擎失败后 agent 兜底自愈 |
| m4-data-net.yaml | 中等 | 6-9 | net 步骤命令(4g/off 容错)、data_extract(from=index 字段 + mode=ai)、data_query(where/orderBy/select/limit)、data_store(append 与 upsert+key)、${var} 已定义变量插值自检 |
| c3-all-commands.yaml | 复杂 | 16-18 | 全部 14 种步骤命令各至少一次；launch 文本/appId 双形态、terminate、screen(前台取证)、home/enter/back 键、read(re: 匹配)、uiDump、aiAct、secret/sms 不可用路径 |
| c4-collection-pipeline.yaml | 复杂 | 10-14 | collection(key 主键去重+max 上限+容器粒度退化补采)、data_query 倒序/精确 where、跨数据集 extract→query→upsert→复查流水线、terminate(packageName 参数形态) |

## P 系列验证矩阵（2026-10-30 全量回归，deepseek-v4.1-flash，步骤上下文窗口默认开启）

| Case | 结果 | 耗时 | 断言 |
|---|---|---|---|
| s1-hotlist | **pass** | 287s | 3/3 |
| s2-profile | **pass** | 142s | 2/2 |
| s3-engine-params | **pass** | 117s | 2/2 |
| s4-perception-params | **pass** | 126s | 2/2 |
| m1-search | **pass** | 272s | 2/2 |
| m2-tabs-net | **pass** | 299s | 5/5 |
| m3-input-action | **pass** | 229s | 2/2 |
| m4-data-net | **pass** | 179s | 2/2 |
| c1-grand-tour | **pass** | 930s | 4/4 |
| c2-data-pipeline | **pass** | 676s | 1/1 |
| c3-all-commands | **pass** | 657s | 4/4 |
| c4-collection-pipeline | **pass** | 455s | 3/3 |

> 注：掘金在 x86_64 靠转译层运行，随机 native 崩溃属环境硬限制；按 pm clear 重置稳定窗口分轮重试后全绿。

## NL 形态验证矩阵（2026-10-28，历史轮次）

| Case | 模型 | 结果 | 耗时 |
|---|---|---|---|
| NLP-1（简单） | deepseek-v4.1-flash | **pass** | 366s |
| NLP-4（中等） | glm-5.3-flash | **pass** | 1200s |
| NLP-5（复杂） | qwen3.8-flash | fail（环境崩溃） | 1288s |
| NLP-7（ask 只读） | qwen3.7-plus | **pass** | 17s |

> **覆盖边界**：NLP-2/NLP-3/NLP-6 的 NL 形态未单独跑过——其功能面由对应 YAML 等价形态
> （s4/m3/c4，上表 10-30 全绿）覆盖（见 nl-p-cases.md 说明：两种形态验证同一功能面）。
> NLP-5 的 fail 为环境崩溃（10-28 已归因），其 YAML 等价形态 c3 于 10-30 pass。


## 外部框架语法兼容

支持直接跑其它框架风格的 YAML 用例，兼容点：

| 外部写法 | 本 kit 行为 |
|---|---|
| 顶层 `flow:` | 等价 `steps:`（装载器别名） |
| `sleep: 3000`（毫秒）— `flow:` 外部框架形态 | 保留兼容：值 >100 按毫秒换算为秒（3000→3s），并 warn |
| `sleep` — `steps:` 形态 | 直接写**秒**（`- sleep: 2`）；值 >100 视为秒/毫秒歧义，**装载期报错**。毫秒须用显式参数行：`- sleep:` 换行写 `ms: 3000`（=3s；非法 ms 值仅 warn、不报错） |
| `ai:` 步挂 `timeout: 300000` | 参数保留但忽略（仅 aiWaitFor 支持 timeout），装载期 warn；整 run 时长由 `--timeout` 控制 |
| aiWaitFor 用直引号 `'热榜'` | 选择器提取支持直引号（与「」/“”同等待遇） |
| aiTap 描述性视觉目标（"屏幕顶部导航栏中的'热榜'标签"） | 引擎定位 MISS 后**自动降级一轮视觉接地**：附当前屏压缩图让 agent 看屏点击 |
| aiTap→aiWaitFor→aiAssert 序列 | lint 的 assert-after-click 规则认 aiWaitFor 为等待分隔，不再误报 |

本目录只保留掘金公开示例，其它 App 的业务用例不入库。

已知边界：长任务步（单步 `ai:` 内含多轮工具调用，如连续作答直到出现提交按钮）
受全局 `--timeout` 约束，建议此类用例 `--timeout 600` 以上。
## 环境注意事项

- 本模拟器为 google_apis 镜像，**没有 redroid 的 `net` 命令**：`net_profile` 返回 `ok=false` 属预期，用例按容错设计。
- `secret_get` 未配置 `.ask/secrets.json` 时走 `SECRET_UNAVAILABLE` 路径（C2 验证该安全边界）；
  `sms_read` 设备层未实现 readSms/readNotifications，同样优雅降级。
- 断言遵循 lint 规则：不写"已进入XX页"、不用全称量词/颜色词，点击后先等稳定再断言。

## 覆盖边界（明确不适用/未覆盖的功能点）

- `--parallel N`：Android 本机仅 1 台设备（emulator-5554），并发跑批不适用；设备独占锁 `.ask/locks/` 已在矩阵跑批中实际生效。小程序按规范化 CDP runtime 独占，同端点 case 始终串行；WMPF 按代理 `host:port` 作 serial 独占；不同端点的多项目隔离均待真机验收，不以多开 IDE 为并发基础，大规模跑批优先多 runner/云测。
- VLM 视觉接地：配置 ASK_MODEL_* 后 `run` 下**默认启用**（aiTap MISS 自动降级，用主模型看图接地，已验证为外部框架兼容点）；
  `run` 下 `--vlm-locate` 已无额外作用，该 flag 只对 `ask` 生效——`ask` 默认不带视觉兜底，显式加上才给 `locate` 接入。
- 会话策略 `--keep/--fresh/--continue/--session`：矩阵用默认 `--keep`；secret 强制不落盘（§9.1）已由 C2 实测触发。
- MCP 桥：`mcp.json` 交付默认空 servers，`mcp list/check` 已验证命令路径，桥接工具注册/调用路径未验证。
- minimax 模型：网关（u2a/uni2api）的 minimax-m3.1-flash 在工具结果回传后的续轮返回空响应（多种消息格式均复现），
  属网关侧缺陷，agent 循环不可用；纯对话与首轮工具调用正常。

## CLI 功能点验证记录（2026-10-27 本机实测）

```bash
node bin/ask.js doctor --device --model     # OK device / OK model
node bin/ask.js lint cases/*.yaml --strict  # 0 findings
node bin/ask.js mcp list                    # mcp.json 无 server 配置
node bin/ask.js data list                   # 数据集清单（hotlist/search_android/...）
node bin/ask.js data show hotlist           # 行级数据 + _id/_ts/_run/_step 元数据
node bin/ask.js data query hotlist --where "rank>5" --limit 2   # where 过滤
node bin/ask.js data export hotlist --format csv                # CSV 导出
node bin/ask.js ask "..."                   # 只读问答（真模型+真设备）
```
