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

const rootDir = fileURLToPath(new URL('..', import.meta.url));

test('translation model completion retains image support for all configured providers', async () => {
  const { outputFiles } = await esbuild.build({
    entryPoints: [path.join(rootDir, 'src/modelSettingsStore.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
  });
  const { ModelSettingsStore } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString('base64')}`);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-model-providers-'));
  const requests = [];
  const mockServer = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    requests.push({ url: req.url, headers: req.headers, body: JSON.parse(raw) });
    res.setHeader('Content-Type', 'application/json');
    if (req.url.includes(':generateContent')) {
      res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'Gemini' }] } }] }));
    } else if (req.url.endsWith('/messages')) {
      res.end(JSON.stringify({ content: [{ type: 'text', text: 'Anthropic' }] }));
    } else {
      res.end(JSON.stringify({ choices: [{ message: { content: [{ text: 'OpenAI' }] } }] }));
    }
  });
  await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));

  try {
    const modelSettings = new ModelSettingsStore(dataDir);
    const baseUrl = `http://127.0.0.1:${mockServer.address().port}`;
    const profile = { id: 'mock', name: 'Mock', apiKey: 'test-key', model: 'translator', temperature: 0.8 };
    const snapshotBase64 = Buffer.from('test image').toString('base64');
    const complete = (provider, basePath, temperature) => modelSettings.completePromptWithProfile({
      profile: { ...profile, provider, baseUrl: `${baseUrl}${basePath}` },
      systemPrompt: 'Translate the source text.',
      userPrompt: 'Translate this figure.',
      snapshotBase64,
      temperature,
    });

    assert.equal(await complete('openai-compatible', '/v1', 0.15), 'OpenAI');
    assert.equal(await complete('gemini', '/v1beta'), 'Gemini');
    assert.equal(await complete('anthropic', '/v1'), 'Anthropic');
    const [openai, gemini, anthropic] = requests;
    assert.equal(openai.url, '/v1/chat/completions');
    assert.equal(openai.headers.authorization, 'Bearer test-key');
    assert.equal(openai.body.temperature, 0.15);
    assert.equal(openai.body.messages.length, 2);
    assert.equal(openai.body.messages[1].content[1].image_url.url, `data:image/png;base64,${snapshotBase64}`);
    assert.equal(gemini.url, '/v1beta/models/translator:generateContent?key=test-key');
    assert.equal(gemini.body.generationConfig.temperature, 0.8);
    assert.equal(gemini.body.contents[0].parts[1].inlineData.data, snapshotBase64);
    assert.equal(anthropic.url, '/v1/messages');
    assert.equal(anthropic.headers['x-api-key'], 'test-key');
    assert.equal(anthropic.body.messages[0].content[0].source.data, snapshotBase64);

    const check = await modelSettings.testProfileConnection({
      ...profile, provider: 'openai-compatible', baseUrl, systemPrompt: 'Probe prompt',
    });
    assert.equal(check.ok, true);
    assert.equal(check.reply, 'OpenAI');
    assert.equal(requests[3].body.messages[0].content, 'Probe prompt');
    assert.match(requests[3].body.messages[1].content, /连接正常/);
  } finally {
    await new Promise((resolve) => mockServer.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('reader and shared core preserve model settings and external annotations after removing Q&A', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-model-mcp-'));
  const dataDir = path.join(tmpDir, 'data');
  const serverPath = path.join(tmpDir, 'server.cjs');
  const pdfPath = path.join(tmpDir, 'sample.pdf');
  const configPath = path.join(dataDir, 'qa-config.json');
  const defaultDbPath = path.join(dataDir, 'qa-history.sqlite');
  const customDbPath = path.join(tmpDir, 'legacy-history.sqlite');
  const legacyHistory = Buffer.from('legacy history fixture');
  const profiles = ['first', 'second'].map((id) => ({
    id, name: id, provider: 'openai-compatible', baseUrl: 'http://localhost/v1',
    apiKey: 'test-key', model: id, systemPrompt: `${id} prompt`, temperature: 0.5,
  }));
  const initialize = () => {
    fs.mkdirSync(dataDir);
    fs.writeFileSync(pdfPath, '%PDF-1.4\n%%EOF\n');
    fs.writeFileSync(defaultDbPath, legacyHistory);
    fs.writeFileSync(customDbPath, legacyHistory);
    fs.writeFileSync(configPath, JSON.stringify({
      askMode: 'agy_session', qaDbPath: customDbPath, activeProfileId: 'second', defaultSystemPrompt: 'Default prompt', profiles,
    }));
    return esbuild.build({
      entryPoints: [path.join(rootDir, 'src/server.ts')],
      bundle: true, format: 'cjs', platform: 'node', target: 'node22', outfile: serverPath,
    });
  };
  const args = ['--data-dir', dataDir, '--plugin-root', rootDir, '--library-root', path.join(tmpDir, 'library')];
  const env = { ...process.env, LOCALAPPDATA: tmpDir };
  const connect = async (profileArgs = []) => {
    const client = new Client({ name: 'model-settings-mcp-test', version: '1.0.0' });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [serverPath, ...args, ...profileArgs], env }));
    return client;
  };
  const assertNoQaTools = (tools) => assert.ok(!tools.some(({ name }) => /(?:^|_)qa(?:_|$)/.test(name)));
  let daemon;
  let client;
  let second;
  let agent;
  try {
    await initialize();
    if (process.platform === 'win32') {
      daemon = fork(serverPath, [...args, '--core-service'], { env });
      const [message] = await once(daemon, 'message', { signal: AbortSignal.timeout(5_000) });
      assert.equal(message, 'ready');
    }
    client = await connect();
    second = daemon ? await connect() : client;
    agent = daemon ? await connect(['--mcp-agent']) : client;
    const { tools } = await client.listTools();
    assertNoQaTools(tools);
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    for (const name of ['app_get_model_settings', 'app_save_model_settings', 'app_test_model_profile']) {
      assert.deepEqual(byName.get(name)?._meta?.ui?.visibility, ['app']);
    }
    if (daemon) {
      const { tools: agentTools } = await agent.listTools();
      assertNoQaTools(agentTools);
      assert.ok(agentTools.some(({ name }) => name === 'reply_pdf_annotation'));
      assert.ok(!agentTools.some(({ name }) => name.startsWith('app_')));
    }

    const getSettings = () => client.callTool({ name: 'app_get_model_settings', arguments: {} });
    assert.deepEqual((await getSettings()).structuredContent.settings, {
      activeProfileId: 'second', defaultSystemPrompt: 'Default prompt', profiles,
    });
    const saved = await second.callTool({ name: 'app_save_model_settings', arguments: { activeProfileId: 'first' } });
    assert.equal(saved.structuredContent.settings.activeProfileId, 'first');
    assert.deepEqual((await getSettings()).structuredContent.settings, saved.structuredContent.settings);
    assert.deepEqual(JSON.parse(fs.readFileSync(configPath, 'utf-8')), saved.structuredContent.settings);
    const probe = await client.callTool({ name: 'app_test_model_profile', arguments: { profile: { ...profiles[0], baseUrl: 'invalid-url' } } });
    assert.equal(probe.structuredContent.ok, false);
    assert.match(probe.structuredContent.error, /API Base URL/);

    const opened = await client.callTool({ name: 'app_open_local_path', arguments: { path: pdfPath } });
    assert.ok(!Object.hasOwn(opened.structuredContent, 'qaSummaries'));
    const docId = opened.structuredContent.doc.docId;
    const { structuredContent: { annotation } } = await client.callTool({
      name: 'app_save_annotation',
      arguments: {
        docId, page: 1, style: 'highlight', color: 'yellow', quote: 'Sample',
        rects: [{ x: 0.1, y: 0.1, w: 0.3, h: 0.03 }],
      },
    });
    const seen = await second.callTool({ name: 'app_get_annotations', arguments: { docId } });
    assert.equal(seen.structuredContent.annotations[0].id, annotation.id);
    const reply = await agent.callTool({ name: 'reply_pdf_annotation', arguments: { docId, annotationId: annotation.id, text: 'Review comment' } });
    assert.equal(reply.structuredContent.annotation.replies[0].text, 'Review comment');
    const hint = await client.callTool({ name: 'app_get_doc_hint', arguments: { name: 'sample.pdf' } });
    assert.ok(!Object.hasOwn(hint.structuredContent, 'qaSummaries'));
    assert.equal(hint.structuredContent.annotations[0].replies[0].text, 'Review comment');
    const status = await client.callTool({ name: 'app_check_file_status', arguments: { docId, path: pdfPath } });
    assert.ok(!Object.hasOwn(status.structuredContent, 'qaRevision'));
    assert.equal(status.structuredContent.annotationCount, 1);

    const added = await second.callTool({ name: 'lit_add_item', arguments: { title: 'Shared Reader Test' } });
    assert.equal(added.isError ?? false, false);
    const overview = await client.callTool({ name: 'app_lit_get_overview', arguments: { query: 'Shared Reader Test' } });
    assert.ok(overview.structuredContent.items.some((item) => item.title === 'Shared Reader Test'));
    for (const dbPath of [customDbPath, defaultDbPath]) {
      assert.deepEqual(fs.readFileSync(dbPath), legacyHistory);
      assert.ok(!fs.existsSync(`${dbPath}-wal`));
      assert.ok(!fs.existsSync(`${dbPath}-shm`));
    }
  } finally {
    if (agent && agent !== client) await agent.close();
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
