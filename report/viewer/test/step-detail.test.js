// step-detail.js 回归测试（V1/V2）：
// V1：parseAssertVerdict 关键词口径必须与引擎 parseVerdict 一致，且 assertions[].passed 为权威；
// V2：filterEngineLog 必须按 YAML stepIndex → recorder taskId 的正确映射挂日志，
//     混合用例（agent 步产生多条工具记账）不得把引擎日志挂到无关子调用上。
import test from 'node:test'
import assert from 'node:assert/strict'
import { parseAssertVerdict, filterEngineLog } from '../src/utils/step-detail.js'
import { parseVerdict } from '../../../src/tools/ai.js'

// ---- V1：关键词回退口径与引擎对齐 ----

test('V1 表驱动：viewer 关键词判定与引擎 parseVerdict 完全一致', () => {
  const texts = [
    '页面正常，没有崩溃',
    '弹窗未出现，页面可见',
    '列表存在，没有缺失项',
    '页面加载完成，无异常',
    '密码输入不正确',
    '页面显示不正常',
    '校验结果不正确，余额不符',
    '断言不通过，页面白屏',
    '未通过：列表为空',
    '列表按时间倒序展示，验证通过',
    '页面显示正常，断言成立',
    'assertion passed',
    'Assertion failed: element not found',
    '模型输出无法判断成败的一长段话',
  ]
  for (const text of texts) {
    const engine = parseVerdict(text)
    const viewer = parseAssertVerdict(text)
    assert.ok(viewer, `判词「${text}」viewer 不应返回 null（引擎有明确判定）`)
    assert.equal(viewer.passed, engine.passed, `判词「${text}」viewer 与引擎口径不一致`)
  }
})

test('V1 JSON 判词优先：裸 JSON 与 markdown 围栏 JSON 都尊重 passed', () => {
  assert.deepEqual(parseAssertVerdict('{"passed": true, "reason": "列表按时间倒序"}'),
    { passed: true, reason: '列表按时间倒序' })
  assert.equal(parseAssertVerdict('{"passed": false, "reason": "白屏"}').passed, false)
  const fenced = '```json\n{"passed": false, "reason": "密码输入不正确"}\n```'
  assert.equal(parseAssertVerdict(fenced).passed, false)
})

test('V1 空输入返回 null（保持既有契约）', () => {
  assert.equal(parseAssertVerdict(''), null)
  assert.equal(parseAssertVerdict(null), null)
  assert.equal(parseAssertVerdict(undefined), null)
})

test('V1 assertions[].passed 为权威：thought 关键词与权威判定冲突时以权威为准', () => {
  // 引擎已判 passed=true（assertions 权威），但 thought 文本含 fail 词——
  // viewer 不得重解析 thought 推翻权威判定。
  const task = { type: 'aiAssert', thought: '校验失败', param: { target: '列表按时间倒序' } }
  const assertions = [{ text: '列表按时间倒序', passed: true, reason: '首项时间晚于次项' }]
  const verdict = parseAssertVerdict(task.thought, { task, assertions })
  assert.ok(verdict)
  assert.equal(verdict.passed, true, 'assertions[].passed=true 应压倒 thought 关键词')
  assert.equal(verdict.reason, '首项时间晚于次项')
})

test('V1 权威匹配：assert_no_crash 步按 assertions.text 前缀匹配', () => {
  const task = { type: 'assert_no_crash', thought: '', param: {} }
  const assertions = [{ text: 'assert_no_crash com.example.app', passed: false, reason: '进程不存在' }]
  const verdict = parseAssertVerdict(task.thought, { task, assertions })
  assert.ok(verdict)
  assert.equal(verdict.passed, false)
  assert.equal(verdict.reason, '进程不存在')
})

test('V1 权威匹配：插值变量在原文中部时仍能命中（写侧 text=YAML 原文，标题=插值后截断）', () => {
  // 写侧事实：assertions.text = step.text（YAML 原文，含 ${var} 占位符，run-loop:899），
  // task.param.target = interpolate(step.text).slice(0,40)（run-loop:869）。
  // 变量在文本中部时两侧前缀互不包含——必须容忍占位符差异，否则权威判定丢失。
  const task = { type: 'aiAssert', param: { target: '余额为 100 元' } }
  const assertions = [{ text: '余额为 ${balance} 元', passed: true, reason: '与数据集一致' }]
  const verdict = parseAssertVerdict('校验失败', { task, assertions })
  assert.ok(verdict, '插值后标题应能匹配含 ${var} 的 YAML 原文')
  assert.equal(verdict.passed, true, '权威 passed=true 应压倒 thought 关键词')
  assert.equal(verdict.reason, '与数据集一致')
})

test('V1 无权威数据时退回 thought 解析（兼容旧报告）', () => {
  const verdict = parseAssertVerdict('页面正常，没有崩溃', { task: { type: 'aiAssert' }, assertions: [] })
  assert.ok(verdict)
  assert.equal(verdict.passed, true)
})

// ---- V2：engineLog 按 YAML stepIndex 正确映射 ----

// 真实形态（repro-01）：YAML 步 0 = ai 步（模型调了 tap+input 两个工具 → recorder index 0,1），
// YAML 步 1 = aiTap 引擎步（recorder index 2）。engineLog.step 记的是 YAML stepIndex=1。
// 注意：真实 dump 的 tasks 不带 stepIndex 字段（buildDump 只写 taskId/type/...），
// 映射必须由 viewer 从任务序列推导。
const mixedTasks = [
  { taskId: '0', type: 'tap' },
  { taskId: '1', type: 'input' },
  { taskId: '2', type: 'tap' },
]
const mixedLog = [{ step: 1, type: 'aiTap', tool: 'tap', ok: false, error: 'LOCATE_MISS' }]

test('V2 混合用例：真正的 aiTap 步（taskId=2）命中引擎日志', () => {
  const hit = filterEngineLog(mixedLog, 2, mixedTasks)
  assert.equal(hit.length, 1, 'YAML 步 1 的引擎日志应挂到其唯一工具步 taskId=2')
  assert.equal(hit[0].error, 'LOCATE_MISS')
})

test('V2 混合用例：agent 步的子调用（taskId=0/1）不得命中引擎日志', () => {
  assert.deepEqual(filterEngineLog(mixedLog, 0, mixedTasks), [])
  assert.deepEqual(filterEngineLog(mixedLog, 1, mixedTasks), [])
})

test('V2 纯引擎用例：YAML stepIndex 与 recorder index 对齐', () => {
  const tasks = [
    { taskId: '0', type: 'tap' },
    { taskId: '1', type: 'input' },
  ]
  const log = [
    { step: 0, type: 'aiTap', tool: 'tap', ok: true, error: null },
    { step: 1, type: 'aiInput', tool: 'input', ok: false, error: 'X' },
  ]
  assert.equal(filterEngineLog(log, 0, tasks).length, 1)
  assert.equal(filterEngineLog(log, 1, tasks).length, 1)
  assert.equal(filterEngineLog(log, 1, tasks)[0].error, 'X')
})

test('V2 agent 步多子调用 + 后续引擎步：日志只挂引擎步', () => {
  // YAML: [ai(3 个工具步), sleep(1 步), aiTap(1 步)] → recorder 0,1,2 | 3 | 4
  const tasks = [
    { taskId: '0', type: 'uitree' },
    { taskId: '1', type: 'tap' },
    { taskId: '2', type: 'input' },
    { taskId: '3', type: 'sleep' },
    { taskId: '4', type: 'tap' },
  ]
  const log = [{ step: 2, type: 'aiTap', tool: 'tap', ok: true, error: null }]
  assert.deepEqual(filterEngineLog(log, 0, tasks), [])
  assert.deepEqual(filterEngineLog(log, 1, tasks), [])
  assert.deepEqual(filterEngineLog(log, 2, tasks), [])
  assert.deepEqual(filterEngineLog(log, 3, tasks), [])
  assert.equal(filterEngineLog(log, 4, tasks).length, 1)
})

test('V2 aiAssert/aiWaitFor 直记账步占一个 recorder 位', () => {
  // YAML: [aiAssert(1 步), aiTap(1 步)] → recorder 0 | 1；engineLog.step=1
  const tasks = [
    { taskId: '0', type: 'aiAssert' },
    { taskId: '1', type: 'tap' },
  ]
  const log = [{ step: 1, type: 'aiTap', tool: 'tap', ok: false, error: 'MISS' }]
  assert.deepEqual(filterEngineLog(log, 0, tasks), [])
  assert.equal(filterEngineLog(log, 1, tasks).length, 1)
})

test('V2 tap_each_row 父步 + answer_row 子步：引擎日志挂父步，子步不重复命中', () => {
  // YAML: [aiTapEach → tap_each_row(1 步) + answer_row×2, aiTap(1 步)]
  // recorder: 0=tap_each_row, 1/2=answer_row, 3=tap；engineLog.step=1（YAML 第 2 步）
  const tasks = [
    { taskId: '0', type: 'tap_each_row' },
    { taskId: '1', type: 'answer_row' },
    { taskId: '2', type: 'answer_row' },
    { taskId: '3', type: 'tap' },
  ]
  const log = [{ step: 1, type: 'aiTap', tool: 'tap', ok: true, error: null }]
  assert.deepEqual(filterEngineLog(log, 0, tasks), [], 'aiTapEach 是 YAML 步 0，不命中 step=1')
  assert.deepEqual(filterEngineLog(log, 1, tasks), [])
  assert.deepEqual(filterEngineLog(log, 2, tasks), [])
  assert.equal(filterEngineLog(log, 3, tasks).length, 1)
})

test('V2 降级链：引擎步 MISS 后 agent 视觉轮产生多条工具步，日志仍挂该 YAML 步全部相关步', () => {
  // YAML: [aiTap(MISS→降级轮调 locate+tap 两步)] → recorder 0=tap(失败),1=locate,2=tap(成功)
  // engineLog 有 step=0 的两条（主调用 + visual-fallback）
  const tasks = [
    { taskId: '0', type: 'tap' },
    { taskId: '1', type: 'locate' },
    { taskId: '2', type: 'tap' },
  ]
  const log = [
    { step: 0, type: 'aiTap', tool: 'tap', ok: false, error: 'LOCATE_MISS' },
    { step: 0, type: 'aiTap+visual-fallback', tool: 'agent', ok: true, error: null },
  ]
  // 三个 recorder 步都属于 YAML 步 0（引擎步 + 其降级轮），都应命中
  assert.equal(filterEngineLog(log, 0, tasks).length, 2)
  assert.equal(filterEngineLog(log, 1, tasks).length, 2)
  assert.equal(filterEngineLog(log, 2, tasks).length, 2)
})

test('V2 无 tasks 时退回直接匹配（兼容旧调用）', () => {
  const log = [{ step: 1, type: 'aiTap', tool: 'tap', ok: true, error: null }]
  assert.equal(filterEngineLog(log, 1).length, 1)
  assert.deepEqual(filterEngineLog(log, 0), [])
})

test('V2 空日志/非法输入不抛错', () => {
  assert.deepEqual(filterEngineLog([], 0, mixedTasks), [])
  assert.deepEqual(filterEngineLog(null, 0, mixedTasks), [])
  assert.deepEqual(filterEngineLog(mixedLog, null, mixedTasks), [])
})
// —— caseStepIndex 精确匹配（报告契约 §2.1：新报告不再启发式猜 YAML 步归属） ——
test('filterEngineLog：task 带 caseStepIndex 时精确匹配 YAML 步（不走启发式）', () => {
  const tasks = [
    { taskId: '0', type: 'tap', caseStepIndex: 0 },
    { taskId: '1', type: 'uitree', caseStepIndex: 1 },
    { taskId: '2', type: 'tap', caseStepIndex: 1 },
  ]
  const log = [
    { step: 0, type: 'aiTap', tool: 'tap', ok: true },
    { step: 1, type: 'aiTap', tool: 'tap', ok: false, error: 'x' },
  ]
  assert.deepEqual(filterEngineLog(log, '0', tasks).map((e) => e.ok), [true], 'task 0 → YAML 步 0')
  assert.deepEqual(filterEngineLog(log, '1', tasks).map((e) => e.error), ['x'], 'task 1 → YAML 步 1')
  assert.deepEqual(filterEngineLog(log, '2', tasks).map((e) => e.error), ['x'], 'task 2 同属 YAML 步 1（agent 步的两个子调用共享）')
})
