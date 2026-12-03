import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const pluginDir = path.join(rootDir, 'plugin-dist');

function makeSimplePdf(titleText) {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  const stream = `BT /F1 18 Tf 72 720 Td (${titleText}) Tj ET`;
  objects.push(`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`);

  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(pdf, 'utf-8'));
    pdf += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xrefPos = Buffer.byteLength(pdf, 'utf-8');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(pdf, 'utf-8');
}

test('auto-reload file status detection, %%EOF write-guard, view-state hint, and recompile annotation migration', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-hot-reload-test-'));
  const dataDir = path.join(tmpDir, 'data');
  const pdfPath = path.join(tmpDir, 'thesis-report.pdf');
  fs.writeFileSync(pdfPath, makeSimplePdf('Version 1 Original'));
  // Backdate mtime by 2s so settle check passes deterministically
  const past1 = new Date(Date.now() - 2000);
  fs.utimesSync(pdfPath, past1, past1);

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
  const client = new Client({ name: 'hot-reload-test', version: '1.0.0' });
  await client.connect(transport);

  try {
    // 1. Open v1, save rich view state (including cached page JPEG preview) & an area annotation with PNG snapshot
    const openV1 = await client.callTool({ name: 'app_open_local_path', arguments: { path: pdfPath } });
    const docV1 = openV1.structuredContent.doc;
    assert.ok(docV1.docId && docV1.mtimeMs);

    const fakePreviewJpeg = `data:image/jpeg;base64,${Buffer.from('/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAA==', 'base64').toString('base64')}`;
    await client.callTool({
      name: 'app_update_view_state',
      arguments: {
        docId: docV1.docId,
        page: 7,
        scrollRatio: 0.42,
        scale: 1.35,
        fitWidth: false,
        darkPaper: true,
        previewDataUrl: fakePreviewJpeg,
      },
    });

    const tinyPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8b8AAAAASUVORK5CYII=';
    const annRes = await client.callTool({
      name: 'app_save_annotation',
      arguments: {
        docId: docV1.docId,
        page: 1,
        style: 'area',
        color: 'blue',
        rects: [{ x: 0.1, y: 0.1, w: 0.3, h: 0.2 }],
        quote: 'Version 1 Original',
        comment: '保留跨编译批注',
        snapshotBase64: `data:image/png;base64,${tinyPng}`,
      },
    });
    const annId = annRes.structuredContent.annotation.id;

    // 2. Hint lookup returns full saved view state + cached previewDataUrl immediately (<5ms on session switch)
    const hintRes = await client.callTool({ name: 'app_get_doc_hint', arguments: { name: 'thesis-report.pdf' } });
    assert.equal(hintRes.structuredContent.doc.lastPage, 7);
    assert.equal(hintRes.structuredContent.doc.lastScrollRatio, 0.42);
    assert.equal(hintRes.structuredContent.doc.darkPaper, true);
    assert.equal(hintRes.structuredContent.doc.fitWidth, false);
    assert.equal(hintRes.structuredContent.previewDataUrl, fakePreviewJpeg);
    assert.ok(fs.existsSync(path.join(dataDir, 'previews', `${docV1.docId}.jpg`)), 'Preview JPEG should be saved on disk');

    // 3. Unchanged check reports changed=false
    const stUnchanged = await client.callTool({
      name: 'app_check_file_status',
      arguments: { docId: docV1.docId, path: pdfPath, size: docV1.size, lastMtimeMs: docV1.mtimeMs },
    });
    assert.equal(stUnchanged.structuredContent.changed, false);
    assert.equal(stUnchanged.structuredContent.ready, false);

    // 4. Simulate mid-write XeLaTeX PDF (no %%EOF yet) -> changed=true, ready=false!
    fs.writeFileSync(pdfPath, Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\npartial-write-in-progress'));
    const past2 = new Date(Date.now() - 1000);
    fs.utimesSync(pdfPath, past2, past2);
    const stPartial = await client.callTool({
      name: 'app_check_file_status',
      arguments: { docId: docV1.docId, path: pdfPath, size: docV1.size, lastMtimeMs: docV1.mtimeMs },
    });
    assert.equal(stPartial.structuredContent.changed, true);
    assert.equal(stPartial.structuredContent.ready, false, 'Mid-write PDF without %%EOF must NOT report ready');

    // 5. Finish writing valid v2 PDF -> changed=true, ready=true!
    fs.writeFileSync(pdfPath, makeSimplePdf('Version 2 Recompiled Report With Extra Text'));
    const past3 = new Date(Date.now() - 500);
    fs.utimesSync(pdfPath, past3, past3);
    const stReady = await client.callTool({
      name: 'app_check_file_status',
      arguments: { docId: docV1.docId, path: pdfPath, size: docV1.size, lastMtimeMs: docV1.mtimeMs },
    });
    assert.equal(stReady.structuredContent.changed, true);
    assert.equal(stReady.structuredContent.ready, true);

    // 6. Hot-reload v2 via app_open_local_path -> new docId inherits view state & migrates annotations + PNG snip + deduplicates recentDocs!
    const openV2 = await client.callTool({ name: 'app_open_local_path', arguments: { path: pdfPath } });
    const docV2 = openV2.structuredContent.doc;
    assert.notEqual(docV2.docId, docV1.docId);
    assert.equal(docV2.lastPage, 7, 'Must inherit lastPage across recompiles');
    assert.equal(docV2.lastScrollRatio, 0.42, 'Must inherit scrollRatio across recompiles');
    assert.equal(docV2.darkPaper, true, 'Must inherit darkPaper across recompiles');
    assert.equal(openV2.structuredContent.annotations.length, 1, 'Must migrate annotations across recompiles');
    assert.equal(openV2.structuredContent.annotations[0].docId, docV2.docId);
    assert.equal(openV2.structuredContent.recentDocs.length, 1, 'Must deduplicate stale Recent entry for same path');

    // Verify migrated PNG snapshot is readable under the NEW docId!
    const snapV2 = await client.readResource({ uri: `pdf-reader://snip/${docV2.docId}/${annId}.png` });
    assert.equal(snapV2.contents[0].blob, tinyPng);
  } finally {
    await client.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('loadIndex automatically deduplicates legacy stale path entries while keeping latest docId & annotations', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-dedup-test-'));
  const dataDir = path.join(tmpDir, 'data');
  const pdfPath = path.join(tmpDir, 'report.pdf');
  fs.mkdirSync(path.join(dataDir, 'annotations'), { recursive: true });
  const normKey = process.platform === 'win32' ? path.resolve(pdfPath).toLowerCase() : path.resolve(pdfPath);

  fs.writeFileSync(
    path.join(dataDir, 'index.json'),
    JSON.stringify(
      {
        docs: {
          oldstale0000000000000001: {
            docId: 'oldstale0000000000000001',
            name: 'report.pdf',
            path: pdfPath,
            size: 1000,
            lastOpenedAt: '2026-11-27T01:00:00.000Z',
            lastPage: 1,
            annotationCount: 0,
          },
          latestdoc000000000000002: {
            docId: 'latestdoc000000000000002',
            name: 'report.pdf',
            path: pdfPath,
            size: 2000,
            lastOpenedAt: '2026-11-27T02:00:00.000Z',
            lastPage: 11,
            annotationCount: 2,
          },
        },
        pathToDocId: {
          [normKey]: 'latestdoc000000000000002',
        },
      },
      null,
      2,
    ),
  );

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
  const client = new Client({ name: 'dedup-test', version: '1.0.0' });
  await client.connect(transport);
  try {
    const hintRes = await client.callTool({ name: 'app_get_doc_hint', arguments: { name: 'report.pdf' } });
    assert.equal(hintRes.structuredContent.doc.docId, 'latestdoc000000000000002');
    assert.equal(hintRes.structuredContent.doc.lastPage, 11);

    const savedIndex = JSON.parse(fs.readFileSync(path.join(dataDir, 'index.json'), 'utf-8'));
    assert.equal(Object.keys(savedIndex.docs).length, 1);
    assert.ok(savedIndex.docs.latestdoc000000000000002);
    assert.equal(savedIndex.docs.oldstale0000000000000001, undefined);
  } finally {
    await client.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
