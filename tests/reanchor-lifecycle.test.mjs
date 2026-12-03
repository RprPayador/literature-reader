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

function makeMultiPagePdf(pagesText) {
  // Objects: 1=Catalog, 2=Pages, 3=Font, then per page: (4+2i)=Page, (5+2i)=Contents
  const objects = [];
  const kids = [];
  for (let i = 0; i < pagesText.length; i++) {
    kids.push(`${4 + i * 2} 0 R`);
  }
  objects.push('<< /Type /Catalog /Pages 2 0 R >>');
  objects.push(`<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${pagesText.length} >>`);
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');

  for (let i = 0; i < pagesText.length; i++) {
    const contentId = 5 + i * 2;
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>`,
    );
    const lines = pagesText[i]
      .split('\n')
      .map((line, idx) => `BT /F1 14 Tf 72 ${720 - idx * 28} Td (${line}) Tj ET`)
      .join('\n');
    objects.push(`<< /Length ${Buffer.byteLength(lines)} >>\nstream\n${lines}\nendstream`);
  }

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

test('annotation lifecycle: resolve_pdf_annotation, anchoredDocId preservation across recompile, batch reanchor, and clear history', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-lifecycle-test-'));
  const dataDir = path.join(tmpDir, 'data');
  const pdfPath = path.join(tmpDir, 'report.pdf');
  fs.writeFileSync(
    pdfPath,
    makeMultiPagePdf([
      'Introduction Section\nKeep this important paragraph intact\nDelete this obsolete sentence',
    ]),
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
  const client = new Client({ name: 'lifecycle-test', version: '1.0.0' });
  await client.connect(transport);

  try {
    const openV1 = await client.callTool({ name: 'app_open_local_path', arguments: { path: pdfPath } });
    const docV1 = openV1.structuredContent.doc;

    // Create 3 annotations on v1
    const a1 = (
      await client.callTool({
        name: 'app_save_annotation',
        arguments: {
          docId: docV1.docId,
          page: 1,
          style: 'highlight',
          color: 'yellow',
          rects: [{ x: 0.1, y: 0.12, w: 0.4, h: 0.02 }],
          quote: 'Keep this important paragraph intact',
          comment: '这句话后续会移到第 2 页',
        },
      })
    ).structuredContent.annotation;

    const a2 = (
      await client.callTool({
        name: 'app_save_annotation',
        arguments: {
          docId: docV1.docId,
          page: 1,
          style: 'highlight',
          color: 'pink',
          rects: [{ x: 0.1, y: 0.18, w: 0.4, h: 0.02 }],
          quote: 'Delete this obsolete sentence',
          comment: '删掉这句话',
        },
      })
    ).structuredContent.annotation;

    const a3 = (
      await client.callTool({
        name: 'app_save_annotation',
        arguments: {
          docId: docV1.docId,
          page: 1,
          style: 'highlight',
          color: 'blue',
          rects: [{ x: 0.1, y: 0.08, w: 0.3, h: 0.02 }],
          quote: 'Introduction Section',
          comment: '标题改一下',
        },
      })
    ).structuredContent.annotation;

    assert.equal(a1.status, 'open');
    assert.equal(a1.anchoredDocId, docV1.docId);

    // Agent resolves a3 with a reply
    const resolvedRes = await client.callTool({
      name: 'resolve_pdf_annotation',
      arguments: {
        docId: docV1.docId,
        annotationId: a3.id,
        status: 'resolved',
        reply: '已按要求修改标题',
      },
    });
    assert.equal(resolvedRes.structuredContent.annotation.status, 'resolved');
    assert.equal(resolvedRes.structuredContent.annotation.replies.length, 1);

    // Default list_pdf_annotations only returns open annotations (a1, a2) and notes 1 archived
    const listOpen = await client.callTool({ name: 'list_pdf_annotations', arguments: { docId: docV1.docId } });
    assert.equal(listOpen.structuredContent.annotations.length, 2);
    assert.equal(listOpen.structuredContent.archivedCount, 1);
    assert.ok(listOpen.content[0].text.includes('另有 1 条已解决/原文已变动的历史批注'));

    // Recompile PDF to v2: page 1 gets new cover, kept paragraph shifts to page 2, obsolete sentence deleted!
    fs.writeFileSync(
      pdfPath,
      makeMultiPagePdf([
        'Brand New Cover Page\nRevised Title',
        'Moved Content\nKeep this important paragraph intact',
      ]),
    );

    const openV2 = await client.callTool({ name: 'app_open_local_path', arguments: { path: pdfPath } });
    const docV2 = openV2.structuredContent.doc;
    assert.notEqual(docV2.docId, docV1.docId);
    // Migrated annotations MUST retain anchoredDocId = docV1.docId so viewer knows they need re-anchoring!
    const migratedA1 = openV2.structuredContent.annotations.find((a) => a.id === a1.id);
    assert.equal(migratedA1.anchoredDocId, docV1.docId);

    // Run batch re-anchor (a1 shifts to page 2, a2 becomes outdated)
    const reanchored = await client.callTool({
      name: 'app_batch_reanchor_annotations',
      arguments: {
        docId: docV2.docId,
        updates: [
          {
            annotationId: a1.id,
            page: 2,
            rects: [{ x: 0.12, y: 0.13, w: 0.42, h: 0.02 }],
            status: 'open',
            anchoredDocId: docV2.docId,
          },
          {
            annotationId: a2.id,
            status: 'outdated',
            anchoredDocId: docV2.docId,
          },
        ],
      },
    });
    const listAfter = reanchored.structuredContent.annotations;
    assert.equal(listAfter.find((a) => a.id === a1.id).page, 2);
    assert.equal(listAfter.find((a) => a.id === a1.id).status, 'open');
    assert.equal(listAfter.find((a) => a.id === a2.id).status, 'outdated');
    assert.equal(listAfter.find((a) => a.id === a3.id).status, 'resolved');

    // Clear resolved & outdated history -> keeps only active open a1!
    const clearedHistory = await client.callTool({
      name: 'app_clear_annotations',
      arguments: { docId: docV2.docId, mode: 'resolved_and_outdated' },
    });
    assert.equal(clearedHistory.structuredContent.removedCount, 2);
    assert.equal(clearedHistory.structuredContent.annotations.length, 1);
    assert.equal(clearedHistory.structuredContent.annotations[0].id, a1.id);

    // Clear all -> 0 remaining
    const clearedAll = await client.callTool({
      name: 'app_clear_annotations',
      arguments: { docId: docV2.docId, mode: 'all' },
    });
    assert.equal(clearedAll.structuredContent.removedCount, 1);
    assert.equal(clearedAll.structuredContent.annotations.length, 0);
  } finally {
    await client.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
