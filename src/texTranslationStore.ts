import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import type { ModelSettingsStore } from './modelSettingsStore.js';
import type { PdfStore } from './store.js';
import type {
  FigureTextMode,
  QaModelProfile,
  TexCompileMode,
  TexInspectResult,
  TexLinksSummary,
  TexPreparedSegment,
  TexPrepareResult,
  TexSourceType,
  TexTranslateBuildResult,
  TexTranslateEngine,
  TranslateTargetLang,
} from './types.js';

const execFileAsync = promisify(execFile);

const TEX_SYSTEM_PROMPT_ZH =
  '你是精通 LaTeX 与学术论文排版的专业中英学术翻译专家。请将英文 TeX 片段精准翻译为流畅、严谨的学术中文：\n' +
  '1) 【极其重要】输入中的占位符形如 [[TEX_0]]、[[TEX_1]] 等（代表公式、引用 \\cite、交叉引用 \\ref、URL 等）必须原封不动、一个字符不改地保留在译文对应语义位置，严禁改写、拆分、删除或翻译占位符名称！\n' +
  '2) 输入中若存在 \\textbf{...}、\\emph{...}、{\\bf ...}、``...\'\' 等行内格式宏，请保留合法 TeX 语法结构并翻译其中英文文本，确保大括号 { 与 } 严格配对；\n' +
  '3) 严格按照要求的 <<<SEG:id>>> ... <<<END:id>>> 分隔符格式返回每段译文，不输出任何额外解释。';

const TEX_SYSTEM_PROMPT_EN =
  'You are a scholarly academic LaTeX translator. Translate the Chinese text accurately into concise academic English. ' +
  'Preserve every [[TEX_k]] placeholder character-for-character and keep all LaTeX braces balanced. Follow the exact <<<SEG:id>>> ... <<<END:id>>> format.';

interface TexManifestFile {
  pdfPath: string;
  sourceType: TexSourceType;
  arxivId?: string | null;
  fallbackReason?: string | null;
  figureTextMode?: FigureTextMode;
  templatePath: string;
  srcDir: string;
  segments: TexPreparedSegment[];
}

function sha256Hex(raw: string): string {
  return crypto.createHash('sha256').update(raw, 'utf-8').digest('hex');
}

function normalizeForHash(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function stripOuterCodeFences(raw: string): string {
  return raw
    .trim()
    .replace(/^```(?:[a-zA-Z0-9_-]+)?\s*\n?/i, '')
    .replace(/\n?```\s*$/i, '')
    .trim();
}

function findPipelineScript(pluginRoot: string): string {
  const candidates = [
    path.join(pluginRoot, 'scripts', 'tex_pipeline.py'),
    path.resolve(__dirname, '..', 'plugin-meta', 'scripts', 'tex_pipeline.py'),
    path.resolve(__dirname, '..', 'scripts', 'tex_pipeline.py'),
    path.resolve(process.cwd(), 'plugin-meta', 'scripts', 'tex_pipeline.py'),
  ];
  for (const cand of candidates) {
    if (fs.existsSync(cand)) return cand;
  }
  throw new Error(`未找到 TeX 逆向编译脚本 tex_pipeline.py (checked: ${candidates.join(', ')})`);
}

async function resolvePythonExecutable(): Promise<string> {
  const envPy = process.env.PDF_READER_PYTHON?.trim();
  const candidates = [envPy, 'python', 'python3'].filter((x): x is string => Boolean(x));
  for (const bin of candidates) {
    try {
      await execFileAsync(bin, ['-c', 'import fitz; print("OK")'], { timeout: 8000 });
      return bin;
    } catch {
      // try next candidate or python without fitz (still works for arxiv_source / local_tex)
    }
  }
  for (const bin of candidates) {
    try {
      await execFileAsync(bin, ['--version'], { timeout: 5000 });
      return bin;
    } catch {
      // continue
    }
  }
  throw new Error('未在系统中找到可用的 Python 运行时，无法运行 TeX 逆向编译管线。');
}

async function translateFreeGoogleGtx(text: string, targetLang: TranslateTargetLang): Promise<string> {
  const trimmed = text.trim();
  if (!trimmed) return '';
  const tl = targetLang === 'zh-CN' ? 'zh-CN' : 'en';
  const sl = 'auto';
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${encodeURIComponent(
    sl,
  )}&tl=${encodeURIComponent(tl)}&dt=t&q=${encodeURIComponent(trimmed)}`;
  const resp = await fetch(url, {
    method: 'GET',
    headers: { 'User-Agent': 'Mozilla/5.0 Antigravity-PDF-Reader/1.0' },
  });
  if (!resp.ok) {
    throw new Error(`Google 翻译请求失败 (HTTP ${resp.status})`);
  }
  const data = (await resp.json()) as unknown;
  if (!Array.isArray(data) || !Array.isArray(data[0])) {
    throw new Error('Google 翻译返回格式异常');
  }
  const parts: string[] = [];
  for (const item of data[0]) {
    if (Array.isArray(item) && typeof item[0] === 'string') {
      parts.push(item[0]);
    }
  }
  // Restore any slight spacing added around [[TEX_0]] tokens by MT
  return parts
    .join('')
    .replace(/\[\s*\[\s*TEX_(\d+)\s*\]\s*\]/g, '[[TEX_$1]]')
    .trim();
}

export class TexTranslationStore {
  private readonly dbPath: string;
  private readonly jobsRoot: string;
  private readonly outputsRoot: string;
  private db: DatabaseSync | null = null;
  private cachedPython: string | null = null;
  private onCompiledHook?: (build: TexTranslateBuildResult) => Promise<void> | void;

  setOnCompiledHook(fn: (build: TexTranslateBuildResult) => Promise<void> | void): void {
    this.onCompiledHook = fn;
  }

  constructor(
    private readonly dataDir: string,
    private readonly pluginRoot: string,
    private readonly store: PdfStore,
    private readonly modelSettings: ModelSettingsStore,
  ) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.dbPath = path.join(dataDir, 'tex_translations.sqlite');
    this.jobsRoot = path.join(dataDir, 'tex_jobs');
    this.outputsRoot = path.join(dataDir, 'translated_pdfs');
    fs.mkdirSync(this.jobsRoot, { recursive: true });
    fs.mkdirSync(this.outputsRoot, { recursive: true });
  }

  private ensureDb(): DatabaseSync {
    if (this.db) return this.db;
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    const db = new DatabaseSync(this.dbPath);
    db.exec(`
      PRAGMA journal_mode = WAL;

      CREATE TABLE IF NOT EXISTS tex_segment_cache (
        cache_key TEXT PRIMARY KEY,
        target_lang TEXT NOT NULL,
        engine TEXT NOT NULL,
        model TEXT,
        source_text TEXT NOT NULL,
        translated_text TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tex_jobs (
        job_id TEXT PRIMARY KEY,
        doc_id TEXT NOT NULL,
        pdf_path TEXT NOT NULL,
        source_type TEXT NOT NULL,
        arxiv_id TEXT,
        target_lang TEXT NOT NULL,
        figure_text_mode TEXT,
        work_dir TEXT NOT NULL,
        manifest_path TEXT NOT NULL,
        compiled_mode TEXT,
        compiled_pdf_path TEXT,
        compiled_tex_path TEXT,
        compiled_doc_id TEXT,
        page_count INTEGER,
        engine_used TEXT,
        model_used TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_tex_jobs_doc ON tex_jobs(doc_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS tex_builds (
        build_key TEXT PRIMARY KEY,
        job_id TEXT NOT NULL,
        doc_id TEXT NOT NULL,
        pdf_path TEXT NOT NULL,
        source_type TEXT NOT NULL,
        arxiv_id TEXT,
        target_lang TEXT NOT NULL,
        mode TEXT NOT NULL,
        figure_text_mode TEXT,
        compiled_pdf_path TEXT NOT NULL,
        compiled_tex_path TEXT NOT NULL,
        compiled_doc_id TEXT,
        page_count INTEGER,
        engine_used TEXT,
        model_used TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_tex_builds_doc ON tex_builds(doc_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_tex_builds_compiled ON tex_builds(compiled_doc_id);
    `);
    try {
      db.exec('ALTER TABLE tex_jobs ADD COLUMN figure_text_mode TEXT');
    } catch {
      // column already exists
    }
    // Backfill existing compiled rows from tex_jobs into tex_builds
    try {
      db.exec(`
        INSERT OR IGNORE INTO tex_builds (
          build_key, job_id, doc_id, pdf_path, source_type, arxiv_id, target_lang, mode,
          figure_text_mode, compiled_pdf_path, compiled_tex_path, compiled_doc_id,
          page_count, engine_used, model_used, updated_at
        )
        SELECT
          doc_id || '|' || COALESCE(compiled_mode, 'bilingual') || '|' || target_lang,
          job_id, doc_id, pdf_path, source_type, arxiv_id, target_lang, COALESCE(compiled_mode, 'bilingual'),
          COALESCE(figure_text_mode, 'keep'), compiled_pdf_path, COALESCE(compiled_tex_path, ''),
          compiled_doc_id, COALESCE(page_count, 0), COALESCE(engine_used, ''), model_used, updated_at
        FROM tex_jobs
        WHERE compiled_pdf_path IS NOT NULL AND compiled_pdf_path != ''
      `);

      // Sibling scan backfill: pre-existing tex_jobs rows only recorded the latest compiled_mode,
      // even when translated_pdfs/<doc_id>/ already contains both .bilingual.pdf and .zh.pdf.
      const distinctJobs = db
        .prepare(
          `SELECT job_id, doc_id, pdf_path, source_type, arxiv_id, target_lang, figure_text_mode, page_count, engine_used, model_used, updated_at
           FROM tex_jobs
           WHERE compiled_pdf_path IS NOT NULL AND compiled_pdf_path != ''
           ORDER BY updated_at DESC`,
        )
        .all() as Array<Record<string, unknown>>;
      const seenDocDirs = new Set<string>();
      const insertStmt = db.prepare(`
        INSERT OR IGNORE INTO tex_builds (
          build_key, job_id, doc_id, pdf_path, source_type, arxiv_id, target_lang, mode,
          figure_text_mode, compiled_pdf_path, compiled_tex_path, compiled_doc_id,
          page_count, engine_used, model_used, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const jobRow of distinctJobs) {
        const jDocId = String(jobRow.doc_id || '').trim();
        if (!jDocId || seenDocDirs.has(jDocId)) continue;
        seenDocDirs.add(jDocId);
        const docOutDir = path.join(this.outputsRoot, jDocId);
        if (!fs.existsSync(docOutDir)) continue;
        let entries: string[] = [];
        try {
          entries = fs.readdirSync(docOutDir);
        } catch {
          continue;
        }
        const jobTargetLang = String(jobRow.target_lang || 'zh-CN');
        for (const entry of entries) {
          const lower = entry.toLowerCase();
          let mode: TexCompileMode | null = null;
          let lang: string = jobTargetLang;
          if (lower.endsWith('.bilingual.pdf')) {
            mode = 'bilingual';
            lang = jobTargetLang || 'zh-CN';
          } else if (lower.endsWith('.zh.pdf')) {
            mode = 'replace';
            lang = 'zh-CN';
          } else if (lower.endsWith('.en.pdf')) {
            mode = 'replace';
            lang = 'en';
          }
          if (!mode) continue;
          const fullPdfPath = path.join(docOutDir, entry);
          const buildKey = `${jDocId}|${mode}|${lang}`;
          try {
            const existsRow = db
              .prepare('SELECT 1 FROM tex_builds WHERE build_key = ? LIMIT 1')
              .get(buildKey);
            if (existsRow) continue;
            const stat = fs.statSync(fullPdfPath);
            if (!stat.isFile() || stat.size === 0) continue;
            const compiledDocId = crypto
              .createHash('sha256')
              .update(fs.readFileSync(fullPdfPath))
              .digest('hex')
              .slice(0, 24);
            const candidateTexPath = fullPdfPath.replace(/\.pdf$/i, '.tex');
            const compiledTexPath = fs.existsSync(candidateTexPath) ? candidateTexPath : '';
            insertStmt.run(
              buildKey,
              String(jobRow.job_id),
              jDocId,
              String(jobRow.pdf_path || ''),
              String(jobRow.source_type || 'pdf_extract'),
              jobRow.arxiv_id ? String(jobRow.arxiv_id) : null,
              lang,
              mode,
              jobRow.figure_text_mode ? String(jobRow.figure_text_mode) : 'keep',
              fullPdfPath,
              compiledTexPath,
              compiledDocId,
              Number(jobRow.page_count || 0),
              String(jobRow.engine_used || ''),
              jobRow.model_used ? String(jobRow.model_used) : null,
              new Date(stat.mtimeMs).toISOString(),
            );
          } catch {
            // Skip unreadable/corrupt sibling file
          }
        }
      }
    } catch {
      // ignore backfill error
    }
    this.db = db;
    return db;
  }

  closeDb(): void {
    if (this.db) {
      try {
        this.db.close();
      } catch {
        // ignore close errors
      }
      this.db = null;
    }
  }

  migrateDocId(oldDocId: string, newDocId: string): void {
    const cleanOld = oldDocId.trim();
    const cleanNew = newDocId.trim();
    if (!cleanOld || !cleanNew || cleanOld === cleanNew) return;
    try {
      const db = this.ensureDb();
      db.prepare('UPDATE tex_jobs SET doc_id = ? WHERE doc_id = ?').run(cleanNew, cleanOld);
      db.prepare('UPDATE tex_jobs SET compiled_doc_id = ? WHERE compiled_doc_id = ?').run(cleanNew, cleanOld);
      db.prepare('UPDATE tex_builds SET doc_id = ? WHERE doc_id = ?').run(cleanNew, cleanOld);
      db.prepare('UPDATE tex_builds SET compiled_doc_id = ? WHERE compiled_doc_id = ?').run(cleanNew, cleanOld);
    } catch {
      // non-fatal
    }
  }

  private async runPipeline(args: string[], timeoutMs = 180_000): Promise<string> {
    if (!this.cachedPython) {
      this.cachedPython = await resolvePythonExecutable();
    }
    const script = findPipelineScript(this.pluginRoot);
    try {
      const { stdout } = await execFileAsync(this.cachedPython, [script, ...args], {
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
      });
      return stdout;
    } catch (err) {
      const e = err as { stdout?: string; stderr?: string; message?: string };
      const stdoutStr = (e.stdout || '').trim();
      const stderrStr = (e.stderr || '').trim();
      if (stdoutStr) {
        try {
          const parsed = JSON.parse(stdoutStr) as { ok?: boolean; logTail?: string };
          if (parsed && parsed.ok === false && parsed.logTail) {
            throw new Error(`XeLaTeX 编译失败：\n${parsed.logTail}`);
          }
        } catch (jsonErr) {
          if (jsonErr instanceof Error && jsonErr.message.startsWith('XeLaTeX 编译失败')) {
            throw jsonErr;
          }
        }
      }
      throw new Error(stderrStr || stdoutStr || e.message || 'TeX 处理管线执行失败');
    }
  }

  private resolvePdfPathFromDoc(docId?: string, explicitPath?: string): { docId: string; pdfPath: string; docName: string } {
    const cleanPath = explicitPath?.trim();
    if (cleanPath && fs.existsSync(cleanPath)) {
      return {
        docId: docId?.trim() || 'local',
        pdfPath: cleanPath,
        docName: path.basename(cleanPath),
      };
    }
    const cleanDoc = docId ? this.store.resolveLatestDocId(docId.trim()) : '';
    const rec = cleanDoc ? this.store.getDocById(cleanDoc) : undefined;
    if (!rec?.path || !fs.existsSync(rec.path)) {
      throw new Error(`找不到本地 PDF 文件路径 (docId=${cleanDoc || 'unknown'})，请确认 PDF 已从本机路径打开。`);
    }
    return { docId: rec.docId, pdfPath: rec.path, docName: rec.name };
  }

  async inspectSource(params: {
    docId?: string;
    pdfPath?: string;
    arxivIdOverride?: string;
  }): Promise<TexInspectResult> {
    const resolved = this.resolvePdfPathFromDoc(params.docId, params.pdfPath);
    const args = ['inspect', '--pdf', resolved.pdfPath];
    if (params.arxivIdOverride?.trim()) {
      args.push('--arxiv-id', params.arxivIdOverride.trim());
    }
    const raw = await this.runPipeline(args, 30_000);
    return JSON.parse(raw.trim()) as TexInspectResult;
  }

  private hydrateBuildRow(row: Record<string, unknown>): TexTranslateBuildResult | null {
    const pdfPath = String(row.compiled_pdf_path || '');
    const texPath = String(row.compiled_tex_path || '');
    if (!pdfPath || !fs.existsSync(pdfPath)) return null;
    return {
      ok: true,
      jobId: String(row.job_id),
      docId: String(row.doc_id),
      originalPdfPath: row.pdf_path ? String(row.pdf_path) : undefined,
      compiledDocId: row.compiled_doc_id ? String(row.compiled_doc_id) : undefined,
      compiledDocName: path.basename(pdfPath),
      pdfPath,
      texPath,
      pageCount: Number(row.page_count || 0),
      sourceType: String(row.source_type) as TexSourceType,
      arxivId: row.arxiv_id ? String(row.arxiv_id) : null,
      mode: String(row.mode || row.compiled_mode || 'bilingual') as TexCompileMode,
      figureTextMode: (row.figure_text_mode ? String(row.figure_text_mode) : 'keep') as FigureTextMode,
      targetLang: String(row.target_lang || 'zh-CN') as TranslateTargetLang,
      engineUsed: String(row.engine_used || ''),
      modelUsed: row.model_used ? String(row.model_used) : undefined,
      segmentCount: 0,
      translatedCount: 0,
      updatedAt: String(row.updated_at || ''),
    };
  }

  getLatestCompiledForDoc(docId: string): TexTranslateBuildResult | null {
    return this.getTexLinksForDoc(docId).latest;
  }

  listCompiledBuilds(): TexTranslateBuildResult[] {
    const db = this.ensureDb();
    const rows = db
      .prepare('SELECT * FROM tex_builds ORDER BY updated_at DESC')
      .all() as Array<Record<string, unknown>>;
    const out: TexTranslateBuildResult[] = [];
    for (const r of rows) {
      const hydrated = this.hydrateBuildRow(r);
      if (hydrated) out.push(hydrated);
    }
    return out;
  }

  getTexLinksForDoc(docId: string): TexLinksSummary {
    const cleanDoc = this.store.resolveLatestDocId(docId);
    const db = this.ensureDb();
    if (!cleanDoc) {
      return { isTranslatedDoc: false, builds: [], latest: null };
    }
    const directRows = db
      .prepare(
        `SELECT * FROM tex_builds
         WHERE doc_id = ? OR compiled_doc_id = ?
         ORDER BY updated_at DESC`,
      )
      .all(cleanDoc, cleanDoc) as Array<Record<string, unknown>>;

    const firstValid = directRows.map((r) => this.hydrateBuildRow(r)).find((x): x is TexTranslateBuildResult => Boolean(x));
    if (!firstValid) {
      return { isTranslatedDoc: false, builds: [], latest: null };
    }

    const origDocId = firstValid.docId;
    const allForOrigRows = db
      .prepare('SELECT * FROM tex_builds WHERE doc_id = ? ORDER BY updated_at DESC')
      .all(origDocId) as Array<Record<string, unknown>>;
    const builds: TexTranslateBuildResult[] = [];
    const seenModes = new Set<string>();
    for (const r of allForOrigRows) {
      const h = this.hydrateBuildRow(r);
      if (!h) continue;
      const key = `${h.mode}|${h.targetLang}`;
      if (seenModes.has(key)) continue;
      seenModes.add(key);
      builds.push(h);
    }

    const isTranslatedDoc = Boolean(
      firstValid.compiledDocId === cleanDoc ||
        builds.some((b) => b.compiledDocId === cleanDoc) ||
        cleanDoc !== origDocId,
    );
    const originalRec = this.store.getDocById(origDocId);
    const origPdfPath = originalRec?.path || firstValid.originalPdfPath;
    const origDocName = origPdfPath ? path.basename(origPdfPath) : originalRec?.name;

    return {
      isTranslatedDoc,
      originalDocId: origDocId,
      originalPdfPath: origPdfPath && fs.existsSync(origPdfPath) ? origPdfPath : origPdfPath,
      originalDocName: origDocName,
      builds,
      latest: builds[0] ?? firstValid,
    };
  }

  private getCachedTranslations(
    segments: TexPreparedSegment[],
    targetLang: TranslateTargetLang,
  ): Map<number, string> {
    const db = this.ensureDb();
    const stmt = db.prepare('SELECT translated_text FROM tex_segment_cache WHERE cache_key = ?');
    const hitMap = new Map<number, string>();
    for (const seg of segments) {
      const key = sha256Hex(`${targetLang}|${normalizeForHash(seg.maskedText)}`);
      const row = stmt.get(key) as { translated_text?: string } | undefined;
      if (row?.translated_text) {
        hitMap.set(seg.index, row.translated_text);
      }
    }
    return hitMap;
  }

  private putCachedTranslations(
    entries: Array<{ maskedText: string; translatedText: string }>,
    targetLang: TranslateTargetLang,
    engine: string,
    model?: string,
  ): void {
    if (entries.length === 0) return;
    const db = this.ensureDb();
    const now = new Date().toISOString();
    const stmt = db.prepare(`
      INSERT INTO tex_segment_cache (cache_key, target_lang, engine, model, source_text, translated_text, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(cache_key) DO UPDATE SET
        engine = excluded.engine,
        model = excluded.model,
        translated_text = excluded.translated_text,
        updated_at = excluded.updated_at
    `);
    for (const item of entries) {
      if (!item.translatedText.trim()) continue;
      const key = sha256Hex(`${targetLang}|${normalizeForHash(item.maskedText)}`);
      stmt.run(key, targetLang, engine, model ?? null, item.maskedText, item.translatedText, now);
    }
  }

  async prepareTexJob(params: {
    docId: string;
    arxivIdOverride?: string;
    pages?: string;
    targetLang?: TranslateTargetLang;
    figureTextMode?: FigureTextMode;
    forceRefresh?: boolean;
  }): Promise<TexPrepareResult> {
    const targetLang: TranslateTargetLang = params.targetLang ?? 'zh-CN';
    const figureTextMode: FigureTextMode = params.figureTextMode ?? 'keep';
    const resolved = this.resolvePdfPathFromDoc(params.docId);
    const pagesClean = (params.pages || 'all').trim();
    const jobSeed = `${resolved.docId}|${params.arxivIdOverride?.trim() || ''}|${pagesClean}|${figureTextMode}`;
    const jobId = `tex_${sha256Hex(jobSeed).slice(0, 12)}`;
    const workDir = path.join(this.jobsRoot, jobId);

    const args = [
      'prepare',
      '--pdf',
      resolved.pdfPath,
      '--work-dir',
      workDir,
      '--pages',
      pagesClean,
      '--figure-text-mode',
      figureTextMode,
    ];
    if (params.arxivIdOverride?.trim()) {
      args.push('--arxiv-id', params.arxivIdOverride.trim());
    }
    await this.runPipeline(args, 150_000);

    const manifestPath = path.join(workDir, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as TexManifestFile;

    const cached = params.forceRefresh
      ? new Map<number, string>()
      : this.getCachedTranslations(manifest.segments, targetLang);

    const uncachedSegments = manifest.segments
      .filter((s) => !cached.has(s.index))
      .map((s) => ({
        id: s.id,
        index: s.index,
        kind: s.kind,
        maskedText: s.maskedText,
      }));

    const db = this.ensureDb();
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO tex_jobs (job_id, doc_id, pdf_path, source_type, arxiv_id, target_lang, figure_text_mode, work_dir, manifest_path, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(job_id) DO UPDATE SET
        source_type = excluded.source_type,
        arxiv_id = excluded.arxiv_id,
        target_lang = excluded.target_lang,
        figure_text_mode = excluded.figure_text_mode,
        work_dir = excluded.work_dir,
        manifest_path = excluded.manifest_path,
        updated_at = excluded.updated_at
    `).run(
      jobId,
      resolved.docId,
      resolved.pdfPath,
      manifest.sourceType,
      manifest.arxivId ?? null,
      targetLang,
      figureTextMode,
      workDir,
      manifestPath,
      now,
    );

    return {
      jobId,
      docId: resolved.docId,
      sourceType: manifest.sourceType,
      arxivId: manifest.arxivId ?? null,
      fallbackReason: manifest.fallbackReason ?? null,
      targetLang,
      figureTextMode,
      segmentCount: manifest.segments.length,
      cachedCount: cached.size,
      uncachedCount: uncachedSegments.length,
      manifestPath,
      uncachedSegments,
    };
  }

  private async translateBatchViaCustomApi(
    batch: TexPreparedSegment[],
    targetLang: TranslateTargetLang,
    profile: QaModelProfile,
  ): Promise<Map<number, string>> {
    const sysPrompt = targetLang === 'zh-CN' ? TEX_SYSTEM_PROMPT_ZH : TEX_SYSTEM_PROMPT_EN;
    const body = batch
      .map((s) => `<<<SEG:${s.index}>>>\n${s.maskedText}\n<<<END:${s.index}>>>`)
      .join('\n\n');
    const userPrompt =
      targetLang === 'zh-CN'
        ? `请将以下 ${batch.length} 个 LaTeX 论文片段逐段翻译为学术中文。务必保留所有 [[TEX_k]] 占位符原样不变，并严格按 <<<SEG:编号>>> ... <<<END:编号>>> 格式输出：\n\n${body}`
        : `Translate the following ${batch.length} LaTeX segments into academic English, preserving all [[TEX_k]] tokens verbatim, formatted with <<<SEG:index>>> ... <<<END:index>>>:\n\n${body}`;

    const raw = await this.modelSettings.completePromptWithProfile({
      profile,
      systemPrompt: sysPrompt,
      userPrompt,
      temperature: 0.15,
    });

    const outMap = new Map<number, string>();
    const pat = /<<<SEG:(\d+)>>>\s*([\s\S]*?)\s*<<<END:\1>>>/g;
    let match: RegExpExecArray | null;
    while ((match = pat.exec(raw)) !== null) {
      const idx = Number(match[1]);
      const tr = stripOuterCodeFences(match[2] || '');
      if (tr) outMap.set(idx, tr);
    }

    if (outMap.size === 0 && batch.length === 1) {
      const cleaned = stripOuterCodeFences(raw);
      if (cleaned) outMap.set(batch[0].index, cleaned);
    }
    return outMap;
  }

  private resolveOutPdfPath(params: {
    docId: string;
    origPdfPath: string;
    mode: TexCompileMode;
    targetLang: TranslateTargetLang;
    saveAlongsidePdf?: boolean;
  }): string {
    const extTag = params.mode === 'bilingual' ? 'bilingual' : params.targetLang === 'zh-CN' ? 'zh' : 'en';
    const stem = path.basename(params.origPdfPath, path.extname(params.origPdfPath));
    const fileName = `${stem}.${extTag}.pdf`;
    if (params.saveAlongsidePdf) {
      const sidePath = path.join(path.dirname(params.origPdfPath), fileName);
      try {
        fs.accessSync(path.dirname(params.origPdfPath), fs.constants.W_OK);
        return sidePath;
      } catch {
        // Fallback to plugin data directory if original directory is read-only
      }
    }
    const dir = path.join(this.outputsRoot, params.docId);
    fs.mkdirSync(dir, { recursive: true });
    return path.join(dir, fileName);
  }

  async compilePreparedJob(params: {
    jobId: string;
    mode: TexCompileMode;
    translationsByIndex: Map<number, string>;
    engineUsed: string;
    modelUsed?: string;
    figureTextMode?: FigureTextMode;
    saveAlongsidePdf?: boolean;
  }): Promise<TexTranslateBuildResult> {
    const db = this.ensureDb();
    const row = db.prepare('SELECT * FROM tex_jobs WHERE job_id = ?').get(params.jobId) as Record<string, unknown> | undefined;
    if (!row) {
      throw new Error(`找不到 TeX 编译任务: ${params.jobId}`);
    }
    const workDir = String(row.work_dir);
    const manifestPath = String(row.manifest_path);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as TexManifestFile;
    const origPdfPath = String(row.pdf_path);
    const docId = String(row.doc_id);
    const targetLang = String(row.target_lang || 'zh-CN') as TranslateTargetLang;
    const figureTextMode: FigureTextMode =
      params.figureTextMode ??
      manifest.figureTextMode ??
      ((row.figure_text_mode ? String(row.figure_text_mode) : 'keep') as FigureTextMode);

    const jsonObj: Record<string, string> = {};
    for (const seg of manifest.segments) {
      const tr = params.translationsByIndex.get(seg.index);
      if (tr) {
        jsonObj[String(seg.index)] = tr;
      }
    }
    const trJsonPath = path.join(workDir, `translations_${params.mode}.json`);
    fs.writeFileSync(trJsonPath, JSON.stringify(jsonObj, null, 2), 'utf-8');

    const outPdfPath = this.resolveOutPdfPath({
      docId,
      origPdfPath,
      mode: params.mode,
      targetLang,
      saveAlongsidePdf: params.saveAlongsidePdf,
    });

    const stdout = await this.runPipeline(
      [
        'build',
        '--work-dir',
        workDir,
        '--translations-json',
        trJsonPath,
        '--mode',
        params.mode,
        '--figure-text-mode',
        figureTextMode,
        '--out-pdf',
        outPdfPath,
      ],
      360_000,
    );

    const parsed = JSON.parse(stdout.trim()) as {
      ok: boolean;
      pdfPath: string;
      texPath: string;
      pageCount: number;
      sourceType: TexSourceType;
      arxivId?: string | null;
      figureTextMode?: FigureTextMode;
      logTail?: string;
    };

    const compiledRecord = await this.store.registerLocalFile(parsed.pdfPath);
    const now = new Date().toISOString();

    db.prepare(`
      UPDATE tex_jobs
      SET compiled_mode = ?, compiled_pdf_path = ?, compiled_tex_path = ?, compiled_doc_id = ?,
          figure_text_mode = ?, page_count = ?, engine_used = ?, model_used = ?, updated_at = ?
      WHERE job_id = ?
    `).run(
      params.mode,
      parsed.pdfPath,
      parsed.texPath,
      compiledRecord.docId,
      figureTextMode,
      parsed.pageCount,
      params.engineUsed,
      params.modelUsed ?? null,
      now,
      params.jobId,
    );

    const buildKey = `${docId}|${params.mode}|${targetLang}`;
    db.prepare(`
      INSERT INTO tex_builds (
        build_key, job_id, doc_id, pdf_path, source_type, arxiv_id, target_lang, mode,
        figure_text_mode, compiled_pdf_path, compiled_tex_path, compiled_doc_id,
        page_count, engine_used, model_used, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(build_key) DO UPDATE SET
        job_id = excluded.job_id,
        figure_text_mode = excluded.figure_text_mode,
        compiled_pdf_path = excluded.compiled_pdf_path,
        compiled_tex_path = excluded.compiled_tex_path,
        compiled_doc_id = excluded.compiled_doc_id,
        page_count = excluded.page_count,
        engine_used = excluded.engine_used,
        model_used = excluded.model_used,
        updated_at = excluded.updated_at
    `).run(
      buildKey,
      params.jobId,
      docId,
      origPdfPath,
      manifest.sourceType,
      manifest.arxivId ?? null,
      targetLang,
      params.mode,
      figureTextMode,
      parsed.pdfPath,
      parsed.texPath,
      compiledRecord.docId,
      parsed.pageCount,
      params.engineUsed,
      params.modelUsed ?? null,
      now,
    );

    const result: TexTranslateBuildResult = {
      ok: parsed.ok,
      jobId: params.jobId,
      docId,
      originalPdfPath: origPdfPath,
      compiledDocId: compiledRecord.docId,
      compiledDocName: compiledRecord.name,
      pdfPath: parsed.pdfPath,
      texPath: parsed.texPath,
      pageCount: parsed.pageCount,
      sourceType: manifest.sourceType,
      arxivId: manifest.arxivId ?? null,
      fallbackReason: manifest.fallbackReason ?? null,
      mode: params.mode,
      figureTextMode,
      targetLang,
      engineUsed: params.engineUsed,
      modelUsed: params.modelUsed,
      segmentCount: manifest.segments.length,
      translatedCount: Object.keys(jsonObj).length,
      logTail: parsed.logTail,
      updatedAt: now,
    };

    if (result.ok && this.onCompiledHook) {
      try {
        await this.onCompiledHook(result);
      } catch {
        // Non-fatal library auto-link failure
      }
    }
    return result;
  }

  async runAutoTranslateAndCompile(params: {
    docId: string;
    mode: TexCompileMode;
    targetLang?: TranslateTargetLang;
    engine?: Exclude<TexTranslateEngine, 'agy_session'>;
    profileId?: string;
    arxivIdOverride?: string;
    pages?: string;
    figureTextMode?: FigureTextMode;
    forceRefresh?: boolean;
    saveAlongsidePdf?: boolean;
  }): Promise<TexTranslateBuildResult> {
    const targetLang: TranslateTargetLang = params.targetLang ?? 'zh-CN';
    const figureTextMode: FigureTextMode = params.figureTextMode ?? 'keep';
    const prep = await this.prepareTexJob({
      docId: params.docId,
      arxivIdOverride: params.arxivIdOverride,
      pages: params.pages,
      targetLang,
      figureTextMode,
      forceRefresh: params.forceRefresh,
    });

    const manifest = JSON.parse(fs.readFileSync(prep.manifestPath, 'utf-8')) as TexManifestFile;
    const translatedMap = params.forceRefresh
      ? new Map<number, string>()
      : this.getCachedTranslations(manifest.segments, targetLang);

    const remaining = manifest.segments.filter((s) => !translatedMap.has(s.index));
    const reqEngine = params.engine ?? 'auto';
    const settings = this.modelSettings.getSettings();
    const chosenProfile =
      (params.profileId ? settings.profiles.find((p) => p.id === params.profileId) : undefined) ??
      settings.profiles.find((p) => p.id === settings.activeProfileId) ??
      settings.profiles[0];

    const hasValidCustom = Boolean(chosenProfile && chosenProfile.apiKey?.trim());
    let engineUsed = 'free_mt';
    let modelUsed: string | undefined = 'Google GTX';

    if (remaining.length > 0) {
      if (reqEngine === 'custom_api' || (reqEngine === 'auto' && hasValidCustom)) {
        if (!chosenProfile || (!chosenProfile.apiKey?.trim() && reqEngine === 'custom_api')) {
          throw new Error('未配置可用的自定义翻译大模型 API Key，请在「翻译模型设置」中添加，或切换为「当前对话 AI 翻译 / Google 机翻」。');
        }
        if (chosenProfile && chosenProfile.apiKey?.trim()) {
          engineUsed = 'custom_api';
          modelUsed = chosenProfile.model;
          const newlyTranslated: Array<{ maskedText: string; translatedText: string }> = [];

          // Pack batches of up to 10 segments or ~5500 chars
          let batch: TexPreparedSegment[] = [];
          let batchChars = 0;
          const flushBatch = async (items: TexPreparedSegment[]) => {
            if (items.length === 0) return;
            const resMap = await this.translateBatchViaCustomApi(items, targetLang, chosenProfile);
            for (const item of items) {
              const tr = resMap.get(item.index);
              if (tr) {
                translatedMap.set(item.index, tr);
                newlyTranslated.push({ maskedText: item.maskedText, translatedText: tr });
              }
            }
          };

          for (const seg of remaining) {
            if (batch.length >= 10 || (batch.length > 0 && batchChars + seg.maskedText.length > 5500)) {
              await flushBatch(batch);
              batch = [];
              batchChars = 0;
            }
            batch.push(seg);
            batchChars += seg.maskedText.length;
          }
          await flushBatch(batch);

          // Single fallback pass for any dropped items
          const stillMissing = remaining.filter((s) => !translatedMap.has(s.index));
          for (const seg of stillMissing) {
            try {
              const singleMap = await this.translateBatchViaCustomApi([seg], targetLang, chosenProfile);
              const tr = singleMap.get(seg.index);
              if (tr) {
                translatedMap.set(seg.index, tr);
                newlyTranslated.push({ maskedText: seg.maskedText, translatedText: tr });
              }
            } catch {
              // keep English fallback on failed segment rather than aborting whole compilation
            }
          }
          this.putCachedTranslations(newlyTranslated, targetLang, engineUsed, modelUsed);
        }
      }

      // Free MT path (explicit free_mt or auto without API key)
      const stillPending = remaining.filter((s) => !translatedMap.has(s.index));
      if (stillPending.length > 0 && (reqEngine === 'free_mt' || (reqEngine === 'auto' && engineUsed !== 'custom_api'))) {
        engineUsed = 'free_mt';
        modelUsed = 'Google GTX';
        const newlyTranslated: Array<{ maskedText: string; translatedText: string }> = [];
        const concurrency = 4;
        for (let i = 0; i < stillPending.length; i += concurrency) {
          const slice = stillPending.slice(i, i + concurrency);
          const results = await Promise.all(
            slice.map(async (seg) => {
              try {
                const tr = await translateFreeGoogleGtx(seg.maskedText, targetLang);
                return { seg, tr };
              } catch {
                return { seg, tr: '' };
              }
            }),
          );
          for (const { seg, tr } of results) {
            if (tr) {
              translatedMap.set(seg.index, tr);
              newlyTranslated.push({ maskedText: seg.maskedText, translatedText: tr });
            }
          }
        }
        this.putCachedTranslations(newlyTranslated, targetLang, engineUsed, modelUsed);
      }
    } else if (reqEngine === 'custom_api' && chosenProfile) {
      engineUsed = 'cache (custom_api)';
      modelUsed = chosenProfile.model;
    }

    return this.compilePreparedJob({
      jobId: prep.jobId,
      mode: params.mode,
      translationsByIndex: translatedMap,
      engineUsed,
      modelUsed,
      figureTextMode,
      saveAlongsidePdf: params.saveAlongsidePdf,
    });
  }

  async saveManualTexTranslationsAndCompile(params: {
    jobId: string;
    mode?: TexCompileMode;
    figureTextMode?: FigureTextMode;
    saveAlongsidePdf?: boolean;
    items: Array<{ index?: number; segmentId?: string; translatedText: string }>;
  }): Promise<TexTranslateBuildResult> {
    const db = this.ensureDb();
    const row = db.prepare('SELECT * FROM tex_jobs WHERE job_id = ?').get(params.jobId) as Record<string, unknown> | undefined;
    if (!row) {
      throw new Error(`找不到 TeX 编译任务: ${params.jobId}`);
    }
    const manifestPath = String(row.manifest_path);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as TexManifestFile;
    const targetLang = String(row.target_lang || 'zh-CN') as TranslateTargetLang;

    const mapById = new Map<string, TexPreparedSegment>();
    const mapByIndex = new Map<number, TexPreparedSegment>();
    for (const s of manifest.segments) {
      mapById.set(s.id, s);
      mapByIndex.set(s.index, s);
    }

    const translationsMap = this.getCachedTranslations(manifest.segments, targetLang);
    const toCache: Array<{ maskedText: string; translatedText: string }> = [];

    for (const item of params.items) {
      const tr = item.translatedText.trim();
      if (!tr) continue;
      let seg: TexPreparedSegment | undefined;
      if (typeof item.index === 'number') {
        seg = mapByIndex.get(item.index);
      }
      if (!seg && item.segmentId) {
        const cleanId = item.segmentId.trim();
        seg = mapById.get(cleanId);
        if (!seg && /^\d+$/.test(cleanId)) {
          seg = mapByIndex.get(Number(cleanId));
        }
        if (!seg && cleanId.startsWith('seg_')) {
          seg = mapByIndex.get(Number(cleanId.slice(4)));
        }
      }
      if (!seg) continue;
      translationsMap.set(seg.index, tr);
      toCache.push({ maskedText: seg.maskedText, translatedText: tr });
    }

    this.putCachedTranslations(toCache, targetLang, 'agy_session', 'Antigravity AI');

    return this.compilePreparedJob({
      jobId: params.jobId,
      mode: params.mode ?? 'bilingual',
      translationsByIndex: translationsMap,
      engineUsed: 'agy_session',
      modelUsed: 'Antigravity AI',
      figureTextMode: params.figureTextMode,
      saveAlongsidePdf: params.saveAlongsidePdf,
    });
  }
}
