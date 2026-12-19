// Web 平台包：把浏览器环境知识收敛为单一描述对象（形状对齐 android.js，spec §5.1）。
// 新增平台 = 新增一个平台包文件 + resolvePlatform 注册，引擎逻辑零改。

export const webPlatform = {
  name: 'web',
  displayName: 'Web',
  // 浏览器截图 ~0.1~0.3s：动作后附图默认开、wait_element 默认 6 秒
  fastUi: true,
  l2PromptFile: 'prompts/system.web.md',
  // 无 getprop：facts 由 collectDeviceFacts 的 web 分支调 device.browserFacts() 采集
  factsProps: [],
  // facts 字段名清单（browserFacts 返回键，供按名取字段的消费方使用）
  factsKeys: ['browserVersion', 'viewport', 'userAgent'],
  // lint 平台片段规则：与 android 包同表（lint 取全部注册平台并集，任何平台片段顶层出现都拦）
  lintPlatformFragments: ['android:', 'ios:', 'web:', 'desktop:', 'tasks:'],
  // 浏览器无 pm grant 概念：pregrant 对空表平台整体跳过
  grantablePermissions: [],
  systemDialogPackages: [],
  residentSystemPackages: [],
  // 无系统弹窗包判定（tools/action.js 按 null 跳过清弹窗自愈；网页内 dialog 属页面内容）
  systemDialogPackagePattern: null,
  toolDescriptionExamples: {
    read: 'class=web.button#index=1',
  },
};