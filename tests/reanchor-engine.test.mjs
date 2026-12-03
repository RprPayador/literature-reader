import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import * as pdfjsWorker from 'pdfjs-dist/legacy/build/pdf.worker.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

globalThis.pdfjsWorker = pdfjsWorker;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const pluginDir = path.join(rootDir, 'plugin-dist');

function makeMultiPagePdf(pagesLines) {
  const objects = [];
  const kids = [];
  for (let i = 0; i < pagesLines.length; i++) {
    kids.push(`${4 + i * 2} 0 R`);
  }
  objects.push('<< /Type /Catalog /Pages 2 0 R >>');
  objects.push(`<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${pagesLines.length} >>`);
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');

  for (let i = 0; i < pagesLines.length; i++) {
    const contentId = 5 + i * 2;
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>`,
    );
    const stream = pagesLines[i]
      .map(({ text, y }) => `BT /F1 12 Tf 72 ${y} Td (${text}) Tj ET`)
      .join('\n');
    objects.push(`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`);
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
  return new Uint8Array(Buffer.from(pdf, 'utf-8'));
}

async function loadReanchorModule() {
  const bundled = await esbuild.build({
    entryPoints: [path.join(rootDir, 'web/src/reanchor.ts')],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    external: ['pdfjs-dist', 'pdfjs-dist/*'],
  });
  const code = bundled.outputFiles[0].text;
  const tmpFile = path.join(rootDir, `.tmp-reanchor-bundle-${Date.now()}-${Math.random().toString(36).slice(2)}.mjs`);
  fs.writeFileSync(tmpFile, code, 'utf-8');
  try {
    return await import(`file:///${tmpFile.replace(/\\/g, '/')}`);
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
}

test('real PDF.js reanchorAnnotationsForPdf handles page shift, deletion, short-word anti-hijack, cross-page split, renumbered equation, and area Y shift', async () => {
  const { reanchorAnnotationsForPdf } = await loadReanchorModule();

  // Construct a real 5-page v2 PDF simulating realistic edits after AGY revised a report:
  // Page 1: unrelated "scale" word (trap for short-word hijack!) + shifted Figure 2-2 caption moved to bottom (y=120 in PDF => viewport y ~ 0.84)
  // Page 2: untouched long paragraph whose equation (2-12) renumbered to (2-11) + start of a cross-page split paragraph near bottom
  // Page 3: continuation of cross-page split paragraph near top
  // Page 4: filler page
  // Page 5: true target for short word "scale" with matching context ("calibration factor scale pulse equivalent")
  const v2Bytes = makeMultiPagePdf([
    [
      { text: 'Executive overview of global map scale distortion in cartography', y: 700 },
      { text: 'Figure 2-2 NovAtel-FSAS six-position static calibration curves', y: 120 },
    ],
    [
      { text: 'Gyroscope dual-method bias comparison confirms consistency', y: 680 },
      { text: 'after equation (2-11) removes background rotation cleanly.', y: 662 },
      { text: 'This untouched long technical paragraph begins near the bottom', y: 120 },
      { text: 'of page two and explains sensor noise floor', y: 102 },
    ],
    [
      { text: 'while finishing cleanly at the top of page three with', y: 720 },
      { text: 'Allan variance stability verification.', y: 702 },
    ],
    [{ text: 'Appendix table placeholder page four', y: 700 }],
    [{ text: 'IMU calibration factor scale pulse equivalent parameter table', y: 600 }],
  ]);

  const pdfDoc = await pdfjsLib.getDocument({ data: v2Bytes, useWorkerFetch: false, useWasm: false }).promise;
  try {
    const oldDocId = 'olddoc000000000000000001';
    const newDocId = 'newdoc000000000000000002';

    const annotations = [
      // Case 1: Short ambiguous word "scale" whose original occurrence on page 2 was DELETED!
      // Page 1 has an unrelated "scale" ("map scale distortion") -> MUST become outdated, NOT hijack to Page 1!
      {
        id: 'ann_short_deleted',
        docId: newDocId,
        anchoredDocId: oldDocId,
        status: 'open',
        page: 2,
        style: 'highlight',
        color: 'yellow',
        rects: [{ x: 0.2, y: 0.2, w: 0.1, h: 0.02 }],
        quote: 'scale',
        context: 'deleted tactical grade 【scale】 drift analysis section',
        comment: 'Delete this short term',
        replies: [],
        author: 'user',
        createdAt: '2026-11-28T00:00:00.000Z',
        updatedAt: '2026-11-28T00:00:00.000Z',
      },
      // Case 2: Short ambiguous word "scale" that moved from Page 2 -> Page 5 (> 3 pages away!)
      // Page 1 has an unrelated "scale" trap -> MUST skip Page 1 and land accurately on Page 5 via context!
      {
        id: 'ann_short_moved_far',
        docId: newDocId,
        anchoredDocId: oldDocId,
        status: 'open',
        page: 2,
        style: 'highlight',
        color: 'yellow',
        rects: [{ x: 0.2, y: 0.2, w: 0.1, h: 0.02 }],
        quote: 'scale',
        context: 'IMU calibration factor 【scale】 pulse equivalent parameter',
        comment: 'Rename to scale factor?',
        replies: [],
        author: 'user',
        createdAt: '2026-11-28T00:00:01.000Z',
        updatedAt: '2026-11-28T00:00:01.000Z',
      },
      // Case 3: Long paragraph where only equation (2-12) renumbered to (2-11) -> MUST stay open & re-anchor!
      {
        id: 'ann_renumbered_eq',
        docId: newDocId,
        anchoredDocId: oldDocId,
        status: 'open',
        page: 1,
        style: 'highlight',
        color: 'blue',
        rects: [{ x: 0.1, y: 0.4, w: 0.6, h: 0.02 }],
        quote:
          'Gyroscope dual-method bias comparison confirms consistency after equation (2-12) removes background rotation cleanly.',
        comment: 'Clarify this derivation',
        replies: [],
        author: 'user',
        createdAt: '2026-11-28T00:00:02.000Z',
        updatedAt: '2026-11-28T00:00:02.000Z',
      },
      // Case 4: Untouched long paragraph that got split across Page 2 bottom -> Page 3 top -> MUST stay open on Page 2!
      {
        id: 'ann_cross_page',
        docId: newDocId,
        anchoredDocId: oldDocId,
        status: 'open',
        page: 2,
        style: 'highlight',
        color: 'green',
        rects: [{ x: 0.1, y: 0.2, w: 0.6, h: 0.02 }],
        quote:
          'This untouched long technical paragraph begins near the bottom of page two and explains sensor noise floor while finishing cleanly at the top of page three with Allan variance stability verification.',
        comment: 'Keep watching this paragraph',
        replies: [],
        author: 'user',
        createdAt: '2026-11-28T00:00:03.000Z',
        updatedAt: '2026-11-28T00:00:03.000Z',
      },
      // Case 5: Area crop around Figure 2-2 originally at top of Page 2 (y=0.10, h=0.25),
      // now Figure 2-2 caption moved to bottom of Page 1 (viewport y ~ 0.84) -> MUST shift to Page 1 AND adjust Y down!
      {
        id: 'ann_area_shifted',
        docId: newDocId,
        anchoredDocId: oldDocId,
        status: 'open',
        page: 2,
        style: 'area',
        color: 'yellow',
        rects: [{ x: 0.12, y: 0.10, w: 0.75, h: 0.25 }],
        quote: 'Figure 2-2 NovAtel-FSAS six-position static calibration curves',
        comment: 'Font too small',
        replies: [],
        hasSnapshot: true,
        author: 'user',
        createdAt: '2026-11-28T00:00:04.000Z',
        updatedAt: '2026-11-28T00:00:04.000Z',
      },
    ];

    const summary = await reanchorAnnotationsForPdf(pdfDoc, newDocId, annotations, false);
    const byId = new Map(summary.updates.map((u) => [u.annotationId, u]));

    assert.equal(byId.get('ann_short_deleted').status, 'outdated', 'Deleted short word must NOT hijack unrelated Page 1 word');
    assert.equal(byId.get('ann_short_moved_far').status, 'open', 'Moved short word with matching context must stay open');
    assert.equal(byId.get('ann_short_moved_far').page, 5, 'Moved short word must skip Page 1 trap and land on Page 5');
    assert.equal(byId.get('ann_renumbered_eq').status, 'open', 'Paragraph with auto-renumbered equation must stay open');
    assert.equal(byId.get('ann_renumbered_eq').page, 2);
    assert.equal(byId.get('ann_cross_page').status, 'open', 'Untouched paragraph split across page break must stay open');
    assert.equal(byId.get('ann_cross_page').page, 2);
    assert.equal(byId.get('ann_area_shifted').status, 'open');
    assert.equal(byId.get('ann_area_shifted').page, 1, 'Area box must follow Figure 2-2 caption to Page 1');
    assert.ok(
      byId.get('ann_area_shifted').rects[0].y > 0.5,
      `Area box Y should shift downward to track moved caption, got ${byId.get('ann_area_shifted').rects[0].y}`,
    );
  } finally {
    await pdfDoc.destroy();
  }
});

test('docId redirect chain (v1 -> v2 -> v3), revert-without-resurrection, and concurrent resolve guard', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-redirect-edge-'));
  const dataDir = path.join(tmpDir, 'data');
  const pdfPath = path.join(tmpDir, 'paper.pdf');
  const v1Pdf = makeMultiPagePdf([[{ text: 'Version One Content', y: 700 }]]);
  const v2Pdf = makeMultiPagePdf([[{ text: 'Version Two Revised Content', y: 700 }]]);
  const v3Pdf = makeMultiPagePdf([[{ text: 'Version Three Final Content', y: 700 }]]);

  fs.writeFileSync(pdfPath, v1Pdf);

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
  const client = new Client({ name: 'redirect-edge-test', version: '1.0.0' });
  await client.connect(transport);

  try {
    const d1 = (await client.callTool({ name: 'app_open_local_path', arguments: { path: pdfPath } })).structuredContent.doc;
    const ann = (
      await client.callTool({
        name: 'app_save_annotation',
        arguments: {
          docId: d1.docId,
          page: 1,
          style: 'highlight',
          color: 'yellow',
          rects: [{ x: 0.1, y: 0.1, w: 0.3, h: 0.02 }],
          quote: 'Version One Content',
          comment: 'Revise this',
        },
      })
    ).structuredContent.annotation;

    // Recompile v1 -> v2 -> v3
    fs.writeFileSync(pdfPath, v2Pdf);
    const d2 = (await client.callTool({ name: 'app_open_local_path', arguments: { path: pdfPath } })).structuredContent.doc;
    fs.writeFileSync(pdfPath, v3Pdf);
    const d3 = (await client.callTool({ name: 'app_open_local_path', arguments: { path: pdfPath } })).structuredContent.doc;
    assert.notEqual(d1.docId, d2.docId);
    assert.notEqual(d2.docId, d3.docId);

    // Edge case A: Agent still holds stale v1 docId and calls resolve_pdf_annotation -> must follow v1 -> v2 -> v3!
    await client.callTool({
      name: 'resolve_pdf_annotation',
      arguments: { docId: d1.docId, annotationId: ann.id, status: 'resolved', reply: 'Fixed in v3' },
    });
    const liveV3 = (await client.callTool({ name: 'app_get_annotations', arguments: { docId: d3.docId } })).structuredContent
      .annotations;
    assert.equal(liveV3[0].status, 'resolved', 'Resolve via stale v1 docId must redirect to live v3 docId');
    assert.equal(liveV3[0].replies[0].text, 'Fixed in v3');

    // Edge case B: Concurrent background reanchor trying to set status='outdated' MUST NOT overwrite 'resolved'!
    const afterRace = (
      await client.callTool({
        name: 'app_batch_reanchor_annotations',
        arguments: {
          docId: d3.docId,
          updates: [{ annotationId: ann.id, status: 'outdated', anchoredDocId: d3.docId }],
        },
      })
    ).structuredContent.annotations;
    assert.equal(afterRace[0].status, 'resolved', 'Background reanchor must never un-resolve a resolved annotation');

    // Edge case C: User clears all annotations on v3, then PDF is reverted to exact v1 bytes -> MUST NOT resurrect old v1 annotation!
    await client.callTool({ name: 'app_clear_annotations', arguments: { docId: d3.docId, mode: 'all' } });
    fs.writeFileSync(pdfPath, v1Pdf);
    const reverted = await client.callTool({ name: 'app_open_local_path', arguments: { path: pdfPath } });
    assert.equal(reverted.structuredContent.doc.docId, d1.docId);
    assert.equal(
      reverted.structuredContent.annotations.length,
      0,
      'Reverting PDF to earlier hash must NOT resurrect cleared annotations',
    );
  } finally {
    await client.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
