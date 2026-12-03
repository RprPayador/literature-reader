import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const pluginDir = path.join(rootDir, 'plugin-dist');

function buildMinimalPdf() {
  const objects = [];
  const addObj = (body) => {
    objects.push(body);
    return objects.length;
  };
  addObj('<< /Type /Catalog /Pages 2 0 R >>');
  addObj('<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>');
  addObj('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>');
  addObj('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 792 612] /Resources << /Font << /F1 5 0 R >> >> /Contents 7 0 R >>');
  addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const s1 = 'BT /F1 16 Tf 72 720 Td (Regression Test Page 1) Tj ET';
  addObj(`<< /Length ${Buffer.byteLength(s1)} >>\nstream\n${s1}\nendstream`);
  const s2 = 'BT /F1 16 Tf 72 520 Td (Landscape Page 2) Tj ET';
  addObj(`<< /Length ${Buffer.byteLength(s2)} >>\nstream\n${s2}\nendstream`);

  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(pdf, 'utf-8'));
    pdf += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xref = Buffer.byteLength(pdf, 'utf-8');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'utf-8');
}

test('Built viewer.html satisfies Antigravity strict CSP, no <form> tags, no standalone Zod JIT, and legacy PDF.js polyfills', () => {
  const viewerHtmlPath = path.join(pluginDir, 'dist', 'viewer.html');
  assert.ok(fs.existsSync(viewerHtmlPath), 'plugin-dist/dist/viewer.html must exist');
  const html = fs.readFileSync(viewerHtmlPath, 'utf-8');

  // Under 10 MiB limit
  const bytes = Buffer.byteLength(html, 'utf-8');
  assert.ok(bytes < 10 * 1024 * 1024, `viewer.html (${bytes}B) exceeds 10 MiB limit`);

  // No external script/stylesheet links
  assert.ok(!/<script[^>]+src="https?:\/\//i.test(html), 'No external script URLs');
  assert.ok(!/<link[^>]+href="https?:\/\//i.test(html), 'No external stylesheet URLs');

  // Legacy PDF.js build must include getOrInsertComputed polyfill definition (core-js)
  assert.match(html, /getOrInsertComputed/, 'Legacy PDF.js bundle must include getOrInsertComputed support');
  assert.match(html, /target:\s*"Map",\s*proto:\s*!0|map\.get-or-insert-computed|getOrInsertComputed/i);

  // Source UI components must have ZERO <form> tags (blocked under sandbox="allow-scripts" without allow-forms)
  const webSrcDir = path.join(rootDir, 'web', 'src');
  const walkFiles = (dir) => {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...walkFiles(full));
      else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
    }
    return out;
  };
  for (const file of walkFiles(webSrcDir)) {
    const src = fs.readFileSync(file, 'utf-8');
    assert.ok(!/<form[\s>]/i.test(src), `Forbidden <form> tag found in ${path.relative(rootDir, file)}`);
  }

  // mcpBridge.ts must NOT import standalone zod (which runs new Function("") under strict CSP)
  const bridgeSrc = fs.readFileSync(path.join(webSrcDir, 'mcpBridge.ts'), 'utf-8');
  assert.ok(!/from\s+['"]zod['"]/.test(bridgeSrc), 'mcpBridge.ts must not import standalone zod');

  // pdfEngine.ts must import pdfjs-dist/legacy/build/pdf.mjs and set useSystemFonts: !canFetchAssets
  const engineSrc = fs.readFileSync(path.join(webSrcDir, 'pdfEngine.ts'), 'utf-8');
  assert.match(engineSrc, /pdfjs-dist\/legacy\/build\/pdf\.mjs/);
  assert.match(engineSrc, /pdfjs-dist\/legacy\/build\/pdf\.worker\.mjs/);
  assert.match(engineSrc, /useSystemFonts:\s*!canFetchAssets/);

  // App.tsx must cancel in-flight loads when switching back to an already-mounted document (B -> A -> B race guard)
  const appSrc = fs.readFileSync(path.join(webSrcDir, 'App.tsx'), 'utf-8');
  const cancelCalls = appSrc.match(/cancelInFlightLoad(?:Ref\.current)?\(\)/g) ?? [];
  assert.ok(cancelCalls.length >= 4, `Expected >=4 cancelInFlightLoad() guards across switch-back paths, found ${cancelCalls.length}`);
});

test('PDF.js legacy build polyfills ES2026 Map.prototype.getOrInsertComputed on Chromium < 145 / Node', async () => {
  const orig = Map.prototype.getOrInsertComputed;
  try {
    // Simulate Chromium < 145 where ES2026 getOrInsertComputed does not exist
    // @ts-ignore
    delete Map.prototype.getOrInsertComputed;
    assert.equal(typeof Map.prototype.getOrInsertComputed, 'undefined');

    // Importing legacy build via cache-busted query string installs polyfills
    const legacyUrl = `${pathToFileURL(path.join(rootDir, 'node_modules/pdfjs-dist/legacy/build/pdf.mjs')).href}?t=${Date.now()}`;
    const legacyWorkerUrl = `${pathToFileURL(path.join(rootDir, 'node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs')).href}?t=${Date.now()}`;
    const [pdfjsLib, pdfjsWorker] = await Promise.all([import(legacyUrl), import(legacyWorkerUrl)]);
    globalThis.pdfjsWorker = pdfjsWorker;

    assert.equal(typeof Map.prototype.getOrInsertComputed, 'function', 'Legacy PDF.js must polyfill Map.prototype.getOrInsertComputed');

    const doc = await pdfjsLib.getDocument({
      data: new Uint8Array(buildMinimalPdf()),
      useWorkerFetch: false,
      useWasm: false,
    }).promise;
    assert.equal(doc.numPages, 2);
    const p1 = await doc.getPage(1);
    assert.equal(p1.getViewport({ scale: 1 }).width, 612);
    const p2 = await doc.getPage(2);
    assert.equal(p2.getViewport({ scale: 1 }).width, 792);
    await doc.destroy();
  } finally {
    if (orig) Map.prototype.getOrInsertComputed = orig;
  }
});

test('MCP server regressions: non-blocking app_register_opaque_doc, compact open_pdf, quoted/file URI paths, lastPage persistence, clipboardWrite permission', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-reader-reg-'));
  const dataDir = path.join(tmpDir, 'data');
  const pdfPath = path.join(tmpDir, 'regression-doc.pdf');
  fs.writeFileSync(pdfPath, buildMinimalPdf());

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

  const client = new Client({ name: 'regression-harness', version: '1.0.0' });
  await client.connect(transport);

  try {
    // 1. UI resource advertises clipboardWrite permission
    const uiRes = await client.readResource({ uri: 'ui://pdf-reader/viewer.html' });
    assert.ok(uiRes.contents[0]._meta?.ui?.permissions?.clipboardWrite !== undefined);

    // 2. Quoted path and file:/// URI both resolve cleanly in open_pdf
    const quotedRes = await client.callTool({
      name: 'open_pdf',
      arguments: { path: `"${pdfPath}"` },
    });
    assert.equal(quotedRes.isError, undefined);
    assert.equal(quotedRes.structuredContent.mode, 'document');
    const docId = quotedRes.structuredContent.docId;

    const fileUriRes = await client.callTool({
      name: 'open_pdf',
      arguments: { path: pathToFileURL(pdfPath).href },
    });
    assert.equal(fileUriRes.isError, undefined);
    assert.equal(fileUriRes.structuredContent.docId, docId);

    // 3. open_pdf(path) must NOT embed full annotations array (prevents >1 MiB trajectory truncation)
    await client.callTool({
      name: 'app_save_annotation',
      arguments: {
        docId,
        page: 1,
        style: 'highlight',
        color: 'yellow',
        rects: [{ x: 0.1, y: 0.1, w: 0.2, h: 0.05 }],
        quote: 'Regression Test Page 1',
        comment: 'Compact check',
      },
    });
    const reopen = await client.callTool({ name: 'open_pdf', arguments: { path: pdfPath } });
    assert.equal(reopen.structuredContent.annotations, undefined, 'open_pdf must omit full annotations array');
    assert.equal(reopen.structuredContent.annotationCount, 1);

    // 4. app_register_opaque_doc returns rapidly (< 300ms) even for unknown filenames (no blocking disk scan!)
    const t0 = Date.now();
    const reg = await client.callTool({
      name: 'app_register_opaque_doc',
      arguments: {
        docId: 'deadbeef1234567890abcdef',
        name: 'nonexistent-opaque-file-xyz-9999.pdf',
        size: 1234567,
      },
    });
    const elapsed = Date.now() - t0;
    assert.equal(reg.structuredContent.doc.docId, 'deadbeef1234567890abcdef');
    assert.ok(elapsed < 300, `app_register_opaque_doc took ${elapsed}ms, must not block synchronously!`);

    // 5. app_update_last_page persists across subsequent opens
    await client.callTool({ name: 'app_update_last_page', arguments: { docId, page: 2 } });
    const afterPage = await client.callTool({ name: 'open_pdf', arguments: { path: pdfPath } });
    assert.equal(afterPage.structuredContent.initialPage, 2);

    // 6. Verify no leftover .tmp files in dataDir
    const leftoverTmps = fs
      .readdirSync(dataDir)
      .filter((f) => f.endsWith('.tmp'));
    assert.deepEqual(leftoverTmps, [], 'atomicWriteJson must leave zero .tmp files');
  } finally {
    await client.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
