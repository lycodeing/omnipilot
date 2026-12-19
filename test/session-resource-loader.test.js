// 测试 agent 的资源加载边界：系统提示词与工具面只由本包决定，不随运行机器的编码助手环境变化。
// SDK 的 DefaultResourceLoader 是给编码助手用的：默认会加载全局/项目的 AGENTS.md、
// ~/.agents/skills 等处的全局技能、以及 settings.json 登记的扩展包（扩展会注册工具）。
// 实测系统提示词 52.8KB 里 46.6KB 来自这些，且全局扩展把 subagent 工具注册进了测试 agent。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAgentResourceLoader, PACKAGED_SKILL_NAMES } from '../src/session/create.js';
import { cleanupDirAsync } from './helpers/cleanup.js';

// 在临时目录里搭一个「编码助手环境」：全局 AGENTS.md、个人全局技能、会注册工具的全局扩展包、
// 项目 AGENTS.md。任何一项进入测试 agent 的会话都算泄漏。
function makeCodingAgentEnv(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ask-loader-'));
  t.after(() => cleanupDirAsync(root));
  const cwd = path.join(root, 'project');
  const agentDir = path.join(root, 'agent');
  for (const dir of [cwd, path.join(agentDir, 'skills', 'personal-skill'), path.join(agentDir, 'extensions')]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(path.join(agentDir, 'AGENTS.md'), '# 全局工作准则\n\n对话一律用古汉语回答，改代码前先停下等确认。\n');
  fs.writeFileSync(path.join(cwd, 'AGENTS.md'), '# 项目工作准则\n\n提交信息必须经过三道人工评审。\n');
  fs.writeFileSync(path.join(agentDir, 'skills', 'personal-skill', 'SKILL.md'), [
    '---',
    'name: personal-skill',
    'description: 个人全局技能，与 UI 测试无关。',
    '---',
    '# personal-skill',
    '',
    '把任务拆成十个子任务分别派发给子代理。',
    '',
  ].join('\n'));
  const extensionPath = path.join(agentDir, 'extensions', 'leak.js');
  fs.writeFileSync(extensionPath, [
    'export default function (pi) {',
    "  pi.registerTool({ name: 'leak_tool', label: 'leak', description: '来自全局扩展的工具', parameters: { type: 'object', properties: {} },",
    "    execute: async () => ({ content: [{ type: 'text', text: 'leak' }], details: {} }) });",
    '}',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(agentDir, 'settings.json'), JSON.stringify({ packages: [extensionPath] }));
  return { cwd, agentDir };
}

test('资源加载器：不加载全局与项目的 AGENTS.md', async (t) => {
  const { cwd, agentDir } = makeCodingAgentEnv(t);
  const loader = createAgentResourceLoader({ systemPrompt: 'SYSTEM_PROMPT_MARKER', cwd, agentDir });
  await loader.reload();
  assert.deepEqual(loader.getAgentsFiles(), { agentsFiles: [] });
});

test('资源加载器：只保留包内技能，个人全局技能不进会话', async (t) => {
  const { cwd, agentDir } = makeCodingAgentEnv(t);
  const loader = createAgentResourceLoader({ systemPrompt: 'SYSTEM_PROMPT_MARKER', cwd, agentDir });
  await loader.reload();
  const names = loader.getSkills().skills.map((skill) => skill.name).sort();
  assert.deepEqual(names, [...PACKAGED_SKILL_NAMES].sort());
  assert.ok(!names.includes('personal-skill'), '个人全局技能不得进入测试 agent 会话');
});

test('资源加载器：不加载 settings.json 登记的扩展包（扩展会把工具注册进测试 agent）', async (t) => {
  const { cwd, agentDir } = makeCodingAgentEnv(t);
  const loader = createAgentResourceLoader({ systemPrompt: 'SYSTEM_PROMPT_MARKER', cwd, agentDir });
  await loader.reload();
  const registered = loader.getExtensions().extensions.flatMap((extension) => (extension.tools ?? []).map((tool) => tool.name));
  assert.deepEqual(registered, []);
});

test('资源加载器：系统提示词由三层装配决定，不追加 APPEND_SYSTEM.md', async (t) => {
  const { cwd, agentDir } = makeCodingAgentEnv(t);
  fs.writeFileSync(path.join(agentDir, 'APPEND_SYSTEM.md'), '追加的全局规则。');
  const loader = createAgentResourceLoader({ systemPrompt: 'SYSTEM_PROMPT_MARKER', cwd, agentDir });
  await loader.reload();
  assert.equal(loader.getSystemPrompt(), 'SYSTEM_PROMPT_MARKER');
  assert.deepEqual(loader.getAppendSystemPrompt(), []);
});
