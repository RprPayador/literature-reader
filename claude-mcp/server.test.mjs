import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..');
const claudeBundle = path.join(__dirname, 'dist', 'server.cjs');
const agyBundle = path.join(projectRoot, 'plugin-dist', 'dist', 'server.cjs');
const agyPluginRoot = path.join(projectRoot, 'plugin-dist');

function buildTestPdf(label) {
  const objects = [];
  const addObj = (body) => {
    objects.push(body);
    return objects.length;
  };
  addObj('<< /Type /Catalog /Pages 2 0 R >>');
  addObj('<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  addObj('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>');
  addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const s1 = `BT /F1 14 Tf 72 720 Td (${label}) Tj ET`;
  addObj(`<< /Length ${Buffer.byteLength(s1)} >>\nstream\n${s1}\nendstream`);
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(pdf, 'utf-8'));
    pdf += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xref = Buffer.byteLength(pdf, 'utf-8');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'utf-8');
}

async function connect(bundle, args) {
  const client = new Client({ name: 'shared-store-test', version: '1.0.0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [bundle, '--stdio-direct', ...args] }));
  return client;
}

/** Make a shared fixture exactly the way the AGY plugin does: data dir + library root. */
function makeSharedFixture(prefix) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dataDir = path.join(tmp, 'plugin_data', 'pdf-reader');
  const libRoot = path.join(tmp, 'Literature');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'library-config.json'), JSON.stringify({ libraryRoot: libRoot }));
  return { tmp, dataDir, libRoot };
}

test('guard: refuses to start when no shared library.sqlite exists, and never creates a parallel one', async () => {
  const { tmp, dataDir } = makeSharedFixture('pr-claude-guard-');
  const r = spawnSync(process.execPath, [claudeBundle, '--data-dir', dataDir], { encoding: 'utf-8' });
  assert.notEqual(r.status, 0, 'must exit non-zero');
  assert.match(r.stderr, /共享文献库/, 'stderr should explain the guard');
  assert.ok(!fs.existsSync(path.join(dataDir, 'library')), 'must NOT create a private library dir inside dataDir');
  assert.ok(!fs.existsSync(path.join(dataDir, 'library.sqlite')), 'must NOT create a library.sqlite inside dataDir');
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('shared store: AGY creates → Claude reads/writes → AGY sees Claude\'s changes (both directions)', async () => {
  const { tmp, dataDir, libRoot } = makeSharedFixture('pr-claude-shared-');
  const agyPdf = path.join(tmp, 'agy-paper.pdf');
  fs.writeFileSync(agyPdf, buildTestPdf('AGY Side Paper'));

  // ---- 1. AGY side creates the library (its own bundle, its own flags) ----
  const agy1 = await connect(agyBundle, ['--data-dir', dataDir, '--plugin-root', agyPluginRoot, '--library-root', libRoot]);
  try {
    await agy1.callTool({
      name: 'lit_add_item',
      arguments: {
        bibtexOrRis: '@article{agy2026shared,\n  title = {Written From Antigravity},\n  author = {Doe, Jane},\n  year = {2026},\n  journal = {Journal of Shared Stores}\n}',
        pdfPath: agyPdf,
      },
    });
  } finally {
    await agy1.close();
  }
  assert.ok(fs.existsSync(path.join(libRoot, 'library.sqlite')), 'AGY created library.sqlite');

  // ---- 2. Claude side connects to the SAME dataDir (no --library-root: must discover via library-config.json) ----
  const claude = await connect(claudeBundle, ['--data-dir', dataDir]);
  try {
    const tools = (await claude.listTools()).tools.map((t) => t.name);
    // No UI entrypoints leak into Claude Code
    assert.ok(!tools.includes('open_pdf') && !tools.includes('view_pdf_file'), 'no MCP App UI entrypoints');
    assert.ok(!tools.some((t) => t.startsWith('app_')), 'no app_* tools');
    for (const t of ['lit_get_overview', 'lit_search', 'lit_add_item', 'lit_manage_note', 'lit_export_citations', 'list_pdf_annotations', 'add_pdf_annotation', 'list_pdf_qa', 'reply_pdf_qa']) {
      assert.ok(tools.includes(t), `missing tool ${t}`);
    }

    // Reads AGY's item
    const ov = await claude.callTool({ name: 'lit_get_overview', arguments: {} });
    assert.equal(ov.structuredContent.totalItems, 1);
    assert.equal(ov.structuredContent.items[0].title, 'Written From Antigravity');

    // Writes its own item + a note
    const add = await claude.callTool({
      name: 'lit_add_item',
      arguments: {
        bibtexOrRis: '@article{claude2026shared,\n  title = {Written From Claude Code},\n  author = {Roe, Richard},\n  year = {2026},\n  journal = {Journal of Shared Stores}\n}',
        collectionName: 'Claude-Created',
        tags: ['from-claude'],
      },
    });
    assert.equal(add.structuredContent.items.length, 1);
    const claudeItemId = add.structuredContent.items[0].id;
    await claude.callTool({ name: 'lit_manage_note', arguments: { action: 'save', itemId: claudeItemId, content: 'note **from Claude**' } });

    // Annotations land in the shared dataDir
    const listAnn = await claude.callTool({ name: 'list_pdf_annotations', arguments: { path: agyPdf } });
    const docId = listAnn.structuredContent.docId;
    const ann = await claude.callTool({ name: 'add_pdf_annotation', arguments: { docId, page: 1, comment: 'annotated from Claude' } });
    assert.ok(ann.structuredContent.annotation.id.startsWith('ann_'));
    const annFile = path.join(dataDir, 'annotations', `${docId}.json`);
    assert.ok(fs.existsSync(annFile), 'annotation JSON written into shared dataDir');

    // Q&A thread in shared qa-history.sqlite
    await claude.callTool({ name: 'reply_pdf_qa', arguments: { docId, annotationId: ann.structuredContent.annotation.id, answer: 'answer from Claude' } });
  } finally {
    await claude.close();
  }

  // ---- 3. AGY side reconnects and must see everything Claude wrote ----
  const agy2 = await connect(agyBundle, ['--data-dir', dataDir, '--plugin-root', agyPluginRoot, '--library-root', libRoot]);
  try {
    const s = await agy2.callTool({ name: 'lit_search', arguments: { query: 'Claude Code' } });
    assert.equal(s.structuredContent.count, 1, 'AGY sees the Claude-added item');
    const detail = await agy2.callTool({ name: 'lit_get_item', arguments: { itemId: s.structuredContent.items[0].citationKey } });
    assert.equal(detail.structuredContent.item.notes.length, 1);
    assert.match(detail.structuredContent.item.notes[0].content, /from Claude/);

    const la = await agy2.callTool({ name: 'list_pdf_annotations', arguments: { path: agyPdf } });
    assert.equal(la.structuredContent.annotations.length, 1, 'AGY sees Claude-added annotation');
    assert.equal(la.structuredContent.annotations[0].comment, 'annotated from Claude');
    assert.equal(la.structuredContent.annotations[0].author, 'agent');

    const lq = await agy2.callTool({ name: 'list_pdf_qa', arguments: { docId: la.structuredContent.docId } });
    assert.equal(lq.structuredContent.threads.length, 1, 'AGY sees Claude Q&A thread');
    assert.match(lq.structuredContent.threads[0].messages.at(-1).content, /from Claude/);

    const cols = await agy2.callTool({ name: 'lit_list_collections', arguments: {} });
    assert.ok(cols.structuredContent.collections.some((c) => c.name === 'Claude-Created'), 'AGY sees Claude-created collection');
  } finally {
    await agy2.close();
  }

  fs.rmSync(tmp, { recursive: true, force: true });
});

test('concurrent writers: Claude and AGY holding library.sqlite open do not fail with SQLITE_BUSY', async () => {
  const { tmp, dataDir, libRoot } = makeSharedFixture('pr-claude-concurrent-');
  const agy = await connect(agyBundle, ['--data-dir', dataDir, '--plugin-root', agyPluginRoot, '--library-root', libRoot]);
  // Force AGY to open the DB (lazy ensureDb) and keep it open.
  await agy.callTool({ name: 'lit_list_collections', arguments: {} });
  const claude = await connect(claudeBundle, ['--data-dir', dataDir]);
  try {
    // Interleave writes from both hosts.
    for (let i = 0; i < 5; i++) {
      const a = await agy.callTool({ name: 'lit_add_item', arguments: { title: `AGY concurrent ${i}` } });
      assert.ok(!a.isError, `AGY write ${i} failed`);
      const c = await claude.callTool({ name: 'lit_add_item', arguments: { title: `Claude concurrent ${i}` } });
      assert.ok(!c.isError, `Claude write ${i} failed`);
    }
    const ov = await claude.callTool({ name: 'lit_get_overview', arguments: {} });
    assert.equal(ov.structuredContent.totalItems, 10, 'all 10 interleaved writes landed');
    // Raw check through a third, independent connection.
    const db = new DatabaseSync(path.join(libRoot, 'library.sqlite'), { readOnly: true });
    try {
      assert.equal(db.prepare('SELECT COUNT(*) c FROM items').get().c, 10);
    } finally {
      db.close();
    }
  } finally {
    await claude.close();
    await agy.close();
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});
