<div align="center">

# OmniPilot

**用自然语言写 UI 测试，输出可回放的证据链报告**

<sub>Android · Web · 微信小程序 · WMPF —— 一套 DSL，跨端执行</sub>

<br>

[![CI](https://github.com/lycodeing/omnipilot/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/lycodeing/omnipilot/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/lycodeing/omnipilot?style=flat-square&color=0e5d43)](https://github.com/lycodeing/omnipilot/releases)
[![Node](https://img.shields.io/badge/node-%E2%89%A522-339933?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org)
[![Platform](https://img.shields.io/badge/platform-Android%20%7C%20Web%20%7C%20%E5%B0%8F%E7%A8%8B%E5%BA%8F%20%7C%20WMPF-00a8f0?style=flat-square)](#平台支持)
[![Agent](https://img.shields.io/badge/agent-Pi%20SDK%201.6-8a2be2?style=flat-square)](https://github.com/earendil-works/pi)

<br>

[特性](#特性) · [工作流](#工作流一眼看懂) · [平台支持](#平台支持) · [快速开始](#快速开始) · [报告](#报告) · [用例示例](#用例示例) · [命令行](#命令行) · [能力边界](#能力边界) · [贡献指南](./CONTRIBUTING.md)

</div>

---

## 特性

| 特性 | 能做什么 |
|---|---|
| **自然语言用例** | `aiTap: 热榜`、`aiAssert: 页面显示热榜列表`，不写选择器也能执行 |
| **混合执行** | 显式步骤由引擎直接执行，零模型往返；自由任务交给 agent 决策，确定性定位失败时转视觉兜底 |
| **证据链报告** | 每步截图、定位策略、模型输出、断言判定与网络时间线写入 `run.json`，HTML 查看器逐步回放 |
| **跨平台统一 DSL** | 平台差异隔离在设备适配器，用例与报告结构不随平台变化 |
| **Web 全栈能力** | 悬停、原生 dialog、多标签、上传下载、视口、网络 mock、登录态复用、iframe 直操作、组合键 |
| **凭据保护** | secret 调用触发 transcript 清理，截图按控件位置脱敏 |

## 工作流一眼看懂

```mermaid
flowchart LR
    A["用例<br/>YAML · 自然语言"] --> B["执行引擎<br/>引擎直执行 + Agent 自主决策"]
    B --> C["运行记录<br/>run.json · 逐步截图 · 断言判定"]
    C --> D["HTML 报告<br/>三栏回放 · 逐步归因"]
```

> [!TIP]
> 一个 YAML 文件就是一条可回归的用例；失败时报告里能直接看到每一步的截图、定位依据与模型判定，不用翻日志。

## 平台支持

| 平台 | 感知通道 | 操作通道 | 状态 |
|---|---|:---:|:---:|
| **Android** | `screencap` + uiautomator2 / legacy dump 双通道 | `input tap/swipe/text`、`am` / `monkey` | 可用 |
| **Web** | 页面截图 + a11y / DOM 树（Playwright，Chromium） | `mouse.click/wheel`、`keyboard.insertText`、`key` 组合键 | 可用 |
| **微信小程序** | CDP 渲染层 DOM 树 + 逻辑层页面状态 + CSS 视口截图 | 渲染层合成触摸（tap / swipe）+ 输入桥、页面路径导航 | 开发中 |
| **WMPF**（PC 微信小程序） | CDP 渲染层 DOM 树（iframe 内）+ CSS 视口截图 | 渲染层合成 TouchEvent（tap / swipe）+ `Input.insertText` | 可用 |

> 状态说明：**可用** 表示核心链路已实现并完成端到端验证；**开发中** 表示核心链路已接入，端到端稳定性尚待验证。

### Web 平台能力（v0.5.0）

| 能力 | 工具 | DSL | 说明 |
|---|---|---|---|
| 悬停 | `hover` | `aiHover` | 悬停后菜单 / tooltip 进树，再直接点击 |
| 原生对话框 | `dialog` | `aiDialog` | accept / dismiss / promptText / list，先设策略再触发 |
| 多标签 | `pages` | `aiPages` | list / activate / close，新标签自动登记 |
| 文件上传 | `upload` | `aiUpload` | 给 `input[type=file]` 一次性设置多文件，路径受安全约束 |
| 文件下载 | `download` | `aiDownload` | wait / list / save，限 run 目录内 |
| 响应式视口 | `viewport` | `aiViewport` | mobile / tablet / desktop / 自定义尺寸 |
| 网络 mock | `route` | `aiMock` | fulfill / abort / clear，支持 delayMs |
| 登录态复用 | `storage_state` | `aiStorage` | save / load / clear（cookies + localStorage） |
| iframe | `frames` + 树层坐标换算 | — | iframe 内元素直接操作，无需切帧 |
| 组合键 | `key.modifiers` | `aiKeyboardPress` | `ctrl+a` 等，跨平台 ControlOrMeta |

**前置条件**

- **Android**：adb 可达的设备或模拟器；`uia2` 快通道依赖设备预装 Appium uiautomator2 server，缺失时自动降级 legacy dump。
- **Web**：本机 Chrome（缺失时回退 Playwright Chromium）。
- **微信小程序**：已开放远程调试的微信开发者工具端点——`--device cdp:host:port`，或 `ASK_MP_HOST` / `ASK_MP_PORT`（默认 `127.0.0.1:9333`）；只 attach，不自动启停开发者工具。
- **WMPF**：PC 微信 Linux + [WMPFDebugger](https://github.com/evi0s/WMPFDebugger) 代理端点，默认 `127.0.0.1:62000`，可用 `--device host:port` 或 `ASK_WMPF_DEVICE` 指定；小程序由外部 `wmpfctl launch <AppID>` 拉起；多页面 target 需 `ASK_WMPF_APPID`，`key(home)` 回首页需 `ASK_WMPF_HOME`。
- **尚未实现**：iOS 与桌面平台，仅预留平台扩展位（`src/platform/index.js`、`src/device/index.js`）。

## 安装

**环境要求**

- Node.js 22 及以上（ESM）
- Android：adb 可达的设备或模拟器
- Web：本机 Chrome（缺失时回退 Playwright Chromium）
- 微信小程序：已开放远程调试的微信开发者工具端点
- WMPF：PC 微信 Linux + WMPFDebugger 代理端点

```bash
git clone https://github.com/lycodeing/omnipilot.git
cd omnipilot
npm ci

# 可选：安装 omnipilot / op 命令
npm link

# 报告查看器（一次性构建；缺失时报告降级为可解析的兜底页）
npm --prefix report/viewer ci
npm --prefix report/viewer run build
```

> [!NOTE]
> 未全局安装时，使用 `node bin/ask.js <子命令>` 等价调用。

## 配置

通过环境变量或仓库根 `.env` 配置模型网关（参考 `.env.example`）：

```bash
ASK_MODEL_URL=https://your-gateway/v1
ASK_MODEL_KEY=sk-...
ASK_MODEL_NAME=qwen3-vl-plus
ASK_MODEL_FAMILY=qwen-vl
```

`ASK_MODEL_FAMILY` 决定视觉坐标的解析策略；未登记的模型家族可用 `omnipilot doctor --probe-family` 探测。

| 变量 | 说明 |
|---|---|
| `ASK_HOME` | 运行产物根目录，默认 `/opt/omni-pilot`（Windows 为 `C:/opt/omni-pilot`） |
| `ASK_WORKSPACE` | 将实例目录固定在指定路径（CI 用） |
| `ASK_ACTION_SHOT` | 动作后截图开关，`1` / `0` 覆盖平台默认值 |

`.env` 查找链：当前目录 → 仓库根。

## 快速开始

```bash
# 自检设备与模型
omnipilot doctor --device --model

# 执行 YAML 用例
omnipilot run cases/s1-hotlist.yaml --yes

# 只读问答：读屏与查询，不点击、不输入
omnipilot ask "当前屏幕上是什么页面？"

# 自然语言任务：由 agent 自主决策
omnipilot do "打开应用，进入热榜，把前三条标题存入数据集 hotlist"
```

> [!TIP]
> 执行完成后，报告位于 `<ASK_HOME>/<日期>/<实例>/report/<runId>/index.html`，包含总览仪表盘与逐步结果归因。

## 报告

三栏布局，把一次执行的所有证据串起来：

| 区域 | 内容 |
|---|---|
| **步骤列表** | 按用例 YAML 步展示：序号、命令、参数、耗时、状态；多工具步可展开子步 |
| **设备回放** | 每步截图、动作帧与指针位置，逐步回放 |
| **步骤详情** | 定位策略、模型输出、断言判定、提取结果与网络时间线 |

- 运行记录同时落盘为 `run.json`，可做 diff、导出与二次分析；字段契约见 [report/CONTRACT.md](./report/CONTRACT.md)。

## 用例示例

```yaml
name: 热榜速览与数据提取
steps:
  - ai: 启动应用，等待首页加载稳定
  - aiTap: 热榜
  - aiScroll: down
    distancePct: 80
  - aiQuery: 提取当前屏幕热榜条目的排名与标题
    name: hotlist
  - aiAssert: 数据集 hotlist 中至少有 3 条记录且每条标题文本非空
```

| 步骤 | 说明 |
|---|---|
| `ai` / `aiAct` | 由 agent 自主决策的步骤 |
| `aiTap` / `aiInput` / `aiScroll` / `aiWaitFor` 等 | 引擎直接执行，不产生模型往返 |
| `aiQuery` + `name` | 查询或提取结果并写入数据集 |
| `aiAssert` | 基于当前屏幕可见元素做判定 |

完整步骤命令与 selector 语法见 [cases/README.md](./cases/README.md)；仓库内提供 32 份公开示例（Android 12 份、Web 20 份）。

## 命令行

| 命令 | 用途 |
|---|---|
| `run <file...>` | 执行 YAML 用例列表；`--parallel N --devices a,b,c` 按独立 runtime 分组，组内串行 |
| `do "<task>"` | 自然语言任务，agent 可执行点击等操作 |
| `ask "<question>"` | 只读问答，不执行操作 |
| `data list / show / query / export / diff / clear` | 数据集操作 |
| `lint <file...>` | YAML 静态校验，`--strict` 将警告视为错误 |
| `doctor` | 环境自检（`--device` / `--model` / `--cache-report <run.json>`） |
| `mcp list / check / call` | MCP 工具管理 |

**全局参数**

`--device <serial>`、`--platform <name>`（`android` / `web` / `miniprogram` / `wmpf`）、`--model-url/-key/-name/-family`、`--prompt/-prompt-file/-prompt-mode`、`--vlm-locate`、`--yes`、`--timeout <sec>`、`--fresh-locate`、`--json`、`--quiet`、`--keep/-fresh/-continue/-session <file>`、`--keep-data`

**退出码**

| 退出码 | 含义 |
|:---:|---|
| `0` | 通过 |
| `1` | 用例断言失败 |
| `2` | 环境或配置错误 |
| `3` | ask 未得到回答 |

## 工作区与目录结构

运行时产物统一写入工作区，不落项目树：

```
<ASK_HOME>/<日期>/<实例>/
├── case/      用例文件（YAML / 自然语言）
├── run/       runs/<runId>.json + <runId>/step-*.png
├── report/    生成的 HTML 报告
├── dataset/   data_extract 落库（jsonl）
└── .ask/      实例私有状态（ui_dump 取证等）
<ASK_HOME>/.ask/
├── locks/     设备独占锁（全局，跨实例共享）
└── family-probe.json   模型家族坐标探测缓存
```

**源码树**

```
bin/ask.js              CLI 入口
src/device/             平台工厂 + 共享层（uitree/locate/cache/coord/profiles）+ android/ web/ miniprogram/ wmpf/ 实现
src/session/            三层提示词装配、模型解析、会话持久化、用例装载
src/tools/              41 个 agent 工具（感知/操作/环境/基础/数据/场景/MCP）
src/store/  src/recorder/  数据集读写 + run.json 运行期执行记录器
src/cli/                CLI 支撑（argv / lock / device-facts / workspace）
prompts/  skills/       提示词与技能
cases/                  公开示例（Android 12 份、Web 20 份、自然语言用例 2 份）
report/                 报告生成端 + Vue 查看器（viewer/）
scripts/                文档预览与校验等构建脚本
```

## 能力边界

| 平台 / 能力 | 当前边界 |
|---|---|
| **Android · 弱网档位** | 依赖设备侧 `/system/bin/net` 脚本（redroid 镜像自带）；缺失时返回 `ok=false`，报告中的网络时间线为空 |
| **Android · uia2 快通道** | 依赖设备预装 Appium uiautomator2 server；缺失时自动降级 legacy dump 通道 |
| **Android · 多机并发** | `--parallel` 已实现，尚未在多机环境完整验证，设备农场接入前建议小规模验证 |
| **微信小程序** | 只 attach 已手动开放调试的开发者工具，不自动启动或关闭 IDE；单项目严格串行，不同 CDP 端点才形成独立 runtime |
| **Web** | 以 Chromium 为主，viewport 默认 1280×800（可用 `viewport` / `aiViewport` 切换）；支持原生 dialog、hover、多标签、上传/下载、组合键、iframe 直操作、网络 mock、登录态复用；暂不支持 `tapEachRow`、弱网档位、Firefox / WebKit、`--cdp` 接管既有 Chrome 与多 context 并发（`--cdp` 入口已保留） |
| **WMPF** | 用例内不写 `launch` / `terminate`（由外部 `wmpfctl launch` 拉起）；不支持横向滚动与弱网档位；`read` 的 `data=` 不接 appservice 逻辑层；`key` 仅支持 back / enter / home |

## 文档

- [cases/README.md](./cases/README.md) — 步骤命令表、selector 语法、外部框架兼容
- [report/CONTRACT.md](./report/CONTRACT.md) — 报告系统契约（run.json → dump → HTML）
- [CHANGELOG.md](./CHANGELOG.md) — 版本变更记录
- [CONTRIBUTING.md](./CONTRIBUTING.md) — 提交 PR 与分支保护说明
- [Releases](https://github.com/lycodeing/omnipilot/releases) — 最新版本与发布说明
- `cases/` — 32 份公开示例（Android 12 份、Web 20 份）
- `docs/` — 本地知识库（设计稿、开发契约、验证报告，不入库）

## 许可

内部项目，暂未开源许可声明。

---

<div align="center">

构建于 [Pi](https://github.com/earendil-works/pi)（agent 底座）、[Appium uiautomator2](https://github.com/appium/appium-uiautomator2-server)（树抓取快通道）、[MCP](https://modelcontextprotocol)（工具桥接协议）

<sub><a href="#omnipilot">回到顶部</a></sub>

</div>
