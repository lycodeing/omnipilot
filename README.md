<div align="center">

# OmniPilot

**像用户一样操作，像工程师一样验证。**

自然语言驱动的跨端 UI 测试 agent<br/>
一套用例 DSL · 一个 agent 循环 · 一条证据链报告

[快速上手](#-快速上手) · [用例示例](#-用自然语言写测试) · [跨平台](#-跨平台一套-dsl) · [步骤命令表](./cases/README.md) · [报告契约](./report/CONTRACT.md)

![Node](https://img.shields.io/badge/node-%E2%89%A522-339933?style=flat-square)
![Platform](https://img.shields.io/badge/Platform-Android_%E2%9C%85_%7C_Web_%E2%9C%85_%7C_%E5%B0%8F%E7%A8%8B%E5%BA%8F_%F0%9F%9A%A7_%7C_WMPF_%F0%9F%9A%A7_%7C_iOS_%F0%9F%93%8B-00a8f0?style=flat-square)
![Tests](https://img.shields.io/badge/tests-1494_%7C_0_fail-brightgreen?style=flat-square)
![Agent](https://img.shields.io/badge/agent-Pi_SDK_1.6-8a2be2?style=flat-square)

</div>

---

## 🎯 回到 UI 测试的本质

传统自动化把断言绑在代码结构上：`resource-id` 一改、布局一调，用例就碎。
而用户从不关心控件树——他们只看屏幕上**有什么**、点下去**发生了什么**。

OmniPilot 让测试回到用户视角：

> **观察屏幕 → 按可见元素行动 → 验证用户所见**

视觉模型负责"看懂"，确定性引擎负责"快与稳"，每一步都留下可回放的证据链。

- ✍️ **自然语言即用例** — `aiTap: 热榜`、`aiAssert: 页面显示热榜列表`，不写选择器也能跑
- ⚡ **混合执行** — 显式命令走引擎直执行（0 模型往返），自由任务交给 agent 自主决策；快路径优先，失败一次立刻转视觉兜底
- 🎬 **证据链报告** — 每步截图、定位策略、模型思考、断言判定、网络时间线，全部落 run.json，HTML 查看器逐步回放

## ✍️ 用自然语言写测试

一份 YAML 就是一段用户旅程：

```yaml
name: 热榜速览与数据提取
steps:
  - ai: 启动稀土掘金App，等待首页加载稳定
  # 引擎直执行：语义定位并点击
  - aiTap: 热榜
  # 内容语义：down = 前进
  - aiScroll: down
    distancePct: 80
  - aiQuery: 提取当前屏热榜条目（排名 + 标题），存为数据集 hotlist
    name: hotlist
  - aiAssert: 数据集 hotlist 中至少有3条记录且每条标题文本非空
```

不想写 YAML？命令行三种姿势，按意图选：

```bash
# 只读问答：不点击、不输入
omnipilot ask "现在屏幕上是什么页面？"
# 自然语言任务：agent 自主决策
omnipilot do "打开掘金看看热榜前3名，存到数据集 hotlist"
# YAML 用例：可复现、可并发
omnipilot run cases/s1-hotlist.yaml --yes
```

> 短别名 `op` 等效（`op run …`）；未全局安装时用 `node bin/ask.js <子命令>`。
> 仓库自带 [17 份公开示例](./cases/)（掘金 Android × 12 + Web × 5，简单 3-5 页 → 复杂 10-20 页分级），
> 覆盖全部[步骤命令](./cases/README.md)：`aiTap` / `aiInput` / `aiScroll` / `aiWaitFor` / `aiAssert` / `aiQuery` / `aiTapEach`（逐行批量作答）等。

## 👁️ 视觉定位，确定性验证

**看屏行动** — icon-only 按钮、自定义控件、WebView 内容，没有选择器也能定位。
VLM 坐标策略按模型家族适配（10 个声明式适配器：`default` 兜底 + qwen-vl / qwen-legacy / gpt / gemini /
doubao / kimi / minimax / deepseek / tencent-hy，GLM 等未特化家族走 default），
坐标一律由设备层按实际分辨率换算，**用例禁止写像素**（lint 强制）。

**点击效果校验** — 逐行作答（`aiTapEach`）每次点击做双信号验证：UI 树 hash 变化 **或** 目标像素变为选中色，
任一成立才算生效；连续无响应判定渲染器挂死，及时报错不空转。常规 `aiTap` 只在「展开/收起」类目标上
做点击后树 hash 校验，未生效会重定位再点一次——不把局部机制说成全量保证。

**断言可解释** — `aiAssert` 返回结构化判定（passed + 中文原因），
报告里能看到"为什么断言成功/失败"，而不只是一个红绿灯。

## 🌐 跨平台：一套 DSL

平台无关资产是**用例 DSL + agent 循环 + 报告流水线**；平台差异全部隔离在设备层适配器
（`createDevice({ platform })` 工厂分发）。新增一个平台 = 实现一个适配器 + 注册一行，用例与报告零改动。

| 平台 | 感知通道 | 操作通道 | 状态 |
|---|---|---|:---:|
| **Android** | `screencap` + uiautomator2 / legacy dump 双通道 | `input tap/swipe/text`、`am`/`monkey` | ✅ |
| **Web** | 页面截图 + a11y/DOM 树（Playwright，Chromium 先行） | `mouse.click/wheel`、`keyboard.insertText` | ✅ |
| **微信小程序** | CDP 渲染层 DOM 树 + 逻辑层页面状态 + CSS 视口截图 | 渲染层合成触摸（tap/swipe）+ IDE 输入桥；页面路径导航 | 🚧 |
| **WMPF（PC 微信小程序）** | CDP 渲染层 DOM 树（iframe 内）+ CSS 视口截图（不接 appservice 逻辑层） | 渲染层合成 TouchEvent（tap/swipe）+ `Input.insertText` | 🚧 |
| **iOS** | XCUITest 截图 + 元素树（WDA / Appium） | W3C Actions | 📋 |
| **桌面** | 屏幕截图 + 控件树（UIA / AXAPI / AT-SPI） | 键鼠事件注入 | 📋 |

<sub>✅ 已落地 · 🚧 已接入/探针通过，端到端与系统回归待稳定 · 📋 规划中</sub>

> **Web ✅ 验收**（2026-12-01）：首期 3 份公开示例用例（HN 榜单/掘金导航/掘金搜索）端到端断言全过，
> run/do/ask 三模式、lint、doctor、HTML 报告回放均验证；真浏览器集成测试 20 项全绿
> （含 dumpTree P95<500ms、SPA identity 锚、密码脱敏、swipe 手势时长）。
> 后续 v0.2.1 增补问卷长链路示例（web-s3/s4），5 份 Web 用例真实模型实跑全 pass。
> 首期范围 Chromium 先行；不做项：tapEachRow Web 版、弱网档位、Firefox/WebKit、
> connectOverCDP 实现（`--cdp` 接口已留缝）、`--parallel` 多 context 并发（响亮报错）
> （详见下方「能力前置条件」Web 段与设计文档 §7 不做清单）。
>
> **微信小程序 🚧**：CDP 真机探针 P1–P6 已通过（三 target、四页树、tabBar 几何、输入回读、
> 截图空间）；端到端用例已完成导航/滚动/断言主链，受网关偶发空响应影响尚未全量稳定。
> 单项目严格串行，只有不同 CDP 端点才形成独立 runtime。
>
> **WMPF（PC 微信小程序）🚧**：经第三方 WMPFDebugger 代理的标准 CDP 接入 PC 微信 Linux
> 小程序；已在「i龙岗」小程序实跑验证——深页面 `key(home)` 一键回首页、输入/回车/返回、
> 断线自动重连，整用例 17/17 通过。尚无独立任务档案与回归矩阵、未纳入 CI 真机回归，
> 故按 🚧 计。边界：由外部 `wmpfctl launch <AppID>` 拉起（用例内不写 `launch`），
> 不支持横向滚动/弱网档位，`read` 的 `data=` 显式降级返回 ok:false，`key` 仅 back/enter/home。

可移植性由三条设计约束保证：步骤命令与 selector 语法不携带平台语义；坐标由设备层换算；
run.json 报告形状平台无关，跨端结果可直接对比。

## 📊 可靠性与成本

**快路径优先，视觉兜底** — UiTree 健康时定位/等待走确定性引擎（毫秒级）；
树失败**一次**立刻转 VLM 截图判定，不做无谓的退避重试。
busy 页面（WebView 模态态）下 uia2 快通道 157-958ms 出树，对比 legacy 通道的 38-55s。

实测一轮完整业务流（长表单逐行作答 + 多页导航，8 项断言，qwen3-vl-plus）：

| 端到端耗时 | 断言通过率 | 逐题作答 | 单元测试 |
|:---:|:---:|:---:|:---:|
| **302s** <sub>（优化前 468s）</sub> | **8/8** | **666ms/行** <sub>（0 模型往返）</sub> | **1494 项 / 0 fail** |

**系统弹窗自愈** — 权限授权/安装器/ANR 弹窗自动侦测关闭（locale 文案包 zh/en，窗口结构锚定防误判），
不计入用例步骤、不打断流程。

## 🧩 工程底座

- 📦 **产物分离** — 用例/run/报告/数据集统一落工作区 `<ASK_HOME>/<日期>/<实例>/`，项目树保持干净
- 🔀 **case 级调度 + runtime 独占** — case 列表轮转分配、组内串行；Android 按 serial 互斥，小程序按规范化 `cdp:host:port` 互斥，WMPF 按代理 `host:port` 互斥。相同端点的多个写法自动归并，不能借多 serial 绕过同项目锁
- 🌍 **远程设备** — adb over TCP 直接吃 `host:port` 序列号，断连自动重连；云真机/设备农场可作 serial 源接入
- 🧠 **会话治理** — 上下文窗口压缩（保近摘要远）、动作计划缓存、坐标探测缓存，长马拉松不膨胀
- 🔐 **凭据安全** — secret 调用触发 transcript 自动销毁；截图脱敏；包名白名单校验防注入
- 🔌 **MCP 桥** — 外部工具经 MCP 协议接入，写操作/敏感读取有确认钩子（`--yes` 直通 CI）
- 📏 **静态校验** — `omnipilot lint` 9 条规则（裸坐标/平台片段/未定义变量/断言时序…），行内豁免须附理由

## 🚀 快速上手

环境：Node 22+（ESM）· adb · 一台 Android 设备/模拟器（USB 或 TCP 可达）；Web 平台用本机 Chrome、无需 adb，
WMPF 需 PC 微信 Linux + WMPFDebugger（见「能力前置条件」）。

```bash
# 1. 安装（克隆仓库后本机全局链接；命令 omnipilot / 短别名 op 随处可用）
git clone https://github.com/lycodeing/omnipilot.git && cd omnipilot
npm ci && npm link

# 2. 模型配置（OpenAI 兼容网关；写进 shell 环境或仓库根 .env，参考 .env.example）
export ASK_MODEL_URL=https://your-gateway/v1
export ASK_MODEL_KEY=sk-...
export ASK_MODEL_NAME=qwen3-vl-plus
export ASK_MODEL_FAMILY=qwen-vl    # 决定坐标策略族

# 3. 报告查看器（一次性构建；缺失时报告降级为可解析兜底壳）
npm --prefix report/viewer ci && npm --prefix report/viewer run build

# 4. 自检 → 跑用例（任意目录均可调用）
omnipilot doctor --device --model
omnipilot run cases/s1-hotlist.yaml --yes
```

> 不想全局安装？仓库内直接 `node bin/ask.js <子命令>` 等效。
> `.env` 查找链：当前目录 → 仓库根（全局调用时配置放仓库里即可，无需每个目录复制）。

跑完打开工作区 `report/<runId>/index.html` —— 三栏布局（步骤列表 | 设备回放 | 步骤详情），
总览仪表盘 + 逐步"为什么成功/失败"归因 + 原始 JSON 数据。

<details>
<summary>📋 能力前置条件</summary>

- **弱网档位（net_profile）**：依赖设备侧 `/system/bin/net` 脚本（redroid 镜像自带）。普通模拟器/真机无此脚本时返回 `ok=false`（属预期），报告网络时间线为空。
- **uia2 快通道**：依赖设备预装 Appium uiautomator2 server APK。未预装时自动降级 legacy dump 通道（慢但可用）。
- **Android 多机并发（--parallel）**：实现已落地但未在真实多机环境全面实测，设备农场接入前请先小规模验证。
- **微信小程序调度（--parallel）**：只 attach 已手动开放远程调试的开发者工具，不自动启动/关闭 IDE，也不把多开 IDE 当并发基础。单项目严格串行；只有显式提供不同 CDP 端点时才形成独立 runtime，`--parallel` 不得超过归一化后的资源数。多项目隔离尚待真机验收，当前不应据此开放生产并发；大规模扩展优先使用多 runner 或云测。
- **Web 平台（--platform web）**：
  - **Chromium 先行**：优先本机 Chrome channel（免下载二进制），缺失时回退 Playwright chromium（需 `npx playwright install chromium`）；Firefox/WebKit 留扩展位不实现。viewport 固定 1280×800。`doctor --device --platform web` 可自检浏览器环境。
  - **弱网降级**：`netSetProfile` 返回 `ok:false`（web 平台暂不支持弱网档位，属预期降级，与无 net 脚本的 Android 设备同口径）；`netStatus` 返回 `{profile:'unknown'}`。
  - **tapEachRow 不支持**：逐行作答引擎依赖 Android 列表控件语义，Web 版响亮报错（不静默）。
  - **connectOverCDP 留缝**：`--cdp <url>` CLI 入口已留、首期抛「暂未实现」；二期接管带 `--remote-debugging-port` 的本机 Chrome 复用登录态。`--headed` 可有头调试。
  - **其它不做**：`--parallel` 多 context 并发（首期单浏览器实例，响亮报错）、deepLocate 二次定位、截图后缩放、Chrome 扩展/Bridge Server。`key` 支持 enter/back/tab/delete/menu/volume_up/volume_down（home/recent 无浏览器对应物，返回 `ok:false` 附原因）。
- **WMPF 平台（--platform wmpf）**：
  - **依赖第三方调试器**：需 [WMPFDebugger](https://github.com/evi0s/WMPFDebugger) 注入 PC 微信 Linux 的小程序进程并代理 CDP；用 `--device host:port` 指定代理端点（默认 `127.0.0.1:62000`，不传时会按 adb 设备发现，故必须显式给 serial）。
  - **小程序由外部拉起**：`wmpfctl launch <AppID>`，用例内不写 `launch`/`terminate`；多页面 target 需 `ASK_WMPF_APPID` 消歧，`key(home)` 回首页需 `ASK_WMPF_HOME` 配置首页路径。
  - **能力边界**：不支持横向滚动、弱网档位；`read` 的 `data=` 未接 appservice 逻辑层（返回 ok:false）；`key` 仅 back/enter/home；`screen_diff` 用树 hash，不用截图字节 hash。

</details>

<details>
<summary>⌨️ CLI 子命令与全局参数</summary>

| 命令 | 用途 |
|---|---|
| `run <file...>` | 执行 YAML case 列表；`--parallel N --devices a,b,c` 按独立 runtime 分组，组内始终串行 |
| `do "<task>"` | 自然语言任务（agent 自主决策、可点击） |
| `ask "<question>"` | 只读问答（读屏/查数据，不点击） |
| `data list\|show\|query\|export\|diff\|clear` | 数据集操作 |
| `lint <file...>` | YAML 静态校验（`--strict` 把 warn 当 error） |
| `doctor` | 环境自检（`--device` / `--model` / `--cache-report <run.json>`） |
| `mcp list\|check\|call` | MCP 工具管理 |

全局参数：`--device <serial>` · `--platform <name>`（`android` / `web` / `miniprogram` / `wmpf`，覆盖 YAML 顶层 `platform:` 键）· `--model-url/-key/-name/-family` · `--prompt/--prompt-file/--prompt-mode` · `--vlm-locate` · `--yes` · `--timeout <sec>` · `--fresh-locate` · `--json` · `--quiet` · 会话保留 `--keep/--fresh/--continue/--session <file> --keep-data`

退出码：`0` 通过 · `1` 用例断言失败 · `2` 环境/配置错误 · `3` ask 得到空回答

</details>

<details>
<summary>🗂️ 工作区布局与目录结构</summary>

运行时产物统一写入工作区，不落项目树：

```
<ASK_HOME>/<日期>/<实例>/
├── case/      用例文件（YAML / 自然语言）
├── run/       runs/<runId>.json + <runId>/step-*.png
├── report/    生成的 HTML 报告
├── dataset/   data_extract 落库（jsonl）
└── .ask/      实例私有状态（ui_dump 取证等）
<ASK_HOME>/.ask/
├── locks/     设备独占锁（★ 全局：跨实例共享）
└── family-probe.json   模型家族坐标探测缓存
```

`ASK_HOME` 默认 `/opt/omni-pilot`（Windows `C:/opt/omni-pilot`）；`ASK_WORKSPACE` 可钉死实例目录（CI 用）。

源码树：

```
bin/ask.js              CLI 入口
src/device/             平台工厂 + 共享层（uitree/locate/cache/coord/profiles）+ android/ web/ miniprogram/ wmpf/ 实现
src/session/            三层提示词装配、模型解析、会话持久化、用例装载
src/tools/              28 个 agent 工具（感知/操作/环境/数据/场景/MCP）
src/store/  src/recorder/  数据集读写 + run.json 运行期执行记录器
src/cli/                CLI 支撑（argv / lock / device-facts / workspace）
prompts/  skills/       提示词与技能
cases/                  公开示例（掘金 Android YAML × 12 + Web YAML × 5 + NL × 2）；其它 App 用例一律不入库
report/                 报告生成端 + Vue 查看器（viewer/）
scripts/                文档预览/校验等构建脚本
```

</details>

## 🧪 测试

```bash
npm test              # node --test，1494 项；需真机/真浏览器的用例自动 skip（ASK_TEST_DEVICE=1 / ASK_TEST_WEB=1 开启）
npm run docs:check    # 校验本地知识库 mermaid 图表可渲染
npm run docs:drift    # 文档对账（工具数/lint 规则数/底座版本/契约路径）
```

## 📄 资源

- [cases/README.md](./cases/README.md) — 步骤命令表、selector 语法、外部框架兼容
- [report/CONTRACT.md](./report/CONTRACT.md) — 报告系统三方开发契约（run.json → dump → HTML）
- [cases/](./cases/) — 17 份公开示例用例（Android × 12 + Web × 5）+ 2 份自然语言用例集
- `docs/` — 本地知识库（设计稿/开发契约/验证报告，不入库）

---

<div align="center">

**构建于** · [Pi](https://github.com/earendil-works/pi)（agent 底座）· [Appium uia2](https://github.com/appium/appium-uiautomator2-server)（快通道树抓取）· [MCP](https://github.com/modelcontextprotocol)（工具桥接协议）

<sub>内部项目，暂未开源许可声明</sub>

</div>