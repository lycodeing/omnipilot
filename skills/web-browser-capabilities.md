---
name: web-browser-capabilities
description: Web 浏览器能力使用套路：原生 dialog 策略、hover 菜单、多标签、上传下载、组合键、iframe 坐标、视口、网络 mock、登录态复用。当任务涉及浏览器弹窗、悬停菜单、新标签页、文件上传/下载、快捷键、内嵌 iframe、响应式视口、接口 mock 或免登录会话时使用。
---

# Web 浏览器能力使用套路（2026-12-31 能力补齐）

这些能力都走设备门面 → 工具面（hover/dialog/pages/upload/download/viewport/route/storage_state/frames + key.modifiers）；
android / 小程序 / WMPF 不实现对应方法，调用会返回 ok:false 附原因。

## 1. 原生 dialog（alert / confirm / prompt）

- Playwright 对原生对话框**默认自动 dismiss**；`aiDialog: accept` 只是**预设策略**，须在触发点击**之前**设定。
- 顺序：`aiDialog`（action=accept，promptText=…）→ 触发点击（aiTap 确认/删除按钮）→ 断言页面结果。
- `aiDialog: list` 查看已处理记录（type/message/defaultValue/handled）。
- **不要**在对话框出现后再去处理——对话框打开时页面被阻塞，截图/树/点击都挂起（实测 2-4s 超时）。
- 页面内的弹层（cookie 条、登录提示、确认 Modal）不是原生 dialog，按普通页面元素处理。

## 2. hover（悬停菜单 / tooltip）

- 菜单/tooltip 常是 `:hover` 才显示，**悬停前树里没有这些节点**。
- 用法：`aiHover: 悬停目标` → 树里出现菜单项 → **立刻** `aiTap: 菜单项`。中间不要插入别的移动鼠标的操作（移出 host 菜单会消失）。
- 断言 hover 结果前先 hover（或用 screen 看）。

## 3. 多标签 / 新窗口（target=_blank、window.open）

- `aiPages: list` 列出全部标签（index/url/title/active）；`aiPages: activate` + `index: N` 切换活动页；`aiPages: close` 关闭（不能关最后一个）。
- 新标签出现时自动登记（context.on('page')）；切换活动页后，**所有操作都作用于新活动页**（launch/tap/input/assert 均如此）。
- 切换后旧的定位缓存已失效（门面已 invalidateTreeBaseline），需重新 dump/定位。
- 常见错误：切到新标签后还在点旧页的元素 → 先 `aiPages: activate` 回旧页 index。

## 4. 上传（input[type=file]）

- 原生文件选择框是系统对话框，VLM 点不到，必须用 `upload` 工具：`aiUpload: <文件输入框描述>` + `filePaths: [...]`。
- 路径约束：只允许**工作区内相对路径**（或配置的 uploadAllowRoots 目录内）；绝对路径会被拒。用 `tmp/...` 之类的相对路径。
- 一个页面有多个 file input 时，用 `target` 指定（label 文本或可见标签）消除歧义，否则报「命中 N 个文件控件」。

## 5. 下载

- 先**点击下载链接/按钮**（会触发 download 事件），再 `download` action=wait（timeoutMs 缺省 10s）等待；返回 fileName/path/size。
- `download action=list` 看已捕获的下载；`action=save` + `destPath` 另存（限 run 目录内）。
- 无头浏览器无系统保存对话框；download 事件是 Playwright 捕获的。
- 常见错误：点了下载却没等 → 事件已入队，再 `wait` 也能拿到（缺省取最早尚未消费的下载，已入队直接返回，不傻等下一个）。

## 6. 组合键（快捷键）

- `aiKeyboardPress: ctrl+a`（选中全部）/ `ctrl+c` / `ctrl+v` / `ctrl+z`（撤销）/ `ctrl+shift+z`（重做）/ `shift+tab`。
- 也可写 `aiKeyboardPress: a` + `modifiers: [ctrl, shift]`。
- **ctrl 在 mac 上自动映射为 Command（ControlOrMeta）**——跨平台语义统一。
- 实现细节：带修饰键时用 `ControlOrMeta+KeyA`（不是 `Control+A` 大写——实测不触发全选）。
- 输入框里先 `aiTap` 聚焦再组合键。

## 7. iframe（内嵌页面）

- **iframe 内节点的 bounds 已被树层换算为主文档坐标**——`aiTap` / `aiInput` / `aiAssert` / `aiScroll` 直接对 iframe 内元素可用，**不需要切帧、不要自己算偏移**。
- iframe 内节点没有 resourceId 锚（DOM 锚只采主文档）——定位优先用可见文本、placeholder、aria-label（text= / desc=）。
- 嵌套 iframe（iframe 内再有 iframe）同样自动累加换算（实测两层累加点击命中）。
- `listFrames`（工具）可列出所有 frame（url/name/depth）；`uitree` 里 iframe 内节点的 bounds 即主文档坐标。
- 跨域 iframe：`frameElement().boundingBox()` 由 Playwright 在浏览器侧换算，实测可用。

## 8. 响应式视口

- `viewport` 工具 / `aiViewport: mobile|tablet|desktop`（375x667 / 768x1024 / 1280x800）或 `aiViewport: 375x667` / `width/height` 参数。
- 切换后坐标/截图随视口变化：**必须重新 dump/定位**（门面已置脏），旧 bounds 不可复用。
- 断言移动端布局前先切视口 + wait_idle。

## 9. 网络 mock（route）

- `route` 工具：`pattern` 用 Playwright glob 语法（`**/api/users`）；`action=fulfill`（默认，配 status/body/headers/contentType/delayMs）、`action=abort`、`action=clear`（`pattern=*` 清全部）。
- `body` 为对象自动 JSON 序列化 + content-type application/json。
- 用途：制造接口 500 / 超时（delayMs）/ 空数据等异常态；改 mock 前先 clear 旧 pattern（同 pattern 会覆盖）。
- 路由拦截在页面发请求时生效；改完 mock 后触发页面操作让请求重发。

## 10. 登录态复用（storage_state）

- `storage_state` action=save：把当前 cookies + localStorage 存到文件（path 限 run 目录内）。
- action=load：从文件载入 cookies + localStorage（同一页立即生效，新标签自动继承）；load 后刷新/导航到目标站点即带登录态。
- action=clear：清空当前 cookies 与存储。
- 路径约束：相对 run 目录（recorder.dir）或 stateDir；绝对路径越界会被拒。

## 通用提示

- 这 10 项能力（9 个工具 + 组合键）都在 **web 平台**可用；android/miniprogram/wmpf 调对应工具返回 ok:false（不是故障，别重试）。
- 新工具的 DSL 步骤名：`aiHover` / `aiDialog` / `aiPages` / `aiUpload` / `aiDownload` / `aiViewport` / `aiMock` / `aiStorage`；组合键走 `aiKeyboardPress`。
- `frames` 工具（工具调用，无对应 `ai*` DSL 步骤）可列 frame 诊断（url/name/depth）；iframe 内元素直接用语义定位即可。
- 每次能力切换后注意 `wait_idle` / 重新定位，避免用旧 bounds。
