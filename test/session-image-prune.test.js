// 会话历史截图治理决策纯函数单测：占位符构造 / 单消息图片替换 / 图片计数。
// 治理执行路径（保留最近 N 张、旧工具结果截断、工具轮折叠）的用例在
// test/session-context-governor.test.js（经 appendContextEdit 对实际请求生效）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { replaceImagesWithPlaceholder, countImages, placeholderFor, PLACEHOLDER_PREFIX, TOOLRESULT_PLACEHOLDER } from '../src/session/image-prune.js';

const img = (kb = 100) => ({ type: 'image', mimeType: 'image/png', data: 'A'.repeat(Math.round(kb * 1024 * 4 / 3)) });

test('countImages：统计 content 里的 image block', () => {
  const msgs = [
    { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    { role: 'toolResult', content: [img(), { type: 'text', text: 'meta' }] },
    { role: 'toolResult', content: [img(), img()] },
  ];
  assert.equal(countImages(msgs), 3);
  assert.equal(countImages([]), 0);
  assert.equal(countImages(null), 0);
});

test('replaceImagesWithPlaceholder：单个消息内 image → 文字占位符', () => {
  const msg = { role: 'toolResult', content: [img(200), { type: 'text', text: 'meta' }] };
  const r = replaceImagesWithPlaceholder(msg);
  assert.equal(r.changed, true);
  assert.equal(r.count, 1);
  assert.equal(r.content[0].type, 'text');
  assert.ok(r.content[0].text.startsWith(PLACEHOLDER_PREFIX));
  assert.ok(r.content[0].text.includes('~200KB'), '占位符含原图大小');
  assert.equal(r.content[1].type, 'text', '非图片块保留');
});

test('replaceImagesWithPlaceholder：无图不改动', () => {
  const msg = { role: 'user', content: [{ type: 'text', text: 'x' }] };
  assert.equal(replaceImagesWithPlaceholder(msg).changed, false);
  assert.equal(replaceImagesWithPlaceholder({ role: 'user' }).changed, false);
  assert.equal(replaceImagesWithPlaceholder(null).changed, false);
});

test('placeholderFor：占位符可读（含 MIME、尺寸与省略说明）', () => {
  const t = placeholderFor(img(340)).text;
  assert.ok(t.startsWith(PLACEHOLDER_PREFIX), t);
  assert.ok(t.includes('340KB'), t);
  assert.ok(t.includes('image/png'), t);
  assert.ok(t.includes('已省略以省 token'), t);
});

test('placeholderFor：缺 data/mimeType 时兜底（不抛错）', () => {
  const t = placeholderFor({ type: 'image' }).text;
  assert.ok(t.includes('image'), 'mimeType 缺失兜底 image');
  assert.ok(!t.includes('KB'), '无 data 不标尺寸');
  assert.equal(placeholderFor(null).type, 'text');
});

test('TOOLRESULT_PLACEHOLDER：截断占位符前缀契约（context-governor 消费）', () => {
  assert.equal(TOOLRESULT_PLACEHOLDER, '[工具结果已截断');
});