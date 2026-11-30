<p align="center">
  <h1 align="center">OmniPilot</h1>
  <p align="center"><strong>像用户一样操作，像工程师一样验证。</strong></p>
  <p align="center">自然语言驱动的跨端 UI 测试 agent —— 一套用例 DSL + agent 循环 + 可视化报告，覆盖 Android / Web / iOS / 桌面</p>
</p>

<p align="center">
  <a href="#-快速上手">快速上手</a> ·
  <a href="#-用自然语言写测试">用例示例</a> ·
  <a href="#-跨平台一套-dsl">跨平台</a> ·
  <a href="./cases/README.md">步骤命令表</a> ·
  <a href="./report/CONTRACT.md">报告契约</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/node-%E2%89%A522-339933?style=flat-square" alt="Node 22+" />
  <img src="https://img.shields.io/badge/platform-Android%20%E2%9C%85%20%7C%20Web%20%F0%9F%9A%A7%20%7C%20iOS%20%F0%9F%9A%A7-00a8f0?style=flat-square" alt="Platforms" />
  <img src="https://img.shields.io/badge/tests-691%20%E9%A1%B9%20%7C%200%20fail-brightgreen?style=flat-square" alt="Tests" />
  <img src="https://img.shields.io/badge/agent-Pi%20SDK%201.6-8a2be2?style=flat-square" alt="Pi SDK" />
</p>

---

## 回到 UI 测试的本质

传统自动化把断言绑在代码结构上：`resource-id` 一改、布局一调，用例就碎。而用户从不关心控件树——他们只看屏幕上**有什么**、点下去**发生了什么**。

OmniPilot 让测试回到用户视角：**观察屏幕 → 按可见元素行动 → 验证用户所见**。视觉模型负责"看懂"，确定性引擎负责"快与稳"，每一步都留下可回放的证据链。

- **自然语言即用例**：`aiTap: 热榜`、`aiAssert: 页面显示测评入口`，不写选择器也能跑
- **混合执行**：显式命令走引擎直执行（0 模型往返），自由任务交给 agent 自主决策——快路径优先，失败一次立刻转视觉兜底
- **证据链报告**：每步截图、定位策略、模型思考、断言判定、网络时间线，全部落 run.json，HTML 查看器逐步回放

## ✍️ 用自然语言写测试

### YAML 用例

```yaml
name: 热榜速览与数据提取
steps:
  - ai: 启动稀土掘金App，等待首页加载稳定
  - aiTap: 热榜                          # 引擎直执行：语义定位并点击
  - aiScroll: down                       # 内容语义：down = 前进
    distancePct: 80
  - aiQuery: 提取当前屏热榜条目（排名 + 标题），存为数据集 hotlist
    name: hotlist
  - aiAssert: 数据集 hotlist 中至少有3条记录且每条标题文本非空
```

### 命令行三种姿势

```bash
node bin/ask.js ask "现在屏幕上是什么页面？"        # 只读问答：不点击、不输入
node bin/ask.js do "打开掘金看看热榜前3名，存到数据集 hotlist"  # 自然语言任务：agent 自主决策
node bin/ask.js run cases/s1-hotlist.yaml --yes     # YAML 用例：可复现、可并发
```

仓库自带 [12 份公开示例用例](./cases/)（掘金 App，简单 3-5 页 → 复杂 10-20 页分级），覆盖全部 [步骤命令](./cases/README.md)：`aiTap` / `aiInput` / `aiScroll` / `aiWaitFor` / `aiAssert` / `aiQuery` / `aiTapEach`（逐行批量作答）等。

## 👁️ 视觉定位，确定性验证

**看屏行动**：icon-only 按钮、自定义控件、WebView 内容——没有选择器也能定位。VLM 坐标策略按模型家族适配（qwen-vl / gpt / gemini / glm / doubao / kimi / minimax 等 10 个适配器），坐标一律由设备层按实际分辨率换算，**用例禁止写像素**（lint 强制）。

**双信号验证**：点击后不靠"感觉成功了"——UI 树 hash 变化 **或** 目标像素变为选中色，两者任一成立才算生效；连续无响应判定渲染器挂死，及时报错不空转。

**断言可解释**：`aiAssert` 返回结构化判定（passed + 中文原因），报告里能看到"为什么断言成功/失败"，而不只是一个红绿灯。

## 🌐 跨平台：一套 DSL

平台无关资产是**用例 DSL + agent 循环 + 报告流水线**；平台差异全部隔离在设备层适配器（`createDevice({ platform })` 工厂分发）。新增一个平台 = 实现一个适配器 + 注册一行，用例与报告零改动。

| 平台 | 感知通道 | 操作通道 | 状态 |
|---|---|---|---|
| **Android** | `screencap` + uiautomator2 / legacy dump 双通道 | `input tap/swipe/text`、`am`/`monkey` | ✅ 已落地（全部验证基于此） |
| **Web** | 页面截图 + DOM/a11y 树（CDP / Playwright） | `dispatchMouseEvent`、`insertText` | 🚧 架构缝已就绪 |
| **iOS** | XCUITest 截图 + 元素树（WDA / Appium） | W3C Actions | 📋 规划中 |
| **桌面** | 屏幕截图 + 控件树（UIA / AXAPI / AT-SPI） | 键鼠事件注入 | 📋 规划中 |

可移植性由三条设计约束保证：步骤命令与 selector 语法不携带平台语义；坐标由设备层换算；run.json 报告形状平台无关，跨端结果可直接对比。

## 📊 可靠性与成本

**快路径优先，视觉兜底**：UiTree 健康时定位/等待走确定性引擎（毫秒级）；树失败**一次**立刻转 VLM 截图判定，不做无谓的退避重试。busy 页面（WebView 模态态）下 uia2 快通道 157-958ms 出树，对比 legacy 通道的 38-55s。

**实测数据**（中医体质辨识问卷全流程，27 题作答 + 8 项断言，qwen3-vl-plus）：

| 指标 | 数值 |
|---|---|
| 端到端耗时 | **302s**（优化前 468s，三轮通用改造后） |
| 断言通过率 | 8/8 |
| 逐题作答 | 平均 666ms/题（引擎直执行，0 模型往返） |
| 单元测试 | 691 项 / 0 fail（真机门控用例自动 skip） |

**系统弹窗自愈**：权限授权/安装器/ANR 弹窗自动侦测关闭（locale 文案包 zh/en，窗口结构锚定防误判），不计入用例步骤、不打断流程。

## 🧩 工程底座

- **运行时产物与源码分离**：用例/run/报告/数据集统一落工作区 `<ASK_HOME>/<日期>/<实例>/`，项目树保持干净
- **多机并发**：`--parallel N --devices a:5555,b:5556` 轮转分配，设备独占锁按 serial 全局互斥
- **远程设备**：adb over TCP 直接吃 `host:port` 序列号，断连自动重连；云真机/设备农场可作 serial 源接入
- **会话治理**：上下文窗口压缩（保近摘要远）、动作计划缓存、坐标探测缓存，长马拉松不膨胀
- **凭据安全**：secret 调用触发 transcript 自动销毁；截图脱敏；包名白名单校验防注入
- **MCP 桥**：外部工具经 MCP 协议接入，写操作/敏感读取有确认钩子（`--yes` 直通 CI）
- **静态校验**：`ask lint` 9 条规则（裸坐标/平台片段/未定义变量/断言时序…），行内豁免须附理由

## 🚀 快速上手

环境：Node 22+（ESM）、adb、一台 Android 设备/模拟器（USB 或 TCP 可达）。

```bash
# 1. 依赖
npm ci

# 2. 模型配置（OpenAI 兼容网关）
export ASK_MODEL_URL=https://your-gateway/v1
export ASK_MODEL_KEY=sk-...
export ASK_MODEL_NAME=qwen3-vl-plus
export ASK_MODEL_FAMILY=qwen-vl    # 决定坐标策略族

# 3. 报告查看器（一次性构建；缺失时报告降级为可解析兜底壳）
npm --prefix report/viewer ci && npm --prefix report/viewer run build

# 4. 自检 → 跑用例
node bin/ask.js doctor --device --model
node bin/ask.js run cases/s1-hotlist.yaml --yes
```

跑完打开工作区 `report/<runId>/index.html`：三栏布局（步骤列表 | 设备回放 | 步骤详情），总览仪表盘 + 逐步"为什么成功/失败"归因 + 原始 JSON 数据。

<details>
<summary><strong>能力前置条件（重要）</strong></summary>

- **弱网档位（net_profile）**：依赖设备侧 `/system/bin/net` 脚本（redroid 镜像自带）。普通模拟器/真机无此脚本时返回 `ok=false`（属预期），报告网络时间线为空。
- **uia2 快通道**：依赖设备预装 Appium uiautomator2 server APK。未预装时自动降级 legacy dump 通道（慢但可用）。
- **多机并发（--parallel）**：实现已落地但未在真实多机环境实测，设备农场接入前请先小规模验证。

</details>

<details>
<summary><strong>CLI 子命令与全局参数</strong></summary>

| 命令 | 用途 |
|---|---|
| `run <file...>` | 执行 YAML 用例（`--parallel N --devices a,b,c` 批量并发） |
| `do "<task>"` | 自然语言任务（agent 自主决策、可点击） |
| `ask "<question>"` | 只读问答（读屏/查数据，不点击） |
| `data list\|show\|query\|export\|diff\|clear` | 数据集操作 |
| `lint <file...>` | YAML 静态校验（`--strict` 把 warn 当 error） |
| `doctor` | 环境自检（`--device` / `--model` / `--cache-report <run.json>`） |
| `mcp list\|check\|call` | MCP 工具管理 |

全局参数：`--device <serial>`、`--platform <name>`（覆盖 YAML 顶层 `platform:` 键）、`--model-url/-key/-name/-family`、`--prompt/--prompt-file/--prompt-mode`、`--vlm-locate`、`--yes`、`--timeout <sec>`、`--fresh-locate`、`--json`、`--quiet`、会话保留 `--keep/--fresh/--continue/--session <file> --keep-data`。

退出码：`0` 通过 · `1` 用例断言失败 · `2` 环境/配置错误 · `3` ask 得到空回答。

</details>

<details>
<summary><strong>工作区布局与目录结构</strong></summary>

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
src/device/             平台工厂 + 共享层（uitree/locate/cache/coord/profiles）+ android/ 实现
src/session/            三层提示词装配、模型解析、会话持久化、用例装载
src/tools/              26 个 agent 工具（感知/操作/环境/数据/MCP）
src/store/  src/recorder/  数据集读写 + run.json 运行期执行记录器
src/cli/                CLI 支撑（argv / lock / device-facts / workspace）
prompts/  skills/       提示词与技能
cases/                  掘金公开示例（YAML × 12 + NL × 2）；其它 App 用例一律不入库
report/                 报告生成端 + Vue 查看器（viewer/）
scripts/                文档预览/校验等构建脚本
```

</details>

## 🧪 测试

```bash
npm test              # node --test，691 项；需真机的用例自动 skip（ASK_TEST_DEVICE=1 开启）
npm run docs:check    # 校验本地知识库 mermaid 图表可渲染
npm run docs:drift    # 文档对账（工具数/lint 规则数/底座版本/契约路径）
```

## 📄 资源

- [cases/README.md](./cases/README.md) — 步骤命令表、selector 语法、外部框架兼容
- [report/CONTRACT.md](./report/CONTRACT.md) — 报告系统三方开发契约（run.json → dump → HTML）
- [cases/](./cases/) — 12 份公开示例用例 + 2 份自然语言用例集
- `docs/` — 本地知识库（设计稿/开发契约/验证报告，不入库）

## 📝 致谢

- [Midscene.js](https://github.com/web-infra-dev/midscene) — 步骤命令命名与报告形态的灵感来源
- [Pi coding-agent](https://github.com/earendil-works/pi) — agent 循环与模型客户端底座
- [Appium uiautomator2 server](https://github.com/appium/appium-uiautomator2-server) — Android 快通道树抓取
- [Model Context Protocol](https://github.com/modelcontextprotocol) — 外部工具桥接协议

## 📖 引用

```bibtex
@software{omnipilot,
  title  = {OmniPilot: Natural-language driven cross-platform UI testing agent},
  year   = {2026},
  url    = {https://github.com/lycodeing/omnipilot}
}
```

## 📝 License

内部项目，暂未开源许可声明。曾用名 `android-scene-kit` → `OmniScene`（2026-10-28）→ `OmniPilot`（2026-11-24）。