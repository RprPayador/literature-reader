import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const pluginDir = path.join(rootDir, 'plugin-dist');

test('MCP bilingual translation: custom LLM batching, SQLite cache hits, manual session save, and clear', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-reader-translate-test-'));
  const dataDir = path.join(tmpDir, 'data');

  let llmHits = 0;
  const mockServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      llmHits++;
      assert.ok(req.url?.includes('/chat/completions'));
      const parsed = JSON.parse(body);
      const userContent = parsed.messages[parsed.messages.length - 1].content;
      assert.match(userContent, /<<<SEG:0>>>/);
      assert.match(userContent, /<<<SEG:1>>>/);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content:
                  '<<<SEG:0>>>\n基于智能手机的多传感器融合定位。\n<<<END:0>>>\n\n' +
                  '<<<SEG:1>>>\n我们提出了通用的视觉地点识别框架。\n<<<END:1>>>',
              },
            },
          ],
        }),
      );
    });
  });

  await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  const address = mockServer.address();
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;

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
  const client = new Client({ name: 'translate-test-harness', version: '1.0.0' });
  await client.connect(transport);

  try {
    // 1. Configure custom OpenAI-compatible profile
    const saveSettingsRes = await client.callTool({
      name: 'app_save_model_settings',
      arguments: {
        profiles: [
          {
            id: 'prof_mock',
            name: 'Mock Translator',
            provider: 'openai-compatible',
            baseUrl,
            apiKey: 'sk-test',
            model: 'mock-gpt',
          },
        ],
        activeProfileId: 'prof_mock',
      },
    });
    assert.ok(!saveSettingsRes.isError);

    // 2. Batch translate 2 segments via auto -> custom_api
    const trRes = await client.callTool({
      name: 'app_translate_segments',
      arguments: {
        docId: 'doc_test_1',
        page: 2,
        targetLang: 'zh-CN',
        engine: 'auto',
        segments: [
          { segmentId: 'p2_s1', text: 'Smartphone-based multi-sensor fusion positioning.' },
          { segmentId: 'p2_s2', text: 'We propose a universal visual place recognition framework.' },
        ],
      },
    });
    assert.ok(!trRes.isError);
    assert.equal(trRes.structuredContent.engineUsed, 'custom_api');
    assert.equal(trRes.structuredContent.newlyTranslated, 2);
    assert.equal(trRes.structuredContent.cachedHits, 0);
    assert.equal(llmHits, 1);
    assert.equal(trRes.structuredContent.entries[0].translatedText, '基于智能手机的多传感器融合定位。');
    assert.equal(trRes.structuredContent.entries[1].translatedText, '我们提出了通用的视觉地点识别框架。');

    // 3. Re-query without forceRefresh must hit SQLite cache (0 LLM calls)
    const cachedRes = await client.callTool({
      name: 'app_translate_segments',
      arguments: {
        docId: 'doc_test_1',
        page: 2,
        targetLang: 'zh-CN',
        engine: 'auto',
        segments: [
          { segmentId: 'p2_s1', text: 'Smartphone-based multi-sensor fusion positioning.' },
          { segmentId: 'p2_s2', text: 'We propose a universal visual place recognition framework.' },
        ],
      },
    });
    assert.equal(cachedRes.structuredContent.cachedHits, 2);
    assert.equal(cachedRes.structuredContent.newlyTranslated, 0);
    assert.equal(llmHits, 1);

    // 4. Verify save_pdf_translation + app_get_page_translations + clear
    const saveManualRes = await client.callTool({
      name: 'save_pdf_translation',
      arguments: {
        docId: 'doc_test_1',
        page: 3,
        targetLang: 'zh-CN',
        items: [
          {
            segmentId: 'p3_s1',
            sourceText: 'Section III Methodology',
            translatedText: '第三节 方法论',
          },
        ],
      },
    });
    assert.ok(!saveManualRes.isError);

    const page3Res = await client.callTool({
      name: 'app_get_page_translations',
      arguments: { docId: 'doc_test_1', page: 3, targetLang: 'zh-CN' },
    });
    assert.equal(page3Res.structuredContent.entries.length, 1);
    assert.equal(page3Res.structuredContent.entries[0].translatedText, '第三节 方法论');
    assert.equal(page3Res.structuredContent.entries[0].engine, 'agy_session');

    const clearRes = await client.callTool({
      name: 'app_clear_page_translations',
      arguments: { docId: 'doc_test_1', page: 3, targetLang: 'zh-CN' },
    });
    assert.equal(clearRes.structuredContent.cleared, 1);
  } finally {
    await client.close();
    await new Promise((resolve) => mockServer.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
