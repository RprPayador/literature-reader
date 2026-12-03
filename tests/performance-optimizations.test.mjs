import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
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
    external: ['pdfjs-dist', 'pdfjs-dist/*'],
  });
  const tmpFile = path.join(rootDir, `.tmp-perf-test-${Date.now()}-${Math.random().toString(16).slice(2)}.mjs`);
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

test('sha256YieldingHex24 matches Node sha256 across boundary sizes, >1MiB multi-slice, and non-zero byteOffset views', async () => {
  const src = fs.readFileSync(path.join(rootDir, 'web/src/pdfEngine.ts'), 'utf-8');
  const kStart = src.indexOf('const SHA256_K');
  const kEnd = src.indexOf('function sha256SyncHex24');
  const fnStart = src.indexOf('export async function sha256YieldingHex24');
  const fnEnd = src.indexOf('export function isSafeExternalUrl');
  assert.ok(kStart > 0 && kEnd > kStart && fnStart > 0 && fnEnd > fnStart);

  const snippet = [
    src.slice(kStart, kEnd),
    src
      .slice(fnStart, fnEnd)
      .replace('export async function sha256YieldingHex24(data: Uint8Array): Promise<string>', 'async function sha256YieldingHex24(data)')
      .replace('const compressBlock = (view: DataView, offset: number) =>', 'const compressBlock = (view, offset) =>')
      .replace('new Promise<void>', 'new Promise'),
    'return sha256YieldingHex24;',
  ].join('\n');

  const sha256YieldingHex24 = new Function(snippet)();

  const lengths = [0, 1, 55, 56, 57, 63, 64, 65, 128, 524287, 524288, 524289, 1_100_003];
  for (const len of lengths) {
    const buf = crypto.randomBytes(len);
    const expected = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 24);
    const actual = await sha256YieldingHex24(new Uint8Array(buf));
    assert.equal(actual, expected, `Yielding SHA-256 mismatch at length ${len}`);
  }

  // Non-zero byteOffset subarray view (critical for DataView(data.buffer, data.byteOffset, data.byteLength))
  const parent = crypto.randomBytes(700_050);
  const sub = parent.subarray(19, 19 + 600_017);
  const expectedSub = crypto.createHash('sha256').update(sub).digest('hex').slice(0, 24);
  const actualSub = await sha256YieldingHex24(new Uint8Array(sub.buffer, sub.byteOffset, sub.byteLength));
  assert.equal(actualSub, expectedSub, 'Yielding SHA-256 mismatch for non-zero byteOffset view');
});

test('resolveOutlinePageNumberFast resolves page numbers with ZERO pdfDoc.getPage() calls', async () => {
  const src = fs.readFileSync(path.join(rootDir, 'web/src/pdfEngine.ts'), 'utf-8');
  const start = src.indexOf('export async function resolveOutlinePageNumberFast');
  const end = src.indexOf('export interface ResolvedDestination');
  assert.ok(start > 0 && end > start);

  const js = src
    .slice(start, end)
    .replace(/export async function resolveOutlinePageNumberFast\([\s\S]*?\): Promise<number \| null>/, 'async function resolveOutlinePageNumberFast(pdfDoc, dest)')
    .replace(/: unknown\[\] \| null/g, '')
    .replace(/ as unknown\[\] \| null/g, '')
    .replace(/ as never/g, '');
  const resolveFast = new Function(`${js}\nreturn resolveOutlinePageNumberFast;`)();

  let getPageCalls = 0;
  const mockDoc = {
    numPages: 50,
    getPage: async () => {
      getPageCalls++;
      throw new Error('getPage MUST NOT be called by resolveOutlinePageNumberFast!');
    },
    getDestination: async (name) => (name === 'sec_3' ? [{ num: 42, gen: 0 }, { name: 'XYZ' }, 0, 700, 0] : null),
    getPageIndex: async (ref) => (ref.num === 42 ? 18 : 4),
  };

  assert.equal(await resolveFast(mockDoc, 'sec_3'), 19);
  assert.equal(await resolveFast(mockDoc, [{ num: 10, gen: 0 }, { name: 'Fit' }]), 5);
  assert.equal(await resolveFast(mockDoc, [0, { name: 'Fit' }]), 1);
  assert.equal(await resolveFast(mockDoc, 'missing'), null);
  assert.equal(getPageCalls, 0);
});

test('PdfStore: 640 KiB chunks, getDocHintByName returns annotations, and orphaned/migrated previews are pruned', async () => {
  const { PdfStore } = await loadTsModule('src/store.ts');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-perf-store-'));
  const dataDir = path.join(tmpDir, 'data');
  const pdfPath = path.join(tmpDir, 'big-report.pdf');

  try {
    // 1.5 MiB synthetic file to exercise 3 chunks at 640 KiB each
    const payload = crypto.randomBytes(1_500_000);
    fs.writeFileSync(pdfPath, payload);

    const store = new PdfStore(dataDir);
    const rec = await store.registerLocalFile(pdfPath);

    // Verify 640 KiB chunking + reassembly
    const chunk0 = store.readPdfChunk(pdfPath, 0, 640 * 1024);
    assert.equal(chunk0.bytesRead, 640 * 1024);
    assert.equal(chunk0.hasMore, true);
    const chunk1 = store.readPdfChunk(pdfPath, 640 * 1024, 640 * 1024);
    assert.equal(chunk1.bytesRead, 640 * 1024);
    assert.equal(chunk1.hasMore, true);
    const chunk2 = store.readPdfChunk(pdfPath, 2 * 640 * 1024, 640 * 1024);
    assert.equal(chunk2.bytesRead, 1_500_000 - 2 * 640 * 1024);
    assert.equal(chunk2.hasMore, false);
    const reassembled = Buffer.concat([
      Buffer.from(chunk0.dataBase64, 'base64'),
      Buffer.from(chunk1.dataBase64, 'base64'),
      Buffer.from(chunk2.dataBase64, 'base64'),
    ]);
    assert.equal(Buffer.compare(reassembled, payload), 0);

    // Save annotation & preview, verify getDocHintByName returns both
    store.addAnnotation({
      docId: rec.docId,
      page: 3,
      style: 'highlight',
      color: 'yellow',
      rects: [{ x: 0.1, y: 0.2, w: 0.3, h: 0.03 }],
      quote: 'hello world',
      comment: 'fast hint annotation',
    });
    const fakeJpg = `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64')}`;
    store.updateViewState(rec.docId, { page: 3, previewDataUrl: fakeJpg });

    const hint = store.getDocHintByName('big-report.pdf');
    assert.equal(hint.doc?.docId, rec.docId);
    assert.equal(hint.doc?.lastPage, 3);
    assert.ok(hint.previewDataUrl?.startsWith('data:image/jpeg;base64,'));
    assert.equal(hint.annotations.length, 1);
    assert.equal(hint.annotations[0].comment, 'fast hint annotation');

    // Create an orphaned preview file and verify reload prunes it while preserving active doc's preview
    const orphanPreviewPath = path.join(dataDir, 'previews', 'stale_orphan_id.jpg');
    fs.writeFileSync(orphanPreviewPath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    assert.equal(fs.existsSync(orphanPreviewPath), true);

    const store2 = new PdfStore(dataDir);
    assert.equal(fs.existsSync(orphanPreviewPath), false, 'Orphaned preview JPEG should be pruned on loadIndex');
    assert.equal(
      fs.existsSync(path.join(dataDir, 'previews', `${rec.docId}.jpg`)),
      true,
      'Active doc preview JPEG must be preserved',
    );

    // Recompile PDF -> old preview should be cleaned up automatically during migration
    const payloadV2 = crypto.randomBytes(1_500_123);
    fs.writeFileSync(pdfPath, payloadV2);
    const recV2 = await store2.registerLocalFile(pdfPath);
    assert.notEqual(recV2.docId, rec.docId);
    assert.equal(
      fs.existsSync(path.join(dataDir, 'previews', `${rec.docId}.jpg`)),
      false,
      'Superseded preview JPEG should be removed upon migration',
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PdfStore.readPdfBootstrap serves small PDFs inline and large PDFs as head+tail bootstrap', async () => {
  const { PdfStore } = await loadTsModule('src/store.ts');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-bootstrap-test-'));
  const dataDir = path.join(tmpDir, 'data');

  try {
    const store = new PdfStore(dataDir);

    // 1. Small PDF (300 KiB <= 640 KiB) -> mode: 'full'
    const smallPath = path.join(tmpDir, 'small.pdf');
    const smallBuf = crypto.randomBytes(300 * 1024);
    fs.writeFileSync(smallPath, smallBuf);
    const smallBoot = store.readPdfBootstrap(smallPath);
    assert.equal(smallBoot.mode, 'full');
    assert.equal(smallBoot.totalSize, smallBuf.byteLength);
    assert.equal(smallBoot.headOffset, 0);
    assert.equal(smallBoot.tailBase64, undefined);
    assert.equal(Buffer.compare(Buffer.from(smallBoot.headBase64, 'base64'), smallBuf), 0);

    // 2. Large PDF (1.5 MiB > 640 KiB) -> mode: 'head_tail' with 256 KiB head + 128 KiB-aligned <= 384 KiB tail
    const largePath = path.join(tmpDir, 'large.pdf');
    const largeBuf = crypto.randomBytes(1_500_000);
    fs.writeFileSync(largePath, largeBuf);
    const largeBoot = store.readPdfBootstrap(largePath);
    assert.equal(largeBoot.mode, 'head_tail');
    assert.equal(largeBoot.totalSize, largeBuf.byteLength);
    assert.equal(largeBoot.headOffset, 0);
    const headBytes = Buffer.from(largeBoot.headBase64, 'base64');
    assert.equal(headBytes.byteLength, 256 * 1024);
    assert.equal(Buffer.compare(headBytes, largeBuf.subarray(0, 256 * 1024)), 0);

    const tailBytes = Buffer.from(largeBoot.tailBase64 || '', 'base64');
    assert.ok(tailBytes.byteLength > 0 && tailBytes.byteLength <= 384 * 1024);
    assert.equal((largeBoot.tailOffset ?? -1) % (128 * 1024), 0, 'tailOffset must align to 128 KiB chunk boundary');
    assert.equal(largeBoot.tailOffset, largeBuf.byteLength - tailBytes.byteLength);
    assert.equal(Buffer.compare(tailBytes, largeBuf.subarray(largeBoot.tailOffset)), 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('computeCappedCanvasMetrics and McpPdfRangeTransport enforce pixel & LRU memory bounds', async () => {
  const {
    computeCappedCanvasMetrics,
    McpPdfRangeTransport,
    MAX_RANGE_CACHE_BYTES,
    MAX_CANVAS_PIXELS,
  } = await loadTsModule('web/src/pdfEngine.ts');

  // Normal Retina page retains full dpr=2
  const normal = computeCappedCanvasMetrics(700, 900, 2);
  assert.equal(normal.dpr, 2);
  assert.equal(normal.width, 1400);
  assert.equal(normal.height, 1800);
  assert.ok(normal.width * normal.height <= MAX_CANVAS_PIXELS);

  // Extreme zoom clamps pixel backing store <= 4 Mi pixels
  const zoomed = computeCappedCanvasMetrics(2100, 2800, 2);
  assert.ok(zoomed.dpr < 2);
  assert.ok(zoomed.width * zoomed.height <= MAX_CANVAS_PIXELS);

  // Range transport pre-seeded head & tail serve 0-RPC cache hits + LRU caps memory + abort clears cache
  const totalSize = 30 * 1024 * 1024;
  const head = crypto.randomBytes(64 * 1024);
  const tail = crypto.randomBytes(256 * 1024);
  const tailOffset = totalSize - tail.byteLength;
  const rpcCalls = [];
  const received = [];

  const transport = new McpPdfRangeTransport(
    totalSize,
    new Uint8Array(head),
    tailOffset,
    new Uint8Array(tail),
    async (offset, length) => {
      rpcCalls.push([offset, length]);
      return new Uint8Array(length);
    },
  );
  transport.onDataRange = (begin, chunk) => {
    received.push({ begin, len: chunk.byteLength });
  };

  // Pre-seeded hits require ZERO RPC calls
  transport.requestDataRange(0, 16 * 1024);
  transport.requestDataRange(tailOffset + 1024, tailOffset + 65536);
  assert.equal(rpcCalls.length, 0);
  assert.equal(received.length, 2);
  assert.equal(Buffer.compare(Buffer.from(received[0].begin === 0 ? head.subarray(0, 16 * 1024) : []), head.subarray(0, 16 * 1024)), 0);

  // Evict LRU chunks when cumulative cached bytes exceed MAX_RANGE_CACHE_BYTES (24 MiB)
  const chunkLen = 4 * 1024 * 1024;
  for (let i = 0; i < 8; i++) {
    transport.requestDataRange(256 * 1024 + i * chunkLen, 256 * 1024 + (i + 1) * chunkLen);
  }
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(rpcCalls.length, 8);
  assert.ok(
    transport.getCachedByteSize() <= MAX_RANGE_CACHE_BYTES,
    `LRU cache ${transport.getCachedByteSize()} must stay <= ${MAX_RANGE_CACHE_BYTES}`,
  );

  // Abort clears all cached buffers immediately
  transport.abort();
  assert.equal(transport.getCachedByteSize(), 0);
});
