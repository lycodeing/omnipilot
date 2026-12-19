// WMPF 平台包（PC 微信 Linux + WMPFDebugger CDP）：只声明平台知识与能力边界，不创建连接。
export const wmpfPlatform = {
  name: 'wmpf',
  displayName: '微信小程序（WMPF）',
  // CDP 截图 ~0.3~0.5s：动作后附图默认开、wait_element 默认 6 秒
  fastUi: true,
  l2PromptFile: 'prompts/system.wmpf.md',
  // WMPF 没有 Android getprop；设备事实仅使用门面 screenSize 与 netStatus。
  factsProps: [],
  factsKeys: [],
  lintPlatformFragments: ['wmpf:', 'miniprogram:', 'android:', 'ios:', 'web:', 'desktop:', 'tasks:'],
  // 小程序业务浮层是页面 DOM，不存在 Android 系统权限弹窗包。
  systemDialogPackagePattern: null,
  toolDescriptionExamples: {
    read: 'text=登录',
  },
};
