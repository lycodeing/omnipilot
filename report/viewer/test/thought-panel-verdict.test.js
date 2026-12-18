// V1 集成回归（A-判词批 blocked 协调）：ThoughtPanel.vue 的 assertVerdict 必须把
// {task, assertions} 传给 parseAssertVerdict——assertions[].passed 是权威判定，
// 组件只传 thought 会让权威路径在真实报告里失效（退回关键词解析）。
// 用 @vue/compiler-sfc（viewer 本地 devDependency）编译 SFC 的 <script setup>，
// 动态 import 后直接执行 setup() 检查 computed 值。不触网、不跑浏览器。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const require = createRequire(import.meta.url)
// compiler-sfc 是 CJS 包，从 viewer 自己的 node_modules 解析（根 node_modules 没有）。
// report/viewer/node_modules 被 .gitignore 排除：新克隆只跑根目录 npm ci 时依赖不存在，
// 此时顶层 require 会 MODULE_NOT_FOUND 把整个文件判失败——改为明确 skip，装了依赖则照常运行。
let compilerSfc = null
let skipReason = null
try {
  compilerSfc = require(path.join(__dirname, '../node_modules/@vue/compiler-sfc'))
} catch (error) {
  if (error.code === 'MODULE_NOT_FOUND' || error.code === 'ENOENT') {
    skipReason = 'report/viewer 依赖未安装，跳过（先跑 npm --prefix report/viewer ci）'
    console.warn(`[skip] ${skipReason}`)
  } else {
    throw error
  }
}
const { parse, compileScript } = compilerSfc ?? {}
// node:test 的 skip 选项为 null 也会跳过（只有 undefined 才运行），故未跳过时不传该键。
const runOptions = skipReason ? { skip: skipReason } : {}

async function loadComponentSetup() {
  const file = path.join(__dirname, '../src/components/ThoughtPanel.vue')
  const src = fs.readFileSync(file, 'utf8')
  const { descriptor } = parse(src, { filename: file })
  const compiled = compileScript(descriptor, { id: 'thought-panel-test', inlineTemplate: false })
  // data URL 模块没有相对解析基准：把相对 import 改写为绝对 file URL
  const base = path.dirname(file)
  const code = compiled.content
    .replace(/from\s+'(\.[^']+)'/g, (_m, p) => `from '${new URL(p, `file://${base}/`).href}'`)
    .replace(/from\s+'vue'/g, `from '${new URL('../../node_modules/vue/index.mjs', `file://${base}/`).href}'`)
  const mod = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)
  return mod.default
}

function runSetup(comp, props) {
  const full = { task: null, tasks: [], assertions: [], engineLog: [], screenshots: {}, ...props }
  return comp.setup(full, { expose() {}, attrs: {}, slots: {}, emit() {} })
}

test('V1 集成：ThoughtPanel 以 assertions[].passed 为权威（thought 关键词冲突时不推翻）', runOptions, async () => {
  const comp = await loadComponentSetup()
  const setup = runSetup(comp, {
    task: { type: 'aiAssert', taskId: '0', status: 'finished', thought: '校验失败', param: { target: '列表按时间倒序' } },
    assertions: [{ text: '列表按时间倒序', passed: true, reason: '首项时间晚于次项' }],
  })
  const verdict = setup.assertVerdict.value
  assert.ok(verdict, '应产出判定卡数据')
  assert.equal(verdict.passed, true, 'assertions[].passed=true 必须压倒 thought 里的 fail 关键词')
  assert.equal(verdict.reason, '首项时间晚于次项')
})

test('V1 集成：无权威断言时 ThoughtPanel 仍走 thought 关键词回退（口径与引擎一致）', runOptions, async () => {
  const comp = await loadComponentSetup()
  const setup = runSetup(comp, {
    task: { type: 'aiAssert', taskId: '0', status: 'failed', thought: '密码输入不正确', param: { target: '密码正确' } },
    assertions: [],
  })
  const verdict = setup.assertVerdict.value
  assert.ok(verdict)
  assert.equal(verdict.passed, false, '「不正确」否定形态必须判失败（S2 口径）')
})