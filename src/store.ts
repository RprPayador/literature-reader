import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  AnnotationColor,
  AnnotationStatus,
  AnnotationStyle,
  CommentReply,
  NormalizedRect,
  OpenPdfTab,
  PdfAnnotation,
  PdfBootstrapPayload,
  PdfDocumentRecord,
  ReaderPreferences,
  WorkspacePdfEntry,
} from './types.js';

export const DEFAULT_READER_PREFERENCES: ReaderPreferences = {
  pageLayout: 'single',
  fitMode: 'width',
  defaultScale: 1.0,
  darkPaper: false,
  autoReload: true,
  canvasQuality: 'standard',
  maxActivePages: 4,
  openPdfTarget: 'inner-tab',
  defaultTranslateMode: 'bilingual',
  defaultTranslateEngine: 'auto',
  figureTextMode: 'keep',
  defaultSaveAlongside: false,
  autoLinkTranslatedPdf: true,
};

interface IndexData {
  docs: Record<string, PdfDocumentRecord>;
  pathToDocId: Record<string, string>;
  /** Maps old recompiled docIds -> latest active docId so agent calls with stale docIds still land on live PDF */
  docIdRedirects?: Record<string, string>;
}

const SKIP_DIRS_LOWER = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  'dist',
  'dist-ui',
  'dist-server',
  'plugin-dist',
  'build',
  'out',
  '.next',
  '.nuxt',
  '.venv',
  'venv',
  '__pycache__',
  '$recycle.bin',
  'system volume information',
  'appdata',
  'windows',
  'program files',
  'program files (x86)',
  'programdata',
  'recovery',
  'perflogs',
  'msocache',
  'config.msi',
  '.gemini',
  '.vscode',
  '.cursor',
  '.cache',
  '.npm',
  '.pnpm-store',
  '.cargo',
  '.rustup',
  '.gradle',
  '.m2',
  'target',
  'obj',
  'intel',
  'amd',
  'nvidia',
  'anaconda3',
  'miniconda3',
  'scoop',
  'chocolatey',
]);

export function normalizeInputPath(raw: string): string {
  let cleaned = raw.trim();
  if (
    (cleaned.startsWith('"') && cleaned.endsWith('"')) ||
    (cleaned.startsWith("'") && cleaned.endsWith("'"))
  ) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  if (/^file:\/\//i.test(cleaned)) {
    try {
      cleaned = fileURLToPath(cleaned);
    } catch {
      // Fallback: strip file:/// prefix and decode URI components
      cleaned = decodeURIComponent(cleaned.replace(/^file:\/\/\//i, ''));
    }
  }
  return path.resolve(cleaned);
}

function normalizeFsPath(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isPluginInstallDir(dirPath: string): boolean {
  const normalized = normalizeFsPath(dirPath);
  return normalized.includes(`${path.sep}plugins${path.sep}pdf-reader`);
}

function isBroadRootDir(dirPath: string): boolean {
  const abs = path.resolve(dirPath);
  const home = path.resolve(os.homedir());
  if (normalizeFsPath(abs) === normalizeFsPath(home)) return true;
  if (process.platform === 'win32' && /^[A-Za-z]:\\?$/.test(abs)) return true;
  if (abs === path.sep) return true;
  return false;
}

function isSystemOrAppDir(dirPath: string): boolean {
  const normalized = normalizeFsPath(dirPath);
  if (isPluginInstallDir(dirPath)) return true;
  if (normalized.includes(`${path.sep}appdata${path.sep}local${path.sep}programs`)) return true;
  if (normalized.includes(`${path.sep}appdata${path.sep}roaming`)) return true;
  if (normalized.endsWith(`${path.sep}.gemini`) || normalized.includes(`${path.sep}.gemini${path.sep}`)) return true;
  if (normalized.includes(`${path.sep}program files`)) return true;
  if (normalized.endsWith(`${path.sep}windows`) || normalized.includes(`${path.sep}windows${path.sep}`)) return true;
  return false;
}

function sanitizeId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '');
}

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));
function sleepSyncMs(ms: number): void {
  try {
    Atomics.wait(SLEEP_ARRAY, 0, 0, ms);
  } catch {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      // Fallback brief wait
    }
  }
}

export function atomicWriteJson(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const suffix = `${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`;
  const tmpPath = `${filePath}.${suffix}.tmp`;
  const payload = JSON.stringify(data, null, 2);
  fs.writeFileSync(tmpPath, payload, 'utf-8');

  const maxAttempts = 5;
  try {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        fs.renameSync(tmpPath, filePath);
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        const retryable = code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
        if (!retryable || attempt === maxAttempts) {
          throw err;
        }
        sleepSyncMs(15 * attempt);
      }
    }
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup error
    }
    throw err;
  }
}

export class PdfStore {
  readonly dataDir: string;
  readonly annotationsDir: string;
  readonly snipsDir: string;
  readonly previewsDir: string;
  readonly indexPath: string;
  readonly tabsPath: string;
  readonly settingsPath: string;
  private index: IndexData;
  private onDocMigratedHook?: (oldDocId: string, newDocId: string) => void;
  private annotationsCache = new Map<string, { mtimeMs: number; annotations: PdfAnnotation[] }>();
  private static readonly MAX_ANNOTATION_CACHE_DOCS = 64;
  private static readonly MAX_OPEN_TABS = 12;

  constructor(dataDir: string) {
    this.dataDir = path.resolve(dataDir);
    this.annotationsDir = path.join(this.dataDir, 'annotations');
    this.snipsDir = path.join(this.dataDir, 'snips');
    this.previewsDir = path.join(this.dataDir, 'previews');
    this.indexPath = path.join(this.dataDir, 'index.json');
    this.tabsPath = path.join(this.dataDir, 'session-tabs.json');
    this.settingsPath = path.join(this.dataDir, 'reader-settings.json');
    fs.mkdirSync(this.annotationsDir, { recursive: true });
    fs.mkdirSync(this.snipsDir, { recursive: true });
    fs.mkdirSync(this.previewsDir, { recursive: true });
    this.index = this.loadIndex();
  }

  setOnDocMigratedHook(fn: (oldDocId: string, newDocId: string) => void): void {
    this.onDocMigratedHook = fn;
  }

  private loadIndex(): IndexData {
    try {
      if (fs.existsSync(this.indexPath)) {
        const parsed = JSON.parse(fs.readFileSync(this.indexPath, 'utf-8')) as Partial<IndexData>;
        const docs = parsed.docs ?? {};
        const pathToDocId = parsed.pathToDocId ?? {};
        const docIdRedirects = parsed.docIdRedirects ?? {};
        // Clean up legacy duplicate entries pointing to the same normalized path (keep latest docId per path)
        let deduped = false;
        for (const [docId, rec] of Object.entries(docs)) {
          if (!rec?.path) continue;
          const norm = normalizeFsPath(rec.path);
          const currentLatestId = pathToDocId[norm];
          if (currentLatestId && currentLatestId !== docId && docs[currentLatestId]) {
            delete docs[docId];
            docIdRedirects[docId] = currentLatestId;
            deduped = true;
          }
        }
        const data: IndexData = { docs, pathToDocId, docIdRedirects };
        if (deduped) {
          try {
            atomicWriteJson(this.indexPath, data);
          } catch {
            // Non-fatal
          }
        }
        // Prune orphaned preview thumbnails whose docId is no longer in index.docs
        this.pruneOrphanedPreviews(docs);
        return data;
      }
    } catch {
      // Corrupt index — reset gracefully
    }
    return { docs: {}, pathToDocId: {}, docIdRedirects: {} };
  }

  private pruneOrphanedPreviews(docs: Record<string, PdfDocumentRecord>): void {
    try {
      if (!fs.existsSync(this.previewsDir)) return;
      for (const entry of fs.readdirSync(this.previewsDir)) {
        if (!entry.endsWith('.jpg')) continue;
        const id = entry.slice(0, -4);
        if (!docs[id]) {
          try {
            fs.rmSync(path.join(this.previewsDir, entry), { force: true });
          } catch {
            // Ignore locked file
          }
        }
      }
    } catch {
      // Non-fatal cleanup
    }
  }

  resolveLatestDocId(docId: string): string {
    let cur = sanitizeId(docId);
    if (!cur) return '';
    const redirects = this.index.docIdRedirects;
    if (!redirects) return cur;
    const seen = new Set<string>([cur]);
    for (let hops = 0; hops < 16; hops++) {
      const next = redirects[cur];
      if (!next || seen.has(next)) break;
      seen.add(next);
      cur = next;
    }
    return cur;
  }

  private saveIndex(): void {
    atomicWriteJson(this.indexPath, this.index);
  }

  async computeFileDocId(filePath: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const hash = crypto.createHash('sha256');
      const stream = fs.createReadStream(filePath, { highWaterMark: 1024 * 1024 });
      stream.on('data', (chunk) => hash.update(chunk));
      stream.on('end', () => resolve(hash.digest('hex').slice(0, 24)));
      stream.on('error', reject);
    });
  }

  private migrateAnnotationsAndSnips(oldDocId: string, newDocId: string): number {
    const cleanOld = sanitizeId(oldDocId);
    const cleanNew = sanitizeId(newDocId);
    if (!cleanOld || !cleanNew || cleanOld === cleanNew) {
      return this.getAnnotations(cleanNew).length;
    }

    // Record redirect chain (old -> new) and remove any reverse loop (e.g. if user reverted v2 -> v1!)
    if (!this.index.docIdRedirects) this.index.docIdRedirects = {};
    delete this.index.docIdRedirects[cleanNew];
    this.index.docIdRedirects[cleanOld] = cleanNew;
    for (const [k, v] of Object.entries(this.index.docIdRedirects)) {
      if (v === cleanOld && k !== cleanNew) {
        this.index.docIdRedirects[k] = cleanNew;
      }
    }

    const oldAnns = this.getAnnotations(cleanOld);
    const migrated = oldAnns.map((ann) => ({
      ...ann,
      docId: cleanNew,
      // Preserve the original anchoredDocId so the viewer automatically re-anchors
      // text/positions against the newly recompiled PDF (and archives deleted text as 'outdated')!
      anchoredDocId: ann.anchoredDocId ?? cleanOld,
    }));
    // Always carry forward latest state from oldDocId (including empty list if user cleared oldDocId,
    // so reverting a PDF to an earlier hash never resurrects stale/deleted annotations!)
    atomicWriteJson(this.getAnnotationFilePath(cleanNew), migrated);
    this.annotationsCache.delete(cleanOld);
    this.setAnnotationCacheEntry(cleanNew, migrated);

    // Copy any area-crop PNG snapshots to the new docId directory
    const oldSnipDir = path.join(this.snipsDir, cleanOld);
    const newSnipDir = path.join(this.snipsDir, cleanNew);
    if (fs.existsSync(oldSnipDir)) {
      try {
        fs.mkdirSync(newSnipDir, { recursive: true });
        for (const entry of fs.readdirSync(oldSnipDir)) {
          const src = path.join(oldSnipDir, entry);
          const dst = path.join(newSnipDir, entry);
          if (fs.statSync(src).isFile() && !fs.existsSync(dst)) {
            fs.copyFileSync(src, dst);
          }
        }
      } catch {
        // Non-fatal snapshot copy issue
      }
    }

    // Remove obsolete preview JPEG for the superseded docId so previews/ stays lean
    try {
      const oldPreview = this.getPreviewFilePath(cleanOld);
      if (fs.existsSync(oldPreview)) {
        fs.rmSync(oldPreview, { force: true });
      }
    } catch {
      // Non-fatal preview cleanup
    }

    try {
      this.onDocMigratedHook?.(cleanOld, cleanNew);
    } catch {
      // Non-fatal translation cache migration issue
    }

    return migrated.length;
  }

  private findKnownPathByBasename(name: string, expectedSize?: number): { path: string; oldDocId: string; stat: fs.Stats } | null {
    const targetLower = path.basename(name || '').toLowerCase();
    if (!targetLower) return null;

    const candidates: Array<{ path: string; oldDocId: string; stat: fs.Stats; sizeMatch: boolean }> = [];
    for (const [normPath, oldDocId] of Object.entries(this.index.pathToDocId)) {
      const rec = this.index.docs[oldDocId];
      const realPath = rec?.path || normPath;
      if (path.basename(realPath).toLowerCase() !== targetLower) continue;
      try {
        if (fs.existsSync(realPath)) {
          const st = fs.statSync(realPath);
          if (st.isFile()) {
            candidates.push({
              path: realPath,
              oldDocId,
              stat: st,
              sizeMatch: expectedSize !== undefined && expectedSize > 0 && st.size === expectedSize,
            });
          }
        }
      } catch {
        // Skip inaccessible path
      }
    }

    if (candidates.length === 0) return null;
    candidates.sort((a, b) => Number(b.sizeMatch) - Number(a.sizeMatch) || b.stat.mtimeMs - a.stat.mtimeMs);
    if (candidates[0].sizeMatch || candidates.length === 1) {
      return { path: candidates[0].path, oldDocId: candidates[0].oldDocId, stat: candidates[0].stat };
    }
    return null;
  }

  private hasPdfEof(filePath: string, fileSize: number): boolean {
    if (fileSize < 32) return false;
    const tailLen = Math.min(fileSize, 2048);
    const buf = Buffer.allocUnsafe(tailLen);
    let fd: number | null = null;
    try {
      fd = fs.openSync(filePath, 'r');
      const bytesRead = fs.readSync(fd, buf, 0, tailLen, fileSize - tailLen);
      const tailStr = buf.subarray(0, bytesRead).toString('latin1');
      return tailStr.includes('%%EOF');
    } catch {
      return false;
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // Ignore close error
        }
      }
    }
  }

  async registerLocalFile(filePath: string): Promise<PdfDocumentRecord> {
    const absPath = normalizeInputPath(filePath);
    if (!fs.existsSync(absPath)) {
      throw new Error(`PDF file not found: ${absPath}`);
    }
    const stat = fs.statSync(absPath);
    if (!stat.isFile()) {
      throw new Error(`Not a file: ${absPath}`);
    }
    const normPath = normalizeFsPath(absPath);
    const cachedId = this.index.pathToDocId[normPath];
    const cachedRecord = cachedId ? this.index.docs[cachedId] : undefined;

    // Fast path: reuse SHA-256 docId when exact path + size + mtimeMs are unchanged
    let docId: string;
    let unchangedCacheHit = false;
    if (
      cachedRecord &&
      cachedRecord.size === stat.size &&
      cachedRecord.mtimeMs !== undefined &&
      Math.abs(cachedRecord.mtimeMs - stat.mtimeMs) < 1
    ) {
      docId = cachedRecord.docId;
      unchangedCacheHit = true;
    } else {
      docId = await this.computeFileDocId(absPath);
    }

    // If this exact file path was recompiled into a new docId, preserve view state & annotations
    // and deduplicate the stale entry in Recent list!
    let inheritedFrom: PdfDocumentRecord | undefined;
    if (cachedRecord && cachedRecord.docId !== docId) {
      inheritedFrom = cachedRecord;
      this.migrateAnnotationsAndSnips(cachedRecord.docId, docId);
      delete this.index.docs[cachedRecord.docId];
    }

    const existing = this.index.docs[docId] ?? inheritedFrom;
    const annotations = this.getAnnotations(docId);
    const prevOpenedMs = existing?.lastOpenedAt ? Date.parse(existing.lastOpenedAt) : NaN;
    const withinCoalesceWindow =
      unchangedCacheHit &&
      existing === cachedRecord &&
      existing?.annotationCount === annotations.length &&
      Number.isFinite(prevOpenedMs) &&
      Date.now() - prevOpenedMs < 1500;

    const record: PdfDocumentRecord = {
      docId,
      name: path.basename(absPath),
      path: absPath,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      lastOpenedAt: withinCoalesceWindow ? existing!.lastOpenedAt : new Date().toISOString(),
      lastPage: existing?.lastPage ?? 1,
      lastScrollRatio: existing?.lastScrollRatio,
      lastScale: existing?.lastScale,
      fitWidth: existing?.fitWidth,
      darkPaper: existing?.darkPaper,
      annotationCount: annotations.length,
    };
    this.index.docs[docId] = record;
    this.index.pathToDocId[normPath] = docId;
    if (!withinCoalesceWindow) {
      this.saveIndex();
    }
    return record;
  }

  registerOpaqueDoc(params: { docId: string; name: string; size: number; path?: string }): PdfDocumentRecord {
    const cleanId = sanitizeId(params.docId);
    if (!cleanId) {
      throw new Error('Invalid docId');
    }
    let existing = this.index.docs[cleanId];
    let resolvedPath = params.path ? normalizeInputPath(params.path) : existing?.path;
    let resolvedMtime = existing?.mtimeMs;

    // Ultra-fast (<1ms) match against already-known paths in index.json:
    // if this PDF was recompiled at a known disk path, immediately inherit path, scroll position & annotations!
    if (!resolvedPath && params.name) {
      const known = this.findKnownPathByBasename(params.name, params.size);
      if (known) {
        resolvedPath = known.path;
        resolvedMtime = known.stat.mtimeMs;
        const prevRec = this.index.docs[known.oldDocId];
        if (prevRec && prevRec.docId !== cleanId) {
          this.migrateAnnotationsAndSnips(prevRec.docId, cleanId);
          if (!existing) existing = prevRec;
          delete this.index.docs[prevRec.docId];
        }
      }
    } else if (resolvedPath) {
      const normPath = normalizeFsPath(resolvedPath);
      const prevId = this.index.pathToDocId[normPath];
      if (prevId && prevId !== cleanId) {
        const prevRec = this.index.docs[prevId];
        if (prevRec) {
          this.migrateAnnotationsAndSnips(prevRec.docId, cleanId);
          if (!existing) existing = prevRec;
          delete this.index.docs[prevRec.docId];
        }
      }
      try {
        if (fs.existsSync(resolvedPath)) {
          resolvedMtime = fs.statSync(resolvedPath).mtimeMs;
        }
      } catch {
        // Ignore stat error
      }
    }

    const annotations = this.getAnnotations(cleanId);
    const record: PdfDocumentRecord = {
      docId: cleanId,
      name: (params.name === `PDF-${cleanId}.pdf` ? existing?.name : undefined) || params.name || existing?.name || 'document.pdf',
      path: resolvedPath,
      size: params.size || existing?.size || 0,
      mtimeMs: resolvedMtime,
      lastOpenedAt: new Date().toISOString(),
      lastPage: existing?.lastPage ?? 1,
      lastScrollRatio: existing?.lastScrollRatio,
      lastScale: existing?.lastScale,
      fitWidth: existing?.fitWidth,
      darkPaper: existing?.darkPaper,
      annotationCount: annotations.length,
    };
    this.index.docs[cleanId] = record;
    if (record.path) {
      this.index.pathToDocId[normalizeFsPath(record.path)] = cleanId;
    }
    this.saveIndex();
    return record;
  }

  private getPreviewFilePath(docId: string): string {
    return path.join(this.previewsDir, `${sanitizeId(docId)}.jpg`);
  }

  savePreviewDataUrl(docId: string, dataUrl: string): void {
    const cleanId = sanitizeId(docId);
    if (!cleanId || !dataUrl) return;
    const match = dataUrl.match(/^data:image\/(jpeg|jpg|webp|png);base64,(.+)$/i);
    if (!match) return;
    const buf = Buffer.from(match[2], 'base64');
    if (buf.length === 0 || buf.length > 350 * 1024) return;
    try {
      fs.mkdirSync(this.previewsDir, { recursive: true });
      fs.writeFileSync(this.getPreviewFilePath(cleanId), buf);
    } catch {
      // Non-fatal preview cache write
    }
  }

  readPreviewDataUrl(docId: string): string | undefined {
    const cleanId = sanitizeId(docId);
    if (!cleanId) return undefined;
    const p = this.getPreviewFilePath(cleanId);
    try {
      if (fs.existsSync(p)) {
        const buf = fs.readFileSync(p);
        if (buf.length > 0 && buf.length <= 350 * 1024) {
          return `data:image/jpeg;base64,${buf.toString('base64')}`;
        }
      }
    } catch {
      // Ignore corrupt preview
    }
    return undefined;
  }

  getDocHintByName(name: string): {
    doc?: PdfDocumentRecord;
    previewDataUrl?: string;
    annotations: PdfAnnotation[];
  } {
    const targetLower = path.basename(name || '').toLowerCase();
    if (!targetLower) return { annotations: [] };
    const matches = Object.values(this.index.docs)
      .filter((d) => (d.name || '').toLowerCase() === targetLower)
      .sort((a, b) => (b.lastOpenedAt || '').localeCompare(a.lastOpenedAt || ''));
    const doc = matches[0];
    if (!doc) return { annotations: [] };
    return {
      doc,
      previewDataUrl: this.readPreviewDataUrl(doc.docId),
      annotations: this.getAnnotations(doc.docId),
    };
  }

  updateViewState(
    docId: string,
    patch: {
      page?: number;
      scrollRatio?: number;
      scale?: number;
      fitWidth?: boolean;
      darkPaper?: boolean;
      previewDataUrl?: string;
    },
  ): void {
    const cleanId = sanitizeId(docId);
    const record = this.index.docs[cleanId];
    if (!record) return;
    if (patch.page !== undefined && Number.isFinite(patch.page) && patch.page >= 1) {
      record.lastPage = Math.floor(patch.page);
    }
    if (patch.scrollRatio !== undefined && Number.isFinite(patch.scrollRatio)) {
      record.lastScrollRatio = Math.max(0, Math.min(1, patch.scrollRatio));
    }
    if (patch.scale !== undefined && Number.isFinite(patch.scale) && patch.scale > 0.2 && patch.scale <= 5) {
      record.lastScale = Number(patch.scale.toFixed(3));
    }
    if (patch.fitWidth !== undefined) {
      record.fitWidth = Boolean(patch.fitWidth);
    }
    if (patch.darkPaper !== undefined) {
      record.darkPaper = Boolean(patch.darkPaper);
    }
    if (patch.previewDataUrl) {
      this.savePreviewDataUrl(cleanId, patch.previewDataUrl);
    }
    record.lastOpenedAt = new Date().toISOString();
    this.saveIndex();
  }

  checkFileStatus(params: {
    docId: string;
    path?: string;
    name?: string;
    size?: number;
    lastMtimeMs?: number;
  }): {
    exists: boolean;
    path?: string;
    size?: number;
    mtimeMs?: number;
    docId?: string;
    changed: boolean;
    ready: boolean;
    annotationCount: number;
    annotationsRevision?: string;
  } {
    const cleanId = sanitizeId(params.docId);
    const record = this.index.docs[cleanId];
    let targetPath = params.path ? normalizeInputPath(params.path) : record?.path;
    if (!targetPath && (params.name || record?.name)) {
      const known = this.findKnownPathByBasename(params.name || record?.name || '', params.size);
      if (known) targetPath = known.path;
    }

    const annList = this.getAnnotations(cleanId);
    const annotationCount = annList.length;
    let latestUpdated = '';
    for (const a of annList) {
      if (a.updatedAt && a.updatedAt > latestUpdated) latestUpdated = a.updatedAt;
    }
    const annotationsRevision = `${annotationCount}:${latestUpdated}`;
    if (!targetPath || !fs.existsSync(targetPath)) {
      return {
        exists: false,
        path: targetPath,
        docId: cleanId,
        changed: false,
        ready: false,
        annotationCount,
        annotationsRevision,
      };
    }

    let stat: fs.Stats;
    try {
      stat = fs.statSync(targetPath);
      if (!stat.isFile()) {
        return {
          exists: false,
          path: targetPath,
          docId: cleanId,
          changed: false,
          ready: false,
          annotationCount,
          annotationsRevision,
        };
      }
    } catch {
      return {
        exists: false,
        path: targetPath,
        docId: cleanId,
        changed: false,
        ready: false,
        annotationCount,
        annotationsRevision,
      };
    }

    const sizeDiff = params.size !== undefined && params.size > 0 && stat.size !== params.size;
    const mtimeDiff =
      params.lastMtimeMs !== undefined &&
      params.lastMtimeMs > 0 &&
      Math.abs(stat.mtimeMs - params.lastMtimeMs) >= 1;
    const changed = sizeDiff || mtimeDiff;

    let ready = false;
    if (changed) {
      const settled = Date.now() - stat.mtimeMs >= 180;
      const ext = path.extname(targetPath).toLowerCase();
      // Guard against mid-write XeLaTeX/pdflatex output for PDFs; text/Markdown files need no %%EOF marker
      ready = ext === '.pdf' ? settled && this.hasPdfEof(targetPath, stat.size) : settled;
    }

    return {
      exists: true,
      path: targetPath,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      docId: this.index.pathToDocId[normalizeFsPath(targetPath)] ?? cleanId,
      changed,
      ready,
      annotationCount,
      annotationsRevision,
    };
  }

  getDocById(docId: string): PdfDocumentRecord | undefined {
    return this.index.docs[sanitizeId(docId)];
  }

  async resolveDocId(params: { docId?: string; path?: string }): Promise<{ docId: string; record?: PdfDocumentRecord }> {
    if (params.docId) {
      const cleanId = this.resolveLatestDocId(params.docId);
      return { docId: cleanId, record: this.index.docs[cleanId] };
    }
    if (params.path) {
      const absPath = normalizeInputPath(params.path);
      const cached = this.index.pathToDocId[normalizeFsPath(absPath)];
      if (cached && this.index.docs[cached]) {
        return { docId: cached, record: this.index.docs[cached] };
      }
      if (fs.existsSync(absPath)) {
        const record = await this.registerLocalFile(absPath);
        return { docId: record.docId, record };
      }
      throw new Error(`PDF file not found: ${absPath}`);
    }
    // Fallback to most recently opened document
    const recent = this.getRecentDocs(1);
    if (recent.length > 0) {
      return { docId: recent[0].docId, record: recent[0] };
    }
    throw new Error('No PDF specified and no recently opened PDF found.');
  }

  getRecentDocs(limit = 30): PdfDocumentRecord[] {
    return Object.values(this.index.docs)
      .filter((d) => !d.docId.startsWith('md_'))
      .sort((a, b) => (b.lastOpenedAt || '').localeCompare(a.lastOpenedAt || ''))
      .slice(0, limit);
  }

  updateLastPage(docId: string, page: number): void {
    const cleanId = sanitizeId(docId);
    const record = this.index.docs[cleanId];
    if (record && Number.isFinite(page) && page >= 1) {
      record.lastPage = Math.floor(page);
      record.lastOpenedAt = new Date().toISOString();
      this.saveIndex();
    }
  }

  private getAnnotationFilePath(docId: string): string {
    return path.join(this.annotationsDir, `${sanitizeId(docId)}.json`);
  }

  getSnapshotFilePath(docId: string, annotationId: string): string {
    return path.join(this.snipsDir, sanitizeId(docId), `${sanitizeId(annotationId)}.png`);
  }

  private setAnnotationCacheEntry(cleanId: string, annotations: PdfAnnotation[], explicitMtimeMs?: number): void {
    let mtimeMs = explicitMtimeMs ?? 0;
    if (!mtimeMs) {
      try {
        mtimeMs = fs.statSync(this.getAnnotationFilePath(cleanId)).mtimeMs;
      } catch {
        mtimeMs = Date.now();
      }
    }
    this.annotationsCache.delete(cleanId);
    this.annotationsCache.set(cleanId, { mtimeMs, annotations: annotations.map((a) => ({ ...a })) });
    while (this.annotationsCache.size > PdfStore.MAX_ANNOTATION_CACHE_DOCS) {
      const oldestKey = this.annotationsCache.keys().next().value;
      if (!oldestKey) break;
      this.annotationsCache.delete(oldestKey);
    }
  }

  getAnnotations(docId: string): PdfAnnotation[] {
    const cleanId = sanitizeId(docId);
    if (!cleanId) return [];
    const filePath = this.getAnnotationFilePath(cleanId);
    try {
      const stat = fs.statSync(filePath);
      const cached = this.annotationsCache.get(cleanId);
      if (cached && Math.abs(cached.mtimeMs - stat.mtimeMs) < 0.5) {
        // Refresh LRU recency
        this.annotationsCache.delete(cleanId);
        this.annotationsCache.set(cleanId, cached);
        return cached.annotations.map((a) => ({ ...a }));
      }
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      if (Array.isArray(parsed)) {
        const list = parsed as PdfAnnotation[];
        this.setAnnotationCacheEntry(cleanId, list, stat.mtimeMs);
        return list.map((a) => ({ ...a }));
      }
    } catch {
      this.annotationsCache.delete(cleanId);
    }
    return [];
  }

  private saveAnnotations(docId: string, annotations: PdfAnnotation[]): void {
    const cleanId = sanitizeId(docId);
    atomicWriteJson(this.getAnnotationFilePath(cleanId), annotations);
    this.setAnnotationCacheEntry(cleanId, annotations);
    if (this.index.docs[cleanId]) {
      this.index.docs[cleanId].annotationCount = annotations.length;
      this.saveIndex();
    }
  }

  addAnnotation(params: {
    docId: string;
    page: number;
    style: AnnotationStyle;
    color: AnnotationColor;
    rects: NormalizedRect[];
    quote?: string;
    context?: string;
    section?: string;
    comment: string;
    author?: 'user' | 'agent';
    snapshotBase64?: string;
  }): PdfAnnotation {
    const cleanId = sanitizeId(params.docId);
    const now = new Date().toISOString();
    const id = `ann_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    let hasSnapshot = false;

    if (params.snapshotBase64) {
      const cleaned = params.snapshotBase64.replace(/^data:image\/\w+;base64,/, '');
      const buf = Buffer.from(cleaned, 'base64');
      // Guard snapshot size <= 4 MiB
      if (buf.length > 0 && buf.length <= 4 * 1024 * 1024) {
        const snapPath = this.getSnapshotFilePath(cleanId, id);
        fs.mkdirSync(path.dirname(snapPath), { recursive: true });
        fs.writeFileSync(snapPath, buf);
        hasSnapshot = true;
      }
    }

    const annotation: PdfAnnotation = {
      id,
      docId: cleanId,
      page: Math.max(1, Math.floor(params.page)),
      style: params.style,
      color: params.color,
      rects: params.rects,
      quote: params.quote?.trim() || undefined,
      context: params.context?.trim() || undefined,
      section: params.section?.trim() || undefined,
      status: 'open',
      anchoredDocId: cleanId,
      comment: params.comment ?? '',
      replies: [],
      hasSnapshot,
      author: params.author ?? 'user',
      createdAt: now,
      updatedAt: now,
    };

    const list = this.getAnnotations(cleanId);
    list.push(annotation);
    list.sort((a, b) => a.page - b.page || a.createdAt.localeCompare(b.createdAt));
    this.saveAnnotations(cleanId, list);
    return annotation;
  }

  updateAnnotation(params: {
    docId: string;
    annotationId: string;
    comment?: string;
    color?: AnnotationColor;
    style?: AnnotationStyle;
    quote?: string;
    page?: number;
    rects?: NormalizedRect[];
    status?: AnnotationStatus;
    anchoredDocId?: string;
  }): PdfAnnotation {
    const cleanId = this.resolveLatestDocId(params.docId);
    const list = this.getAnnotations(cleanId);
    const target = list.find((item) => item.id === params.annotationId);
    if (!target) {
      throw new Error(`Annotation not found: ${params.annotationId}`);
    }
    if (params.comment !== undefined) target.comment = params.comment;
    if (params.color !== undefined) target.color = params.color;
    if (params.style !== undefined) target.style = params.style;
    if (params.quote !== undefined) target.quote = params.quote;
    if (params.page !== undefined && Number.isFinite(params.page) && params.page >= 1) {
      target.page = Math.floor(params.page);
    }
    if (params.rects !== undefined && params.rects.length > 0) {
      target.rects = params.rects;
    }
    if (params.status !== undefined) {
      target.status = params.status;
    }
    if (params.anchoredDocId !== undefined) {
      target.anchoredDocId = sanitizeId(params.anchoredDocId) || cleanId;
    }
    target.updatedAt = new Date().toISOString();
    list.sort((a, b) => a.page - b.page || a.createdAt.localeCompare(b.createdAt));
    this.saveAnnotations(cleanId, list);
    return target;
  }

  batchUpdateAnnotations(
    docId: string,
    updates: Array<{
      annotationId: string;
      page?: number;
      rects?: NormalizedRect[];
      status?: AnnotationStatus;
      anchoredDocId?: string;
    }>,
  ): PdfAnnotation[] {
    const cleanId = this.resolveLatestDocId(docId);
    const list = this.getAnnotations(cleanId);
    if (list.length === 0 || updates.length === 0) return list;

    const byId = new Map(updates.map((u) => [u.annotationId, u]));
    let changed = false;
    const now = new Date().toISOString();

    for (const ann of list) {
      const u = byId.get(ann.id);
      if (!u) continue;
      // Concurrency guard: never let a background re-anchor overwrite an annotation that
      // the user or AI already marked 'resolved' while re-anchoring was in flight!
      if ((ann.status ?? 'open') === 'resolved') {
        if (u.anchoredDocId) {
          ann.anchoredDocId = sanitizeId(u.anchoredDocId) || cleanId;
          changed = true;
        }
        continue;
      }
      if (u.page !== undefined && Number.isFinite(u.page) && u.page >= 1) {
        ann.page = Math.floor(u.page);
      }
      if (u.rects !== undefined && u.rects.length > 0) {
        ann.rects = u.rects;
      }
      if (u.status !== undefined) {
        ann.status = u.status;
      }
      if (u.anchoredDocId !== undefined) {
        ann.anchoredDocId = sanitizeId(u.anchoredDocId) || cleanId;
      }
      ann.updatedAt = now;
      changed = true;
    }

    if (changed) {
      list.sort((a, b) => a.page - b.page || a.createdAt.localeCompare(b.createdAt));
      this.saveAnnotations(cleanId, list);
    }
    return list;
  }

  clearAnnotations(
    docId: string,
    mode: 'resolved_and_outdated' | 'all',
  ): { removedCount: number; annotations: PdfAnnotation[] } {
    const cleanId = this.resolveLatestDocId(docId);
    const list = this.getAnnotations(cleanId);
    const kept: PdfAnnotation[] = [];
    const removed: PdfAnnotation[] = [];

    for (const ann of list) {
      const st = ann.status ?? 'open';
      const shouldRemove = mode === 'all' || st === 'resolved' || st === 'outdated';
      if (shouldRemove) {
        removed.push(ann);
      } else {
        kept.push(ann);
      }
    }

    if (removed.length > 0) {
      this.saveAnnotations(cleanId, kept);
      for (const ann of removed) {
        const snapPath = this.getSnapshotFilePath(cleanId, ann.id);
        if (fs.existsSync(snapPath)) {
          try {
            fs.rmSync(snapPath, { force: true });
          } catch {
            // Non-fatal snip cleanup
          }
        }
      }
    }

    return { removedCount: removed.length, annotations: kept };
  }

  addReply(params: {
    docId: string;
    annotationId: string;
    text: string;
    author?: 'user' | 'agent';
    resolve?: boolean;
  }): PdfAnnotation {
    const cleanId = this.resolveLatestDocId(params.docId);
    const list = this.getAnnotations(cleanId);
    const target = list.find((item) => item.id === params.annotationId);
    if (!target) {
      throw new Error(`Annotation not found: ${params.annotationId}`);
    }
    const reply: CommentReply = {
      id: `rep_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
      author: params.author ?? 'user',
      text: params.text.trim(),
      createdAt: new Date().toISOString(),
    };
    target.replies = [...(target.replies ?? []), reply];
    if (params.resolve) {
      target.status = 'resolved';
    }
    target.updatedAt = reply.createdAt;
    this.saveAnnotations(cleanId, list);
    return target;
  }

  deleteAnnotation(docId: string, annotationId: string): boolean {
    const cleanId = this.resolveLatestDocId(docId);
    const list = this.getAnnotations(cleanId);
    const next = list.filter((item) => item.id !== annotationId);
    if (next.length === list.length) {
      return false;
    }
    this.saveAnnotations(cleanId, next);
    const snapPath = this.getSnapshotFilePath(cleanId, annotationId);
    if (fs.existsSync(snapPath)) {
      fs.rmSync(snapPath, { force: true });
    }
    return true;
  }

  readSnapshotBase64(docId: string, annotationId: string): string | null {
    const snapPath = this.getSnapshotFilePath(docId, annotationId);
    if (!fs.existsSync(snapPath)) return null;
    return fs.readFileSync(snapPath).toString('base64');
  }

  formatAnnotationsMarkdown(docId: string, annotations?: PdfAnnotation[]): string {
    const record = this.getDocById(docId);
    const list = annotations ?? this.getAnnotations(docId);
    const title = record?.name ?? docId;
    const lines: string[] = [
      `# PDF 批注与评论 — ${title}`,
      '',
      record?.path ? `- 文件路径: \`${record.path}\`` : `- 文档 ID: \`${docId}\``,
      `- 批注总数: ${list.length}`,
      '',
    ];

    if (list.length === 0) {
      lines.push('_当前暂无批注或评论。_');
      return lines.join('\n');
    }

    const styleLabels: Record<AnnotationStyle, string> = {
      highlight: '高亮',
      underline: '下划线',
      strike: '删除线',
      area: '区域框选',
      note: '页内便签',
    };

    for (const ann of list) {
      const yPct = ann.rects?.[0] ? Math.round(Math.max(0, Math.min(1, ann.rects[0].y)) * 100) : undefined;
      const posPart = yPct !== undefined ? ` · 页内 ${yPct}%` : '';
      const secPart = ann.section ? ` · ${ann.section}` : '';
      const st = ann.status ?? 'open';
      const statusPart = st === 'resolved' ? ' · ✓已解决' : st === 'outdated' ? ' · 原文已变动' : '';
      const badge = `${styleLabels[ann.style] || ann.style} · 第 ${ann.page} 页${posPart}${secPart}${statusPart}${ann.author === 'agent' ? ' · AI' : ''}`;
      lines.push(`## [${badge}] (${ann.id})`);
      if (ann.quote) {
        const quoted = ann.quote
          .split(/\r?\n/)
          .map((l) => `> ${l}`)
          .join('\n');
        lines.push(quoted);
        lines.push('');
      }
      if (ann.context) {
        lines.push(`**所在上下文**: ${ann.context}`);
        lines.push('');
      }
      if (ann.comment) {
        lines.push(`**评论**: ${ann.comment}`);
        lines.push('');
      }
      if (ann.replies && ann.replies.length > 0) {
        lines.push('**回复**:');
        for (const r of ann.replies) {
          lines.push(`- ${r.author === 'agent' ? '🤖 AI' : '👤 用户'}: ${r.text}`);
        }
        lines.push('');
      }
    }

    return lines.join('\n');
  }

  readPdfChunk(filePath: string, offset: number, requestedLength = 640 * 1024): {
    dataBase64: string;
    offset: number;
    bytesRead: number;
    totalSize: number;
    hasMore: boolean;
  } {
    const absPath = normalizeInputPath(filePath);
    let fd: number;
    try {
      fd = fs.openSync(absPath, 'r');
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        throw new Error(`PDF file not found: ${absPath}`);
      }
      throw err;
    }
    try {
      const stat = fs.fstatSync(fd);
      const totalSize = stat.size;
      const safeOffset = Math.max(0, Math.min(offset, totalSize));
      // Clamp chunk size to 640 KiB binary (~853 KiB base64) to stay safely under 1 MiB transport bounds
      const chunkLen = Math.max(1024, Math.min(requestedLength, 640 * 1024));
      const toRead = Math.min(chunkLen, Math.max(0, totalSize - safeOffset));

      if (toRead === 0) {
        return { dataBase64: '', offset: safeOffset, bytesRead: 0, totalSize, hasMore: false };
      }

      const buffer = Buffer.allocUnsafe(toRead);
      const bytesRead = fs.readSync(fd, buffer, 0, toRead, safeOffset);
      const slice = bytesRead === toRead ? buffer : buffer.subarray(0, bytesRead);
      return {
        dataBase64: slice.toString('base64'),
        offset: safeOffset,
        bytesRead,
        totalSize,
        hasMore: safeOffset + bytesRead < totalSize,
      };
    } finally {
      fs.closeSync(fd);
    }
  }

  readPdfBootstrap(
    filePath: string,
    headBytes = 256 * 1024,
    tailBytes = 384 * 1024,
    fullInlineMax = 640 * 1024,
    alignChunkBytes = 128 * 1024,
  ): PdfBootstrapPayload {
    const absPath = normalizeInputPath(filePath);
    let fd: number;
    try {
      fd = fs.openSync(absPath, 'r');
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        throw new Error(`PDF file not found: ${absPath}`);
      }
      throw err;
    }
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) {
        throw new Error(`Not a file: ${absPath}`);
      }
      const totalSize = stat.size;
      if (totalSize === 0) {
        return { mode: 'full', totalSize: 0, headOffset: 0, headBase64: '' };
      }
      if (totalSize <= fullInlineMax) {
        const buf = Buffer.allocUnsafe(totalSize);
        const bytesRead = fs.readSync(fd, buf, 0, totalSize, 0);
        const slice = bytesRead === totalSize ? buf : buf.subarray(0, bytesRead);
        return {
          mode: 'full',
          totalSize,
          headOffset: 0,
          headBase64: slice.toString('base64'),
        };
      }

      const headLen = Math.min(headBytes, totalSize);
      const headBuf = Buffer.allocUnsafe(headLen);
      const headRead = fs.readSync(fd, headBuf, 0, headLen, 0);
      const headSlice = headRead === headLen ? headBuf : headBuf.subarray(0, headRead);

      const maxTailBudget = Math.min(tailBytes, Math.max(0, totalSize - headRead));
      let tailOffset: number | undefined;
      let tailBase64: string | undefined;
      if (maxTailBudget > 0) {
        const rawTailOffset = Math.max(headRead, totalSize - maxTailBudget);
        const alignedTailOffset =
          alignChunkBytes > 0 ? Math.ceil(rawTailOffset / alignChunkBytes) * alignChunkBytes : rawTailOffset;
        const effectiveTailOffset = alignedTailOffset < totalSize ? alignedTailOffset : rawTailOffset;
        const tailLen = Math.max(0, totalSize - effectiveTailOffset);
        if (tailLen > 0) {
          tailOffset = effectiveTailOffset;
          const tailBuf = Buffer.allocUnsafe(tailLen);
          const tailRead = fs.readSync(fd, tailBuf, 0, tailLen, effectiveTailOffset);
          if (tailRead > 0) {
            tailBase64 = (tailRead === tailLen ? tailBuf : tailBuf.subarray(0, tailRead)).toString('base64');
          }
        }
      }

      return {
        mode: 'head_tail',
        totalSize,
        headOffset: 0,
        headBase64: headSlice.toString('base64'),
        ...(tailBase64 !== undefined ? { tailOffset, tailBase64 } : {}),
      };
    } finally {
      fs.closeSync(fd);
    }
  }

  getSafeDefaultBrowseDir(targetDir?: string): string {
    const home = os.homedir();
    if (targetDir && targetDir.trim()) {
      const resolved = normalizeInputPath(targetDir);
      if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
        return resolved;
      }
    }
    const cwd = process.cwd();
    if (!isPluginInstallDir(cwd) && fs.existsSync(cwd)) {
      return cwd;
    }
    const recentWithPath = this.getRecentDocs(10).find((d) => d.path && fs.existsSync(d.path));
    if (recentWithPath?.path) return path.dirname(recentWithPath.path);
    const docsDir = path.join(home, 'Documents');
    if (fs.existsSync(docsDir)) return docsDir;
    return home;
  }

  /**
   * Time- and directory-bounded workspace scan (hard <= 350ms budget) so open_pdf({})
   * NEVER freezes the MCP server even when cwd is a user's home directory or drive root.
   */
  private getActiveWorkspaceFilePath(): string {
    return path.join(this.dataDir, 'active-workspace.json');
  }

  setActiveWorkspaceRoot(
    rootDir: string,
    availableRoots?: string[],
    source: 'hook' | 'explicit' = 'explicit',
    conversationId?: string,
  ): void {
    const resolved = rootDir ? normalizeInputPath(rootDir) : '';
    const roots = (availableRoots && availableRoots.length > 0 ? availableRoots : resolved ? [resolved] : []).map(
      (r) => normalizeInputPath(r),
    );
    const filePath = this.getActiveWorkspaceFilePath();
    let existing: Record<string, unknown> = {};
    try {
      if (fs.existsSync(filePath)) {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
        if (parsed && typeof parsed === 'object') existing = parsed as Record<string, unknown>;
      }
    } catch {
      existing = {};
    }

    const byConversation: Record<string, { rootDir: string; availableRoots: string[]; updatedAt: number }> =
      existing.byConversation && typeof existing.byConversation === 'object'
        ? { ...(existing.byConversation as Record<string, { rootDir: string; availableRoots: string[]; updatedAt: number }>) }
        : {};
    const now = Date.now();
    if (conversationId) {
      byConversation[conversationId] = { rootDir: resolved, availableRoots: roots, updatedAt: now };
    }

    const prunedEntries = Object.entries(byConversation)
      .sort((a, b) => (b[1]?.updatedAt ?? 0) - (a[1]?.updatedAt ?? 0))
      .slice(0, 40);

    atomicWriteJson(filePath, {
      rootDir: resolved,
      availableRoots: roots,
      conversationId: conversationId ?? '',
      source,
      updatedAt: now,
      byConversation: Object.fromEntries(prunedEntries),
    });
  }

  getActiveWorkspaceRoot(
    conversationId?: string,
  ): { rootDir: string; availableRoots: string[]; updatedAt?: number } | null {
    const filePath = this.getActiveWorkspaceFilePath();
    if (!fs.existsSync(filePath)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as {
        rootDir?: string;
        availableRoots?: unknown;
        conversationId?: string;
        updatedAt?: number;
        byConversation?: Record<
          string,
          { rootDir?: string; availableRoots?: unknown; updatedAt?: number } | undefined
        >;
      };

      const filterValidRoots = (primary?: string, extras?: unknown): string[] => {
        const rawList = Array.isArray(extras)
          ? extras.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
          : [];
        const seen = new Set<string>();
        const valid: string[] = [];
        for (const candidate of [primary, ...rawList]) {
          if (!candidate || !candidate.trim()) continue;
          try {
            const resolved = normalizeInputPath(candidate);
            if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) continue;
            if (isPluginInstallDir(resolved) || isBroadRootDir(resolved) || isSystemOrAppDir(resolved)) continue;
            const key = normalizeFsPath(resolved);
            if (seen.has(key)) continue;
            seen.add(key);
            valid.push(resolved);
          } catch {
            // Ignore invalid candidate
          }
        }
        return valid;
      };

      if (conversationId) {
        const scoped = parsed.byConversation?.[conversationId];
        if (scoped) {
          const valid = filterValidRoots(scoped.rootDir, scoped.availableRoots);
          if (valid.length === 0) return null;
          return {
            rootDir: valid[0],
            availableRoots: valid,
            updatedAt: typeof scoped.updatedAt === 'number' ? scoped.updatedAt : undefined,
          };
        }
        // Only fall back to top-level if it actually belongs to the exact same conversationId
        if (parsed.conversationId && parsed.conversationId !== conversationId) {
          return null;
        }
        if (parsed.conversationId !== conversationId) {
          return null;
        }
      }

      const validRoots = filterValidRoots(parsed.rootDir, parsed.availableRoots);
      if (validRoots.length === 0) return null;
      return {
        rootDir: validRoots[0],
        availableRoots: validRoots,
        updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : undefined,
      };
    } catch {
      return null;
    }
  }

  /**
   * Resolve ONLY strict workspace root(s) for the current conversation/session:
   * 1) Explicit directory passed by caller/tool;
   * 2) Host MCP `roots/list` workspace URIs;
   * 3) Live active-workspace.json (scoped strictly by conversationId when known).
   * Never falls back to server `process.cwd()` (shared across projects), Downloads, Documents, or homedir.
   */
  resolveWorkspaceRootCandidates(params?: {
    targetDir?: string;
    mcpRoots?: string[];
    conversationId?: string;
  }): {
    rootDir: string;
    availableRoots: string[];
    source: 'explicit' | 'mcp_roots' | 'hook' | 'none';
    updatedAt?: number;
  } {
    const validDir = (dir?: string): string | null => {
      if (!dir || !dir.trim()) return null;
      try {
        const resolved = normalizeInputPath(dir);
        if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) return null;
        if (isPluginInstallDir(resolved)) return null;
        return resolved;
      } catch {
        return null;
      }
    };

    const mcpValid: string[] = [];
    const seen = new Set<string>();
    for (const root of params?.mcpRoots ?? []) {
      const resolved = validDir(root);
      if (!resolved) continue;
      const key = normalizeFsPath(resolved);
      if (seen.has(key)) continue;
      seen.add(key);
      mcpValid.push(resolved);
    }

    const explicit = validDir(params?.targetDir);
    if (explicit) {
      const key = normalizeFsPath(explicit);
      const merged = seen.has(key) ? mcpValid : [explicit, ...mcpValid];
      return { rootDir: explicit, availableRoots: merged, source: 'explicit' };
    }

    if (mcpValid.length > 0) {
      return { rootDir: mcpValid[0], availableRoots: mcpValid, source: 'mcp_roots' };
    }

    const hookState = this.getActiveWorkspaceRoot(params?.conversationId);
    if (hookState) {
      return {
        rootDir: hookState.rootDir,
        availableRoots: hookState.availableRoots,
        source: 'hook',
        updatedAt: hookState.updatedAt,
      };
    }

    return { rootDir: '', availableRoots: [], source: 'none' };
  }

  scanDirectoryForDocs(
    rootDir: string,
    options?: {
      extensions?: Array<'pdf' | 'md'>;
      maxDepth?: number;
      maxResults?: number;
      budgetMs?: number;
    },
  ): WorkspacePdfEntry[] {
    const absRoot = normalizeInputPath(rootDir);
    if (!fs.existsSync(absRoot) || isPluginInstallDir(absRoot)) return [];

    const extensions = new Set<'pdf' | 'md'>(options?.extensions ?? ['pdf', 'md']);
    const maxDepth = options?.maxDepth ?? 5;
    const maxResults = options?.maxResults ?? 200;
    const budgetMs = options?.budgetMs ?? 500;
    const effectiveMaxDepth = isBroadRootDir(absRoot) ? Math.min(maxDepth, 2) : maxDepth;
    const results: WorkspacePdfEntry[] = [];
    const deadline = Date.now() + budgetMs;
    let dirsVisited = 0;
    const maxDirsVisited = 800;

    const matchFileType = (name: string): 'pdf' | 'md' | null => {
      const lower = name.toLowerCase();
      if (extensions.has('pdf') && lower.endsWith('.pdf')) return 'pdf';
      if (extensions.has('md') && (lower.endsWith('.md') || lower.endsWith('.markdown'))) return 'md';
      return null;
    };

    const walk = (dir: string, depth: number) => {
      if (depth > effectiveMaxDepth || results.length >= maxResults || dirsVisited >= maxDirsVisited || Date.now() > deadline) {
        return;
      }
      dirsVisited++;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (results.length >= maxResults || dirsVisited >= maxDirsVisited || Date.now() > deadline) break;
        if (entry.name.startsWith('.') && entry.name !== '.user_uploaded') continue;
        if (entry.name.startsWith('$')) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (SKIP_DIRS_LOWER.has(entry.name.toLowerCase())) continue;
          walk(full, depth + 1);
        } else if (entry.isFile()) {
          const fileType = matchFileType(entry.name);
          if (!fileType) continue;
          try {
            const st = fs.statSync(full);
            results.push({
              name: entry.name,
              path: full,
              relativePath: path.relative(absRoot, full),
              size: st.size,
              mtimeMs: st.mtimeMs,
              fileType,
            });
          } catch {
            // Skip unreadable file
          }
        }
      }
    };

    walk(absRoot, 0);
    results.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return results;
  }

  scanDirectoryForPdfs(rootDir: string, maxDepth = 4, maxResults = 80, budgetMs = 350): WorkspacePdfEntry[] {
    return this.scanDirectoryForDocs(rootDir, {
      extensions: ['pdf'],
      maxDepth,
      maxResults,
      budgetMs,
    });
  }

  readWorkspaceTextFile(rawPath: string): {
    path: string;
    name: string;
    content: string;
    size: number;
    mtimeMs: number;
    docId: string;
    annotations: PdfAnnotation[];
  } {
    const absPath = normalizeInputPath(rawPath);
    if (!fs.existsSync(absPath)) {
      throw new Error(`文件不存在: ${absPath}`);
    }
    const st = fs.statSync(absPath);
    if (!st.isFile()) {
      throw new Error(`目标不是文件: ${absPath}`);
    }
    const ext = path.extname(absPath).toLowerCase();
    if (!['.md', '.markdown', '.txt'].includes(ext)) {
      throw new Error(`仅支持预览 Markdown / 文本文件（当前类型: ${ext || '无扩展名'}）`);
    }
    const maxBytes = 2 * 1024 * 1024;
    if (st.size > maxBytes) {
      throw new Error(`文件过大（${Math.round(st.size / 1024)} KB），超出 2 MB 预览限制`);
    }
    const content = fs.readFileSync(absPath, 'utf-8');
    const norm = normalizeFsPath(absPath);
    const docId = `md_${crypto.createHash('sha256').update(norm).digest('hex').slice(0, 20)}`;
    const annotations = this.getAnnotations(docId);
    const now = new Date().toISOString();
    const prev = this.index.docs[docId];
    this.index.docs[docId] = {
      docId,
      name: path.basename(absPath),
      path: absPath,
      size: st.size,
      mtimeMs: st.mtimeMs,
      lastOpenedAt: now,
      lastPage: prev?.lastPage ?? 1,
      annotationCount: annotations.length,
    };
    this.index.pathToDocId[norm] = docId;
    this.saveIndex();
    return {
      path: absPath,
      name: path.basename(absPath),
      content,
      size: st.size,
      mtimeMs: st.mtimeMs,
      docId,
      annotations,
    };
  }

  readLocalImageAsset(baseFilePath: string, rawSrc: string): { dataUrl: string; resolvedPath: string } {
    const cleaned = (rawSrc || '').trim();
    if (!cleaned) {
      throw new Error('图片路径为空');
    }
    if (/^data:image\//i.test(cleaned)) {
      return { dataUrl: cleaned, resolvedPath: cleaned };
    }
    if (/^https?:\/\//i.test(cleaned)) {
      throw new Error('安全策略禁止加载外部网络图片');
    }

    let rel = cleaned.split('#')[0].split('?')[0].trim();
    try {
      rel = decodeURIComponent(rel);
    } catch {
      // Keep raw string if malformed URI sequence
    }
    if (!rel) throw new Error('图片路径为空');

    const baseDir = path.dirname(normalizeInputPath(baseFilePath));
    const candidates: string[] = [];
    if (path.isAbsolute(rel)) {
      candidates.push(normalizeInputPath(rel));
    } else {
      candidates.push(path.resolve(baseDir, rel));
      const baseName = path.basename(rel);
      for (const sub of ['', 'assets', 'images', 'imgs', 'img', 'attachments', 'figures']) {
        candidates.push(path.resolve(baseDir, sub, rel));
        if (baseName !== rel) candidates.push(path.resolve(baseDir, sub, baseName));
      }
      const wsRoot = this.getActiveWorkspaceRoot()?.rootDir;
      if (wsRoot) {
        candidates.push(path.resolve(wsRoot, rel));
        for (const sub of ['assets', 'images', 'attachments']) {
          candidates.push(path.resolve(wsRoot, sub, baseName));
        }
      }
    }

    const found = candidates.find((p) => {
      try {
        return fs.existsSync(p) && fs.statSync(p).isFile();
      } catch {
        return false;
      }
    });
    if (!found) {
      throw new Error(`找不到本地图片: ${rel}`);
    }

    const MIME_BY_EXT: Record<string, string> = {
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.gif': 'image/gif',
      '.webp': 'image/webp',
      '.svg': 'image/svg+xml',
      '.bmp': 'image/bmp',
      '.ico': 'image/x-icon',
    };
    const ext = path.extname(found).toLowerCase();
    const mime = MIME_BY_EXT[ext];
    if (!mime) {
      throw new Error(`不支持的图片格式: ${ext || 'unknown'}`);
    }
    const stat = fs.statSync(found);
    if (stat.size > 8 * 1024 * 1024) {
      throw new Error(`图片过大 (${Math.round(stat.size / (1024 * 1024))} MiB)，超出 8 MiB 限制`);
    }
    const b64 = fs.readFileSync(found).toString('base64');
    return {
      dataUrl: `data:${mime};base64,${b64}`,
      resolvedPath: found,
    };
  }

  resolveRelativeDocPath(
    baseFilePath: string,
    rawTarget: string,
  ): { exists: boolean; resolvedPath?: string; kind?: 'pdf' | 'md' } {
    let target = (rawTarget || '').trim().split('#')[0].split('?')[0].trim();
    if (!target) return { exists: false };
    try {
      target = decodeURIComponent(target);
    } catch {
      // Ignore malformed URI sequence
    }
    const baseDir = path.dirname(normalizeInputPath(baseFilePath));
    const wsRoot = this.getActiveWorkspaceRoot()?.rootDir;
    const rawCandidates: string[] = [];
    if (path.isAbsolute(target)) {
      rawCandidates.push(normalizeInputPath(target));
    } else {
      rawCandidates.push(path.resolve(baseDir, target));
      if (!path.extname(target)) {
        rawCandidates.push(path.resolve(baseDir, `${target}.md`));
        rawCandidates.push(path.resolve(baseDir, `${target}.markdown`));
        rawCandidates.push(path.resolve(baseDir, `${target}.pdf`));
      }
      if (wsRoot) {
        rawCandidates.push(path.resolve(wsRoot, target));
        if (!path.extname(target)) {
          rawCandidates.push(path.resolve(wsRoot, `${target}.md`));
          rawCandidates.push(path.resolve(wsRoot, `${target}.pdf`));
        }
      }
    }
    for (const cand of rawCandidates) {
      try {
        if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
          const ext = path.extname(cand).toLowerCase();
          if (ext === '.pdf') return { exists: true, resolvedPath: cand, kind: 'pdf' };
          if (['.md', '.markdown', '.txt'].includes(ext)) return { exists: true, resolvedPath: cand, kind: 'md' };
        }
      } catch {
        // Ignore stat error
      }
    }
    return { exists: false };
  }

  browseDirectory(targetDir?: string): {
    currentDir: string;
    parentDir: string | null;
    directories: { name: string; path: string }[];
    pdfs: WorkspacePdfEntry[];
    quickRoots: { name: string; path: string }[];
  } {
    const home = os.homedir();
    const quickRoots: { name: string; path: string }[] = [];
    const addRoot = (name: string, p: string) => {
      if (fs.existsSync(p) && !quickRoots.some((r) => normalizeFsPath(r.path) === normalizeFsPath(p))) {
        quickRoots.push({ name, path: p });
      }
    };
    if (!isPluginInstallDir(process.cwd())) {
      addRoot('当前工作区', process.cwd());
    }
    addRoot('桌面', path.join(home, 'Desktop'));
    addRoot('文档', path.join(home, 'Documents'));
    addRoot('下载', path.join(home, 'Downloads'));
    addRoot('用户主目录', home);
    if (process.platform === 'win32') {
      for (const drive of ['C:\\', 'D:\\', 'E:\\', 'F:\\']) {
        addRoot(drive, drive);
      }
    }

    const effectiveDir = this.getSafeDefaultBrowseDir(targetDir);
    const parent = path.dirname(effectiveDir);
    const parentDir = parent !== effectiveDir ? parent : null;

    const directories: { name: string; path: string }[] = [];
    const pdfs: WorkspacePdfEntry[] = [];

    try {
      const entries = fs.readdirSync(effectiveDir, { withFileTypes: true });
      for (const entry of entries) {
        const lower = entry.name.toLowerCase();
        if (
          entry.name.startsWith('$') ||
          lower === 'system volume information' ||
          lower === 'recovery' ||
          lower === 'config.msi'
        ) {
          continue;
        }
        const full = path.join(effectiveDir, entry.name);
        if (entry.isDirectory()) {
          directories.push({ name: entry.name, path: full });
        } else if (entry.isFile() && lower.endsWith('.pdf')) {
          try {
            const st = fs.statSync(full);
            pdfs.push({
              name: entry.name,
              path: full,
              relativePath: entry.name,
              size: st.size,
              mtimeMs: st.mtimeMs,
            });
          } catch {
            // Skip unreadable
          }
        }
      }
    } catch {
      // Directory unreadable
    }

    directories.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    pdfs.sort((a, b) => b.mtimeMs - a.mtimeMs);

    return {
      currentDir: effectiveDir,
      parentDir,
      directories: directories.slice(0, 200),
      pdfs: pdfs.slice(0, 200),
      quickRoots,
    };
  }

  /**
   * Async, event-loop-yielding search across common local folders (cwd, recent folders,
   * Desktop, Documents, Downloads, OneDrive, D:\) for a PDF by exact filename so >10 MiB files
   * or restored opaque tabs can fall back seamlessly to chunked local reading without blocking
   * concurrent MCP requests.
   */
  async findLocalPdfMatches(params: {
    name: string;
    size?: number;
    docId?: string;
    extraRoots?: string[];
  }): Promise<WorkspacePdfEntry[]> {
    const targetName = path.basename(params.name || '').toLowerCase();
    if (!targetName) return [];

    // 1. Check already-indexed exact docId first
    if (params.docId) {
      const existing = this.getDocById(params.docId);
      if (existing?.path && fs.existsSync(existing.path)) {
        try {
          const st = await fs.promises.stat(existing.path);
          return [
            {
              name: path.basename(existing.path),
              path: existing.path,
              relativePath: existing.path,
              size: st.size,
              mtimeMs: st.mtimeMs,
            },
          ];
        } catch {
          // Proceed to search
        }
      }
    }

    const home = os.homedir();
    const candidateRoots: string[] = [];
    const seenRoots = new Set<string>();
    const addRoot = async (p?: string) => {
      if (!p) return;
      const abs = path.resolve(p);
      if (isPluginInstallDir(abs)) return;
      const key = normalizeFsPath(abs);
      if (seenRoots.has(key)) return;
      try {
        const st = await fs.promises.stat(abs);
        if (st.isDirectory()) {
          seenRoots.add(key);
          candidateRoots.push(abs);
        }
      } catch {
        // Ignore missing/unreadable root
      }
    };

    for (const r of params.extraRoots ?? []) await addRoot(r);
    await addRoot(process.cwd());
    for (const doc of this.getRecentDocs(15)) {
      if (doc.path) await addRoot(path.dirname(doc.path));
    }
    await addRoot(path.join(home, 'Desktop'));
    await addRoot(path.join(home, 'Documents'));
    await addRoot(path.join(home, 'Downloads'));
    await addRoot(path.join(home, 'OneDrive'));
    if (process.platform === 'win32') {
      await addRoot('D:\\');
    }

    const matches: WorkspacePdfEntry[] = [];
    const seenFiles = new Set<string>();
    const deadline = Date.now() + 2000;
    let dirsVisited = 0;
    const maxDirsVisited = 1200;

    const walk = async (dir: string, depth: number, maxDepth: number): Promise<void> => {
      if (depth > maxDepth || matches.length >= 12 || dirsVisited >= maxDirsVisited || Date.now() > deadline) {
        return;
      }
      dirsVisited++;
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (matches.length >= 12 || dirsVisited >= maxDirsVisited || Date.now() > deadline) break;
        if (entry.name.startsWith('.') || entry.name.startsWith('$')) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (SKIP_DIRS_LOWER.has(entry.name.toLowerCase())) continue;
          await walk(full, depth + 1, maxDepth);
        } else if (entry.isFile() && entry.name.toLowerCase() === targetName) {
          const norm = normalizeFsPath(full);
          if (seenFiles.has(norm)) continue;
          seenFiles.add(norm);
          try {
            const st = await fs.promises.stat(full);
            matches.push({
              name: entry.name,
              path: full,
              relativePath: full,
              size: st.size,
              mtimeMs: st.mtimeMs,
            });
          } catch {
            // Skip unreadable
          }
        }
      }
    };

    for (const root of candidateRoots) {
      if (Date.now() > deadline || dirsVisited >= maxDirsVisited) break;
      const isDriveRoot = process.platform === 'win32' && /^[A-Za-z]:\\?$/.test(root);
      await walk(root, 0, isDriveRoot ? 4 : 5);
      // Early stop if we already found an exact size match
      if (params.size && matches.some((m) => m.size === params.size)) break;
    }

    // Prioritize exact size match, then most recently modified
    matches.sort((a, b) => {
      const aExact = params.size && a.size === params.size ? 1 : 0;
      const bExact = params.size && b.size === params.size ? 1 : 0;
      if (aExact !== bExact) return bExact - aExact;
      return b.mtimeMs - a.mtimeMs;
    });

    // If we have an exact docId + size match, verify SHA-256 and link it in index.json automatically
    if (params.docId && matches.length > 0) {
      for (const m of matches.slice(0, 3)) {
        if (params.size && m.size !== params.size) continue;
        try {
          const hash = await this.computeFileDocId(m.path);
          if (hash === sanitizeId(params.docId)) {
            this.registerOpaqueDoc({
              docId: hash,
              name: m.name,
              size: m.size,
              path: m.path,
            });
            return [m];
          }
        } catch {
          // Ignore
        }
      }
    }

    return matches;
  }

  private tabStatePath(host?: 'desktop' | 'orca'): string {
    return host ? path.join(this.dataDir, `session-tabs.${host}.json`) : this.tabsPath;
  }

  getOpenTabs(host?: 'desktop' | 'orca'): { tabs: OpenPdfTab[]; activeTabId?: string } {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.tabStatePath(host), 'utf-8')) as {
        tabs?: OpenPdfTab[];
        activeTabId?: string;
      };
      if (!Array.isArray(parsed?.tabs)) return { tabs: [] };
      const valid: OpenPdfTab[] = [];
      for (const raw of parsed.tabs) {
        if (!raw || typeof raw.id !== 'string' || !raw.id || typeof raw.name !== 'string' || !raw.name) {
          continue;
        }
        if (raw.path && !fs.existsSync(raw.path)) {
          continue;
        }
        valid.push({
          id: raw.id,
          ...(raw.docId ? { docId: raw.docId } : {}),
          ...(raw.docKind === 'md' || raw.docKind === 'pdf' ? { docKind: raw.docKind } : {}),
          name: raw.name,
          ...(raw.path ? { path: raw.path } : {}),
          ...(raw.lastPage !== undefined ? { lastPage: raw.lastPage } : {}),
          ...(raw.lastScrollRatio !== undefined ? { lastScrollRatio: raw.lastScrollRatio } : {}),
          ...(raw.lastScale !== undefined ? { lastScale: raw.lastScale } : {}),
          ...(raw.fitWidth !== undefined ? { fitWidth: raw.fitWidth } : {}),
          ...(raw.darkPaper !== undefined ? { darkPaper: raw.darkPaper } : {}),
        });
      }
      const trimmed = valid.slice(-PdfStore.MAX_OPEN_TABS);
      const activeTabId =
        parsed.activeTabId && trimmed.some((t) => t.id === parsed.activeTabId) ? parsed.activeTabId : undefined;
      return { tabs: trimmed, ...(activeTabId ? { activeTabId } : {}) };
    } catch {
      return { tabs: [] };
    }
  }

  saveOpenTabs(tabs: OpenPdfTab[], activeTabId?: string, host?: 'desktop' | 'orca'): { tabs: OpenPdfTab[]; activeTabId?: string } {
    const deduped: OpenPdfTab[] = [];
    const seenIds = new Set<string>();
    const seenPaths = new Set<string>();
    const seenDocIds = new Set<string>();

    for (const raw of tabs) {
      if (!raw || typeof raw.id !== 'string' || !raw.id || typeof raw.name !== 'string' || !raw.name) {
        continue;
      }
      const normPath = raw.path ? normalizeFsPath(raw.path) : '';
      if (seenIds.has(raw.id)) continue;
      if (normPath && seenPaths.has(normPath)) continue;
      if (!normPath && raw.docId && seenDocIds.has(raw.docId)) continue;
      seenIds.add(raw.id);
      if (normPath) seenPaths.add(normPath);
      if (raw.docId) seenDocIds.add(raw.docId);
      deduped.push({
        id: raw.id,
        ...(raw.docId ? { docId: raw.docId } : {}),
        ...(raw.docKind === 'md' || raw.docKind === 'pdf' ? { docKind: raw.docKind } : {}),
        name: raw.name,
        ...(raw.path ? { path: raw.path } : {}),
        ...(raw.lastPage !== undefined && Number.isFinite(raw.lastPage) ? { lastPage: Math.max(1, Math.floor(raw.lastPage)) } : {}),
        ...(raw.lastScrollRatio !== undefined && Number.isFinite(raw.lastScrollRatio)
          ? { lastScrollRatio: Math.max(0, Math.min(1, raw.lastScrollRatio)) }
          : {}),
        ...(raw.lastScale !== undefined && Number.isFinite(raw.lastScale) ? { lastScale: raw.lastScale } : {}),
        ...(raw.fitWidth !== undefined ? { fitWidth: Boolean(raw.fitWidth) } : {}),
        ...(raw.darkPaper !== undefined ? { darkPaper: Boolean(raw.darkPaper) } : {}),
      });
    }

    const bounded = deduped.slice(-PdfStore.MAX_OPEN_TABS);
    const resolvedActive =
      activeTabId && bounded.some((t) => t.id === activeTabId) ? activeTabId : bounded[bounded.length - 1]?.id;
    const payload = {
      tabs: bounded,
      ...(resolvedActive ? { activeTabId: resolvedActive } : {}),
    };
    try {
      atomicWriteJson(this.tabStatePath(host), payload);
    } catch {
      // Non-fatal persistence failure
    }
    return payload;
  }

  getReaderSettings(): ReaderPreferences {
    try {
      if (fs.existsSync(this.settingsPath)) {
        const parsed = JSON.parse(fs.readFileSync(this.settingsPath, 'utf-8')) as Partial<ReaderPreferences>;
        return {
          ...DEFAULT_READER_PREFERENCES,
          ...parsed,
          defaultScale:
            typeof parsed.defaultScale === 'number' && Number.isFinite(parsed.defaultScale)
              ? Math.max(0.45, Math.min(3.0, parsed.defaultScale))
              : DEFAULT_READER_PREFERENCES.defaultScale,
          maxActivePages:
            typeof parsed.maxActivePages === 'number' && Number.isFinite(parsed.maxActivePages)
              ? Math.max(2, Math.min(8, Math.round(parsed.maxActivePages)))
              : DEFAULT_READER_PREFERENCES.maxActivePages,
          openPdfTarget:
            parsed.openPdfTarget === 'host-tab' || parsed.openPdfTarget === 'inner-tab'
              ? parsed.openPdfTarget
              : DEFAULT_READER_PREFERENCES.openPdfTarget,
        };
      }
    } catch {
      // Fallback to defaults on corrupt file
    }
    return { ...DEFAULT_READER_PREFERENCES };
  }

  saveReaderSettings(patch: Partial<ReaderPreferences>): ReaderPreferences {
    const current = this.getReaderSettings();
    const merged: ReaderPreferences = {
      ...current,
      ...patch,
      defaultScale:
        typeof patch.defaultScale === 'number' && Number.isFinite(patch.defaultScale)
          ? Math.max(0.45, Math.min(3.0, patch.defaultScale))
          : current.defaultScale,
      maxActivePages:
        typeof patch.maxActivePages === 'number' && Number.isFinite(patch.maxActivePages)
          ? Math.max(2, Math.min(8, Math.round(patch.maxActivePages)))
          : current.maxActivePages,
      openPdfTarget:
        patch.openPdfTarget === 'host-tab' || patch.openPdfTarget === 'inner-tab'
          ? patch.openPdfTarget
          : current.openPdfTarget,
    };
    atomicWriteJson(this.settingsPath, merged);
    return merged;
  }

  clearTransientCache(): { previewsRemoved: number; texJobsRemoved: number; bytesFreed: number } {
    let previewsRemoved = 0;
    let texJobsRemoved = 0;
    let bytesFreed = 0;

    const dirSize = (dir: string): number => {
      let total = 0;
      try {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, ent.name);
          if (ent.isDirectory()) total += dirSize(full);
          else if (ent.isFile()) {
            try {
              total += fs.statSync(full).size;
            } catch {
              // ignore
            }
          }
        }
      } catch {
        // ignore
      }
      return total;
    };

    try {
      if (fs.existsSync(this.previewsDir)) {
        for (const ent of fs.readdirSync(this.previewsDir)) {
          const full = path.join(this.previewsDir, ent);
          try {
            bytesFreed += fs.statSync(full).size;
            fs.rmSync(full, { force: true, recursive: true });
            previewsRemoved++;
          } catch {
            // ignore locked preview
          }
        }
      }
    } catch {
      // ignore
    }

    const texJobsDir = path.join(this.dataDir, 'tex_jobs');
    try {
      if (fs.existsSync(texJobsDir)) {
        for (const ent of fs.readdirSync(texJobsDir, { withFileTypes: true })) {
          if (!ent.isDirectory()) continue;
          const full = path.join(texJobsDir, ent.name);
          try {
            const bytes = dirSize(full);
            fs.rmSync(full, { recursive: true, force: true });
            bytesFreed += bytes;
            texJobsRemoved++;
          } catch {
            // ignore locked job folder
          }
        }
      }
    } catch {
      // ignore
    }

    return { previewsRemoved, texJobsRemoved, bytesFreed };
  }

  appendDiagnostic(entry: { level: string; event: string; detail?: string }): void {
    try {
      const logPath = path.join(this.dataDir, 'viewer-debug.log');
      if (fs.existsSync(logPath) && fs.statSync(logPath).size > 200 * 1024) {
        const tail = fs.readFileSync(logPath, 'utf-8').slice(-60 * 1024);
        fs.writeFileSync(logPath, tail, 'utf-8');
      }
      const line = `[${new Date().toISOString()}] [${entry.level}] ${entry.event}${entry.detail ? ` | ${entry.detail}` : ''}\n`;
      fs.appendFileSync(logPath, line, 'utf-8');
    } catch {
      // Best-effort diagnostics
    }
  }
}
