// 微信小程序平台包：只声明平台知识与能力边界，不在这里创建连接。
export const miniprogramPlatform = {
  name: 'miniprogram',
  displayName: '微信小程序',
  // CDP 截图 ~0.3~0.5s：动作后附图默认开、wait_element 默认 6 秒
  fastUi: true,
  l2PromptFile: 'prompts/system.miniprogram.md',
  // 小程序没有 Android getprop；设备事实仅使用门面 screenSize 与 netStatus。
  factsProps: [],
  factsKeys: [],
  lintPlatformFragments: ['miniprogram:', 'android:', 'ios:', 'web:', 'desktop:', 'tasks:'],
  // TDesign 等业务浮层是页面 DOM，不存在 Android 系统权限弹窗包。
  systemDialogPackagePattern: null,
  toolDescriptionExamples: {
    read: 'data=filter.type',
  },
};
