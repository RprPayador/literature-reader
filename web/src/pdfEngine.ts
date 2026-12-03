// Use the legacy build so PDF.js polyfills ES2026 APIs (Map.prototype.getOrInsertComputed,
// Uint8Array.fromBase64/toBase64/toHex) on Electron / Chromium < 145 hosts!
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import * as pdfjsWorker from 'pdfjs-dist/legacy/build/pdf.worker.mjs';
import type { PDFDocumentProxy, PageViewport } from 'pdfjs-dist';
import type { NormalizedRect } from '../../src/types.js';
import type { McpBridge } from './mcpBridge.js';

// Register main-thread fake worker handler BEFORE any PDF.js document load.
// This guarantees zero `new Worker(...)` calls and 100% compatibility under CSP `default-src 'none'`.
(globalThis as unknown as Record<string, unknown>).pdfjsWorker = pdfjsWorker;

export { pdfjsLib };
export type { PDFDocumentProxy, PageViewport };

const assetCache = new Map<string, Promise<Uint8Array>>();
const MAX_ASSET_CACHE_ENTRIES = 48;

export const RANGE_CHUNK_SIZE = 128 * 1024;
export const MAX_RANGE_CACHE_BYTES = 16 * 1024 * 1024;
export const MAX_CANVAS_PIXELS = 4_194_304; // 4 MP (~16 MiB RGBA backing store)

let sharedPdfWorker: InstanceType<typeof pdfjsLib.PDFWorker> | null = null;

function getSharedPdfWorker() {
  if (!sharedPdfWorker || (sharedPdfWorker as unknown as { destroyed?: boolean }).destroyed) {
    sharedPdfWorker = new pdfjsLib.PDFWorker();
  }
  return sharedPdfWorker;
}

export function prewarmPdfjsWorker(): void {
  try {
    void getSharedPdfWorker();
  } catch {
    // Non-fatal prewarm
  }
}

export interface CappedCanvasMetrics {
  dpr: number;
  width: number;
  height: number;
}

export function computeCappedCanvasMetrics(
  viewportWidth: number,
  viewportHeight: number,
  rawDpr: number,
  maxPixels = MAX_CANVAS_PIXELS,
): CappedCanvasMetrics {
  const safeW = Math.max(1, viewportWidth);
  const safeH = Math.max(1, viewportHeight);
  const baseDpr = Math.min(Math.max(1, rawDpr || 1), 2);
  const maxDprForBudget = Math.sqrt(Math.max(1, maxPixels) / (safeW * safeH));
  const dpr = Math.max(0.5, Math.min(baseDpr, maxDprForBudget));
  return {
    dpr,
    width: Math.max(1, Math.floor(safeW * dpr)),
    height: Math.max(1, Math.floor(safeH * dpr)),
  };
}

function createMcpBinaryDataFactory(bridge: McpBridge) {
  return class McpBinaryDataFactory {
    cMapUrl: string | null;
    standardFontDataUrl: string | null;
    wasmUrl: string | null;

    constructor({
      cMapUrl = null,
      standardFontDataUrl = null,
      wasmUrl = null,
    }: {
      cMapUrl?: string | null;
      standardFontDataUrl?: string | null;
      wasmUrl?: string | null;
    } = {}) {
      this.cMapUrl = cMapUrl;
      this.standardFontDataUrl = standardFontDataUrl;
      this.wasmUrl = wasmUrl;
    }

    async fetch({ kind, filename }: { kind: string; filename: string }): Promise<Uint8Array> {
      if (kind !== 'cMapUrl' && kind !== 'standardFontDataUrl') {
        throw new Error(`Unsupported binary asset kind in offline mode: ${kind}`);
      }
      const key = `${kind}:${filename}`;
      let pending = assetCache.get(key);
      if (!pending) {
        if (assetCache.size >= MAX_ASSET_CACHE_ENTRIES) {
          const oldest = assetCache.keys().next().value;
          if (oldest) assetCache.delete(oldest);
        }
        pending = bridge.getPdfjsAsset(kind, filename).catch((err) => {
          assetCache.delete(key);
          throw err;
        });
        assetCache.set(key, pending);
      }
      // Return a fresh copy in case PDF.js transfers the buffer internally
      const cached = await pending;
      return new Uint8Array(cached);
    }
  };
}

export class McpPdfRangeTransport extends pdfjsLib.PDFDataRangeTransport {
  private readonly cache = new Map<string, { offset: number; data: Uint8Array }>();
  private readonly inflight = new Map<string, Promise<Uint8Array>>();
  private cachedBytes = 0;
  private isAborted = false;

  constructor(
    private readonly totalSize: number,
    initialHead: Uint8Array,
    tailOffset: number | undefined,
    initialTail: Uint8Array | undefined,
    private readonly readRange: (offset: number, length: number) => Promise<Uint8Array>,
  ) {
    super(totalSize, new Uint8Array(initialHead));
    this.putCache(0, new Uint8Array(initialHead));
    if (tailOffset !== undefined && initialTail && initialTail.byteLength > 0) {
      this.putCache(tailOffset, new Uint8Array(initialTail));
    }
  }

  getCachedByteSize(): number {
    return this.cachedBytes;
  }

  private putCache(offset: number, data: Uint8Array): void {
    if (this.isAborted || data.byteLength === 0) return;
    const key = `${offset}:${data.byteLength}`;
    const prev = this.cache.get(key);
    if (prev) {
      this.cache.delete(key);
      this.cachedBytes -= prev.data.byteLength;
    }
    this.cache.set(key, { offset, data });
    this.cachedBytes += data.byteLength;
    while (this.cachedBytes > MAX_RANGE_CACHE_BYTES && this.cache.size > 1) {
      const oldestKey = this.cache.keys().next().value;
      if (!oldestKey) break;
      const entry = this.cache.get(oldestKey);
      this.cache.delete(oldestKey);
      if (entry) this.cachedBytes -= entry.data.byteLength;
    }
  }

  private tryReadFromCache(begin: number, end: number): Uint8Array | null {
    for (const [key, entry] of this.cache.entries()) {
      const entryEnd = entry.offset + entry.data.byteLength;
      if (entry.offset <= begin && entryEnd >= end) {
        this.cache.delete(key);
        this.cache.set(key, entry);
        return new Uint8Array(entry.data.subarray(begin - entry.offset, end - entry.offset));
      }
    }
    return null;
  }

  override requestDataRange(begin: number, end: number): void {
    if (this.isAborted) return;
    const safeBegin = Math.max(0, begin);
    const safeEnd = Math.min(this.totalSize, end);
    if (safeEnd <= safeBegin) {
      this.onDataRange(safeBegin, new Uint8Array(0));
      return;
    }

    const hit = this.tryReadFromCache(safeBegin, safeEnd);
    if (hit) {
      this.onDataRange(safeBegin, hit);
      return;
    }

    const len = safeEnd - safeBegin;
    const reqKey = `${safeBegin}:${len}`;
    let pending = this.inflight.get(reqKey);
    if (!pending) {
      pending = this.readRange(safeBegin, len)
        .then((data) => {
          this.putCache(safeBegin, data);
          return data;
        })
        .finally(() => {
          this.inflight.delete(reqKey);
        });
      this.inflight.set(reqKey, pending);
    }

    void pending
      .then((data) => {
        if (!this.isAborted) {
          this.onDataRange(safeBegin, new Uint8Array(data));
        }
      })
      .catch((err) => {
        console.warn(`[PDF Reader] Range fetch failed [${safeBegin}, ${safeEnd}):`, err);
        if (!this.isAborted) {
          this.onDataRange(safeBegin, new Uint8Array(0));
        }
      });
  }

  override abort(): void {
    this.isAborted = true;
    this.cache.clear();
    this.inflight.clear();
    this.cachedBytes = 0;
    try {
      super.abort();
    } catch {
      // Ignore parent abort errors
    }
  }
}

function buildCommonDocumentOptions(bridge: McpBridge) {
  const canFetchAssets = bridge.getCapabilities().canCallServerTools;
  const hasImageDecoder = typeof globalThis.ImageDecoder !== 'undefined';
  const hasOffscreenCanvas = typeof globalThis.OffscreenCanvas !== 'undefined';
  return {
    worker: getSharedPdfWorker(),
    useWorkerFetch: false,
    useWasm: false,
    isEvalSupported: false,
    maxImageSize: 16 * 1024 * 1024,
    // When canFetchAssets is true, set useSystemFonts: false so PDF.js loads standard fonts
    // as binary Uint8Array via BinaryDataFactory -> app_get_pdfjs_asset (new FontFace(name, bytes)),
    // avoiding `url(mcp://standard_fonts/...)` which violates strict `font-src data: blob:` CSP!
    useSystemFonts: !canFetchAssets,
    isOffscreenCanvasSupported: hasOffscreenCanvas,
    isImageDecoderSupported: hasImageDecoder,
    ...(canFetchAssets
      ? {
          cMapUrl: 'mcp://cmaps/',
          cMapPacked: true,
          standardFontDataUrl: 'mcp://standard_fonts/',
          BinaryDataFactory: createMcpBinaryDataFactory(bridge),
        }
      : {}),
  };
}

export async function loadPdfDocument(
  bytes: Uint8Array,
  bridge: McpBridge,
  options?: { keepBytesIntact?: boolean },
): Promise<PDFDocumentProxy> {
  if (!bytes || bytes.byteLength === 0) {
    throw new Error('PDF 文件内容为空');
  }
  const keepBytesIntact = options?.keepBytesIntact ?? true;
  const loadingTask = pdfjsLib.getDocument({
    // Avoid copying 5-10 MiB when caller will not touch `bytes` again (e.g. openLocalPath where docId is already known)
    data: keepBytesIntact ? new Uint8Array(bytes) : bytes,
    ...buildCommonDocumentOptions(bridge),
  });
  return loadingTask.promise;
}

export async function loadPdfDocumentFromRange(
  params: {
    path?: string;
    docId?: string;
    totalSize: number;
    initialHead: Uint8Array;
    tailOffset?: number;
    initialTail?: Uint8Array;
  },
  bridge: McpBridge,
): Promise<{ doc: PDFDocumentProxy; transport: McpPdfRangeTransport }> {
  const transport = new McpPdfRangeTransport(
    params.totalSize,
    params.initialHead,
    params.tailOffset,
    params.initialTail,
    (offset, length) =>
      bridge.readPdfRange({
        path: params.path,
        docId: params.docId,
        offset,
        length,
      }),
  );
  const loadingTask = pdfjsLib.getDocument({
    range: transport,
    rangeChunkSize: RANGE_CHUNK_SIZE,
    disableAutoFetch: true,
    disableStream: true,
    ...buildCommonDocumentOptions(bridge),
  });
  const doc = await loadingTask.promise;
  return { doc, transport };
}

/**
 * Fast page-number-only destination resolver for outline indexing.
 * Unlike `resolveDestination`, this NEVER calls `pdfDoc.getPage(n)` (avoiding a 40-100 page
 * main-thread decode storm right at document mount).
 */
export async function resolveOutlinePageNumberFast(
  pdfDoc: PDFDocumentProxy,
  dest: string | unknown[] | null | undefined,
): Promise<number | null> {
  if (!dest) return null;
  let explicit: unknown[] | null = null;
  if (typeof dest === 'string') {
    explicit = (await pdfDoc.getDestination(dest)) as unknown[] | null;
  } else if (Array.isArray(dest)) {
    explicit = dest;
  }
  if (!explicit || explicit.length === 0) return null;

  const ref = explicit[0];
  let pageIndex = -1;
  if (typeof ref === 'number') {
    pageIndex = ref;
  } else if (ref && typeof ref === 'object') {
    try {
      pageIndex = await pdfDoc.getPageIndex(ref as never);
    } catch {
      return null;
    }
  }
  if (pageIndex < 0 || pageIndex >= pdfDoc.numPages) return null;
  return pageIndex + 1;
}

export interface ResolvedDestination {
  pageNumber: number; // 1-based
  topFraction?: number; // 0..1 from top of page
}

export async function resolveDestination(
  pdfDoc: PDFDocumentProxy,
  dest: string | unknown[] | null | undefined,
): Promise<ResolvedDestination | null> {
  if (!dest) return null;
  let explicit: unknown[] | null = null;
  if (typeof dest === 'string') {
    explicit = (await pdfDoc.getDestination(dest)) as unknown[] | null;
  } else if (Array.isArray(dest)) {
    explicit = dest;
  }
  if (!explicit || explicit.length === 0) return null;

  const ref = explicit[0];
  let pageIndex = -1;
  if (typeof ref === 'number') {
    pageIndex = ref;
  } else if (ref && typeof ref === 'object') {
    try {
      pageIndex = await pdfDoc.getPageIndex(ref as never);
    } catch {
      return null;
    }
  }
  if (pageIndex < 0 || pageIndex >= pdfDoc.numPages) return null;

  const pageNumber = pageIndex + 1;
  let topFraction: number | undefined;

  const fitType = explicit[1] && typeof explicit[1] === 'object' ? (explicit[1] as { name?: string }).name : undefined;
  let pdfX: number | undefined;
  let pdfY: number | undefined;
  if (fitType === 'XYZ') {
    if (typeof explicit[2] === 'number') pdfX = explicit[2];
    if (typeof explicit[3] === 'number') pdfY = explicit[3];
  } else if (fitType === 'FitH' || fitType === 'FitBH') {
    if (typeof explicit[2] === 'number') pdfY = explicit[2];
  } else if (fitType === 'FitR') {
    // [page /FitR left bottom right top]
    if (typeof explicit[2] === 'number') pdfX = explicit[2];
    if (typeof explicit[5] === 'number') pdfY = explicit[5];
  } else if (fitType === 'Fit' || fitType === 'FitB' || fitType === 'FitV' || fitType === 'FitBV') {
    topFraction = 0;
  }

  if (pdfY !== undefined) {
    try {
      const page = await pdfDoc.getPage(pageNumber);
      const vp = page.getViewport({ scale: 1 });
      if (vp.height > 0) {
        const viewBox = Array.isArray(page.view) && page.view.length >= 4 ? page.view : [0, 0, vp.width, vp.height];
        const effectiveX = pdfX !== undefined ? pdfX : viewBox[0];
        const [, vy] = vp.convertToViewportPoint(effectiveX, pdfY);
        topFraction = Math.max(0, Math.min(1, vy / vp.height));
      }
    } catch {
      // Ignore viewport height lookup errors
    }
  }

  return { pageNumber, topFraction };
}

export interface PdfTextItemLike {
  str?: string;
  transform?: number[];
  width?: number;
  height?: number;
  hasEOL?: boolean;
}

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

/**
 * Rotation-safe & CropBox-safe bounding box for a PDF.js TextItem (or substring fraction [startFrac, endFrac])
 * normalized to [0..1] in viewport coordinates.
 */
export function getTextItemViewportRect(
  vp: PageViewport,
  item: PdfTextItemLike,
  startFrac = 0,
  endFrac = 1,
): NormalizedRect | null {
  if (!item.transform || item.transform.length < 6 || vp.width <= 0 || vp.height <= 0) {
    return null;
  }
  const tx = pdfjsLib.Util.transform(vp.transform, item.transform);
  const bx = tx[4];
  const by = tx[5];

  const baseLen = Math.hypot(tx[0], tx[1]);
  const ux = baseLen > 1e-6 ? tx[0] / baseLen : 1;
  const uy = baseLen > 1e-6 ? tx[1] / baseLen : 0;

  const advance = Math.max(2, (item.width ?? 0) * vp.scale);
  let ax = tx[2];
  let ay = tx[3];
  const ascLen = Math.hypot(ax, ay);
  if (ascLen < 1) {
    // Fallback perpendicular vector upward from baseline
    const fallbackH = Math.max(8, (item.height ?? 11) * vp.scale);
    ax = uy * fallbackH;
    ay = -ux * fallbackH;
  }

  const f0 = clamp01(startFrac);
  const f1 = Math.max(f0 + 0.001, clamp01(endFrac));

  const p0x = bx + ux * advance * f0;
  const p0y = by + uy * advance * f0;
  const p1x = bx + ux * advance * f1;
  const p1y = by + uy * advance * f1;
  const p2x = p0x + ax;
  const p2y = p0y + ay;
  const p3x = p1x + ax;
  const p3y = p1y + ay;

  const minX = Math.min(p0x, p1x, p2x, p3x) / vp.width;
  const maxX = Math.max(p0x, p1x, p2x, p3x) / vp.width;
  const minY = Math.min(p0y, p1y, p2y, p3y) / vp.height;
  const maxY = Math.max(p0y, p1y, p2y, p3y) / vp.height;

  const x = clamp01(minX);
  const y = clamp01(minY);
  const w = Math.max(0.01, Math.min(1 - x, maxX - minX));
  const h = Math.max(0.01, Math.min(1 - y, maxY - minY));
  return { x, y, w, h };
}

const CJK_CHAR_RE = /[\u3400-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]/;

/**
 * Normalize a string for full-text search so XeTeX/LaTeX inter-CJK spacing
 * (e.g. `"第" | " " | "1" | " " | "章"` or `"卡" | "尔" | "曼"`) matches seamlessly
 * while preserving spaces between Latin words.
 */
export function normalizeQueryForSearch(query: string): string {
  const collapsed = query.trim().toLowerCase().replace(/\s+/g, ' ');
  let out = '';
  for (let i = 0; i < collapsed.length; i++) {
    const ch = collapsed[i];
    if (ch === ' ') {
      const prev = i > 0 ? collapsed[i - 1] : '';
      const next = i + 1 < collapsed.length ? collapsed[i + 1] : '';
      if (CJK_CHAR_RE.test(prev) || CJK_CHAR_RE.test(next)) {
        continue;
      }
    }
    out += ch;
  }
  return out;
}

/**
 * Cross-span full-text search over a page's PDF.js text items, returning rotation-safe
 * highlight rectangles merged per visual match.
 */
export function searchPageTextItems(
  vp: PageViewport,
  items: PdfTextItemLike[],
  rawQuery: string,
): NormalizedRect[] {
  const normQuery = normalizeQueryForSearch(rawQuery);
  if (!normQuery) return [];

  // Build flat stream of raw characters mapped back to (itemIdx, charIdx)
  const rawStream: Array<{ ch: string; itemIdx: number; charIdx: number }> = [];
  for (let i = 0; i < items.length; i++) {
    const str = items[i].str ?? '';
    if (!str) {
      if (items[i].hasEOL && rawStream.length > 0 && rawStream[rawStream.length - 1].ch !== ' ') {
        rawStream.push({ ch: ' ', itemIdx: i, charIdx: -1 });
      }
      continue;
    }
    for (let c = 0; c < str.length; c++) {
      const rawCh = str[c];
      const ch = /\s/.test(rawCh) ? ' ' : rawCh.toLowerCase();
      if (ch === ' ' && rawStream.length > 0 && rawStream[rawStream.length - 1].ch === ' ') {
        continue;
      }
      rawStream.push({ ch, itemIdx: i, charIdx: c });
    }
    if (items[i].hasEOL && rawStream.length > 0 && rawStream[rawStream.length - 1].ch !== ' ') {
      rawStream.push({ ch: ' ', itemIdx: i, charIdx: -1 });
    }
  }

  // Drop spaces adjacent to CJK characters (matching normalizeQueryForSearch)
  const compactChars: string[] = [];
  const compactMeta: Array<{ itemIdx: number; charIdx: number }> = [];
  for (let i = 0; i < rawStream.length; i++) {
    const cur = rawStream[i];
    if (cur.ch === ' ') {
      const prevCh = compactChars.length > 0 ? compactChars[compactChars.length - 1] : '';
      const nextCh = i + 1 < rawStream.length ? rawStream[i + 1].ch : '';
      if (!prevCh || !nextCh || CJK_CHAR_RE.test(prevCh) || CJK_CHAR_RE.test(nextCh)) {
        continue;
      }
    }
    compactChars.push(cur.ch);
    compactMeta.push({ itemIdx: cur.itemIdx, charIdx: cur.charIdx });
  }

  const fullText = compactChars.join('');
  const rects: NormalizedRect[] = [];
  let pos = fullText.indexOf(normQuery);
  while (pos !== -1) {
    const end = pos + normQuery.length;
    // Group matched character indices by itemIdx
    const perItem = new Map<number, { minChar: number; maxChar: number }>();
    for (let k = pos; k < end; k++) {
      const meta = compactMeta[k];
      if (!meta || meta.charIdx < 0) continue;
      const prev = perItem.get(meta.itemIdx);
      if (!prev) {
        perItem.set(meta.itemIdx, { minChar: meta.charIdx, maxChar: meta.charIdx + 1 });
      } else {
        prev.minChar = Math.min(prev.minChar, meta.charIdx);
        prev.maxChar = Math.max(prev.maxChar, meta.charIdx + 1);
      }
    }

    const matchRects: NormalizedRect[] = [];
    for (const [itemIdx, span] of perItem.entries()) {
      const item = items[itemIdx];
      const len = Math.max(1, (item.str ?? '').length);
      const r = getTextItemViewportRect(vp, item, span.minChar / len, span.maxChar / len);
      if (r) matchRects.push(r);
    }

    if (matchRects.length > 0) {
      // Merge same-line rects into one bounding box; emit first line or merged union if single-line
      let minX = matchRects[0].x;
      let minY = matchRects[0].y;
      let maxX = matchRects[0].x + matchRects[0].w;
      let maxY = matchRects[0].y + matchRects[0].h;
      const lineRefY = matchRects[0].y + matchRects[0].h / 2;
      const lineRefH = matchRects[0].h;
      for (let m = 1; m < matchRects.length; m++) {
        const cur = matchRects[m];
        if (Math.abs(cur.y + cur.h / 2 - lineRefY) <= Math.max(lineRefH, cur.h) * 0.9) {
          minX = Math.min(minX, cur.x);
          minY = Math.min(minY, cur.y);
          maxX = Math.max(maxX, cur.x + cur.w);
          maxY = Math.max(maxY, cur.y + cur.h);
        }
      }
      rects.push({
        x: minX,
        y: minY,
        w: Math.max(0.012, maxX - minX),
        h: Math.max(0.012, maxY - minY),
      });
    }

    pos = fullText.indexOf(normQuery, pos + normQuery.length);
  }

  return rects;
}

/**
 * Pure-JS SHA-256 returning the first 24 hex characters.
 * Works identically to Node's crypto.createHash('sha256') even inside opaque-origin
 * sandboxed iframes where `window.crypto.subtle` may be unavailable.
 */
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256SyncHex24(data: Uint8Array): string {
  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const bitLen = data.length * 8;
  const padLen = ((56 - ((data.length + 1) % 64)) + 64) % 64;
  const totalLen = data.length + 1 + padLen + 8;
  const padded = new Uint8Array(totalLen);
  padded.set(data);
  padded[data.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(totalLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(totalLen - 4, bitLen >>> 0, false);

  const w = new Uint32Array(64);
  for (let offset = 0; offset < totalLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (hh + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h[0] = (h[0] + a) >>> 0;
    h[1] = (h[1] + b) >>> 0;
    h[2] = (h[2] + c) >>> 0;
    h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0;
    h[5] = (h[5] + f) >>> 0;
    h[6] = (h[6] + g) >>> 0;
    h[7] = (h[7] + hh) >>> 0;
  }

  let hex = '';
  for (let i = 0; i < 3; i++) {
    hex += h[i].toString(16).padStart(8, '0');
  }
  return hex;
}

export async function computeDocId(bytes: Uint8Array): Promise<string> {
  if (typeof globalThis.crypto?.subtle?.digest === 'function') {
    try {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const digest = await globalThis.crypto.subtle.digest('SHA-256', copy.buffer);
      const arr = new Uint8Array(digest);
      let hex = '';
      for (let i = 0; i < 12; i++) {
        hex += arr[i].toString(16).padStart(2, '0');
      }
      return hex;
    } catch {
      // Fallback to pure JS implementation
    }
  }
  return sha256YieldingHex24(bytes);
}

/**
 * Zero-copy, event-loop-yielding pure-JS SHA-256 (first 24 hex chars).
 * Processes 512 KiB slices per macrotask so large 5-10 MiB PDFs inside opaque-origin
 * iframes (where crypto.subtle is unavailable) never freeze first-page rendering or scrolling.
 */
export async function sha256YieldingHex24(data: Uint8Array): Promise<string> {
  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);
  const compressBlock = (view: DataView, offset: number) => {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 =
        ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 =
        ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h[0];
    let b = h[1];
    let c = h[2];
    let d = h[3];
    let e = h[4];
    let f = h[5];
    let g = h[6];
    let hh = h[7];
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (hh + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h[0] = (h[0] + a) >>> 0;
    h[1] = (h[1] + b) >>> 0;
    h[2] = (h[2] + c) >>> 0;
    h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0;
    h[5] = (h[5] + f) >>> 0;
    h[6] = (h[6] + g) >>> 0;
    h[7] = (h[7] + hh) >>> 0;
  };

  const fullBlocksLen = data.byteLength & ~63;
  if (fullBlocksLen > 0) {
    const srcView = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const yieldEveryBytes = 512 * 1024; // 512 KiB per slice (~5-8ms)
    for (let offset = 0; offset < fullBlocksLen; offset += 64) {
      compressBlock(srcView, offset);
      if (offset > 0 && offset % yieldEveryBytes === 0) {
        await new Promise<void>((r) => setTimeout(r, 0));
      }
    }
  }

  // Build only a tiny 64- or 128-byte tail buffer for the remaining 0..63 bytes + padding + bit length
  const rem = data.byteLength - fullBlocksLen;
  const tailLen = rem + 1 + 8 <= 64 ? 64 : 128;
  const tail = new Uint8Array(tailLen);
  if (rem > 0) {
    tail.set(data.subarray(fullBlocksLen), 0);
  }
  tail[rem] = 0x80;
  const bitLen = data.byteLength * 8;
  const tailView = new DataView(tail.buffer);
  tailView.setUint32(tailLen - 8, Math.floor(bitLen / 0x100000000), false);
  tailView.setUint32(tailLen - 4, bitLen >>> 0, false);
  for (let offset = 0; offset < tailLen; offset += 64) {
    compressBlock(tailView, offset);
  }

  let hex = '';
  for (let i = 0; i < 3; i++) {
    hex += h[i].toString(16).padStart(8, '0');
  }
  return hex;
}

export function isSafeExternalUrl(url: string | undefined): url is string {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}
