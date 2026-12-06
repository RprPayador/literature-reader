import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ModelSettingsStore } from './modelSettingsStore.js';
import type {
  BilingualSegmentInput,
  BilingualTranslationEntry,
  QaModelProfile,
  TranslateEngineMode,
  TranslateTargetLang,
} from './types.js';

const TRANSLATION_SYSTEM_PROMPT_ZH =
  '你是严谨的学术文献与工程报告双语翻译专家。请将英文段落准确、流畅地翻译为专业简体中文：\n' +
  '1) 保留数学公式、变量符号、LaTeX 表达式、文献引用编号（如 [1]、(Keetha et al., 2024)）和关键专有名词（可首次在括号内保留英文缩写）；\n' +
  '2) 译文紧贴学术论文行文习惯，不省略细节，不自行发挥或添加解释；\n' +
  '3) 严格按照输入要求的输出格式返回结果。';

const TRANSLATION_SYSTEM_PROMPT_EN =
  'You are a scholarly academic translator. Translate the Chinese text accurately and idiomatically into concise academic English, ' +
  'preserving technical terms, citations, symbols, and formatting without adding extra commentary.';

function sha256Hex(raw: string): string {
  return crypto.createHash('sha256').update(raw, 'utf-8').digest('hex');
}

function normalizeSourceForHash(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function sanitizeDocId(raw: string): string {
  return (raw || '').replace(/[^a-zA-Z0-9_-]/g, '');
}

function detectLikelyChinese(text: string): boolean {
  const cjk = (text.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const latin = (text.match(/[A-Za-z]/g) ?? []).length;
  return cjk > latin * 0.35;
}

export class TranslationStore {
  private readonly dbPath: string;
  private db: DatabaseSync | null = null;

  constructor(
    private readonly dataDir: string,
    private readonly modelSettings: ModelSettingsStore,
  ) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.dbPath = path.join(dataDir, 'translations.sqlite');
  }

  private ensureDb(): DatabaseSync {
    if (this.db) return this.db;
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    const db = new DatabaseSync(this.dbPath);
    db.exec(`
      PRAGMA journal_mode = WAL;

      CREATE TABLE IF NOT EXISTS translation_cache (
        cache_key TEXT PRIMARY KEY,
        source_hash TEXT NOT NULL,
        target_lang TEXT NOT NULL,
        engine TEXT NOT NULL,
        model TEXT,
        source_text TEXT NOT NULL,
        translated_text TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS bilingual_segments (
        doc_id TEXT NOT NULL,
        page INTEGER NOT NULL,
        segment_id TEXT NOT NULL,
        target_lang TEXT NOT NULL,
        source_hash TEXT NOT NULL,
        source_text TEXT NOT NULL,
        translated_text TEXT NOT NULL,
        engine TEXT NOT NULL,
        model TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (doc_id, page, segment_id, target_lang)
      );

      CREATE INDEX IF NOT EXISTS idx_bilingual_doc_page
        ON bilingual_segments(doc_id, page, target_lang);
    `);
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

  migrateDocId(oldDocId: string, newDocId: string): number {
    const cleanOld = sanitizeDocId(oldDocId);
    const cleanNew = sanitizeDocId(newDocId);
    if (!cleanOld || !cleanNew || cleanOld === cleanNew) return 0;
    const db = this.ensureDb();
    const res = db
      .prepare(`UPDATE OR IGNORE bilingual_segments SET doc_id = ? WHERE doc_id = ?`)
      .run(cleanNew, cleanOld);
    return Number(res.changes ?? 0);
  }

  getPageTranslations(
    docId: string,
    page: number,
    targetLang: TranslateTargetLang = 'zh-CN',
  ): BilingualTranslationEntry[] {
    const cleanDoc = sanitizeDocId(docId);
    if (!cleanDoc) return [];
    const db = this.ensureDb();
    const rows = db
      .prepare(
        `SELECT doc_id, page, segment_id, source_text, translated_text, target_lang, engine, model, updated_at
         FROM bilingual_segments
         WHERE doc_id = ? AND page = ? AND target_lang = ?
         ORDER BY rowid ASC`,
      )
      .all(cleanDoc, page, targetLang) as Array<{
      doc_id: string;
      page: number;
      segment_id: string;
      source_text: string;
      translated_text: string;
      target_lang: TranslateTargetLang;
      engine: string;
      model: string | null;
      updated_at: string;
    }>;

    return rows.map((r) => ({
      docId: r.doc_id,
      page: r.page,
      segmentId: r.segment_id,
      sourceText: r.source_text,
      translatedText: r.translated_text,
      targetLang: r.target_lang,
      engine: r.engine,
      model: r.model ?? undefined,
      cached: true,
      updatedAt: r.updated_at,
    }));
  }

  clearPageTranslations(docId: string, page?: number, targetLang?: TranslateTargetLang): number {
    const cleanDoc = sanitizeDocId(docId);
    if (!cleanDoc) return 0;
    const db = this.ensureDb();
    if (page !== undefined && targetLang) {
      const r = db
        .prepare(`DELETE FROM bilingual_segments WHERE doc_id = ? AND page = ? AND target_lang = ?`)
        .run(cleanDoc, page, targetLang);
      return Number(r.changes ?? 0);
    }
    if (page !== undefined) {
      const r = db
        .prepare(`DELETE FROM bilingual_segments WHERE doc_id = ? AND page = ?`)
        .run(cleanDoc, page);
      return Number(r.changes ?? 0);
    }
    const r = db.prepare(`DELETE FROM bilingual_segments WHERE doc_id = ?`).run(cleanDoc);
    return Number(r.changes ?? 0);
  }

  saveManualTranslations(params: {
    docId: string;
    page: number;
    targetLang?: TranslateTargetLang;
    items: Array<{
      segmentId: string;
      sourceText: string;
      translatedText: string;
      model?: string;
    }>;
  }): BilingualTranslationEntry[] {
    const cleanDoc = sanitizeDocId(params.docId);
    const targetLang: TranslateTargetLang = params.targetLang === 'en' ? 'en' : 'zh-CN';
    const db = this.ensureDb();
    const now = new Date().toISOString();
    const saved: BilingualTranslationEntry[] = [];

    const insertSeg = db.prepare(
      `INSERT INTO bilingual_segments
        (doc_id, page, segment_id, target_lang, source_hash, source_text, translated_text, engine, model, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(doc_id, page, segment_id, target_lang) DO UPDATE SET
        source_hash = excluded.source_hash,
        source_text = excluded.source_text,
        translated_text = excluded.translated_text,
        engine = excluded.engine,
        model = excluded.model,
        updated_at = excluded.updated_at`,
    );
    const insertCache = db.prepare(
      `INSERT INTO translation_cache
        (cache_key, source_hash, target_lang, engine, model, source_text, translated_text, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(cache_key) DO UPDATE SET
        translated_text = excluded.translated_text,
        model = excluded.model,
        updated_at = excluded.updated_at`,
    );

    for (const item of params.items) {
      const src = item.sourceText.trim();
      const dst = item.translatedText.trim();
      if (!dst) continue;
      const sourceHash = sha256Hex(normalizeSourceForHash(src));
      const model = item.model?.trim() || 'agy-session';
      insertSeg.run(
        cleanDoc,
        params.page,
        item.segmentId,
        targetLang,
        sourceHash,
        src,
        dst,
        'agy_session',
        model,
        now,
      );
      insertCache.run(
        `${sourceHash}:${targetLang}:agy_session`,
        sourceHash,
        targetLang,
        'agy_session',
        model,
        src,
        dst,
        now,
      );
      saved.push({
        docId: cleanDoc,
        page: params.page,
        segmentId: item.segmentId,
        sourceText: src,
        translatedText: dst,
        targetLang,
        engine: 'agy_session',
        model,
        cached: false,
        updatedAt: now,
      });
    }

    return saved;
  }

  async translateSegments(params: {
    docId: string;
    page: number;
    segments: BilingualSegmentInput[];
    targetLang?: TranslateTargetLang;
    engine?: TranslateEngineMode;
    profileId?: string;
    forceRefresh?: boolean;
    snapshotBase64?: string | null;
  }): Promise<{
    entries: BilingualTranslationEntry[];
    engineUsed: 'custom_api' | 'free_mt';
    modelUsed?: string;
    cachedHits: number;
    newlyTranslated: number;
  }> {
    const cleanDoc = sanitizeDocId(params.docId) || 'selection';
    const targetLang: TranslateTargetLang = params.targetLang === 'en' ? 'en' : 'zh-CN';
    const requestedEngine: TranslateEngineMode = params.engine ?? 'auto';
    const profile = this.modelSettings.getActiveProfile(params.profileId);

    let effectiveEngine: 'custom_api' | 'free_mt';
    if (requestedEngine === 'custom_api') {
      if (!profile) {
        throw new Error('尚未配置自定义 LLM API。请先在「翻译模型设置」添加模型，或切换为「免配直译」。');
      }
      effectiveEngine = 'custom_api';
    } else if (requestedEngine === 'free_mt') {
      effectiveEngine = 'free_mt';
    } else {
      effectiveEngine = profile ? 'custom_api' : 'free_mt';
    }

    const db = this.ensureDb();
    const now = new Date().toISOString();
    const resultsMap = new Map<string, BilingualTranslationEntry>();
    const pending: Array<{ index: number; segment: BilingualSegmentInput; sourceHash: string }> = [];
    let cachedHits = 0;

    // 1. Check persisted cache when not forceRefresh
    const cacheStmt = db.prepare(
      `SELECT translated_text, engine, model, updated_at FROM translation_cache WHERE cache_key = ?`,
    );
    const pageSegStmt = db.prepare(
      `SELECT source_hash, translated_text, engine, model, updated_at
       FROM bilingual_segments
       WHERE doc_id = ? AND page = ? AND segment_id = ? AND target_lang = ?`,
    );

    for (let i = 0; i < params.segments.length; i++) {
      const seg = params.segments[i];
      const text = seg.text.trim();
      const sourceHash = sha256Hex(normalizeSourceForHash(text));

      if (!params.forceRefresh && !params.snapshotBase64 && text) {
        const segRow = pageSegStmt.get(cleanDoc, params.page, seg.segmentId, targetLang) as
          | { source_hash: string; translated_text: string; engine: string; model: string | null; updated_at: string }
          | undefined;
        if (segRow && segRow.source_hash === sourceHash && segRow.translated_text.trim()) {
          cachedHits++;
          resultsMap.set(seg.segmentId, {
            docId: cleanDoc,
            page: params.page,
            segmentId: seg.segmentId,
            sourceText: text,
            translatedText: segRow.translated_text,
            targetLang,
            engine: segRow.engine,
            model: segRow.model ?? undefined,
            cached: true,
            updatedAt: segRow.updated_at,
          });
          continue;
        }

        const cacheKey = `${sourceHash}:${targetLang}:${effectiveEngine}`;
        const cacheRow = cacheStmt.get(cacheKey) as
          | { translated_text: string; engine: string; model: string | null; updated_at: string }
          | undefined;
        if (cacheRow && cacheRow.translated_text.trim()) {
          cachedHits++;
          resultsMap.set(seg.segmentId, {
            docId: cleanDoc,
            page: params.page,
            segmentId: seg.segmentId,
            sourceText: text,
            translatedText: cacheRow.translated_text,
            targetLang,
            engine: cacheRow.engine,
            model: cacheRow.model ?? undefined,
            cached: true,
            updatedAt: cacheRow.updated_at,
          });
          continue;
        }
      }

      pending.push({ index: i, segment: seg, sourceHash });
    }

    // 2. Translate uncached items in clean batches
    let newlyTranslated = 0;
    const modelUsed = effectiveEngine === 'custom_api' ? profile?.model : 'free-mt';

    if (pending.length > 0) {
      const translatedPairs = new Map<string, string>();
      if (effectiveEngine === 'custom_api' && profile) {
        const chunks = chunkArray(pending, 6);
        for (const chunk of chunks) {
          const mapOut = await this.translateChunkWithProfile({
            profile,
            items: chunk.map((c) => c.segment),
            targetLang,
            snapshotBase64: pending.length === 1 ? params.snapshotBase64 : undefined,
          });
          for (const [k, v] of mapOut.entries()) {
            translatedPairs.set(k, v);
          }
        }
      } else {
        // Free MT (Google Translate unauthenticated web endpoint -> MyMemory fallback)
        await mapWithConcurrency(pending, 3, async (item) => {
          const text = item.segment.text.trim();
          if (!text) return;
          const out = await this.translateTextFreeMt(text, targetLang);
          translatedPairs.set(item.segment.segmentId, out);
        });
      }

      const upsertSeg = db.prepare(
        `INSERT INTO bilingual_segments
          (doc_id, page, segment_id, target_lang, source_hash, source_text, translated_text, engine, model, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(doc_id, page, segment_id, target_lang) DO UPDATE SET
          source_hash = excluded.source_hash,
          source_text = excluded.source_text,
          translated_text = excluded.translated_text,
          engine = excluded.engine,
          model = excluded.model,
          updated_at = excluded.updated_at`,
      );
      const upsertCache = db.prepare(
        `INSERT INTO translation_cache
          (cache_key, source_hash, target_lang, engine, model, source_text, translated_text, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(cache_key) DO UPDATE SET
          translated_text = excluded.translated_text,
          model = excluded.model,
          updated_at = excluded.updated_at`,
      );

      for (const item of pending) {
        const translatedText = translatedPairs.get(item.segment.segmentId)?.trim();
        if (!translatedText) continue;
        newlyTranslated++;
        const src = item.segment.text.trim();
        if (cleanDoc !== 'selection') {
          upsertSeg.run(
            cleanDoc,
            params.page,
            item.segment.segmentId,
            targetLang,
            item.sourceHash,
            src,
            translatedText,
            effectiveEngine,
            modelUsed ?? null,
            now,
          );
        }
        upsertCache.run(
          `${item.sourceHash}:${targetLang}:${effectiveEngine}`,
          item.sourceHash,
          targetLang,
          effectiveEngine,
          modelUsed ?? null,
          src,
          translatedText,
          now,
        );
        resultsMap.set(item.segment.segmentId, {
          docId: cleanDoc,
          page: params.page,
          segmentId: item.segment.segmentId,
          sourceText: src,
          translatedText,
          targetLang,
          engine: effectiveEngine,
          model: modelUsed,
          cached: false,
          updatedAt: now,
        });
      }
    }

    const ordered = params.segments
      .map((s) => resultsMap.get(s.segmentId))
      .filter((x): x is BilingualTranslationEntry => Boolean(x));

    return {
      entries: ordered,
      engineUsed: effectiveEngine,
      modelUsed,
      cachedHits,
      newlyTranslated,
    };
  }

  private async translateChunkWithProfile(params: {
    profile: QaModelProfile;
    items: BilingualSegmentInput[];
    targetLang: TranslateTargetLang;
    snapshotBase64?: string | null;
  }): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const sysPrompt = params.targetLang === 'en' ? TRANSLATION_SYSTEM_PROMPT_EN : TRANSLATION_SYSTEM_PROMPT_ZH;
    const langDesc = params.targetLang === 'en' ? '地道流畅的学术英文' : '准确流畅的学术简体中文';

    if (params.items.length === 1) {
      const single = params.items[0];
      const userPrompt = single.text.trim()
        ? `请将以下内容翻译为${langDesc}，仅输出译文正文，不要加前后导语：\n\n${single.text.trim()}`
        : `请识别截图中的公式、图表或文字，并将其翻译/转写为${langDesc}（保留关键公式与术语原貌）。`;
      const reply = await this.modelSettings.completePromptWithProfile({
        profile: params.profile,
        systemPrompt: sysPrompt,
        userPrompt,
        snapshotBase64: params.snapshotBase64,
        temperature: 0.15,
      });
      out.set(single.segmentId, reply.trim());
      return out;
    }

    const packed = params.items
      .map((it, idx) => `<<<SEG:${idx}>>>\n${it.text.trim()}\n<<<END:${idx}>>>`)
      .join('\n\n');
    const batchPrompt =
      `请将下列 ${params.items.length} 个带编号标记的学术段落逐一翻译为${langDesc}。\n` +
      `必须严格保留对应的 <<<SEG:i>>> 和 <<<END:i>>> 标记包裹每一段译文，不要合并或遗漏段落：\n\n${packed}`;

    const reply = await this.modelSettings.completePromptWithProfile({
      profile: params.profile,
      systemPrompt: sysPrompt,
      userPrompt: batchPrompt,
      temperature: 0.15,
    });

    for (let i = 0; i < params.items.length; i++) {
      const re = new RegExp(`<<<SEG:${i}>>>\\s*([\\s\\S]*?)\\s*<<<END:${i}>>>`, 'm');
      const match = reply.match(re);
      if (match?.[1]?.trim()) {
        out.set(params.items[i].segmentId, match[1].trim());
      }
    }

    // Fallback per-segment if batch markers were incomplete
    if (out.size < params.items.length) {
      for (const item of params.items) {
        if (out.has(item.segmentId)) continue;
        const text = item.text.trim();
        if (!text) continue;
        const replySingle = await this.modelSettings.completePromptWithProfile({
          profile: params.profile,
          systemPrompt: sysPrompt,
          userPrompt: `请将以下段落翻译为${langDesc}，仅输出译文：\n\n${text}`,
          temperature: 0.15,
        });
        out.set(item.segmentId, replySingle.trim());
      }
    }

    return out;
  }

  private async translateTextFreeMt(text: string, targetLang: TranslateTargetLang): Promise<string> {
    const clean = text.trim();
    if (!clean) return '';

    if (targetLang === 'zh-CN') {
      const headingGlossary: Record<string, string> = {
        abstract: '摘要',
        introduction: '引言',
        'related work': '相关工作',
        methodology: '方法论',
        methods: '方法',
        experiments: '实验',
        evaluation: '实验评估',
        discussion: '讨论',
        conclusion: '结论',
        conclusions: '结论',
        acknowledgements: '致谢',
        acknowledgments: '致谢',
        references: '参考文献',
        'index terms': '关键词',
      };
      const normalizedKey = clean.toLowerCase().replace(/[:.\s]+$/g, '');
      if (headingGlossary[normalizedKey]) {
        return headingGlossary[normalizedKey];
      }
    }

    const tl = targetLang === 'en' ? 'en' : 'zh-CN';
    const pieces = splitForMt(clean, 2400);
    const translatedPieces: string[] = [];

    for (const piece of pieces) {
      const url =
        `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(tl)}&dt=t&q=` +
        encodeURIComponent(piece);
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 12_000);
        try {
          const resp = await fetch(url, { signal: controller.signal });
          if (resp.ok) {
            const data = (await resp.json()) as unknown;
            if (Array.isArray(data) && Array.isArray(data[0])) {
              const joined = (data[0] as unknown[])
                .map((seg) => (Array.isArray(seg) && typeof seg[0] === 'string' ? seg[0] : ''))
                .join('')
                .trim();
              if (joined) {
                translatedPieces.push(joined);
                continue;
              }
            }
          }
        } finally {
          clearTimeout(timer);
        }
      } catch {
        // Fallback to MyMemory below
      }

      // Secondary fallback: MyMemory (max ~500 chars per request; split cleanly)
      const srcLang = detectLikelyChinese(piece) ? 'zh-CN' : 'en';
      if (srcLang === tl) {
        translatedPieces.push(piece);
        continue;
      }
      const subChunks = splitForMt(piece, 450);
      const mmParts: string[] = [];
      for (const sub of subChunks) {
        const mmUrl = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(sub)}&langpair=${encodeURIComponent(`${srcLang}|${tl}`)}`;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 12_000);
        try {
          const resp = await fetch(mmUrl, { signal: controller.signal });
          if (!resp.ok) {
            throw new Error(`HTTP ${resp.status}`);
          }
          const data = (await resp.json()) as { responseData?: { translatedText?: string } };
          const txt = data.responseData?.translatedText?.trim();
          if (!txt) throw new Error('Empty translation');
          mmParts.push(txt);
        } catch (err) {
          throw new Error(
            `免配翻译接口暂时不可达（${err instanceof Error ? err.message : String(err)}）。请在「翻译模型设置」配置自定义模型，或点击「交由对话翻译」。`,
          );
        } finally {
          clearTimeout(timer);
        }
      }
      translatedPieces.push(mmParts.join(''));
    }

    return translatedPieces.join('\n');
  }
}

function splitForMt(text: string, maxLen: number): string[] {
  if (text.length <= maxLen) return [text];
  const parts: string[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    if (cursor + maxLen >= text.length) {
      parts.push(text.slice(cursor));
      break;
    }
    const slice = text.slice(cursor, cursor + maxLen);
    const breakIdx = Math.max(slice.lastIndexOf('. '), slice.lastIndexOf('。'), slice.lastIndexOf('\n'));
    const step = breakIdx > maxLen * 0.4 ? breakIdx + 1 : maxLen;
    parts.push(text.slice(cursor, cursor + step).trim());
    cursor += step;
  }
  return parts.filter(Boolean);
}

function chunkArray<T>(arr: T[], size: number): T[][] {
  const res: T[][] = [];
  for (let i = 0; i < arr.length; i += size) {
    res.push(arr.slice(i, i + size));
  }
  return res;
}

async function mapWithConcurrency<T>(items: T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
  let idx = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (idx < items.length) {
      const current = items[idx++];
      await worker(current);
    }
  });
  await Promise.all(runners);
}
