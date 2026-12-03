import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const pluginDir = path.join(rootDir, 'plugin-dist');

test('MCP workspace scanner finds .pdf and .md files via host roots and skips build dirs', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-reader-workspace-test-'));
  const dataDir = path.join(tmpDir, 'data');
  const workspaceDir = path.join(tmpDir, 'workspace');
  fs.mkdirSync(path.join(workspaceDir, 'notes', 'nested'), { recursive: true });
  fs.mkdirSync(path.join(workspaceDir, 'node_modules', 'pkg'), { recursive: true });
  fs.mkdirSync(path.join(workspaceDir, 'plugin-dist'), { recursive: true });

  fs.writeFileSync(path.join(workspaceDir, 'paper-root.pdf'), '%PDF-1.4\n%%EOF\n', 'utf-8');
  fs.writeFileSync(path.join(workspaceDir, 'notes', 'summary.md'), '# Study Notes\n\n- **Point 1**', 'utf-8');
  fs.writeFileSync(path.join(workspaceDir, 'notes', 'nested', 'deep.pdf'), '%PDF-1.4\n%%EOF\n', 'utf-8');
  // Must be ignored
  fs.writeFileSync(path.join(workspaceDir, 'node_modules', 'pkg', 'ignored.md'), '# ignored', 'utf-8');
  fs.writeFileSync(path.join(workspaceDir, 'plugin-dist', 'ignored.pdf'), '%PDF-1.4\n%%EOF\n', 'utf-8');
  fs.writeFileSync(path.join(workspaceDir, 'secret.json'), '{"key":"secret"}', 'utf-8');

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
    // Simulate Antigravity launching MCP server from user home rather than workspace root
    cwd: os.homedir(),
  });

  const client = new Client(
    { name: 'workspace-test-harness', version: '1.0.0' },
    { capabilities: { roots: { listChanged: true } } },
  );
  client.setRequestHandler(ListRootsRequestSchema, async () => ({
    roots: [
      {
        uri: pathToFileURL(workspaceDir).href,
        name: 'workspace',
      },
    ],
  }));

  await client.connect(transport);

  try {
    // 1. open_pdf with no args should resolve host MCP root (not os.homedir()) and return both PDF & MD
    const openRes = await client.callTool({ name: 'open_pdf', arguments: {} });
    assert.ok(!openRes.isError);
    const openData = openRes.structuredContent;
    assert.equal(path.resolve(openData.workspaceRoot), path.resolve(workspaceDir));

    const relPaths = new Map(openData.workspacePdfs.map((e) => [e.relativePath.replace(/\\/g, '/'), e]));
    assert.equal(relPaths.size, 3);
    assert.equal(relPaths.get('paper-root.pdf')?.fileType, 'pdf');
    assert.equal(relPaths.get('notes/summary.md')?.fileType, 'md');
    assert.equal(relPaths.get('notes/nested/deep.pdf')?.fileType, 'pdf');
    assert.equal(relPaths.has('node_modules/pkg/ignored.md'), false);
    assert.equal(relPaths.has('plugin-dist/ignored.pdf'), false);

    // 2. app_scan_workspace supports explicit rootDir override and includeMd=false
    const pdfOnlyRes = await client.callTool({
      name: 'app_scan_workspace',
      arguments: { rootDir: workspaceDir, includeMd: false },
    });
    assert.ok(!pdfOnlyRes.isError);
    assert.equal(pdfOnlyRes.structuredContent.entries.length, 2);

    // 3. app_read_text_file reads .md cleanly and rejects .json
    const mdRes = await client.callTool({
      name: 'app_read_text_file',
      arguments: { path: path.join(workspaceDir, 'notes', 'summary.md') },
    });
    assert.ok(!mdRes.isError);
    assert.match(mdRes.structuredContent.content, /# Study Notes/);

    const blockedRes = await client.callTool({
      name: 'app_read_text_file',
      arguments: { path: path.join(workspaceDir, 'secret.json') },
    });
    assert.equal(blockedRes.isError, true);
  } finally {
    await client.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('MCP workspace scanner ignores stale server cwd (other project) and reads live SessionStart/PreInvocation hook workspace', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-reader-noroot-test-'));
  const dataDir = path.join(tmpDir, 'data');
  const staleOtherProject = path.join(tmpDir, 'other-course-project');
  const liveProject = path.join(tmpDir, 'live-project');
  fs.mkdirSync(staleOtherProject, { recursive: true });
  fs.mkdirSync(path.join(liveProject, 'notes'), { recursive: true });
  fs.writeFileSync(path.join(staleOtherProject, 'wrong-project.pdf'), '%PDF-1.4\n%%EOF\n', 'utf-8');
  fs.writeFileSync(path.join(liveProject, 'paper.pdf'), '%PDF-1.4\n%%EOF\n', 'utf-8');
  fs.writeFileSync(path.join(liveProject, 'notes', 'readme.md'), '# Live', 'utf-8');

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
    // Even if shared server process was launched from another project folder, it must NOT leak into workspace scan
    cwd: staleOtherProject,
  });

  const client = new Client({ name: 'noroot-test-harness', version: '1.0.0' });
  await client.connect(transport);

  try {
    const scanRes = await client.callTool({ name: 'app_scan_workspace', arguments: {} });
    assert.ok(!scanRes.isError);
    assert.equal(scanRes.structuredContent.rootDir, '');
    assert.equal(scanRes.structuredContent.source, 'none');
    assert.deepEqual(scanRes.structuredContent.entries, []);

    // Simulate Antigravity PreInvocation hook writing active-workspace.json for liveProject
    const hookOut = execFileSync(
      'node',
      [path.join(pluginDir, 'hooks', 'record-workspace.cjs')],
      {
        input: JSON.stringify({
          conversationId: 'conv-123',
          workspacePaths: [liveProject],
          cwd: liveProject,
          hookEventName: 'PreInvocation',
        }),
        env: { ...process.env, PLUGIN_DATA: dataDir },
        encoding: 'utf-8',
      },
    );
    assert.equal(hookOut.trim(), '{}');

    const hookScanRes = await client.callTool({ name: 'app_scan_workspace', arguments: {} });
    assert.ok(!hookScanRes.isError);
    assert.equal(hookScanRes.structuredContent.source, 'hook');
    assert.ok(hookScanRes.structuredContent.rootDir, 'hook rootDir must be non-empty');
    assert.equal(path.resolve(hookScanRes.structuredContent.rootDir), path.resolve(liveProject));
    assert.equal(hookScanRes.structuredContent.entries.length, 2);

    // Dynamically bind a session workspace root without opening/disrupting an active PDF
    const wsDir = path.join(tmpDir, 'bound-ws');
    fs.mkdirSync(path.join(wsDir, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'docs', 'guide.md'), '# Bound Guide', 'utf-8');
    const bindRes = await client.callTool({
      name: 'set_workspace_root',
      arguments: { directory: wsDir },
    });
    assert.ok(!bindRes.isError);
    assert.equal(path.resolve(bindRes.structuredContent.rootDir), path.resolve(wsDir));
    assert.equal(bindRes.structuredContent.mdCount, 1);

    const boundScanRes = await client.callTool({ name: 'app_scan_workspace', arguments: {} });
    assert.ok(!boundScanRes.isError);
    assert.equal(path.resolve(boundScanRes.structuredContent.rootDir), path.resolve(wsDir));
    assert.equal(boundScanRes.structuredContent.entries.length, 1);
    assert.equal(boundScanRes.structuredContent.entries[0].fileType, 'md');

    // Multi-conversation isolation: conv-A and conv-B update independently without cross-project overwrite
    const projA = path.join(tmpDir, 'proj-a');
    const projB = path.join(tmpDir, 'proj-b');
    fs.mkdirSync(projA, { recursive: true });
    fs.mkdirSync(projB, { recursive: true });
    fs.writeFileSync(path.join(projA, 'a.pdf'), '%PDF-1.4\n%%EOF\n', 'utf-8');
    fs.writeFileSync(path.join(projB, 'b.pdf'), '%PDF-1.4\n%%EOF\n', 'utf-8');

    execFileSync('node', [path.join(pluginDir, 'hooks', 'record-workspace.cjs')], {
      input: JSON.stringify({ conversationId: 'conv-A', workspacePaths: [projA], hookEventName: 'PreInvocation' }),
      env: { ...process.env, PLUGIN_DATA: dataDir },
      encoding: 'utf-8',
    });
    execFileSync('node', [path.join(pluginDir, 'hooks', 'record-workspace.cjs')], {
      input: JSON.stringify({ conversationId: 'conv-B', workspacePaths: [projB], hookEventName: 'PreInvocation' }),
      env: { ...process.env, PLUGIN_DATA: dataDir },
      encoding: 'utf-8',
    });

    const convARes = await client.callTool({
      name: 'app_scan_workspace',
      arguments: { conversationId: 'conv-A' },
    });
    assert.equal(path.resolve(convARes.structuredContent.rootDir), path.resolve(projA));

    const convBRes = await client.callTool({
      name: 'app_scan_workspace',
      arguments: { conversationId: 'conv-B' },
    });
    assert.equal(path.resolve(convBRes.structuredContent.rootDir), path.resolve(projB));

    const convUnseenRes = await client.callTool({
      name: 'app_scan_workspace',
      arguments: { conversationId: 'conv-C-unseen' },
    });
    assert.equal(convUnseenRes.structuredContent.rootDir, '');
    assert.equal(convUnseenRes.structuredContent.source, 'none');
  } finally {
    await client.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
