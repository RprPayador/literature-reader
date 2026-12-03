import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import ts from 'typescript';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const pluginDir = path.join(rootDir, 'plugin-dist');

async function loadTsModule(relPath) {
  const fullPath = path.join(rootDir, relPath);
  const src = fs.readFileSync(fullPath, 'utf-8');
  const transpiled = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const dataUrl = `data:text/javascript;base64,${Buffer.from(transpiled, 'utf-8').toString('base64')}`;
  return import(dataUrl);
}

test('contextAnchor extracts nearest table/section heading and exact surrounding snippet around short terms', async () => {
  const { cleanPdfText, extractNearestHeading, buildContextSnippet, formatPositionBadge } =
    await loadTsModule('web/src/contextAnchor.ts');

  assert.equal(cleanPdfText('脉 冲 当 量  200 Hz  SPAN-100C'), '脉冲当量 200 Hz SPAN-100C');

  const beforeRaw = [
    '1.2 实验设备与器件参数',
    '表 1-1 实验室五款典型 IMU 主要误差性能指标',
    'IMU 型号与定位 陀螺仪指标 加速度计指标 脉 冲',
  ].join('\n');
  const afterRaw = ' / 备注\n零偏 (°/h) ARW (°/√h) 零偏 (mGal)';

  assert.equal(extractNearestHeading(beforeRaw), '表 1-1 实验室五款典型 IMU 主要误差性能指标');
  assert.equal(
    extractNearestHeading('2.2 标定结果分析\n表 2-4、表 2-5 和图 2-4 给出了加速度计 12 项参数标定结果。'),
    '2.2 标定结果分析',
    'Body sentence referencing tables must NOT be misclassified as a caption',
  );

  const res = buildContextSnippet({ beforeRaw, quote: '当量', afterRaw });
  assert.equal(res.section, '表 1-1 实验室五款典型 IMU 主要误差性能指标');
  assert.ok(res.context.includes('加速度计指标 脉冲【当量】/ 备注 零偏'), `Expected highlighted context, got: ${res.context}`);

  // Long selection (> 120 chars) must not duplicate full quote
  const longQuote = '这是一个非常长的段落引用内容，用来验证当用户框选整段文字时不会把几百字重复粘贴两次到上下文里。'.repeat(4);
  const longRes = buildContextSnippet({
    beforeRaw: '前文引导句：关于捷联惯导标定原理。',
    quote: longQuote,
    afterRaw: '后文衔接句：表 2-1 给出了实验误差统计。',
  });
  assert.ok(longRes.context.includes('前接「'));
  assert.ok(longRes.context.includes('后接「'));
  assert.ok(!longRes.context.includes(longQuote));

  assert.equal(formatPositionBadge([{ x: 0.2, y: 0.24, w: 0.1, h: 0.02 }]), '上部 24%');
  assert.equal(formatPositionBadge([{ x: 0.2, y: 0.52, w: 0.1, h: 0.02 }]), '中部 52%');
  assert.equal(formatPositionBadge([{ x: 0.2, y: 0.85, w: 0.1, h: 0.02 }]), '下部 85%');
});

test('MCP server persists and formats annotation context & section in list_pdf_annotations', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-context-anchor-test-'));
  const dataDir = path.join(tmpDir, 'data');

  const transport = new StdioClientTransport({
    command: 'node',
    args: [
      path.join(pluginDir, 'dist', 'server.cjs'),
      '--stdio-direct',
      '--data-dir',
      dataDir,
      '--plugin-root',
      pluginDir,
    ],
  });
  const client = new Client({ name: 'context-anchor-test', version: '1.0.0' });
  await client.connect(transport);

  try {
    const docId = 'abc1234567890abcdef12345';
    await client.callTool({
      name: 'app_register_opaque_doc',
      arguments: { docId, name: '惯性导航原理_综合实验报告.pdf', size: 12345 },
    });

    const saved = await client.callTool({
      name: 'app_save_annotation',
      arguments: {
        docId,
        page: 4,
        style: 'highlight',
        color: 'yellow',
        rects: [{ x: 0.62, y: 0.26, w: 0.05, h: 0.015 }],
        quote: '当量',
        context: '…加速度计指标 脉冲【当量】 / 备注 零偏 (°/h)…',
        section: '表 1-1 实验室五款典型 IMU 主要误差性能指标',
        comment: '这个东西是这么叫的吗，好像叫标度因子？',
      },
    });

    const ann = saved.structuredContent.annotation;
    assert.equal(ann.context, '…加速度计指标 脉冲【当量】 / 备注 零偏 (°/h)…');
    assert.equal(ann.section, '表 1-1 实验室五款典型 IMU 主要误差性能指标');

    const listed = await client.callTool({
      name: 'list_pdf_annotations',
      arguments: { docId },
    });
    const text = listed.content[0].text;
    assert.ok(text.includes('页内 26%'), `Expected page position in markdown: ${text}`);
    assert.ok(text.includes('表 1-1 实验室五款典型 IMU 主要误差性能指标'));
    assert.ok(text.includes('**所在上下文**: …加速度计指标 脉冲【当量】 / 备注 零偏 (°/h)…'));
  } finally {
    await client.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
