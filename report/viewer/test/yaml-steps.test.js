// YAML 步视图模型测试（报告契约 §2.1 / §2.2）：hasYamlView 判定、DSL 行描述、
// 语法分类、buildYamlSteps 合并（未执行步灰显 / 子步归属 / 结果优先）、引擎日志按 YAML 步过滤。
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  hasYamlView,
  describeYamlStep,
  classifyYamlStep,
  buildYamlSteps,
  engineLogForYamlStep,
  yamlStepStatusMeta,
  datasetColumns,
  cellText,
} from '../src/utils/yaml-steps.js'

const SNAPSHOT = {
  source: 'cases/demo.yaml',
  sha: 'abcdef0123',
  stepCount: 4,
  steps: [
    { type: 'aiTap', text: '热榜' },
    { type: 'ai', text: '点开第一篇文章' },
    { type: 'aiAssert', text: '能看到文章详情' },
    { type: 'aiScroll', text: 'down', distancePct: 100 },
  ],
}

function makeExec(over = {}) {
  return {
    id: 'run-1',
    name: 'demo',
    tasks: [
      { taskId: '0', type: 'tap', status: 'finished', caseStepIndex: 0, param: { target: '热榜' }, timing: { durationMs: 120 } },
      { taskId: '1', type: 'uitree', status: 'finished', caseStepIndex: 1, timing: { durationMs: 30 } },
      { taskId: '2', type: 'tap', status: 'finished', caseStepIndex: 1, param: { target: '第一篇' }, timing: { durationMs: 200 } },
      { taskId: '3', type: 'aiAssert', status: 'failed', caseStepIndex: 2, thought: '未看到详情', errorMessage: '未看到文章详情', timing: { durationMs: 900 } },
    ],
    caseSnapshot: SNAPSHOT,
    caseStepResults: [
      { index: 0, status: 'finished', durationMs: 130, answer: null, error: null },
      { index: 1, status: 'finished', durationMs: 500, answer: '已点开第一篇文章', error: null },
      { index: 2, status: 'failed', durationMs: 950, answer: '{"passed": false, "reason": "未看到文章详情"}', error: '未看到文章详情' },
    ],
    ...over,
  }
}

test('hasYamlView：需 caseSnapshot.steps 且存在 caseStepIndex 或 caseStepResults', () => {
  assert.equal(hasYamlView(makeExec()), true)
  assert.equal(hasYamlView(makeExec({ caseStepResults: undefined })), true, '有 caseStepIndex 即可')
  assert.equal(hasYamlView(makeExec({ tasks: [] })), true, '有 caseStepResults 即可')
  assert.equal(hasYamlView(makeExec({ caseSnapshot: undefined })), false, '无快照 → 旧视图')
  assert.equal(hasYamlView(makeExec({ caseSnapshot: { steps: [] } })), false, '空 steps → 旧视图')
  assert.equal(hasYamlView(makeExec({ tasks: [], caseStepResults: undefined })), false, '既无索引也无结果 → 旧视图')
  assert.equal(hasYamlView(null), false)
})

test('describeYamlStep：命令名 + 主文本 + 参数行（sleep/net/launch 特例，内部字段隐藏）', () => {
  assert.deepEqual(describeYamlStep({ type: 'aiTap', text: '热榜' }), { command: 'aiTap', text: '热榜', params: [] })
  const scroll = describeYamlStep({ type: 'aiScroll', text: 'down', distancePct: 100, timeout: 12000 })
  assert.equal(scroll.command, 'aiScroll')
  assert.equal(scroll.text, 'down')
  assert.deepEqual(scroll.params.map((p) => p.label), ['distancePct=100%', 'timeout=12s'])
  const sleep = describeYamlStep({ type: 'sleep', seconds: 1 })
  assert.equal(sleep.text, '1s')
  const net = describeYamlStep({ type: 'net', profile: 'weak-2g' })
  assert.equal(net.text, 'weak-2g')
  const launch = describeYamlStep({ type: 'launch', text: 'com.demo', clean: true })
  assert.equal(launch.text, 'com.demo')
  assert.deepEqual(launch.params.map((p) => p.label), ['clean=true'])
  const coord = describeYamlStep({ type: 'tap', x: 100, y: 200 })
  assert.equal(coord.text, '(100, 200)')
  assert.equal(describeYamlStep({ type: 'aiWaitFor', text: '等「热榜」出现', timeout: 12000, _inlineTimeout: true }).params.length, 1)
})

test('classifyYamlStep：断言 / 简单引擎步（≤1 子步）/ 复杂步（多子步或 agent 步）', () => {
  assert.equal(classifyYamlStep('aiAssert', 1), 'assert')
  assert.equal(classifyYamlStep('aiTap', 1), 'simple')
  assert.equal(classifyYamlStep('aiTap', 0), 'simple', '未执行的引擎步仍按 simple 展示')
  assert.equal(classifyYamlStep('aiTap', 3), 'complex', '降级链多子步 → complex')
  assert.equal(classifyYamlStep('ai', 2), 'complex')
  assert.equal(classifyYamlStep('aiQuery', 1), 'complex')
  assert.equal(classifyYamlStep('aiTapEach', 4), 'complex')
  assert.equal(classifyYamlStep('autoFlow', 0), 'complex')
  assert.equal(classifyYamlStep('tap', 1), 'simple', '坐标步也是引擎直执行单步')
})

test('buildYamlSteps：按快照顺序合并结果与子步，未执行步标 unexecuted', () => {
  const steps = buildYamlSteps(makeExec())
  assert.equal(steps.length, 4)
  assert.deepEqual(steps.map((s) => s.index), [0, 1, 2, 3])

  const s0 = steps[0]
  assert.equal(s0.type, 'aiTap')
  assert.equal(s0.status, 'finished')
  assert.equal(s0.kind, 'simple')
  assert.equal(s0.durationMs, 130, '优先取 caseStepResults.durationMs')
  assert.equal(s0.answer, null)
  assert.deepEqual(s0.tasks.map((t) => t.taskId), ['0'])

  const s1 = steps[1]
  assert.equal(s1.kind, 'complex', 'ai 步 → complex')
  assert.equal(s1.answer, '已点开第一篇文章')
  assert.equal(s1.durationMs, 500)
  assert.deepEqual(s1.tasks.map((t) => t.taskId), ['1', '2'], '子步按 caseStepIndex 归属')

  const s2 = steps[2]
  assert.equal(s2.kind, 'assert')
  assert.equal(s2.status, 'failed')
  assert.equal(s2.error, '未看到文章详情')

  const s3 = steps[3]
  assert.equal(s3.status, 'unexecuted', '无结果且无子步 → 未执行（fail-fast/timeout 跳过）')
  assert.equal(s3.kind, 'simple')
  assert.equal(s3.durationMs, 0)
  assert.equal(s3.error, null)
})

test('buildYamlSteps：无 caseStepResults 时按子步推导状态（旧形状容错）', () => {
  const exec = makeExec({ caseStepResults: undefined })
  const steps = buildYamlSteps(exec)
  assert.equal(steps[0].status, 'finished')
  assert.equal(steps[1].status, 'finished')
  assert.equal(steps[2].status, 'failed')
  assert.equal(steps[3].status, 'unexecuted')
  assert.equal(steps[0].durationMs, 120, '退回子步耗时之和')
  assert.equal(steps[1].durationMs, 230)
  assert.equal(steps[2].error, '未看到文章详情', '错误退回子步 errorMessage')
})

test('buildYamlSteps：空快照返回空数组', () => {
  assert.deepEqual(buildYamlSteps(null), [])
  assert.deepEqual(buildYamlSteps({ tasks: [] }), [])
})

test('engineLogForYamlStep：按 engineLog[].step（YAML 索引）过滤', () => {
  const log = [
    { step: 0, type: 'aiTap', tool: 'tap', ok: true, error: null },
    { step: 2, type: 'aiAssert', tool: 'agent', ok: false, error: 'x' },
    { step: 2, type: 'aiAssert', tool: 'query-not-stored', ok: false, error: 'y' },
  ]
  assert.deepEqual(engineLogForYamlStep(log, 0).length, 1)
  assert.deepEqual(engineLogForYamlStep(log, 2).map((e) => e.error), ['x', 'y'])
  assert.deepEqual(engineLogForYamlStep(log, 1), [])
  assert.deepEqual(engineLogForYamlStep(null, 0), [])
})

test('yamlStepStatusMeta：状态 → 标签与色调', () => {
  assert.deepEqual(yamlStepStatusMeta('finished'), { label: '成功', tone: 'pass' })
  assert.deepEqual(yamlStepStatusMeta('failed'), { label: '失败', tone: 'fail' })
  assert.deepEqual(yamlStepStatusMeta('error'), { label: '异常', tone: 'fail' })
  assert.deepEqual(yamlStepStatusMeta('cancelled'), { label: '未执行', tone: 'pend' })
  assert.deepEqual(yamlStepStatusMeta('unexecuted'), { label: '未执行', tone: 'pend' })
})

test('buildYamlSteps：datasets 透传到 YAML 步视图模型；缺省为空数组', () => {
  const exec = makeExec()
  exec.caseStepResults[1].datasets = [{ name: 'web_hn_ask', count: 3, total: 5, rows: [{ title: 'A' }, { title: 'B' }, { title: 'C' }] }]
  const steps = buildYamlSteps(exec)
  assert.equal(steps[1].datasets.length, 1)
  assert.equal(steps[1].datasets[0].name, 'web_hn_ask')
  assert.equal(steps[1].datasets[0].count, 3)
  assert.deepEqual(steps[0].datasets, [])
})

test('datasetColumns：键并集（首行键序优先），最多 maxCols 列', () => {
  assert.deepEqual(datasetColumns([{ a: 1, b: 2 }, { b: 3, c: 4 }]), ['a', 'b', 'c'])
  assert.deepEqual(datasetColumns([]), [])
  assert.deepEqual(datasetColumns([{ a: 1, b: 2, c: 3 }], 2), ['a', 'b'])
})

test('cellText：null/undefined 空串、对象 JSON 化、长串截断', () => {
  assert.equal(cellText(null), '')
  assert.equal(cellText(undefined), '')
  assert.equal(cellText('abc'), 'abc')
  assert.equal(cellText({ a: 1 }), '{"a":1}')
  assert.equal(cellText('x'.repeat(80), 10), 'xxxxxxxxxx…')
})
