// 测试专用场景 profile：与内置 form 对齐，但就绪预算压到 350ms。
// 动机：device-facade.test.js 单文件里 tapEachRow 的「0 行 → 等就绪」用例
// 每次要真实等满 form 的 15s readyTimeoutMs，单文件耗时被拖到 71s（全量关键路径）。
// profile 只含时序/场景知识字段（与内置 form 同构），不含任何选择器；
// 测试通过 ASK_PROFILE_DIR 指向本目录 + profile 名 'fast-form' 加载。
export default {
  settleMs: 400,
  maxRounds: 60,
  verifyColor: 'auto',
  readyTimeoutMs: 350,
  doneTexts: ['提交', '保存', '完成'],
  identify: ['填写', '注册', '登录', 'form', '报名'],
  strategy: [
    '下拉/弹层先点开触发、待选项展开后再选，勿并行点触发与选项',
    '提交前确认必填项已填完；被校验拦回先补全漏填项再提交，勿空点提交',
  ],
  terminal: { text: ['提交成功', '保存成功', '已完成'] },
  platforms: ['web', 'android'],
};
