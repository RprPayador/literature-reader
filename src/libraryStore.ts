import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  buildAllCitations,
  formatCitationList,
  generateBaseCitationKey,
} from './citationFormatter.js';
import type { PdfStore } from './store.js';
import type {
  CitationFormat,
  LitAttachment,
  LitCollection,
  LitCreator,
  LitDuplicateGroup,
  LitItem,
  LitItemDetail,
  LitItemType,
  LitLibraryConfig,
  LitNote,
  LitOverviewResult,
  LitReadStatus,
  LitRelatedItem,
  LitSavedSearch,
  LitSearchCriteria,
  LitSortField,
  LitTag,
  TexCompileMode,
  TranslateTargetLang,
} from './types.js';

export interface CreateLitItemInput {
  itemType?: LitItemType;
  title: string;
  creators?: LitCreator[];
  year?: string;
  date?: string;
  publicationTitle?: string;
  volume?: string;
  issue?: string;
  pages?: string;
  publisher?: string;
  doi?: string;
  arxivId?: string;
  url?: string;
  abstractNote?: string;
  isbn?: string;
  issn?: string;
  language?: string;
  citationKey?: string;
  readStatus?: LitReadStatus;
  rating?: number;
  starred?: boolean;
  extra?: string;
  zoteroKey?: string;
  collectionIds?: string[];
  tags?: string[];
  sourcePdfPath?: string;
  copyPdf?: boolean;
}

export interface UpdateLitItemInput {
  itemType?: LitItemType;
  title?: string;
  creators?: LitCreator[];
  year?: string;
  date?: string;
  publicationTitle?: string;
  volume?: string;
  issue?: string;
  pages?: string;
  publisher?: string;
  doi?: string;
  arxivId?: string;
  url?: string;
  abstractNote?: string;
  isbn?: string;
  issn?: string;
  language?: string;
  citationKey?: string;
  readStatus?: LitReadStatus;
  rating?: number;
  starred?: boolean;
  extra?: string;
  collectionIds?: string[];
  tags?: string[];
}

export interface SearchLitItemsInput extends LitSearchCriteria {
  year?: string;
  savedSearchId?: string;
  includeDeleted?: boolean;
  limit?: number;
}

const VALID_ITEM_TYPES = new Set<LitItemType>([
  'journalArticle',
  'conferencePaper',
  'bookSection',
  'book',
  'thesis',
  'preprint',
  'report',
  'webpage',
  'misc',
]);

function normalizeItemType(raw?: string): LitItemType {
  if (raw && VALID_ITEM_TYPES.has(raw as LitItemType)) {
    return raw as LitItemType;
  }
  return 'misc';
}

function defaultProductionLibraryRoot(): string {
  if (process.platform === 'win32' && fs.existsSync('D:\\')) {
    return 'D:\\Literature';
  }
  return path.join(os.homedir(), 'Documents', 'Literature');
}

export function detectDefaultZoteroDbPath(): string | null {
  const candidate = path.join(os.homedir(), 'Zotero', 'zotero.sqlite');
  return fs.existsSync(candidate) ? candidate : null;
}

function sanitizeFilenamePart(raw: string, maxLen: number): string {
  const cleaned = raw
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s]+|[.\s]+$/g, '');
  if (!cleaned) return '';
  return cleaned.slice(0, maxLen).trim();
}

export function buildCanonicalPdfFilename(item: {
  year?: string;
  date?: string;
  creators?: LitCreator[];
  title: string;
}): string {
  const year = (item.year || item.date || '').match(/\d{4}/)?.[0] || '0000';
  const firstAuthor = item.creators?.find((c) => c.creatorType === 'author') ?? item.creators?.[0];
  const authorRaw = firstAuthor ? firstAuthor.lastName || firstAuthor.firstName : 'Unknown';
  const authorPart = sanitizeFilenamePart(authorRaw, 24).replace(/\s+/g, '') || 'Unknown';
  const titlePart = sanitizeFilenamePart(item.title, 72) || 'Untitled';
  return `${year}_${authorPart}_${titlePart}.pdf`;
}

function computeFileSha256PrefixSync(filePath: string): string {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(256 * 1024);
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex').slice(0, 24);
}

function shortId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(5).toString('hex')}`;
}

function normalizeTitleForDup(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]/g, '');
}

export class LibraryStore {
  private readonly configPath: string;
  private config: LitLibraryConfig;
  private db: DatabaseSync | null = null;

  constructor(
    private readonly dataDir: string,
    private readonly pdfStore: PdfStore,
    explicitLibraryRoot?: string,
  ) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.configPath = path.join(dataDir, 'library-config.json');

    const defaultDataDir = path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'pdf-reader');
    const isCustomDataDir = path.resolve(dataDir).toLowerCase() !== path.resolve(defaultDataDir).toLowerCase();

    const loaded = this.readConfigFile();
    const defaultRoot = explicitLibraryRoot
      ? path.resolve(explicitLibraryRoot)
      : process.env.PDF_READER_LIBRARY_ROOT
        ? path.resolve(process.env.PDF_READER_LIBRARY_ROOT)
        : loaded?.libraryRoot
          ? path.resolve(loaded.libraryRoot)
          : isCustomDataDir
            ? path.join(dataDir, 'library')
            : defaultProductionLibraryRoot();

    this.config = {
      libraryRoot: defaultRoot,
      zoteroDbPath: loaded?.zoteroDbPath,
      defaultCitationFormat: loaded?.defaultCitationFormat ?? 'bibtex',
    };
  }

  private readConfigFile(): LitLibraryConfig | null {
    try {
      if (fs.existsSync(this.configPath)) {
        const parsed = JSON.parse(fs.readFileSync(this.configPath, 'utf-8')) as Partial<LitLibraryConfig>;
        if (parsed.libraryRoot) {
          return {
            libraryRoot: parsed.libraryRoot,
            zoteroDbPath: parsed.zoteroDbPath,
            defaultCitationFormat: parsed.defaultCitationFormat,
          };
        }
      }
    } catch {
      // Ignore corrupt config file
    }
    return null;
  }

  private saveConfigFile(): void {
    const tmp = `${this.configPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.config, null, 2), 'utf-8');
    fs.renameSync(tmp, this.configPath);
  }

  getConfig(): LitLibraryConfig {
    return { ...this.config };
  }

  getPdfsDir(): string {
    return path.join(this.config.libraryRoot, 'pdfs');
  }

  getDbPath(): string {
    return path.join(this.config.libraryRoot, 'library.sqlite');
  }

  private ensureDb(): DatabaseSync {
    if (this.db) return this.db;
    fs.mkdirSync(this.config.libraryRoot, { recursive: true });
    fs.mkdirSync(this.getPdfsDir(), { recursive: true });

    const db = new DatabaseSync(this.getDbPath());
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS items (
        id TEXT PRIMARY KEY,
        item_type TEXT NOT NULL DEFAULT 'misc',
        title TEXT NOT NULL,
        creators_json TEXT NOT NULL DEFAULT '[]',
        authors_text TEXT NOT NULL DEFAULT '',
        year TEXT NOT NULL DEFAULT '',
        date TEXT NOT NULL DEFAULT '',
        publication_title TEXT NOT NULL DEFAULT '',
        volume TEXT NOT NULL DEFAULT '',
        issue TEXT NOT NULL DEFAULT '',
        pages TEXT NOT NULL DEFAULT '',
        publisher TEXT NOT NULL DEFAULT '',
        doi TEXT NOT NULL DEFAULT '',
        arxiv_id TEXT NOT NULL DEFAULT '',
        url TEXT NOT NULL DEFAULT '',
        abstract_note TEXT NOT NULL DEFAULT '',
        isbn TEXT NOT NULL DEFAULT '',
        issn TEXT NOT NULL DEFAULT '',
        language TEXT NOT NULL DEFAULT '',
        citation_key TEXT NOT NULL UNIQUE,
        read_status TEXT NOT NULL DEFAULT 'unread',
        rating INTEGER NOT NULL DEFAULT 0,
        starred INTEGER NOT NULL DEFAULT 0,
        pdf_path TEXT,
        pdf_relative_path TEXT,
        pdf_doc_id TEXT,
        fulltext TEXT NOT NULL DEFAULT '',
        extra TEXT NOT NULL DEFAULT '',
        zotero_key TEXT,
        deleted_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_items_zotero_key ON items(zotero_key);
      CREATE INDEX IF NOT EXISTS idx_items_doi ON items(doi);
      CREATE INDEX IF NOT EXISTS idx_items_arxiv ON items(arxiv_id);
      CREATE INDEX IF NOT EXISTS idx_items_pdf_doc ON items(pdf_doc_id);

      CREATE TABLE IF NOT EXISTS collections (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        parent_id TEXT REFERENCES collections(id) ON DELETE CASCADE,
        sort_order INTEGER NOT NULL DEFAULT 0,
        zotero_key TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_collections_zotero_key ON collections(zotero_key);

      CREATE TABLE IF NOT EXISTS collection_items (
        collection_id TEXT NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
        item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
        PRIMARY KEY (collection_id, item_id)
      );

      CREATE TABLE IF NOT EXISTS tags (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE COLLATE NOCASE,
        color TEXT
      );

      CREATE TABLE IF NOT EXISTS item_tags (
        item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
        tag_id TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
        PRIMARY KEY (item_id, tag_id)
      );

      CREATE TABLE IF NOT EXISTS notes (
        id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
        title TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS attachments (
        id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
        title TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL DEFAULT 'pdf',
        path TEXT,
        relative_path TEXT,
        url TEXT,
        mime_type TEXT NOT NULL DEFAULT '',
        doc_id TEXT,
        is_primary INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_attachments_item ON attachments(item_id);

      CREATE TABLE IF NOT EXISTS item_relations (
        item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
        related_item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL,
        PRIMARY KEY (item_id, related_item_id)
      );

      CREATE TABLE IF NOT EXISTS saved_searches (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        criteria_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);

    // Idempotent column migrations for pre-existing v2.0.0 databases
    const cols = db.prepare('PRAGMA table_info(items)').all() as Array<{ name: string }>;
    const colNames = new Set(cols.map((c) => c.name));
    const alterColumns: Array<[string, string]> = [
      ['deleted_at', 'TEXT'],
      ['fulltext', "TEXT NOT NULL DEFAULT ''"],
      ['isbn', "TEXT NOT NULL DEFAULT ''"],
      ['issn', "TEXT NOT NULL DEFAULT ''"],
      ['language', "TEXT NOT NULL DEFAULT ''"],
    ];
    for (const [colName, colDef] of alterColumns) {
      if (!colNames.has(colName)) {
        db.exec(`ALTER TABLE items ADD COLUMN ${colName} ${colDef}`);
      }
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_items_deleted_at ON items(deleted_at)');

    // Backfill primary PDFs into attachments table if missing
    const needBackfill = db
      .prepare(`
        SELECT id, title, pdf_path, pdf_relative_path, pdf_doc_id, created_at
        FROM items
        WHERE pdf_path IS NOT NULL
          AND id NOT IN (SELECT DISTINCT item_id FROM attachments)
      `)
      .all() as Array<{
      id: string;
      title: string;
      pdf_path: string;
      pdf_relative_path: string | null;
      pdf_doc_id: string | null;
      created_at: string;
    }>;
    if (needBackfill.length > 0) {
      const insAtt = db.prepare(
        'INSERT INTO attachments (id, item_id, title, kind, path, relative_path, url, mime_type, doc_id, is_primary, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      );
      for (const item of needBackfill) {
        insAtt.run(
          shortId('att'),
          item.id,
          path.basename(item.pdf_path) || `${item.title}.pdf`,
          'pdf',
          item.pdf_path,
          item.pdf_relative_path,
          null,
          'application/pdf',
          item.pdf_doc_id,
          1,
          item.created_at || new Date().toISOString(),
        );
      }
    }

    // Ensure items_fts exists and includes `fulltext` column
    const ftsMeta = db
      .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='items_fts'")
      .get() as { sql?: string } | undefined;
    const needsFtsRebuild = !ftsMeta?.sql || !ftsMeta.sql.includes('fulltext');
    if (needsFtsRebuild) {
      if (ftsMeta?.sql) {
        db.exec('DROP TABLE IF EXISTS items_fts');
      }
      db.exec(`
        CREATE VIRTUAL TABLE items_fts USING fts5(
          item_id UNINDEXED,
          title,
          authors_text,
          publication_title,
          abstract_note,
          citation_key,
          doi,
          tags_text,
          notes_text,
          fulltext
        );
      `);
    }

    this.db = db;

    if (needsFtsRebuild) {
      const activeIds = db
        .prepare('SELECT id FROM items WHERE deleted_at IS NULL')
        .all() as Array<{ id: string }>;
      for (const row of activeIds) {
        this.syncItemFts(row.id);
      }
    }

    return db;
  }

  close(): void {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }

  setLibraryRoot(nextRootRaw: string, migrateExisting = true): LitLibraryConfig {
    const nextRoot = path.resolve(nextRootRaw.trim());
    const prevRoot = this.config.libraryRoot;
    if (path.resolve(prevRoot).toLowerCase() === nextRoot.toLowerCase()) {
      return this.getConfig();
    }

    const prevDbPath = this.getDbPath();
    this.close();
    fs.mkdirSync(nextRoot, { recursive: true });
    fs.mkdirSync(path.join(nextRoot, 'pdfs'), { recursive: true });

    const nextDbPath = path.join(nextRoot, 'library.sqlite');
    if (migrateExisting && fs.existsSync(prevDbPath) && !fs.existsSync(nextDbPath)) {
      fs.copyFileSync(prevDbPath, nextDbPath);
      const prevPdfs = path.join(prevRoot, 'pdfs');
      if (fs.existsSync(prevPdfs)) {
        for (const entry of fs.readdirSync(prevPdfs)) {
          const src = path.join(prevPdfs, entry);
          const dest = path.join(nextRoot, 'pdfs', entry);
          if (fs.statSync(src).isFile() && !fs.existsSync(dest)) {
            fs.copyFileSync(src, dest);
          }
        }
      }
      const db = new DatabaseSync(nextDbPath);
      try {
        const rows = db.prepare('SELECT id, pdf_relative_path FROM items WHERE pdf_relative_path IS NOT NULL').all() as Array<{
          id: string;
          pdf_relative_path: string;
        }>;
        const upd = db.prepare('UPDATE items SET pdf_path = ? WHERE id = ?');
        for (const r of rows) {
          if (r.pdf_relative_path) {
            upd.run(path.join(nextRoot, r.pdf_relative_path), r.id);
          }
        }
        const attCols = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='attachments'").get();
        if (attCols) {
          const attRows = db
            .prepare('SELECT id, relative_path FROM attachments WHERE relative_path IS NOT NULL')
            .all() as Array<{ id: string; relative_path: string }>;
          const updAtt = db.prepare('UPDATE attachments SET path = ? WHERE id = ?');
          for (const a of attRows) {
            if (a.relative_path) {
              updAtt.run(path.join(nextRoot, a.relative_path), a.id);
            }
          }
        }
      } finally {
        db.close();
      }
    }

    this.config.libraryRoot = nextRoot;
    this.saveConfigFile();
    this.ensureDb();
    return this.getConfig();
  }

  setZoteroDbPathHint(dbPath: string): void {
    this.config.zoteroDbPath = dbPath;
    this.saveConfigFile();
  }

  private ensureUniqueCitationKey(baseRaw: string, excludeItemId?: string): string {
    const db = this.ensureDb();
    const base = baseRaw.replace(/[^a-zA-Z0-9_-]/g, '') || 'ref';
    const exists = (candidate: string): boolean => {
      const row = excludeItemId
        ? db.prepare('SELECT id FROM items WHERE citation_key = ? AND id != ?').get(candidate, excludeItemId)
        : db.prepare('SELECT id FROM items WHERE citation_key = ?').get(candidate);
      return Boolean(row);
    };

    if (!exists(base)) return base;
    const letters = 'abcdefghijklmnopqrstuvwxyz';
    for (const ch of letters) {
      const candidate = `${base}${ch}`;
      if (!exists(candidate)) return candidate;
    }
    let idx = 2;
    while (exists(`${base}_${idx}`)) idx++;
    return `${base}_${idx}`;
  }

  private syncItemFts(itemId: string): void {
    const db = this.ensureDb();
    db.prepare('DELETE FROM items_fts WHERE item_id = ?').run(itemId);
    const row = db
      .prepare(
        'SELECT id, title, authors_text, publication_title, abstract_note, citation_key, doi, fulltext FROM items WHERE id = ? AND deleted_at IS NULL',
      )
      .get(itemId) as
      | {
          id: string;
          title: string;
          authors_text: string;
          publication_title: string;
          abstract_note: string;
          citation_key: string;
          doi: string;
          fulltext: string;
        }
      | undefined;
    if (!row) return;

    const tagRows = db
      .prepare('SELECT t.name FROM tags t JOIN item_tags it ON it.tag_id = t.id WHERE it.item_id = ?')
      .all(itemId) as Array<{ name: string }>;
    const noteRows = db
      .prepare('SELECT title, content FROM notes WHERE item_id = ?')
      .all(itemId) as Array<{ title: string; content: string }>;

    const tagsText = tagRows.map((t) => t.name).join(' ');
    const notesText = noteRows.map((n) => `${n.title} ${n.content}`).join('\n');

    db.prepare(
      'INSERT INTO items_fts (item_id, title, authors_text, publication_title, abstract_note, citation_key, doi, tags_text, notes_text, fulltext) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      row.id,
      row.title,
      row.authors_text,
      row.publication_title,
      row.abstract_note,
      row.citation_key,
      row.doi,
      tagsText,
      notesText,
      row.fulltext || '',
    );
  }

  private setItemCollectionsInternal(itemId: string, collectionIds: string[]): void {
    const db = this.ensureDb();
    db.prepare('DELETE FROM collection_items WHERE item_id = ?').run(itemId);
    const ins = db.prepare('INSERT OR IGNORE INTO collection_items (collection_id, item_id) VALUES (?, ?)');
    for (const cid of collectionIds) {
      const exists = db.prepare('SELECT id FROM collections WHERE id = ?').get(cid);
      if (exists) ins.run(cid, itemId);
    }
  }

  private setItemTagsInternal(itemId: string, tagNames: string[]): void {
    const db = this.ensureDb();
    db.prepare('DELETE FROM item_tags WHERE item_id = ?').run(itemId);
    const findTag = db.prepare('SELECT id FROM tags WHERE name = ? COLLATE NOCASE');
    const insertTag = db.prepare('INSERT INTO tags (id, name) VALUES (?, ?)');
    const linkTag = db.prepare('INSERT OR IGNORE INTO item_tags (item_id, tag_id) VALUES (?, ?)');

    const seen = new Set<string>();
    for (const raw of tagNames) {
      const clean = raw.trim();
      if (!clean || seen.has(clean.toLowerCase())) continue;
      seen.add(clean.toLowerCase());
      let tagRow = findTag.get(clean) as { id: string } | undefined;
      if (!tagRow) {
        const tagId = shortId('tag');
        insertTag.run(tagId, clean);
        tagRow = { id: tagId };
      }
      linkTag.run(itemId, tagRow.id);
    }
  }

  private archiveOrResolvePdf(
    sourcePath: string,
    meta: { year?: string; date?: string; creators?: LitCreator[]; title: string },
    copyPdf: boolean,
  ): { pdfPath: string; pdfRelativePath?: string; pdfDocId: string; copied: boolean } {
    const absSource = path.resolve(sourcePath);
    if (!fs.existsSync(absSource) || !fs.statSync(absSource).isFile()) {
      throw new Error(`找不到 PDF 文件: ${absSource}`);
    }
    const docId = computeFileSha256PrefixSync(absSource);

    if (!copyPdf) {
      return { pdfPath: absSource, pdfDocId: docId, copied: false };
    }

    const pdfsDir = this.getPdfsDir();
    fs.mkdirSync(pdfsDir, { recursive: true });

    const db = this.ensureDb();
    const existingSameHash = db
      .prepare('SELECT pdf_path, pdf_relative_path FROM items WHERE pdf_doc_id = ? AND pdf_path IS NOT NULL AND deleted_at IS NULL LIMIT 1')
      .get(docId) as { pdf_path?: string; pdf_relative_path?: string } | undefined;
    if (existingSameHash?.pdf_path && fs.existsSync(existingSameHash.pdf_path)) {
      return {
        pdfPath: existingSameHash.pdf_path,
        pdfRelativePath: existingSameHash.pdf_relative_path,
        pdfDocId: docId,
        copied: false,
      };
    }

    const canonical = buildCanonicalPdfFilename(meta);
    const parsed = path.parse(canonical);
    let targetName = canonical;
    let targetAbs = path.join(pdfsDir, targetName);
    let suffix = 2;
    while (fs.existsSync(targetAbs)) {
      try {
        if (computeFileSha256PrefixSync(targetAbs) === docId) {
          return {
            pdfPath: targetAbs,
            pdfRelativePath: path.join('pdfs', targetName),
            pdfDocId: docId,
            copied: false,
          };
        }
      } catch {
        // Ignore read error and pick next name
      }
      targetName = `${parsed.name}_${suffix}${parsed.ext}`;
      targetAbs = path.join(pdfsDir, targetName);
      suffix++;
    }

    fs.copyFileSync(absSource, targetAbs);
    return {
      pdfPath: targetAbs,
      pdfRelativePath: path.join('pdfs', targetName),
      pdfDocId: docId,
      copied: true,
    };
  }

  private hydrateItemRow(row: Record<string, unknown>): LitItem {
    const db = this.ensureDb();
    const id = String(row.id);

    let creators: LitCreator[] = [];
    try {
      creators = JSON.parse(String(row.creators_json || '[]')) as LitCreator[];
    } catch {
      creators = [];
    }

    const colRows = db
      .prepare('SELECT collection_id FROM collection_items WHERE item_id = ?')
      .all(id) as Array<{ collection_id: string }>;
    const tagRows = db
      .prepare('SELECT t.name FROM tags t JOIN item_tags it ON it.tag_id = t.id WHERE it.item_id = ? ORDER BY t.name')
      .all(id) as Array<{ name: string }>;
    const noteCountRow = db
      .prepare('SELECT COUNT(*) AS c FROM notes WHERE item_id = ?')
      .get(id) as { c: number };
    const attCountRow = db
      .prepare('SELECT COUNT(*) AS c FROM attachments WHERE item_id = ?')
      .get(id) as { c: number };
    const pdfAttRows = db
      .prepare("SELECT title, path, relative_path, doc_id, is_primary FROM attachments WHERE item_id = ? AND kind = 'pdf'")
      .all(id) as Array<{ title?: string; path?: string; relative_path?: string; doc_id?: string; is_primary?: number }>;

    const translatedBadges: Array<{ mode: TexCompileMode; path: string; docId?: string; title: string }> = [];
    const seenModes = new Set<string>();
    for (const pa of pdfAttRows) {
      if (pa.is_primary) continue;
      const t = String(pa.title || '');
      const relA = pa.relative_path ? String(pa.relative_path) : undefined;
      let p = pa.path ? String(pa.path) : undefined;
      if (relA) {
        const cand = path.join(this.config.libraryRoot, relA);
        if (fs.existsSync(cand)) p = cand;
      }
      if (!p || !fs.existsSync(p)) continue;
      const lowerP = p.toLowerCase();
      let modeTag: TexCompileMode | null = null;
      if (t.startsWith('[双语译版]') || lowerP.endsWith('.bilingual.pdf')) modeTag = 'bilingual';
      else if (t.startsWith('[中文译版]') || t.startsWith('[译文]') || lowerP.endsWith('.zh.pdf')) modeTag = 'replace';
      if (modeTag && !seenModes.has(modeTag)) {
        seenModes.add(modeTag);
        translatedBadges.push({
          mode: modeTag,
          path: p,
          docId: pa.doc_id ? String(pa.doc_id) : undefined,
          title: t || path.basename(p),
        });
      }
    }

    const pdfRel = row.pdf_relative_path ? String(row.pdf_relative_path) : undefined;
    let pdfPath = row.pdf_path ? String(row.pdf_path) : undefined;
    if (pdfRel) {
      const resolvedInRoot = path.join(this.config.libraryRoot, pdfRel);
      if (fs.existsSync(resolvedInRoot)) {
        pdfPath = resolvedInRoot;
      }
    }

    const pdfDocId = row.pdf_doc_id ? String(row.pdf_doc_id) : undefined;
    const annotationCount = pdfDocId ? this.pdfStore.getAnnotations(pdfDocId).length : 0;

    return {
      id,
      itemType: normalizeItemType(String(row.item_type || 'misc')),
      title: String(row.title || ''),
      creators,
      year: String(row.year || ''),
      date: String(row.date || ''),
      publicationTitle: String(row.publication_title || ''),
      volume: String(row.volume || ''),
      issue: String(row.issue || ''),
      pages: String(row.pages || ''),
      publisher: String(row.publisher || ''),
      doi: String(row.doi || ''),
      arxivId: String(row.arxiv_id || ''),
      url: String(row.url || ''),
      abstractNote: String(row.abstract_note || ''),
      isbn: String(row.isbn || ''),
      issn: String(row.issn || ''),
      language: String(row.language || ''),
      citationKey: String(row.citation_key || ''),
      readStatus: (String(row.read_status || 'unread') as LitReadStatus) || 'unread',
      rating: Number(row.rating ?? 0),
      starred: Boolean(row.starred),
      pdfPath,
      pdfRelativePath: pdfRel,
      pdfDocId,
      hasFulltext: Boolean(row.fulltext && String(row.fulltext).trim().length > 0),
      attachmentCount: Number(attCountRow?.c ?? 0),
      ...(translatedBadges.length > 0 ? { translatedBadges } : {}),
      annotationCount,
      collectionIds: colRows.map((c) => c.collection_id),
      tags: tagRows.map((t) => t.name),
      noteCount: Number(noteCountRow?.c ?? 0),
      extra: String(row.extra || ''),
      zoteroKey: row.zotero_key ? String(row.zotero_key) : undefined,
      deletedAt: row.deleted_at ? String(row.deleted_at) : null,
      createdAt: String(row.created_at || ''),
      updatedAt: String(row.updated_at || ''),
    };
  }

  async addItem(input: CreateLitItemInput): Promise<{ item: LitItem; pdfCopied: boolean }> {
    const db = this.ensureDb();
    const now = new Date().toISOString();
    const id = shortId('lit');
    const creators = input.creators ?? [];
    const authorsText = creators
      .map((c) => `${c.firstName} ${c.lastName}`.trim())
      .filter(Boolean)
      .join('; ');
    const year = input.year || input.date?.match(/\d{4}/)?.[0] || '';
    const date = input.date || year;
    const baseKey = input.citationKey?.trim() || generateBaseCitationKey({ creators, year, date, title: input.title });
    const citationKey = this.ensureUniqueCitationKey(baseKey);

    let pdfPath: string | undefined;
    let pdfRelativePath: string | undefined;
    let pdfDocId: string | undefined;
    let pdfCopied = false;

    if (input.sourcePdfPath?.trim()) {
      const res = this.archiveOrResolvePdf(
        input.sourcePdfPath,
        { year, date, creators, title: input.title },
        input.copyPdf ?? true,
      );
      pdfPath = res.pdfPath;
      pdfRelativePath = res.pdfRelativePath;
      pdfDocId = res.pdfDocId;
      pdfCopied = res.copied;
      await this.pdfStore.registerLocalFile(pdfPath);
    }

    db.prepare(`
      INSERT INTO items (
        id, item_type, title, creators_json, authors_text, year, date,
        publication_title, volume, issue, pages, publisher,
        doi, arxiv_id, url, abstract_note, isbn, issn, language, citation_key,
        read_status, rating, starred, pdf_path, pdf_relative_path, pdf_doc_id,
        fulltext, extra, zotero_key, deleted_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      normalizeItemType(input.itemType),
      input.title.trim() || 'Untitled',
      JSON.stringify(creators),
      authorsText,
      year,
      date,
      input.publicationTitle?.trim() ?? '',
      input.volume?.trim() ?? '',
      input.issue?.trim() ?? '',
      input.pages?.trim() ?? '',
      input.publisher?.trim() ?? '',
      input.doi?.trim() ?? '',
      input.arxivId?.trim() ?? '',
      input.url?.trim() ?? '',
      input.abstractNote?.trim() ?? '',
      input.isbn?.trim() ?? '',
      input.issn?.trim() ?? '',
      input.language?.trim() ?? '',
      citationKey,
      input.readStatus ?? 'unread',
      Math.max(0, Math.min(5, input.rating ?? 0)),
      input.starred ? 1 : 0,
      pdfPath ?? null,
      pdfRelativePath ?? null,
      pdfDocId ?? null,
      '',
      input.extra?.trim() ?? '',
      input.zoteroKey ?? null,
      null,
      now,
      now,
    );

    if (pdfPath) {
      db.prepare(
        'INSERT INTO attachments (id, item_id, title, kind, path, relative_path, url, mime_type, doc_id, is_primary, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(
        shortId('att'),
        id,
        path.basename(pdfPath),
        'pdf',
        pdfPath,
        pdfRelativePath ?? null,
        null,
        'application/pdf',
        pdfDocId ?? null,
        1,
        now,
      );
    }

    if (input.collectionIds?.length) {
      this.setItemCollectionsInternal(id, input.collectionIds);
    }
    if (input.tags?.length) {
      this.setItemTagsInternal(id, input.tags);
    }
    this.syncItemFts(id);

    const item = this.getItem(id)!;
    return { item, pdfCopied };
  }

  async attachPdfToItem(itemId: string, sourcePdfPath: string, copyPdf = true): Promise<{ item: LitItem; copied: boolean }> {
    const res = await this.addAttachment({
      itemId,
      kind: 'pdf',
      path: sourcePdfPath,
      copyFile: copyPdf,
      setPrimary: true,
    });
    return { item: this.getItem(itemId)!, copied: res.copied };
  }

  updateItem(itemId: string, patch: UpdateLitItemInput): LitItem {
    const db = this.ensureDb();
    const existing = this.getItem(itemId, true);
    if (!existing) throw new Error(`未找到文献条目: ${itemId}`);

    const creators = patch.creators ?? existing.creators;
    const authorsText = creators
      .map((c) => `${c.firstName} ${c.lastName}`.trim())
      .filter(Boolean)
      .join('; ');
    const year = patch.year !== undefined ? patch.year : existing.year;
    const date = patch.date !== undefined ? patch.date : existing.date;
    const citationKey =
      patch.citationKey !== undefined && patch.citationKey.trim()
        ? this.ensureUniqueCitationKey(patch.citationKey.trim(), itemId)
        : existing.citationKey;

    db.prepare(`
      UPDATE items SET
        item_type = ?,
        title = ?,
        creators_json = ?,
        authors_text = ?,
        year = ?,
        date = ?,
        publication_title = ?,
        volume = ?,
        issue = ?,
        pages = ?,
        publisher = ?,
        doi = ?,
        arxiv_id = ?,
        url = ?,
        abstract_note = ?,
        isbn = ?,
        issn = ?,
        language = ?,
        citation_key = ?,
        read_status = ?,
        rating = ?,
        starred = ?,
        extra = ?,
        updated_at = ?
      WHERE id = ?
    `).run(
      normalizeItemType(patch.itemType ?? existing.itemType),
      patch.title !== undefined ? patch.title.trim() || existing.title : existing.title,
      JSON.stringify(creators),
      authorsText,
      year,
      date,
      patch.publicationTitle ?? existing.publicationTitle,
      patch.volume ?? existing.volume,
      patch.issue ?? existing.issue,
      patch.pages ?? existing.pages,
      patch.publisher ?? existing.publisher,
      patch.doi ?? existing.doi,
      patch.arxivId ?? existing.arxivId,
      patch.url ?? existing.url,
      patch.abstractNote ?? existing.abstractNote,
      patch.isbn ?? existing.isbn ?? '',
      patch.issn ?? existing.issn ?? '',
      patch.language ?? existing.language ?? '',
      citationKey,
      patch.readStatus ?? existing.readStatus,
      patch.rating !== undefined ? Math.max(0, Math.min(5, patch.rating)) : existing.rating,
      (patch.starred !== undefined ? patch.starred : existing.starred) ? 1 : 0,
      patch.extra ?? existing.extra,
      new Date().toISOString(),
      itemId,
    );

    if (patch.collectionIds !== undefined) {
      this.setItemCollectionsInternal(itemId, patch.collectionIds);
    }
    if (patch.tags !== undefined) {
      this.setItemTagsInternal(itemId, patch.tags);
    }
    this.syncItemFts(itemId);
    return this.getItem(itemId, true)!;
  }

  deleteItem(
    itemId: string,
    opts?: boolean | { permanent?: boolean; deletePdfFile?: boolean },
  ): boolean {
    const db = this.ensureDb();
    const existing = this.getItem(itemId, true);
    if (!existing) return false;

    const options =
      typeof opts === 'boolean'
        ? { permanent: opts, deletePdfFile: false }
        : { permanent: Boolean(opts?.permanent), deletePdfFile: Boolean(opts?.deletePdfFile) };

    if (!options.permanent && !existing.deletedAt) {
      db.prepare('DELETE FROM items_fts WHERE item_id = ?').run(itemId);
      const info = db
        .prepare('UPDATE items SET deleted_at = ?, updated_at = ? WHERE id = ?')
        .run(new Date().toISOString(), new Date().toISOString(), itemId);
      return Number(info.changes) > 0;
    }

    const attachments = this.listAttachments(itemId);
    db.prepare('DELETE FROM items_fts WHERE item_id = ?').run(itemId);
    const info = db.prepare('DELETE FROM items WHERE id = ?').run(itemId);

    if (options.deletePdfFile) {
      const candidates = new Set<string>();
      if (existing.pdfRelativePath && existing.pdfPath) candidates.add(existing.pdfPath);
      for (const att of attachments) {
        if (att.relativePath && att.path) candidates.add(att.path);
      }
      for (const filePath of candidates) {
        const stillReferenced =
          db.prepare('SELECT id FROM items WHERE pdf_path = ? LIMIT 1').get(filePath) ||
          db.prepare('SELECT id FROM attachments WHERE path = ? LIMIT 1').get(filePath);
        if (!stillReferenced && fs.existsSync(filePath)) {
          try {
            fs.unlinkSync(filePath);
          } catch {
            // Ignore file unlink failure
          }
        }
      }
    }
    return Number(info.changes) > 0;
  }

  restoreItem(itemId: string): LitItem | null {
    const db = this.ensureDb();
    const info = db
      .prepare('UPDATE items SET deleted_at = NULL, updated_at = ? WHERE id = ?')
      .run(new Date().toISOString(), itemId);
    if (Number(info.changes) === 0) return null;
    this.syncItemFts(itemId);
    return this.getItem(itemId);
  }

  listTrash(): LitItem[] {
    const db = this.ensureDb();
    const rows = db
      .prepare('SELECT * FROM items WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.hydrateItemRow(r));
  }

  emptyTrash(deletePdfFiles = false): number {
    const trashed = this.listTrash();
    let count = 0;
    for (const item of trashed) {
      if (this.deleteItem(item.id, { permanent: true, deletePdfFile: deletePdfFiles })) {
        count++;
      }
    }
    return count;
  }

  getItem(idOrCitationKey: string, includeDeleted = false): LitItem | null {
    const db = this.ensureDb();
    const sql = includeDeleted
      ? 'SELECT * FROM items WHERE id = ? OR citation_key = ? LIMIT 1'
      : 'SELECT * FROM items WHERE (id = ? OR citation_key = ?) AND deleted_at IS NULL LIMIT 1';
    const row = db.prepare(sql).get(idOrCitationKey, idOrCitationKey) as Record<string, unknown> | undefined;
    return row ? this.hydrateItemRow(row) : null;
  }

  findItemByZoteroKey(zoteroKey: string): LitItem | null {
    const db = this.ensureDb();
    const row = db
      .prepare('SELECT * FROM items WHERE zotero_key = ? LIMIT 1')
      .get(zoteroKey) as Record<string, unknown> | undefined;
    return row ? this.hydrateItemRow(row) : null;
  }

  findItemByIdentifier(doi?: string, arxivId?: string, pdfDocId?: string): LitItem | null {
    const db = this.ensureDb();
    if (doi?.trim()) {
      const row = db
        .prepare('SELECT * FROM items WHERE lower(doi) = lower(?) AND deleted_at IS NULL LIMIT 1')
        .get(doi.trim()) as Record<string, unknown> | undefined;
      if (row) return this.hydrateItemRow(row);
    }
    if (arxivId?.trim()) {
      const row = db
        .prepare('SELECT * FROM items WHERE lower(arxiv_id) = lower(?) AND deleted_at IS NULL LIMIT 1')
        .get(arxivId.trim()) as Record<string, unknown> | undefined;
      if (row) return this.hydrateItemRow(row);
    }
    if (pdfDocId?.trim()) {
      const row = db
        .prepare('SELECT * FROM items WHERE pdf_doc_id = ? AND deleted_at IS NULL LIMIT 1')
        .get(pdfDocId.trim()) as Record<string, unknown> | undefined;
      if (row) return this.hydrateItemRow(row);
    }
    return null;
  }

  getItemDetail(idOrCitationKey: string, includeDeleted = false): LitItemDetail | null {
    const item = this.getItem(idOrCitationKey, includeDeleted);
    if (!item) return null;
    const notes = this.getNotes(item.id);
    const attachments = this.listAttachments(item.id);
    const relatedItems = this.getRelatedItems(item.id);
    return {
      ...item,
      notes,
      attachments,
      relatedItems,
      citations: buildAllCitations(item),
    };
  }

  getItemByDocId(docId: string): LitItemDetail | null {
    const clean = this.pdfStore.resolveLatestDocId(docId);
    if (!clean) return null;
    const db = this.ensureDb();
    const direct = db
      .prepare('SELECT id FROM items WHERE pdf_doc_id = ? AND deleted_at IS NULL LIMIT 1')
      .get(clean) as { id: string } | undefined;
    if (direct) return this.getItemDetail(direct.id);

    const viaAtt = db
      .prepare(`
        SELECT a.item_id
        FROM attachments a
        JOIN items i ON i.id = a.item_id
        WHERE a.doc_id = ? AND i.deleted_at IS NULL
        LIMIT 1
      `)
      .get(clean) as { item_id: string } | undefined;
    return viaAtt ? this.getItemDetail(viaAtt.item_id) : null;
  }

  findItemByPdfPath(pdfPath: string): LitItemDetail | null {
    const raw = pdfPath.trim();
    if (!raw) return null;
    const norm = path.resolve(raw);
    const normLower = process.platform === 'win32' ? norm.toLowerCase() : norm;
    const db = this.ensureDb();
    const rows = db
      .prepare('SELECT id, pdf_path, pdf_relative_path FROM items WHERE deleted_at IS NULL AND (pdf_path IS NOT NULL OR pdf_relative_path IS NOT NULL)')
      .all() as Array<{ id: string; pdf_path?: string; pdf_relative_path?: string }>;
    for (const r of rows) {
      const cands = [r.pdf_path, r.pdf_relative_path ? path.join(this.config.libraryRoot, r.pdf_relative_path) : undefined];
      for (const c of cands) {
        if (!c) continue;
        const rc = path.resolve(c);
        const rcNorm = process.platform === 'win32' ? rc.toLowerCase() : rc;
        if (rcNorm === normLower) {
          return this.getItemDetail(r.id);
        }
      }
    }
    const attRows = db
      .prepare(`
        SELECT a.item_id, a.path, a.relative_path
        FROM attachments a
        JOIN items i ON i.id = a.item_id
        WHERE a.kind = 'pdf' AND i.deleted_at IS NULL
      `)
      .all() as Array<{ item_id: string; path?: string; relative_path?: string }>;
    for (const a of attRows) {
      const cands = [a.path, a.relative_path ? path.join(this.config.libraryRoot, a.relative_path) : undefined];
      for (const c of cands) {
        if (!c) continue;
        const rc = path.resolve(c);
        const rcNorm = process.platform === 'win32' ? rc.toLowerCase() : rc;
        if (rcNorm === normLower) {
          return this.getItemDetail(a.item_id);
        }
      }
    }
    return null;
  }

  setItemFulltext(itemId: string, rawText: string): LitItem {
    const db = this.ensureDb();
    const existing = this.getItem(itemId);
    if (!existing) throw new Error(`未找到文献条目: ${itemId}`);
    const trimmed = rawText.replace(/\s+/g, ' ').trim().slice(0, 500_000);
    db.prepare('UPDATE items SET fulltext = ?, updated_at = ? WHERE id = ?').run(
      trimmed,
      new Date().toISOString(),
      itemId,
    );
    this.syncItemFts(itemId);
    return this.getItem(itemId)!;
  }

  searchItems(input: SearchLitItemsInput = {}): LitItem[] {
    const db = this.ensureDb();

    let effective: SearchLitItemsInput = { ...input };
    if (input.savedSearchId) {
      const saved = this.listSavedSearches().find((s) => s.id === input.savedSearchId);
      if (saved) {
        effective = { ...saved.criteria, ...effective };
      }
    }

    const conditions: string[] = [];
    const params: Array<string | number> = [];

    if (!effective.includeDeleted) {
      conditions.push('i.deleted_at IS NULL');
    }

    if (effective.collectionId) {
      const descendantIds = this.getDescendantCollectionIds(effective.collectionId);
      const placeholders = descendantIds.map(() => '?').join(',');
      conditions.push(`i.id IN (SELECT item_id FROM collection_items WHERE collection_id IN (${placeholders}))`);
      params.push(...descendantIds);
    } else if (effective.unfiledOnly) {
      conditions.push('i.id NOT IN (SELECT item_id FROM collection_items)');
    }

    if (effective.tag?.trim()) {
      conditions.push(
        'i.id IN (SELECT it.item_id FROM item_tags it JOIN tags t ON t.id = it.tag_id WHERE lower(t.name) = lower(?))',
      );
      params.push(effective.tag.trim());
    }

    if (effective.readStatus) {
      conditions.push('i.read_status = ?');
      params.push(effective.readStatus);
    }

    if (effective.itemType) {
      conditions.push('i.item_type = ?');
      params.push(effective.itemType);
    }

    if (effective.starredOnly) {
      conditions.push('i.starred = 1');
    }

    if (effective.year?.trim()) {
      conditions.push('i.year = ?');
      params.push(effective.year.trim());
    }
    if (effective.yearFrom?.trim()) {
      conditions.push("i.year != '' AND i.year >= ?");
      params.push(effective.yearFrom.trim());
    }
    if (effective.yearTo?.trim()) {
      conditions.push("i.year != '' AND i.year <= ?");
      params.push(effective.yearTo.trim());
    }
    if (effective.hasPdf === true) {
      conditions.push("i.pdf_path IS NOT NULL AND i.pdf_path != ''");
    } else if (effective.hasPdf === false) {
      conditions.push("(i.pdf_path IS NULL OR i.pdf_path = '')");
    }
    if (typeof effective.minRating === 'number' && effective.minRating > 0) {
      conditions.push('i.rating >= ?');
      params.push(effective.minRating);
    }

    const q = effective.query?.trim() ?? '';
    if (q) {
      const likePattern = `%${q}%`;
      const canUseFts = /^[a-zA-Z0-9_\s]+$/.test(q);
      let ftsIds: string[] = [];
      if (canUseFts) {
        const ftsExpr = q
          .split(/\s+/)
          .filter(Boolean)
          .map((tok) => `"${tok}"*`)
          .join(' AND ');
        try {
          const rows = db
            .prepare('SELECT item_id FROM items_fts WHERE items_fts MATCH ? LIMIT 400')
            .all(ftsExpr) as Array<{ item_id: string }>;
          ftsIds = rows.map((r) => r.item_id);
        } catch {
          ftsIds = [];
        }
      }

      const likeSql = `(
        i.title LIKE ? OR i.authors_text LIKE ? OR i.publication_title LIKE ? OR
        i.abstract_note LIKE ? OR i.doi LIKE ? OR i.arxiv_id LIKE ? OR i.citation_key LIKE ? OR
        i.fulltext LIKE ? OR
        i.id IN (SELECT it.item_id FROM item_tags it JOIN tags t ON t.id = it.tag_id WHERE t.name LIKE ?) OR
        i.id IN (SELECT n.item_id FROM notes n WHERE n.title LIKE ? OR n.content LIKE ?)
      )`;

      if (ftsIds.length > 0) {
        const placeholders = ftsIds.map(() => '?').join(',');
        conditions.push(`(i.id IN (${placeholders}) OR ${likeSql})`);
        params.push(...ftsIds);
      } else {
        conditions.push(likeSql);
      }
      for (let k = 0; k < 11; k++) params.push(likePattern);
    }

    const sortDir = effective.sortDir === 'asc' ? 'ASC' : 'DESC';
    const sortColMap: Record<LitSortField, string> = {
      updatedAt: `i.updated_at ${sortDir}`,
      createdAt: `i.created_at ${sortDir}`,
      title: `i.title COLLATE NOCASE ${sortDir}`,
      author: `i.authors_text COLLATE NOCASE ${sortDir}`,
      year: `i.year ${sortDir}, i.title COLLATE NOCASE ASC`,
      publicationTitle: `i.publication_title COLLATE NOCASE ${sortDir}`,
      rating: `i.rating ${sortDir}, i.updated_at DESC`,
      readStatus: `CASE i.read_status WHEN 'reading' THEN 1 WHEN 'unread' THEN 2 ELSE 3 END ${sortDir}`,
    };
    const orderExpr = effective.sortBy
      ? sortColMap[effective.sortBy] ?? 'i.starred DESC, i.updated_at DESC'
      : 'i.starred DESC, i.updated_at DESC';

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(500, effective.limit ?? 200));
    const sql = `SELECT i.* FROM items i ${whereClause} ORDER BY ${orderExpr} LIMIT ?`;
    params.push(limit);

    const rows = db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => this.hydrateItemRow(r));
  }

  batchUpdateItems(
    itemIds: string[],
    patch: {
      addCollectionIds?: string[];
      removeCollectionIds?: string[];
      addTags?: string[];
      removeTags?: string[];
      readStatus?: LitReadStatus;
      starred?: boolean;
      trash?: boolean;
      restore?: boolean;
    },
  ): { updatedCount: number } {
    let updatedCount = 0;
    for (const itemId of itemIds) {
      if (patch.restore) {
        if (this.restoreItem(itemId)) updatedCount++;
        continue;
      }
      if (patch.trash) {
        if (this.deleteItem(itemId, { permanent: false })) updatedCount++;
        continue;
      }
      const item = this.getItem(itemId);
      if (!item) continue;

      let nextCollections = item.collectionIds;
      if (patch.addCollectionIds?.length || patch.removeCollectionIds?.length) {
        const set = new Set(item.collectionIds);
        for (const cid of patch.addCollectionIds ?? []) set.add(cid);
        for (const cid of patch.removeCollectionIds ?? []) set.delete(cid);
        nextCollections = Array.from(set);
      }

      let nextTags = item.tags;
      if (patch.addTags?.length || patch.removeTags?.length) {
        const removeLower = new Set((patch.removeTags ?? []).map((t) => t.trim().toLowerCase()));
        const kept = item.tags.filter((t) => !removeLower.has(t.toLowerCase()));
        const seen = new Set(kept.map((t) => t.toLowerCase()));
        for (const t of patch.addTags ?? []) {
          const clean = t.trim();
          if (clean && !seen.has(clean.toLowerCase())) {
            kept.push(clean);
            seen.add(clean.toLowerCase());
          }
        }
        nextTags = kept;
      }

      this.updateItem(item.id, {
        collectionIds: nextCollections,
        tags: nextTags,
        readStatus: patch.readStatus ?? item.readStatus,
        starred: patch.starred !== undefined ? patch.starred : item.starred,
      });
      updatedCount++;
    }
    return { updatedCount };
  }

  // ==========================================================================
  // Duplicates & Merge
  // ==========================================================================

  findDuplicates(): LitDuplicateGroup[] {
    const db = this.ensureDb();
    const rows = db
      .prepare('SELECT * FROM items WHERE deleted_at IS NULL ORDER BY updated_at DESC')
      .all() as Array<Record<string, unknown>>;
    const allItems = rows.map((r) => this.hydrateItemRow(r));

    const groups: LitDuplicateGroup[] = [];
    const groupedItemIds = new Set<string>();

    const collectBy = (
      reason: 'doi' | 'arxiv' | 'title',
      keyFn: (item: LitItem) => string,
    ) => {
      const buckets = new Map<string, LitItem[]>();
      for (const item of allItems) {
        if (groupedItemIds.has(item.id)) continue;
        const k = keyFn(item);
        if (!k) continue;
        const arr = buckets.get(k) ?? [];
        arr.push(item);
        buckets.set(k, arr);
      }
      for (const [matchKey, items] of buckets) {
        if (items.length > 1) {
          groups.push({ reason, matchKey, items });
          for (const it of items) groupedItemIds.add(it.id);
        }
      }
    };

    collectBy('doi', (it) => it.doi.trim().toLowerCase());
    collectBy('arxiv', (it) => it.arxivId.trim().toLowerCase());
    collectBy('title', (it) => {
      const norm = normalizeTitleForDup(it.title);
      return norm.length >= 8 ? norm : '';
    });

    return groups;
  }

  mergeItems(keepId: string, mergeIds: string[]): LitItemDetail {
    const db = this.ensureDb();
    const keep = this.getItemDetail(keepId);
    if (!keep) throw new Error(`未找到保留目标文献: ${keepId}`);

    const uniqueMergeIds = mergeIds.filter((id) => id !== keep.id);
    if (uniqueMergeIds.length === 0) return keep;

    const patch: UpdateLitItemInput = {};
    const colsSet = new Set(keep.collectionIds);
    const tagsSet = new Set(keep.tags);
    const tagLower = new Set(keep.tags.map((t) => t.toLowerCase()));

    for (const mid of uniqueMergeIds) {
      const donor = this.getItemDetail(mid);
      if (!donor) continue;

      if (!keep.doi && donor.doi && !patch.doi) patch.doi = donor.doi;
      if (!keep.arxivId && donor.arxivId && !patch.arxivId) patch.arxivId = donor.arxivId;
      if (!keep.url && donor.url && !patch.url) patch.url = donor.url;
      if (!keep.publicationTitle && donor.publicationTitle && !patch.publicationTitle) {
        patch.publicationTitle = donor.publicationTitle;
      }
      if (!keep.year && donor.year && !patch.year) patch.year = donor.year;
      if (!keep.volume && donor.volume && !patch.volume) patch.volume = donor.volume;
      if (!keep.issue && donor.issue && !patch.issue) patch.issue = donor.issue;
      if (!keep.pages && donor.pages && !patch.pages) patch.pages = donor.pages;
      if (!keep.publisher && donor.publisher && !patch.publisher) patch.publisher = donor.publisher;
      if (!keep.abstractNote && donor.abstractNote && !patch.abstractNote) {
        patch.abstractNote = donor.abstractNote;
      }
      if (keep.creators.length === 0 && donor.creators.length > 0 && !patch.creators) {
        patch.creators = donor.creators;
      }
      if (donor.starred) patch.starred = true;
      if (donor.rating > keep.rating && (patch.rating ?? 0) < donor.rating) {
        patch.rating = donor.rating;
      }

      for (const cid of donor.collectionIds) colsSet.add(cid);
      for (const tag of donor.tags) {
        if (!tagLower.has(tag.toLowerCase())) {
          tagsSet.add(tag);
          tagLower.add(tag.toLowerCase());
        }
      }

      // Move notes
      const existingNotes = new Set(this.getNotes(keep.id).map((n) => n.content.trim()));
      for (const n of donor.notes) {
        if (!existingNotes.has(n.content.trim())) {
          this.saveNote({ itemId: keep.id, title: n.title, content: n.content });
          existingNotes.add(n.content.trim());
        }
      }

      // Move non-duplicate attachments
      const existingAtts = this.listAttachments(keep.id);
      const existingDocIds = new Set(existingAtts.map((a) => a.docId).filter(Boolean));
      const existingUrls = new Set(existingAtts.map((a) => a.url).filter(Boolean));
      for (const att of donor.attachments) {
        if (att.docId && existingDocIds.has(att.docId)) continue;
        if (att.url && existingUrls.has(att.url)) continue;
        const makePrimary = !keep.pdfPath && att.kind === 'pdf' && Boolean(att.path);
        db.prepare(
          'INSERT INTO attachments (id, item_id, title, kind, path, relative_path, url, mime_type, doc_id, is_primary, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        ).run(
          shortId('att'),
          keep.id,
          att.title,
          att.kind,
          att.path ?? null,
          att.relativePath ?? null,
          att.url ?? null,
          att.mimeType,
          att.docId ?? null,
          makePrimary ? 1 : 0,
          att.createdAt,
        );
        if (makePrimary && att.path) {
          db.prepare('UPDATE items SET pdf_path = ?, pdf_relative_path = ?, pdf_doc_id = ? WHERE id = ?').run(
            att.path,
            att.relativePath ?? null,
            att.docId ?? null,
            keep.id,
          );
        }
      }

      // Move relations
      for (const rel of donor.relatedItems) {
        if (rel.id !== keep.id) {
          this.addRelation(keep.id, rel.id);
        }
      }

      // Soft-delete merged donor
      this.deleteItem(donor.id, { permanent: false });
    }

    patch.collectionIds = Array.from(colsSet);
    patch.tags = Array.from(tagsSet);
    this.updateItem(keep.id, patch);
    return this.getItemDetail(keep.id)!;
  }

  // ==========================================================================
  // Attachments & Related Items & Saved Searches
  // ==========================================================================

  listAttachments(itemId: string): LitAttachment[] {
    const db = this.ensureDb();
    const rows = db
      .prepare('SELECT * FROM attachments WHERE item_id = ? ORDER BY is_primary DESC, created_at ASC')
      .all(itemId) as Array<Record<string, unknown>>;
    return rows.map((r) => {
      const rel = r.relative_path ? String(r.relative_path) : undefined;
      let absPath = r.path ? String(r.path) : undefined;
      if (rel) {
        const resolved = path.join(this.config.libraryRoot, rel);
        if (fs.existsSync(resolved)) absPath = resolved;
      }
      return {
        id: String(r.id),
        itemId: String(r.item_id),
        title: String(r.title || ''),
        kind: (String(r.kind || 'file') as LitAttachment['kind']),
        path: absPath,
        relativePath: rel,
        url: r.url ? String(r.url) : undefined,
        mimeType: String(r.mime_type || ''),
        docId: r.doc_id ? String(r.doc_id) : undefined,
        isPrimary: Boolean(r.is_primary),
        createdAt: String(r.created_at),
      };
    });
  }

  async addAttachment(params: {
    itemId: string;
    kind: 'pdf' | 'file' | 'link';
    path?: string;
    url?: string;
    title?: string;
    copyFile?: boolean;
    setPrimary?: boolean;
  }): Promise<{ attachment: LitAttachment; copied: boolean }> {
    const db = this.ensureDb();
    const item = this.getItem(params.itemId);
    if (!item) throw new Error(`未找到文献条目: ${params.itemId}`);

    const now = new Date().toISOString();
    const attId = shortId('att');
    let absPath: string | undefined;
    let relPath: string | undefined;
    let docId: string | undefined;
    let copied = false;
    let title = params.title?.trim() || '';
    let mimeType = '';

    if (params.kind === 'link') {
      if (!params.url?.trim()) throw new Error('网页/链接附件必须提供 URL');
      title = title || params.url.trim();
      mimeType = 'text/uri-list';
      db.prepare(
        'INSERT INTO attachments (id, item_id, title, kind, path, relative_path, url, mime_type, doc_id, is_primary, created_at) VALUES (?, ?, ?, ?, NULL, NULL, ?, ?, NULL, 0, ?)',
      ).run(attId, item.id, title, 'link', params.url.trim(), mimeType, now);
    } else {
      if (!params.path?.trim()) throw new Error('文件附件必须提供本地路径');
      const rawPath = path.resolve(params.path.trim());
      if (!fs.existsSync(rawPath) || !fs.statSync(rawPath).isFile()) {
        throw new Error(`找不到附件文件: ${rawPath}`);
      }
      if (params.kind === 'pdf' || rawPath.toLowerCase().endsWith('.pdf')) {
        const res = this.archiveOrResolvePdf(rawPath, item, params.copyFile ?? true);
        absPath = res.pdfPath;
        relPath = res.pdfRelativePath;
        docId = res.pdfDocId;
        copied = res.copied;
        mimeType = 'application/pdf';
        title = title || path.basename(absPath);
        await this.pdfStore.registerLocalFile(absPath);

        const makePrimary = Boolean(params.setPrimary) || !item.pdfPath;
        if (makePrimary) {
          db.prepare('UPDATE attachments SET is_primary = 0 WHERE item_id = ?').run(item.id);
          db.prepare('UPDATE items SET pdf_path = ?, pdf_relative_path = ?, pdf_doc_id = ?, updated_at = ? WHERE id = ?').run(
            absPath,
            relPath ?? null,
            docId,
            now,
            item.id,
          );
        }
        db.prepare(
          'INSERT INTO attachments (id, item_id, title, kind, path, relative_path, url, mime_type, doc_id, is_primary, created_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)',
        ).run(attId, item.id, title, 'pdf', absPath, relPath ?? null, mimeType, docId, makePrimary ? 1 : 0, now);
      } else {
        absPath = rawPath;
        title = title || path.basename(absPath);
        db.prepare(
          'INSERT INTO attachments (id, item_id, title, kind, path, relative_path, url, mime_type, doc_id, is_primary, created_at) VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, NULL, 0, ?)',
        ).run(attId, item.id, title, 'file', absPath, mimeType, now);
      }
    }

    const created = this.listAttachments(item.id).find((a) => a.id === attId)!;
    return { attachment: created, copied };
  }

  /**
   * Idempotently attach a compiled translated/bilingual PDF to the original paper's LitItem
   * without duplicating the file on disk (copyFile=false, isPrimary=false).
   */
  async linkTranslatedPdf(params: {
    originalDocId?: string;
    originalPdfPath?: string;
    compiledPdfPath: string;
    compiledDocId?: string;
    mode: TexCompileMode;
    targetLang?: TranslateTargetLang;
  }): Promise<{ linked: boolean; itemId?: string; attachmentId?: string }> {
    const compiledAbs = path.resolve(params.compiledPdfPath);
    if (!fs.existsSync(compiledAbs)) {
      return { linked: false };
    }
    const item =
      (params.originalDocId ? this.getItemByDocId(params.originalDocId) : null) ??
      (params.originalPdfPath ? this.findItemByPdfPath(params.originalPdfPath) : null);
    if (!item) {
      return { linked: false };
    }

    const prefix = params.mode === 'bilingual' ? '[双语译版]' : '[中文译版]';
    const title = `${prefix} ${path.basename(compiledAbs)}`;
    const normCompiled = process.platform === 'win32' ? compiledAbs.toLowerCase() : compiledAbs;
    const reg = await this.pdfStore.registerLocalFile(compiledAbs);
    const resolvedDocId = params.compiledDocId || reg.docId;
    const now = new Date().toISOString();
    const db = this.ensureDb();

    const existing = item.attachments.find((att) => {
      if (att.kind !== 'pdf') return false;
      const normAtt = att.path ? (process.platform === 'win32' ? path.resolve(att.path).toLowerCase() : path.resolve(att.path)) : '';
      return normAtt === normCompiled || att.title.startsWith(prefix);
    });

    if (existing) {
      db.prepare(
        'UPDATE attachments SET title = ?, path = ?, doc_id = ?, created_at = ? WHERE id = ?',
      ).run(title, compiledAbs, resolvedDocId, now, existing.id);
      return { linked: true, itemId: item.id, attachmentId: existing.id };
    }

    const attId = shortId('att');
    db.prepare(
      'INSERT INTO attachments (id, item_id, title, kind, path, relative_path, url, mime_type, doc_id, is_primary, created_at) VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?, 0, ?)',
    ).run(attId, item.id, title, 'pdf', compiledAbs, 'application/pdf', resolvedDocId, now);
    return { linked: true, itemId: item.id, attachmentId: attId };
  }

  setPrimaryAttachment(itemId: string, attachmentId: string): LitItem {
    const db = this.ensureDb();
    const att = this.listAttachments(itemId).find((a) => a.id === attachmentId);
    if (!att || att.kind !== 'pdf' || !att.path) {
      throw new Error('只能将本地 PDF 附件设为主阅读文件');
    }
    db.prepare('UPDATE attachments SET is_primary = 0 WHERE item_id = ?').run(itemId);
    db.prepare('UPDATE attachments SET is_primary = 1 WHERE id = ?').run(attachmentId);
    db.prepare('UPDATE items SET pdf_path = ?, pdf_relative_path = ?, pdf_doc_id = ?, updated_at = ? WHERE id = ?').run(
      att.path,
      att.relativePath ?? null,
      att.docId ?? null,
      new Date().toISOString(),
      itemId,
    );
    return this.getItem(itemId)!;
  }

  removeAttachment(attachmentId: string, deleteFile = false): boolean {
    const db = this.ensureDb();
    const row = db.prepare('SELECT * FROM attachments WHERE id = ?').get(attachmentId) as Record<string, unknown> | undefined;
    if (!row) return false;
    const itemId = String(row.item_id);
    const wasPrimary = Boolean(row.is_primary);
    const filePath = row.path ? String(row.path) : undefined;
    const relPath = row.relative_path ? String(row.relative_path) : undefined;

    db.prepare('DELETE FROM attachments WHERE id = ?').run(attachmentId);

    if (wasPrimary) {
      const nextPdf = this.listAttachments(itemId).find((a) => a.kind === 'pdf' && Boolean(a.path));
      if (nextPdf && nextPdf.path) {
        this.setPrimaryAttachment(itemId, nextPdf.id);
      } else {
        db.prepare('UPDATE items SET pdf_path = NULL, pdf_relative_path = NULL, pdf_doc_id = NULL, updated_at = ? WHERE id = ?').run(
          new Date().toISOString(),
          itemId,
        );
      }
    }

    if (deleteFile && relPath && filePath && fs.existsSync(filePath)) {
      const ref =
        db.prepare('SELECT id FROM items WHERE pdf_path = ? LIMIT 1').get(filePath) ||
        db.prepare('SELECT id FROM attachments WHERE path = ? LIMIT 1').get(filePath);
      if (!ref) {
        try {
          fs.unlinkSync(filePath);
        } catch {
          // Ignore
        }
      }
    }
    return true;
  }

  addRelation(itemIdA: string, itemIdB: string): void {
    const db = this.ensureDb();
    if (itemIdA === itemIdB) return;
    const a = this.getItem(itemIdA);
    const b = this.getItem(itemIdB);
    if (!a || !b) throw new Error('关联文献不存在');
    const now = new Date().toISOString();
    const ins = db.prepare('INSERT OR IGNORE INTO item_relations (item_id, related_item_id, created_at) VALUES (?, ?, ?)');
    ins.run(a.id, b.id, now);
    ins.run(b.id, a.id, now);
  }

  removeRelation(itemIdA: string, itemIdB: string): void {
    const db = this.ensureDb();
    const del = db.prepare('DELETE FROM item_relations WHERE item_id = ? AND related_item_id = ?');
    del.run(itemIdA, itemIdB);
    del.run(itemIdB, itemIdA);
  }

  getRelatedItems(itemId: string): LitRelatedItem[] {
    const db = this.ensureDb();
    const rows = db
      .prepare(`
        SELECT i.id, i.title, i.year, i.citation_key, i.creators_json
        FROM item_relations r
        JOIN items i ON i.id = r.related_item_id
        WHERE r.item_id = ? AND i.deleted_at IS NULL
        ORDER BY i.year DESC, i.title COLLATE NOCASE ASC
      `)
      .all(itemId) as Array<Record<string, unknown>>;
    return rows.map((r) => {
      let creators: LitCreator[] = [];
      try {
        creators = JSON.parse(String(r.creators_json || '[]')) as LitCreator[];
      } catch {
        creators = [];
      }
      return {
        id: String(r.id),
        title: String(r.title || ''),
        year: String(r.year || ''),
        citationKey: String(r.citation_key || ''),
        creators,
      };
    });
  }

  listSavedSearches(): LitSavedSearch[] {
    const db = this.ensureDb();
    const rows = db.prepare('SELECT * FROM saved_searches ORDER BY updated_at DESC').all() as Array<Record<string, unknown>>;
    return rows.map((r) => {
      let criteria: LitSearchCriteria = {};
      try {
        criteria = JSON.parse(String(r.criteria_json || '{}')) as LitSearchCriteria;
      } catch {
        criteria = {};
      }
      return {
        id: String(r.id),
        name: String(r.name),
        criteria,
        createdAt: String(r.created_at),
        updatedAt: String(r.updated_at),
      };
    });
  }

  saveSavedSearch(params: { id?: string; name: string; criteria: LitSearchCriteria }): LitSavedSearch {
    const db = this.ensureDb();
    const cleanName = params.name.trim();
    if (!cleanName) throw new Error('智能搜索名称不能为空');
    const now = new Date().toISOString();
    const criteriaJson = JSON.stringify(params.criteria ?? {});

    if (params.id) {
      const existing = db.prepare('SELECT id FROM saved_searches WHERE id = ?').get(params.id);
      if (existing) {
        db.prepare('UPDATE saved_searches SET name = ?, criteria_json = ?, updated_at = ? WHERE id = ?').run(
          cleanName,
          criteriaJson,
          now,
          params.id,
        );
        return this.listSavedSearches().find((s) => s.id === params.id)!;
      }
    }

    const id = shortId('srch');
    db.prepare('INSERT INTO saved_searches (id, name, criteria_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(
      id,
      cleanName,
      criteriaJson,
      now,
      now,
    );
    return this.listSavedSearches().find((s) => s.id === id)!;
  }

  deleteSavedSearch(id: string): boolean {
    const db = this.ensureDb();
    const info = db.prepare('DELETE FROM saved_searches WHERE id = ?').run(id);
    return Number(info.changes) > 0;
  }

  private getDescendantCollectionIds(rootId: string): string[] {
    const db = this.ensureDb();
    const all = db.prepare('SELECT id, parent_id FROM collections').all() as Array<{ id: string; parent_id: string | null }>;
    const result = new Set<string>([rootId]);
    let added = true;
    while (added) {
      added = false;
      for (const c of all) {
        if (c.parent_id && result.has(c.parent_id) && !result.has(c.id)) {
          result.add(c.id);
          added = true;
        }
      }
    }
    return Array.from(result);
  }

  // ==========================================================================
  // Collections & Tags
  // ==========================================================================

  listCollections(): LitCollection[] {
    const db = this.ensureDb();
    const rows = db
      .prepare(`
        SELECT c.*, COUNT(i.id) AS item_count
        FROM collections c
        LEFT JOIN collection_items ci ON ci.collection_id = c.id
        LEFT JOIN items i ON i.id = ci.item_id AND i.deleted_at IS NULL
        GROUP BY c.id
        ORDER BY c.sort_order ASC, c.name COLLATE NOCASE ASC
      `)
      .all() as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      parentId: r.parent_id ? String(r.parent_id) : null,
      sortOrder: Number(r.sort_order ?? 0),
      itemCount: Number(r.item_count ?? 0),
      zoteroKey: r.zotero_key ? String(r.zotero_key) : undefined,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  listTags(): LitTag[] {
    const db = this.ensureDb();
    const rows = db
      .prepare(`
        SELECT t.id, t.name, t.color, COUNT(i.id) AS item_count
        FROM tags t
        JOIN item_tags it ON it.tag_id = t.id
        JOIN items i ON i.id = it.item_id AND i.deleted_at IS NULL
        GROUP BY t.id
        HAVING item_count > 0
        ORDER BY item_count DESC, t.name COLLATE NOCASE ASC
      `)
      .all() as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      color: r.color ? String(r.color) : undefined,
      itemCount: Number(r.item_count ?? 0),
    }));
  }

  createCollection(name: string, parentId: string | null = null, zoteroKey?: string): LitCollection {
    const db = this.ensureDb();
    const cleanName = name.trim();
    if (!cleanName) throw new Error('合集名称不能为空');
    if (zoteroKey) {
      const existing = db.prepare('SELECT id FROM collections WHERE zotero_key = ?').get(zoteroKey) as
        | { id: string }
        | undefined;
      if (existing) {
        return this.listCollections().find((c) => c.id === existing.id)!;
      }
    }
    const id = shortId('col');
    const now = new Date().toISOString();
    db.prepare(
      'INSERT INTO collections (id, name, parent_id, sort_order, zotero_key, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?, ?)',
    ).run(id, cleanName, parentId ?? null, zoteroKey ?? null, now, now);
    return this.listCollections().find((c) => c.id === id)!;
  }

  renameCollection(collectionId: string, name: string): LitCollection {
    const db = this.ensureDb();
    const cleanName = name.trim();
    if (!cleanName) throw new Error('合集名称不能为空');
    const info = db
      .prepare('UPDATE collections SET name = ?, updated_at = ? WHERE id = ?')
      .run(cleanName, new Date().toISOString(), collectionId);
    if (Number(info.changes) === 0) throw new Error(`未找到合集: ${collectionId}`);
    return this.listCollections().find((c) => c.id === collectionId)!;
  }

  moveCollection(collectionId: string, parentId: string | null): LitCollection {
    const db = this.ensureDb();
    if (parentId === collectionId) throw new Error('不能把合集移动到自身下');
    if (parentId) {
      const descendants = this.getDescendantCollectionIds(collectionId);
      if (descendants.includes(parentId)) {
        throw new Error('不能把合集移动到其子合集下');
      }
    }
    const info = db
      .prepare('UPDATE collections SET parent_id = ?, updated_at = ? WHERE id = ?')
      .run(parentId ?? null, new Date().toISOString(), collectionId);
    if (Number(info.changes) === 0) throw new Error(`未找到合集: ${collectionId}`);
    return this.listCollections().find((c) => c.id === collectionId)!;
  }

  deleteCollection(collectionId: string): boolean {
    const db = this.ensureDb();
    const info = db.prepare('DELETE FROM collections WHERE id = ?').run(collectionId);
    return Number(info.changes) > 0;
  }

  addItemsToCollection(collectionId: string, itemIds: string[]): void {
    const db = this.ensureDb();
    const colExists = db.prepare('SELECT id FROM collections WHERE id = ?').get(collectionId);
    if (!colExists) throw new Error(`未找到合集: ${collectionId}`);
    const ins = db.prepare('INSERT OR IGNORE INTO collection_items (collection_id, item_id) VALUES (?, ?)');
    for (const itemId of itemIds) {
      ins.run(collectionId, itemId);
    }
  }

  removeItemsFromCollection(collectionId: string, itemIds: string[]): void {
    const db = this.ensureDb();
    const del = db.prepare('DELETE FROM collection_items WHERE collection_id = ? AND item_id = ?');
    for (const itemId of itemIds) {
      del.run(collectionId, itemId);
    }
  }

  // ==========================================================================
  // Notes
  // ==========================================================================

  getNotes(itemId: string): LitNote[] {
    const db = this.ensureDb();
    const rows = db
      .prepare('SELECT * FROM notes WHERE item_id = ? ORDER BY updated_at DESC')
      .all(itemId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      itemId: String(r.item_id),
      title: String(r.title || ''),
      content: String(r.content || ''),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  saveNote(params: { itemId: string; noteId?: string; title?: string; content: string }): LitNote {
    const db = this.ensureDb();
    const itemExists = db.prepare('SELECT id FROM items WHERE id = ?').get(params.itemId);
    if (!itemExists) throw new Error(`未找到文献条目: ${params.itemId}`);
    const now = new Date().toISOString();
    const title = (params.title ?? '').trim() || params.content.split(/\r?\n/)[0]?.replace(/^#+\s*/, '').slice(0, 60) || '文献笔记';

    if (params.noteId) {
      const existing = db.prepare('SELECT id FROM notes WHERE id = ? AND item_id = ?').get(params.noteId, params.itemId);
      if (existing) {
        db.prepare('UPDATE notes SET title = ?, content = ?, updated_at = ? WHERE id = ?').run(
          title,
          params.content,
          now,
          params.noteId,
        );
        this.syncItemFts(params.itemId);
        return this.getNotes(params.itemId).find((n) => n.id === params.noteId)!;
      }
    }

    const noteId = shortId('note');
    db.prepare('INSERT INTO notes (id, item_id, title, content, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(
      noteId,
      params.itemId,
      title,
      params.content,
      now,
      now,
    );
    this.syncItemFts(params.itemId);
    return this.getNotes(params.itemId).find((n) => n.id === noteId)!;
  }

  deleteNote(noteId: string): boolean {
    const db = this.ensureDb();
    const row = db.prepare('SELECT item_id FROM notes WHERE id = ?').get(noteId) as { item_id: string } | undefined;
    if (!row) return false;
    const info = db.prepare('DELETE FROM notes WHERE id = ?').run(noteId);
    this.syncItemFts(row.item_id);
    return Number(info.changes) > 0;
  }

  // ==========================================================================
  // Overview & Export
  // ==========================================================================

  getOverview(search?: SearchLitItemsInput): LitOverviewResult {
    const db = this.ensureDb();
    const counts = db
      .prepare(`
        SELECT
          SUM(CASE WHEN deleted_at IS NULL THEN 1 ELSE 0 END) AS total,
          SUM(CASE WHEN deleted_at IS NULL AND read_status = 'unread' THEN 1 ELSE 0 END) AS unread_count,
          SUM(CASE WHEN deleted_at IS NULL AND read_status = 'reading' THEN 1 ELSE 0 END) AS reading_count,
          SUM(CASE WHEN deleted_at IS NULL AND starred = 1 THEN 1 ELSE 0 END) AS starred_count,
          SUM(CASE WHEN deleted_at IS NULL AND id NOT IN (SELECT item_id FROM collection_items) THEN 1 ELSE 0 END) AS unfiled_count,
          SUM(CASE WHEN deleted_at IS NOT NULL THEN 1 ELSE 0 END) AS trash_count
        FROM items
      `)
      .get() as Record<string, number>;

    return {
      config: this.getConfig(),
      zoteroDetectedPath: this.config.zoteroDbPath && fs.existsSync(this.config.zoteroDbPath)
        ? this.config.zoteroDbPath
        : detectDefaultZoteroDbPath(),
      totalItems: Number(counts?.total ?? 0),
      unreadCount: Number(counts?.unread_count ?? 0),
      readingCount: Number(counts?.reading_count ?? 0),
      starredCount: Number(counts?.starred_count ?? 0),
      unfiledCount: Number(counts?.unfiled_count ?? 0),
      trashCount: Number(counts?.trash_count ?? 0),
      duplicateGroupCount: this.findDuplicates().length,
      collections: this.listCollections(),
      tags: this.listTags(),
      savedSearches: this.listSavedSearches(),
      items: this.searchItems(search ?? {}),
    };
  }

  exportCitations(params: {
    itemIds?: string[];
    collectionId?: string;
    format: CitationFormat;
    saveToPath?: string;
  }): { text: string; count: number; savedPath?: string } {
    let items: LitItem[];
    if (params.itemIds?.length) {
      items = params.itemIds
        .map((id) => this.getItem(id))
        .filter((it): it is LitItem => Boolean(it));
    } else if (params.collectionId) {
      items = this.searchItems({ collectionId: params.collectionId, limit: 500 });
    } else {
      items = this.searchItems({ limit: 500 });
    }

    const text = formatCitationList(items, params.format);

    let savedPath: string | undefined;
    if (params.saveToPath?.trim()) {
      const absOut = path.resolve(params.saveToPath.trim());
      fs.mkdirSync(path.dirname(absOut), { recursive: true });
      fs.writeFileSync(absOut, text + (text ? '\n' : ''), 'utf-8');
      savedPath = absOut;
    }

    return { text, count: items.length, savedPath };
  }
}
