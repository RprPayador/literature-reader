import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

async function loadTsModule(relPath) {
  const result = await esbuild.build({
    entryPoints: [path.join(rootDir, relPath)],
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
    external: ['pdfjs-dist', 'pdfjs-dist/*'],
  });
  const tmpFile = path.join(rootDir, `.tmp-qa-test-${Date.now()}-${Math.random().toString(16).slice(2)}.mjs`);
  fs.writeFileSync(tmpFile, result.outputFiles[0].text, 'utf-8');
  try {
    return await import(`file:///${tmpFile.replace(/\\/g, '/')}`);
  } finally {
    try {
      fs.rmSync(tmpFile, { force: true });
    } catch {
      // Ignore cleanup
    }
  }
}

function makeDummyPdf(tag) {
  return Buffer.from(
    `%PDF-1.4\n1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj\n2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj\n3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>endobj\n4 0 obj<< /Length 22 >>stream\nBT (${tag}) Tj ET\nendstream\nendobj\ntrailer<< /Root 1 0 R >>\n%%EOF\n`,
    'utf-8',
  );
}

test('QaStore supports configurable SQLite DB path, multi-turn sync, custom multimodal LLM providers, and PDF recompile migration', async () => {
  const { QaStore } = await loadTsModule('src/qaStore.ts');
  const { PdfStore } = await loadTsModule('src/store.ts');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-qa-unit-'));
  const dataDir = path.join(tmpDir, 'data');
  const customDbDir = path.join(tmpDir, 'custom-db-location');
  const customDbFile = path.join(customDbDir, 'my-notes-qa.sqlite');
  const pdfPath = path.join(tmpDir, 'paper.pdf');
  fs.writeFileSync(pdfPath, makeDummyPdf('Version 1'));

  // Mock LLM HTTP endpoint verifying OpenAI-compatible multimodal, Gemini, and Anthropic payloads
  const receivedRequests = [];
  const mockSrv = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw || '{}');
    receivedRequests.push({ url: req.url, headers: req.headers, body });

    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url?.includes(':generateContent')) {
      res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Gemini 解析：该公式表示陀螺仪漂移角速率。' }] } }] }));
    } else if (req.url?.includes('/v1/messages')) {
      res.end(JSON.stringify({ content: [{ type: 'text', text: 'Anthropic 解析：已校验推导过程。' }] }));
    } else {
      res.end(
        JSON.stringify({
          choices: [{ message: { content: 'OpenAI 兼容解析：标度因子即输出脉冲与输入角增量的比值。' } }],
        }),
      );
    }
  });
  await new Promise((resolve) => mockSrv.listen(0, '127.0.0.1', resolve));
  const port = mockSrv.address().port;

  try {
    const pdfStore = new PdfStore(dataDir);
    const qaStore = new QaStore(dataDir);
    pdfStore.setOnDocMigratedHook((oldId, newId) => qaStore.migrateDocId(oldId, newId));

    const rec1 = await pdfStore.registerLocalFile(pdfPath);
    const ann = pdfStore.addAnnotation({
      docId: rec1.docId,
      page: 2,
      style: 'area',
      color: 'blue',
      rects: [{ x: 0.1, y: 0.2, w: 0.4, h: 0.1 }],
      quote: '陀螺脉冲当量',
      comment: '核查符号定义',
      snapshotBase64: Buffer.from('fake-png-bytes').toString('base64'),
    });

    // 1. Default DB + AGY session pending turn + reply sync
    const t1 = qaStore.upsertThread({
      docId: rec1.docId,
      docName: rec1.name,
      docPath: rec1.path,
      annotationId: ann.id,
      page: 2,
      quote: ann.quote,
      hasSnapshot: true,
      sessionScope: 'agy_session',
      sessionLabel: '当前 AGY 会话',
    });
    const rev0 = qaStore.getRevision();
    qaStore.appendMessage({
      threadId: t1.id,
      role: 'user',
      content: '这个脉冲当量和标度因子有什么区别？',
      sourceMode: 'agy_chat',
      status: 'pending_reply',
    });
    assert.equal(qaStore.getDocSummaries(rec1.docId)[ann.id].pendingCount, 1);

    const synced = qaStore.recordAgyAnswer({
      docId: rec1.docId,
      annotationId: ann.id,
      answer: '二者互为倒数关系。',
    });
    assert.equal(synced.messages.length, 2);
    assert.equal(synced.messages[0].status, 'done');
    assert.notEqual(qaStore.getRevision(), rev0);

    // 2. Relocate SQLite DB to user-configured path -> preserves existing Q&A history!
    const updatedSettings = qaStore.saveSettings({
      qaDbPath: customDbFile,
      askMode: 'auto',
      profiles: [
        {
          id: 'p_oai',
          name: 'Mock OpenAI',
          provider: 'openai-compatible',
          baseUrl: `http://127.0.0.1:${port}/v1`,
          apiKey: 'sk-test-1',
          model: 'gpt-4o-mini',
        },
        {
          id: 'p_gem',
          name: 'Mock Gemini',
          provider: 'gemini',
          baseUrl: `http://127.0.0.1:${port}/v1beta`,
          apiKey: 'gm-test-2',
          model: 'gemini-2.5-flash',
        },
        {
          id: 'p_ant',
          name: 'Mock Claude',
          provider: 'anthropic',
          baseUrl: `http://127.0.0.1:${port}`,
          apiKey: 'ak-test-3',
          model: 'claude-3-5-sonnet',
        },
      ],
      activeProfileId: 'p_oai',
    });
    assert.equal(updatedSettings.resolvedDbPath, path.resolve(customDbFile));
    assert.equal(fs.existsSync(customDbFile), true);
    assert.equal(qaStore.listThreads({ docId: rec1.docId }).length, 1);

    // 3. Test custom multimodal LLM follow-up across all 3 providers
    const snipB64 = pdfStore.readSnapshotBase64(rec1.docId, ann.id);
    const oaiReply = await qaStore.invokeCustomModel({
      profile: updatedSettings.profiles[0],
      thread: synced,
      history: synced.messages,
      question: '请结合截图给出单位换算关系',
      snapshotBase64: snipB64,
    });
    assert.ok(oaiReply.includes('OpenAI 兼容解析'));
    const oaiReq = receivedRequests.at(-1);
    assert.equal(oaiReq.headers.authorization, 'Bearer sk-test-1');
    assert.equal(oaiReq.body.messages.at(-1).content[1].type, 'image_url');

    const gemReply = await qaStore.invokeCustomModel({
      profile: updatedSettings.profiles[1],
      thread: synced,
      history: synced.messages,
      question: '继续用 Gemini 解释',
      snapshotBase64: snipB64,
    });
    assert.ok(gemReply.includes('Gemini 解析'));

    const antReply = await qaStore.invokeCustomModel({
      profile: updatedSettings.profiles[2],
      thread: synced,
      history: synced.messages,
      question: '继续用 Claude 核对',
      snapshotBase64: snipB64,
    });
    assert.ok(antReply.includes('Anthropic 解析'));

    const pingRes = await qaStore.testProfileConnection(updatedSettings.profiles[0]);
    assert.equal(pingRes.ok, true);

    // 4. Recompile PDF on disk -> Q&A thread migrates automatically to new docId!
    fs.writeFileSync(pdfPath, makeDummyPdf('Version 2 recompiled'));
    const rec2 = await pdfStore.registerLocalFile(pdfPath);
    assert.notEqual(rec2.docId, rec1.docId);
    const migratedThreads = qaStore.listThreads({ docId: rec2.docId });
    assert.equal(migratedThreads.length, 1);
    assert.equal(migratedThreads[0].annotationId, ann.id);
    assert.equal(migratedThreads[0].messages.length, 2);

    qaStore.closeDb();
  } finally {
    mockSrv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('MCP server exposes reply_pdf_qa/list_pdf_qa cleanly while hiding app_* settings & API keys from model tools', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-qa-mcp-'));
  const dataDir = path.join(tmpDir, 'data');
  const pdfPath = path.join(tmpDir, 'sample.pdf');
  fs.writeFileSync(pdfPath, makeDummyPdf('MCP QA Sample'));

  const serverPath = path.join(rootDir, 'dist-server/server.cjs');
  const args = ['--data-dir', dataDir, '--plugin-root', rootDir];
  const daemon = process.platform === 'win32' ? fork(serverPath, [...args, '--core-service'], {
    env: { ...process.env, LOCALAPPDATA: tmpDir },
  }) : undefined;
  const connect = async (profileArgs = []) => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [serverPath, ...args, ...profileArgs],
      env: { ...process.env, ...(daemon ? { LOCALAPPDATA: tmpDir } : {}) },
    });
    const client = new Client({ name: 'qa-mcp-test', version: '1.0.0' });
    await client.connect(transport);
    return client;
  };
  let client;
  let second;
  try {
    if (daemon) {
      const [message] = await once(daemon, 'message', { signal: AbortSignal.timeout(5_000) });
      assert.equal(message, 'ready');
    }
    client = await connect();
    second = daemon ? await connect() : client;
    const toolsRes = await client.listTools();
    const byName = new Map(toolsRes.tools.map((t) => [t.name, t]));
    assert.ok(byName.has('reply_pdf_qa'));
    assert.ok(byName.has('list_pdf_qa'));
    assert.equal(byName.get('reply_pdf_qa')?._meta?.ui?.visibility, undefined);
    assert.deepEqual(byName.get('app_save_qa_settings')?._meta?.ui?.visibility, ['app']);
    assert.deepEqual(byName.get('app_get_qa_settings')?._meta?.ui?.visibility, ['app']);
    assert.deepEqual(byName.get('app_ask_qa')?._meta?.ui?.visibility, ['app']);
    assert.deepEqual(byName.get('app_test_qa_profile')?._meta?.ui?.visibility, ['app']);

    const opened = await client.callTool({ name: 'app_open_local_path', arguments: { path: pdfPath } });
    const docId = opened.structuredContent.doc.docId;

    const savedAnn = await client.callTool({
      name: 'app_save_annotation',
      arguments: {
        docId,
        page: 1,
        style: 'highlight',
        color: 'yellow',
        rects: [{ x: 0.1, y: 0.1, w: 0.3, h: 0.03 }],
        quote: 'MCP QA Sample',
        comment: '',
      },
    });
    const annId = savedAnn.structuredContent.annotation.id;

    // Ask question via app_ask_qa (record/agy_session pending state)
    const askRes = await client.callTool({
      name: 'app_ask_qa',
      arguments: {
        docId,
        docName: 'sample.pdf',
        docPath: pdfPath,
        annotationId: annId,
        page: 1,
        quote: 'MCP QA Sample',
        question: '这句话的含义是什么？',
        mode: 'agy_session',
      },
    });
    assert.equal(askRes.structuredContent.summary.messageCount, 1);
    assert.equal(askRes.structuredContent.summary.pendingCount, 1);

    // A second MCP client sharing the core can immediately see the annotation and reply.
    const seen = await second.callTool({ name: 'app_get_annotations', arguments: { docId } });
    assert.equal(seen.structuredContent.annotations[0].id, annId);
    const agent = daemon ? await connect(['--mcp-agent']) : client;
    try {
      if (daemon) {
        const profileTools = await agent.listTools();
        assert.ok(profileTools.tools.some(tool => tool.name === 'list_pdf_annotations'));
        assert.ok(!profileTools.tools.some(tool => tool.name.startsWith('app_')));
      }
      const replyRes = await agent.callTool({
        name: 'reply_pdf_qa',
        arguments: { docId, annotationId: annId, answer: '这是端到端验证示例文本。' },
      });
      assert.equal(replyRes.structuredContent.messageCount, 2);
    } finally {
      if (agent !== client) await agent.close();
    }

    // Hint & checkFileStatus reflect live Q&A metadata
    const hintRes = await client.callTool({ name: 'app_get_doc_hint', arguments: { name: 'sample.pdf' } });
    assert.equal(hintRes.structuredContent.qaSummaries[annId].messageCount, 2);
    assert.equal(hintRes.structuredContent.qaSummaries[annId].pendingCount, 0);

    const statusRes = await client.callTool({
      name: 'app_check_file_status',
      arguments: { docId, path: pdfPath, name: 'sample.pdf' },
    });
    assert.ok(String(statusRes.structuredContent.qaRevision).startsWith('2:'));

    const listed = await client.callTool({ name: 'list_pdf_qa', arguments: { docId } });
    assert.equal(listed.structuredContent.threads.length, 1);
    assert.equal(listed.structuredContent.threads[0].messages.length, 2);

    const added = await second.callTool({ name: 'lit_add_item', arguments: { title: 'Shared Reader Test' } });
    assert.equal(added.isError ?? false, false);
    const overview = await client.callTool({ name: 'app_lit_get_overview', arguments: { query: 'Shared Reader Test' } });
    assert.ok(overview.structuredContent.items.some(item => item.title === 'Shared Reader Test'));
  } finally {
    if (second && second !== client) await second.close();
    await client?.close();
    if (daemon && daemon.exitCode === null && daemon.signalCode === null) {
      const exit = once(daemon, 'exit');
      daemon.kill();
      await exit;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3 });
  }
});
