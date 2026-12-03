import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

async function loadTsModule(relPath) {
  const result = await esbuild.build({
    entryPoints: [path.join(rootDir, relPath)],
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
  });
  const tmpFile = path.join(rootDir, `.tmp-unit-${Date.now()}-${Math.random().toString(16).slice(2)}.mjs`);
  fs.writeFileSync(tmpFile, result.outputFiles[0].text, 'utf-8');
  try {
    return await import(`file:///${tmpFile.replace(/\\/g, '/')}`);
  } finally {
    try {
      fs.rmSync(tmpFile, { force: true });
    } catch {
      // ignore cleanup error
    }
  }
}

test('buildPageSpreads generates exact spreads for single, double, and double-cover', async () => {
  const { buildPageSpreads } = await loadTsModule('web/src/layoutMath.ts');

  assert.deepEqual(buildPageSpreads(0, 'single'), []);
  assert.deepEqual(buildPageSpreads(1, 'single'), [[1]]);
  assert.deepEqual(buildPageSpreads(5, 'single'), [[1], [2], [3], [4], [5]]);

  assert.deepEqual(buildPageSpreads(1, 'double'), [[1]]);
  assert.deepEqual(buildPageSpreads(2, 'double'), [[1, 2]]);
  assert.deepEqual(buildPageSpreads(5, 'double'), [[1, 2], [3, 4], [5]]);
  assert.deepEqual(buildPageSpreads(6, 'double'), [[1, 2], [3, 4], [5, 6]]);

  assert.deepEqual(buildPageSpreads(1, 'double-cover'), [[1]]);
  assert.deepEqual(buildPageSpreads(2, 'double-cover'), [[1], [2]]);
  assert.deepEqual(buildPageSpreads(5, 'double-cover'), [[1], [2, 3], [4, 5]]);
  assert.deepEqual(buildPageSpreads(6, 'double-cover'), [[1], [2, 3], [4, 5], [6]]);
});

test('computeSpreadFitScale and stepPageForLayout handle rotations and spread stepping', async () => {
  const {
    computeSpreadFitScale,
    getRotatedPageSize,
    normalizeRotationDeg,
    stepPageForLayout,
  } = await loadTsModule('web/src/layoutMath.ts');

  assert.equal(normalizeRotationDeg(360), 0);
  assert.equal(normalizeRotationDeg(90), 90);
  assert.equal(normalizeRotationDeg(-90), 270);
  assert.deepEqual(getRotatedPageSize(600, 800, 0), { width: 600, height: 800 });
  assert.deepEqual(getRotatedPageSize(600, 800, 90), { width: 800, height: 600 });
  assert.deepEqual(getRotatedPageSize(600, 800, 180), { width: 600, height: 800 });
  assert.deepEqual(getRotatedPageSize(600, 800, 270), { width: 800, height: 600 });

  const singleW = computeSpreadFitScale(1000, 700, 600, 800, 'single', 'width', 0);
  const doubleW = computeSpreadFitScale(1000, 700, 600, 800, 'double', 'width', 0);
  assert.ok(doubleW < singleW * 0.6, `double spread fit (${doubleW}) should be roughly half single (${singleW})`);

  const pageFitNormal = computeSpreadFitScale(1400, 700, 600, 800, 'single', 'page', 0);
  const pageFitRot = computeSpreadFitScale(1400, 700, 600, 800, 'single', 'page', 90);
  assert.ok(pageFitRot > pageFitNormal, `90deg portrait->landscape should allow larger page fit scale (${pageFitRot} > ${pageFitNormal})`);

  assert.equal(stepPageForLayout(1, 1, 6, 'single'), 2);
  assert.equal(stepPageForLayout(1, -1, 6, 'single'), 1);
  assert.equal(stepPageForLayout(6, 1, 6, 'single'), 6);

  assert.equal(stepPageForLayout(1, 1, 6, 'double'), 3);
  assert.equal(stepPageForLayout(2, 1, 6, 'double'), 3);
  assert.equal(stepPageForLayout(4, -1, 6, 'double'), 1);

  assert.equal(stepPageForLayout(1, 1, 6, 'double-cover'), 2);
  assert.equal(stepPageForLayout(3, 1, 6, 'double-cover'), 4);
  assert.equal(stepPageForLayout(2, -1, 6, 'double-cover'), 1);
  assert.equal(stepPageForLayout(6, 1, 6, 'double-cover'), 6);
});

test('rotateNormalizedRect and unrotateNormalizedRect round-trip cleanly across 0/90/180/270 degrees', async () => {
  const { rotateNormalizedRect, unrotateNormalizedRect } = await loadTsModule('web/src/layoutMath.ts');
  const orig = { x: 0.14, y: 0.27, w: 0.35, h: 0.12 };
  for (const deg of [0, 90, 180, 270]) {
    const rot = rotateNormalizedRect(orig, deg);
    const back = unrotateNormalizedRect(rot, deg);
    assert.ok(Math.abs(back.x - orig.x) < 1e-9, `deg=${deg} x mismatch: ${back.x} != ${orig.x}`);
    assert.ok(Math.abs(back.y - orig.y) < 1e-9, `deg=${deg} y mismatch: ${back.y} != ${orig.y}`);
    assert.ok(Math.abs(back.w - orig.w) < 1e-9, `deg=${deg} w mismatch: ${back.w} != ${orig.w}`);
    assert.ok(Math.abs(back.h - orig.h) < 1e-9, `deg=${deg} h mismatch: ${back.h} != ${orig.h}`);
  }
});

test('buildPdfDragPayload & attachPdfDragData format URIs and DownloadURL accurately', async () => {
  const { buildPdfDragPayload, attachPdfDragData } = await loadTsModule('web/src/tabState.ts');

  assert.equal(buildPdfDragPayload({ name: 'missing.pdf', path: '' }), null);
  assert.equal(buildPdfDragPayload({ name: 'missing.pdf' }), null);

  const payload = buildPdfDragPayload({
    path: 'D:\\Literature\\pdfs\\2016_Zhu Lane-Level 中文.pdf',
    name: '2016_Zhu Lane-Level 中文.pdf',
    docId: 'abc123',
  });
  assert.ok(payload);
  assert.equal(
    payload.fileUri,
    'file:///D:/Literature/pdfs/2016_Zhu%20Lane-Level%20%E4%B8%AD%E6%96%87.pdf',
  );
  assert.equal(payload.codeUriList, payload.fileUri);
  assert.equal(payload.plainText, 'D:\\Literature\\pdfs\\2016_Zhu Lane-Level 中文.pdf');
  assert.ok(payload.downloadUrl.startsWith('application/pdf:2016_Zhu%20Lane-Level%20%E4%B8%AD%E6%96%87.pdf:file:///D:/'));

  const bag = new Map();
  const mockDt = {
    effectAllowed: 'none',
    setData(k, v) {
      bag.set(k, v);
    },
  };
  const attached = attachPdfDragData(mockDt, {
    path: 'C:\\docs\\sample guide.md',
    name: 'sample guide.md',
  });
  assert.equal(attached, true);
  assert.equal(mockDt.effectAllowed, 'copy');
  assert.equal(bag.get('text/uri-list'), 'file:///C:/docs/sample%20guide.md');
  assert.equal(bag.get('application/vnd.code.uri-list'), 'file:///C:/docs/sample%20guide.md');
  assert.equal(bag.get('text/plain'), 'C:\\docs\\sample guide.md');
  assert.ok(bag.get('DownloadURL').startsWith('text/markdown:'));
});

test('createPdfDocumentChatItem & buildModelContextBlocks emit application/pdf resource_link', async () => {
  const { createPdfDocumentChatItem, buildModelContextBlocks } = await loadTsModule('web/src/chatFormatter.ts');

  const docItem = createPdfDocumentChatItem({
    docId: 'doc_7434f3bc',
    docName: '2016_Zhu.pdf',
    docPath: 'D:\\Literature\\pdfs\\2016_Zhu.pdf',
    numPages: 6,
    currentPage: 2,
  });
  assert.equal(docItem.kind, 'document');
  assert.equal(docItem.resourceUri, 'pdf-reader://file/doc_7434f3bc');

  const blocks = buildModelContextBlocks([docItem, docItem], true);
  assert.equal(blocks.length, 2, 'should emit 1 text block and 1 deduplicated resource_link');
  assert.equal(blocks[0].type, 'text');
  assert.ok(blocks[0].text.includes('2016_Zhu.pdf'));
  assert.equal(blocks[1].type, 'resource_link');
  assert.equal(blocks[1].uri, 'pdf-reader://file/doc_7434f3bc');
  assert.equal(blocks[1].mimeType, 'application/pdf');
});

test('PdfStore settings persistence and clearTransientCache preserve permanent user data', async () => {
  const { PdfStore } = await loadTsModule('src/store.ts');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-settings-cache-'));
  try {
    const store = new PdfStore(tmpDir);
    const initial = store.getReaderSettings();
    assert.equal(initial.pageLayout, 'single');
    assert.equal(initial.figureTextMode, 'keep');
    assert.equal(initial.openPdfTarget, 'inner-tab');

    const updated = store.saveReaderSettings({
      pageLayout: 'double-cover',
      figureTextMode: 'redraw',
      canvasQuality: 'low-memory',
      openPdfTarget: 'host-tab',
    });
    assert.equal(updated.pageLayout, 'double-cover');
    assert.equal(updated.figureTextMode, 'redraw');
    assert.equal(updated.canvasQuality, 'low-memory');
    assert.equal(updated.openPdfTarget, 'host-tab');
    assert.equal(updated.autoOpenSidebar, initial.autoOpenSidebar);

    const store2 = new PdfStore(tmpDir);
    assert.deepEqual(store2.getReaderSettings(), updated);

    // Seed transient cache vs permanent folders
    const previewFile = path.join(tmpDir, 'previews', 'sample.png');
    const jobFile = path.join(tmpDir, 'tex_jobs', 'job1', 'work.tex');
    const annFile = path.join(tmpDir, 'annotations', 'doc1.json');
    const trPdfFile = path.join(tmpDir, 'translated_pdfs', 'doc1', 'out.bilingual.pdf');
    fs.mkdirSync(path.dirname(previewFile), { recursive: true });
    fs.mkdirSync(path.dirname(jobFile), { recursive: true });
    fs.mkdirSync(path.dirname(annFile), { recursive: true });
    fs.mkdirSync(path.dirname(trPdfFile), { recursive: true });
    fs.writeFileSync(previewFile, Buffer.alloc(1024, 1));
    fs.writeFileSync(jobFile, 'temp tex', 'utf-8');
    fs.writeFileSync(annFile, '{"ok":true}', 'utf-8');
    fs.writeFileSync(trPdfFile, '%PDF-1.4\n', 'utf-8');

    const res = store2.clearTransientCache();
    assert.ok(res.previewsRemoved >= 1);
    assert.ok(res.texJobsRemoved >= 1);
    assert.ok(res.bytesFreed >= 1024);
    assert.equal(fs.existsSync(previewFile), false);
    assert.equal(fs.existsSync(jobFile), false);
    assert.equal(fs.existsSync(annFile), true, 'annotations must stay untouched');
    assert.equal(fs.existsSync(trPdfFile), true, 'translated_pdfs must stay untouched');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('groupSpansToParagraph isolates two-column academic paragraphs, stops at gaps/headings, and dehyphenates', async () => {
  const { groupSpansToParagraph } = await loadTsModule('web/src/paragraphExtract.ts');
  const pageWidth = 600;
  // Synthetic 2-column academic page:
  // Left col (x: 40..275):
  //   Paragraph 1 (y: 100..112, 118..130) with hyphenated word "local-\nization"
  //   Paragraph 2 (y: 155..167) separated by paragraph break (> maxVertGap)
  // Right col (x: 325..560) at exact same Y=100..130 (must NOT bleed into left column!)
  const spans = [
    { text: 'Lane-level ', left: 40, top: 100, right: 110, bottom: 112 },
    { text: 'vehicular local-', left: 112, top: 100, right: 270, bottom: 112 },
    { text: 'ization using sensors.', left: 40, top: 117, right: 240, bottom: 129 },
    { text: 'Right column text', left: 325, top: 100, right: 490, bottom: 112 },
    { text: 'must remain isolated.', left: 325, top: 117, right: 510, bottom: 129 },
    { text: 'Separate paragraph below.', left: 40, top: 165, right: 255, bottom: 177 },
  ];

  const leftPara = groupSpansToParagraph(spans, pageWidth, 1);
  assert.ok(leftPara);
  assert.equal(leftPara.text, 'Lane-level vehicular localization using sensors.');
  assert.ok(leftPara.rect.right < 300, 'must not extend into right column');

  const rightPara = groupSpansToParagraph(spans, pageWidth, 3);
  assert.ok(rightPara);
  assert.equal(rightPara.text, 'Right column text must remain isolated.');
  assert.ok(rightPara.rect.left >= 320);

  const lowerPara = groupSpansToParagraph(spans, pageWidth, 5);
  assert.ok(lowerPara);
  assert.equal(lowerPara.text, 'Separate paragraph below.');
});
