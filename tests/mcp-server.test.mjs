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

/**
 * Generates a minimal, spec-compliant 2-page PDF with:
 * - Page 1: text + external URI link (https://example.com) + internal GoTo link to Page 2
 * - Page 2: text destination page
 */
function buildSamplePdfBytes() {
  const objects = [];
  const addObj = (body) => {
    objects.push(body);
    return objects.length;
  };

  // 1: Catalog, 2: Pages, 3: Page 1, 4: Page 2, 5: Font, 6: Content1, 7: Content2, 8: ExtLink, 9: IntLink
  addObj('<< /Type /Catalog /Pages 2 0 R >>');
  addObj('<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>');
  addObj('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R /Annots [8 0 R 9 0 R] >>');
  addObj('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 7 0 R >>');
  addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');

  const stream1 = 'BT /F1 18 Tf 72 720 Td (Antigravity PDF Reader Test - Page 1) Tj 0 -36 Td /F1 12 Tf (Click external link or jump to page 2.) Tj ET';
  addObj(`<< /Length ${Buffer.byteLength(stream1)} >>\nstream\n${stream1}\nendstream`);

  const stream2 = 'BT /F1 18 Tf 72 720 Td (Destination Page 2 - Internal Link Target) Tj ET';
  addObj(`<< /Length ${Buffer.byteLength(stream2)} >>\nstream\n${stream2}\nendstream`);

  addObj('<< /Type /Annot /Subtype /Link /Rect [72 670 220 695] /Border [0 0 0] /A << /Type /Action /S /URI /URI (https://example.com) >> >>');
  addObj('<< /Type /Annot /Subtype /Link /Rect [230 670 380 695] /Border [0 0 0] /Dest [4 0 R /XYZ 0 792 0] >>');

  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(pdf, 'utf-8'));
    pdf += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xrefPos = Buffer.byteLength(pdf, 'utf-8');
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += '0000000000 65535 f \n';
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(pdf, 'utf-8');
}

test('MCP server end-to-end protocol, UI resource, chunking, CMap assets, and annotations', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-reader-test-'));
  const dataDir = path.join(tmpDir, 'data');
  const samplePdfPath = path.join(tmpDir, 'sample-paper.pdf');
  const originalPdfBytes = buildSamplePdfBytes();
  fs.writeFileSync(samplePdfPath, originalPdfBytes);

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

  const client = new Client({ name: 'test-harness', version: '1.0.0' });
  await client.connect(transport);

  try {
    // 1. Verify tools & Antigravity entrypoints metadata
    const toolsRes = await client.listTools();
    const byName = new Map(toolsRes.tools.map((t) => [t.name, t]));

    const openPdfTool = byName.get('open_pdf');
    assert.ok(openPdfTool, 'open_pdf tool should be registered');
    assert.equal(openPdfTool._meta?.ui?.resourceUri, 'ui://pdf-reader/viewer.html');
    const agyEntrypoints = openPdfTool._meta?.['com.google.antigravity/ui']?.entrypoints;
    assert.deepEqual(
      agyEntrypoints?.map((e) => e.type),
      ['aux_pane', 'global'],
    );

    const fileViewerTool = byName.get('view_pdf_file');
    assert.ok(fileViewerTool, 'view_pdf_file tool should be registered');
    assert.deepEqual(
      fileViewerTool._meta?.['com.google.antigravity/ui']?.entrypoints?.[0]?.extensions,
      ['.pdf'],
    );

    const chunkTool = byName.get('app_read_pdf_chunk');
    assert.deepEqual(chunkTool?._meta?.ui?.visibility, ['app']);

    // 2. Verify UI HTML resource MIME, size (<10 MiB), and zero external script/style URLs
    const uiRes = await client.readResource({ uri: 'ui://pdf-reader/viewer.html' });
    const htmlContent = uiRes.contents[0];
    assert.equal(htmlContent.mimeType, 'text/html;profile=mcp-app');
    assert.ok(typeof htmlContent.text === 'string' && htmlContent.text.length > 50_000);
    assert.ok(Buffer.byteLength(htmlContent.text, 'utf-8') < 10 * 1024 * 1024, 'HTML must be < 10 MiB');
    assert.ok(!/<script[^>]+src="https?:\/\//i.test(htmlContent.text), 'No external CDN scripts allowed');
    assert.ok(!/<link[^>]+href="https?:\/\//i.test(htmlContent.text), 'No external CDN stylesheets allowed');

    // 3. Test open_pdf({}) empty-input launch (side panel "+" menu requirement!)
    const browserRes = await client.callTool({ name: 'open_pdf', arguments: {} });
    assert.equal(browserRes.structuredContent.mode, 'browser');

    // 4. Test open_pdf(path)
    const docRes = await client.callTool({
      name: 'open_pdf',
      arguments: { path: samplePdfPath, page: 1 },
    });
    assert.equal(docRes.structuredContent.mode, 'document');
    const docId = docRes.structuredContent.docId;
    assert.equal(docId.length, 24);

    // 5. Test chunked binary PDF streaming matches original bytes identically
    const chunkRes = await client.callTool({
      name: 'app_read_pdf_chunk',
      arguments: { docId, offset: 0, length: 65536 },
    });
    const decoded = Buffer.from(chunkRes.structuredContent.dataBase64, 'base64');
    assert.equal(Buffer.compare(decoded, originalPdfBytes), 0);
    assert.equal(chunkRes.structuredContent.hasMore, false);

    // 6. Test offline CMap asset loading & path-traversal protection
    const cmapRes = await client.callTool({
      name: 'app_get_pdfjs_asset',
      arguments: { kind: 'cMapUrl', filename: 'UniGB-UTF16-H.bcmap' },
    });
    assert.ok(cmapRes.structuredContent.base64.length > 100, 'Chinese UniGB CMap should load');

    const badAsset = await client.callTool({
      name: 'app_get_pdfjs_asset',
      arguments: { kind: 'cMapUrl', filename: '../plugin.json' },
    });
    assert.equal(badAsset.isError, true, 'Path traversal must be rejected');

    // 7. Test full annotation + comment + reply + area PNG snapshot + resource read lifecycle
    // Minimal 1x1 PNG
    const tinyPngBase64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8b8AAAAASUVORK5CYII=';
    const saved = await client.callTool({
      name: 'app_save_annotation',
      arguments: {
        docId,
        page: 1,
        style: 'area',
        color: 'yellow',
        rects: [{ x: 0.1, y: 0.2, w: 0.4, h: 0.15 }],
        quote: 'Antigravity PDF Reader Test - Page 1',
        comment: '这里需要重点核对公式推导',
        snapshotBase64: `data:image/png;base64,${tinyPngBase64}`,
      },
    });
    const annId = saved.structuredContent.annotation.id;
    assert.equal(saved.structuredContent.annotation.hasSnapshot, true);

    // Read snapshot via MCP resource template (used by resource_link in updateModelContext!)
    const snapRes = await client.readResource({
      uri: `pdf-reader://snip/${docId}/${annId}.png`,
    });
    assert.equal(snapRes.contents[0].mimeType, 'image/png');
    assert.equal(snapRes.contents[0].blob, tinyPngBase64);

    // Reply as user and as AI agent
    await client.callTool({
      name: 'app_add_reply',
      arguments: { docId, annotationId: annId, text: '补充：对照第 2 页' },
    });
    await client.callTool({
      name: 'reply_pdf_annotation',
      arguments: { docId, annotationId: annId, text: 'AI 已核对，推导无误。' },
    });

    // List via model-callable tool
    const listed = await client.callTool({
      name: 'list_pdf_annotations',
      arguments: { docId },
    });
    assert.equal(listed.structuredContent.annotations.length, 1);
    assert.equal(listed.structuredContent.annotations[0].replies.length, 2);
    assert.match(listed.content[0].text, /这里需要重点核对公式推导/);

    // Read annotations markdown resource
    const mdRes = await client.readResource({ uri: `pdf-reader://annotations/${docId}.md` });
    assert.match(mdRes.contents[0].text, /AI 已核对/);

    // Delete annotation
    const delRes = await client.callTool({
      name: 'app_delete_annotation',
      arguments: { docId, annotationId: annId },
    });
    assert.equal(delRes.structuredContent.deleted, true);
  } finally {
    await client.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
