import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { LibraryStore } from './libraryStore.js';
import type { PdfStore } from './store.js';
import type {
  AnnotationColor,
  AnnotationStyle,
  LitCreator,
  LitImportZoteroResult,
  LitItemType,
} from './types.js';

function mapZoteroItemType(typeName: string): LitItemType {
  switch (typeName) {
    case 'journalArticle':
      return 'journalArticle';
    case 'conferencePaper':
      return 'conferencePaper';
    case 'bookSection':
      return 'bookSection';
    case 'book':
      return 'book';
    case 'thesis':
      return 'thesis';
    case 'preprint':
      return 'preprint';
    case 'report':
      return 'report';
    case 'webpage':
      return 'webpage';
    default:
      return 'misc';
  }
}

function htmlNoteToMarkdown(rawHtml: string): string {
  return rawHtml
    .replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_, lvl, inner) => `${'#'.repeat(Number(lvl))} ${inner}\n\n`)
    .replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, '- $1\n')
    .replace(/<\/?(?:p|div|br|ul|ol|blockquote)[^>]*>/gi, '\n')
    .replace(/<(?:strong|b)[^>]*>([\s\S]*?)<\/(?:strong|b)>/gi, '**$1**')
    .replace(/<(?:em|i)[^>]*>([\s\S]*?)<\/(?:em|i)>/gi, '*$1*')
    .replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, '`$1`')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function mapZoteroColor(hex?: string | null): AnnotationColor {
  const h = (hex || '').toLowerCase();
  if (h.includes('5fb236') || h.includes('green')) return 'green';
  if (h.includes('2ea8e5') || h.includes('blue')) return 'blue';
  if (h.includes('ff6666') || h.includes('e56eee') || h.includes('pink') || h.includes('red')) return 'pink';
  if (h.includes('a28ae5') || h.includes('purple')) return 'purple';
  return 'yellow';
}

function mapZoteroAnnotationType(t: number): AnnotationStyle {
  if (t === 2) return 'note';
  if (t === 3) return 'area';
  if (t === 5) return 'underline';
  return 'highlight';
}

function openZoteroReadOnly(dbPath: string): { db: DatabaseSync; cleanup: () => void } {
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    // Quick probe to ensure not locked by running Zotero WAL
    db.prepare('SELECT COUNT(*) FROM items').get();
    return { db, cleanup: () => db.close() };
  } catch {
    // Fallback: copy SQLite + WAL/SHM to temp dir and open snapshot cleanly
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zotero-import-snap-'));
    const snapDb = path.join(tmpDir, 'zotero.sqlite');
    fs.copyFileSync(dbPath, snapDb);
    for (const suffix of ['-wal', '-shm']) {
      if (fs.existsSync(dbPath + suffix)) {
        try {
          fs.copyFileSync(dbPath + suffix, snapDb + suffix);
        } catch {
          // Ignore sidecar copy errors
        }
      }
    }
    const db = new DatabaseSync(snapDb, { readOnly: true });
    return {
      db,
      cleanup: () => {
        try {
          db.close();
        } finally {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        }
      },
    };
  }
}

export async function importFromZoteroSqlite(params: {
  zoteroDbPath?: string;
  libraryStore: LibraryStore;
  pdfStore: PdfStore;
  copyPdfs?: boolean;
}): Promise<LitImportZoteroResult> {
  const sourceDbPath = path.resolve(
    params.zoteroDbPath?.trim() || path.join(os.homedir(), 'Zotero', 'zotero.sqlite'),
  );
  if (!fs.existsSync(sourceDbPath)) {
    throw new Error(`未找到 Zotero 数据库文件: ${sourceDbPath}`);
  }

  const zoteroDataDir = path.dirname(sourceDbPath);
  const copyPdfs = params.copyPdfs ?? true;
  const warnings: string[] = [];

  const { db: zdb, cleanup } = openZoteroReadOnly(sourceDbPath);
  try {
    let collectionsImported = 0;
    let itemsImported = 0;
    let itemsUpdated = 0;
    let pdfsCopied = 0;
    let pdfsMissing = 0;
    let notesImported = 0;
    let annotationsImported = 0;

    // 1. Import Collections (preserving multi-level parent hierarchy)
    const rawCols = zdb
      .prepare(`
        SELECT collectionID, collectionName, parentCollectionID, key
        FROM collections
        WHERE collectionID NOT IN (SELECT collectionID FROM deletedCollections)
      `)
      .all() as Array<{
      collectionID: number;
      collectionName: string;
      parentCollectionID: number | null;
      key: string;
    }>;

    const existingCols = params.libraryStore.listCollections();
    const zColIdToLocalId = new Map<number, string>();
    const byKey = new Map(existingCols.filter((c) => c.zoteroKey).map((c) => [c.zoteroKey!, c.id]));

    // Multiple passes so child collections always see created parent IDs
    const remaining = [...rawCols];
    let guard = 0;
    while (remaining.length > 0 && guard < 20) {
      guard++;
      let progressed = false;
      for (let i = remaining.length - 1; i >= 0; i--) {
        const col = remaining[i];
        if (col.parentCollectionID !== null && !zColIdToLocalId.has(col.parentCollectionID)) {
          continue;
        }
        const localParentId = col.parentCollectionID !== null ? zColIdToLocalId.get(col.parentCollectionID)! : null;
        const already = byKey.get(col.key);
        if (already) {
          zColIdToLocalId.set(col.collectionID, already);
        } else {
          const created = params.libraryStore.createCollection(col.collectionName, localParentId, col.key);
          zColIdToLocalId.set(col.collectionID, created.id);
          byKey.set(col.key, created.id);
          collectionsImported++;
        }
        remaining.splice(i, 1);
        progressed = true;
      }
      if (!progressed) break;
    }
    for (const col of remaining) {
      const already = byKey.get(col.key);
      if (already) {
        zColIdToLocalId.set(col.collectionID, already);
      } else {
        const created = params.libraryStore.createCollection(col.collectionName, null, col.key);
        zColIdToLocalId.set(col.collectionID, created.id);
        collectionsImported++;
      }
    }

    // 2. Load top-level regular items (exclude attachment / note / annotation / deleted)
    const rawItems = zdb
      .prepare(`
        SELECT i.itemID, i.key, it.typeName, i.dateAdded
        FROM items i
        JOIN itemTypes it ON i.itemTypeID = it.itemTypeID
        WHERE i.itemID NOT IN (SELECT itemID FROM deletedItems)
          AND it.typeName NOT IN ('attachment', 'note', 'annotation')
        ORDER BY i.itemID ASC
      `)
      .all() as Array<{ itemID: number; key: string; typeName: string; dateAdded: string }>;

    const fieldQuery = zdb.prepare(`
      SELECT COALESCE(f.fieldName, fc.fieldName) AS fieldName, idv.value
      FROM itemData id
      JOIN itemDataValues idv ON id.valueID = idv.valueID
      LEFT JOIN fields f ON id.fieldID = f.fieldID
      LEFT JOIN fieldsCombined fc ON id.fieldID = fc.fieldID
      WHERE id.itemID = ?
    `);
    const creatorQuery = zdb.prepare(`
      SELECT c.firstName, c.lastName, ct.creatorType
      FROM itemCreators ic
      JOIN creators c ON ic.creatorID = c.creatorID
      JOIN creatorTypes ct ON ic.creatorTypeID = ct.creatorTypeID
      WHERE ic.itemID = ?
      ORDER BY ic.orderIndex ASC
    `);
    const itemColsQuery = zdb.prepare('SELECT collectionID FROM collectionItems WHERE itemID = ?');
    const itemTagsQuery = zdb.prepare(
      'SELECT t.name FROM itemTags it JOIN tags t ON it.tagID = t.tagID WHERE it.itemID = ?',
    );
    const itemNotesQuery = zdb.prepare(`
      SELECT n.note, n.title
      FROM itemNotes n
      JOIN items i ON n.itemID = i.itemID
      WHERE n.parentItemID = ?
        AND i.itemID NOT IN (SELECT itemID FROM deletedItems)
    `);
    const itemAttachQuery = zdb.prepare(`
      SELECT ia.itemID, i.key, ia.linkMode, ia.contentType, ia.path
      FROM itemAttachments ia
      JOIN items i ON ia.itemID = i.itemID
      WHERE ia.parentItemID = ?
        AND i.itemID NOT IN (SELECT itemID FROM deletedItems)
      ORDER BY CASE WHEN ia.contentType = 'application/pdf' THEN 0 ELSE 1 END, ia.itemID ASC
    `);
    const itemAnnQuery = zdb.prepare(`
      SELECT a.type, a.text, a.comment, a.color, a.position
      FROM itemAnnotations a
      JOIN items i ON a.itemID = i.itemID
      WHERE a.parentItemID = ?
        AND i.itemID NOT IN (SELECT itemID FROM deletedItems)
    `);

    const zKeyToLocalId = new Map<string, string>();
    const resolveAttachmentPath = (rawPath: string, attKey: string): string => {
      if (rawPath.startsWith('storage:')) {
        const rel = rawPath.slice('storage:'.length).replace(/^[\\/]+/, '');
        return path.join(zoteroDataDir, 'storage', attKey, rel);
      }
      if (rawPath.startsWith('attachments:')) {
        const rel = rawPath.slice('attachments:'.length).replace(/^[\\/]+/, '');
        return path.join(zoteroDataDir, rel);
      }
      return rawPath;
    };

    for (const row of rawItems) {
      const fieldsRows = fieldQuery.all(row.itemID) as Array<{ fieldName: string; value: string }>;
      const fields: Record<string, string> = {};
      for (const fr of fieldsRows) {
        if (fr.fieldName && fr.value !== undefined && fr.value !== null) {
          fields[fr.fieldName] = String(fr.value);
        }
      }

      const creatorsRows = creatorQuery.all(row.itemID) as Array<{
        firstName: string | null;
        lastName: string | null;
        creatorType: string;
      }>;
      const creators: LitCreator[] = creatorsRows.map((c) => ({
        firstName: (c.firstName || '').trim(),
        lastName: (c.lastName || '').trim(),
        creatorType:
          c.creatorType === 'editor'
            ? 'editor'
            : c.creatorType === 'translator'
              ? 'translator'
              : 'author',
      }));

      const colIds = (itemColsQuery.all(row.itemID) as Array<{ collectionID: number }>)
        .map((c) => zColIdToLocalId.get(c.collectionID))
        .filter((id): id is string => Boolean(id));
      const tags = (itemTagsQuery.all(row.itemID) as Array<{ name: string }>)
        .map((t) => t.name.trim())
        .filter(Boolean);

      const title = fields.title || fields.shortTitle || `Zotero Item ${row.key}`;
      const date = fields.date || '';
      const year = date.match(/\d{4}/)?.[0] || '';
      const publicationTitle =
        fields.publicationTitle ||
        fields.proceedingsTitle ||
        fields.conferenceName ||
        fields.bookTitle ||
        fields.university ||
        '';
      const extra = fields.extra || '';
      const citationKeyMatch = extra.match(/Citation Key:\s*([^\s\r\n]+)/i);
      const arxivMatch = (fields.url || extra || '').match(/arxiv\.org\/(?:abs|pdf)\/([a-z\-]+\/\d{7}|\d{4}\.\d{4,5})/i);

      // Resolve primary PDF attachment path
      const attachments = itemAttachQuery.all(row.itemID) as Array<{
        itemID: number;
        key: string;
        linkMode: number;
        contentType: string | null;
        path: string | null;
      }>;

      let resolvedPdfPath: string | undefined;
      let primaryAttachmentItemId: number | undefined;
      const secondaryAttachments: Array<{ kind: 'pdf' | 'file' | 'link'; path?: string; url?: string; title?: string }> = [];

      for (const att of attachments) {
        const rawPath = (att.path || '').trim();
        if (!rawPath) continue;
        if (/^https?:\/\//i.test(rawPath)) {
          secondaryAttachments.push({ kind: 'link', url: rawPath });
          continue;
        }
        const candidate = resolveAttachmentPath(rawPath, att.key);
        const isPdf =
          att.contentType === 'application/pdf' ||
          candidate.toLowerCase().endsWith('.pdf');

        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          if (isPdf && !resolvedPdfPath) {
            resolvedPdfPath = candidate;
            primaryAttachmentItemId = att.itemID;
          } else {
            secondaryAttachments.push({
              kind: isPdf ? 'pdf' : 'file',
              path: candidate,
              title: path.basename(candidate),
            });
          }
        } else if (isPdf) {
          pdfsMissing++;
          warnings.push(`附件文件不存在（${title}）: ${candidate}`);
        }
      }

      const existingItem = params.libraryStore.findItemByZoteroKey(row.key);
      let targetItemId: string;
      let targetDocId: string | undefined;

      if (existingItem) {
        const updated = params.libraryStore.updateItem(existingItem.id, {
          itemType: mapZoteroItemType(row.typeName),
          title,
          creators,
          year,
          date,
          publicationTitle,
          volume: fields.volume ?? '',
          issue: fields.issue ?? '',
          pages: fields.pages ?? '',
          publisher: fields.publisher ?? '',
          doi: fields.DOI ?? '',
          arxivId: arxivMatch?.[1] ?? '',
          url: fields.url ?? '',
          abstractNote: fields.abstractNote ?? '',
          isbn: fields.ISBN ?? '',
          issn: fields.ISSN ?? '',
          language: fields.language ?? '',
          extra,
          collectionIds: Array.from(new Set([...existingItem.collectionIds, ...colIds])),
          tags: Array.from(new Set([...existingItem.tags, ...tags])),
        });
        targetItemId = updated.id;
        targetDocId = updated.pdfDocId;
        if (!targetDocId && resolvedPdfPath) {
          const attached = await params.libraryStore.attachPdfToItem(targetItemId, resolvedPdfPath, copyPdfs);
          targetDocId = attached.item.pdfDocId;
          if (attached.copied) pdfsCopied++;
        }
        itemsUpdated++;
      } else {
        const created = await params.libraryStore.addItem({
          itemType: mapZoteroItemType(row.typeName),
          title,
          creators,
          year,
          date,
          publicationTitle,
          volume: fields.volume ?? '',
          issue: fields.issue ?? '',
          pages: fields.pages ?? '',
          publisher: fields.publisher ?? '',
          doi: fields.DOI ?? '',
          arxivId: arxivMatch?.[1] ?? '',
          url: fields.url ?? '',
          abstractNote: fields.abstractNote ?? '',
          isbn: fields.ISBN ?? '',
          issn: fields.ISSN ?? '',
          language: fields.language ?? '',
          citationKey: citationKeyMatch?.[1],
          extra,
          zoteroKey: row.key,
          collectionIds: colIds,
          tags,
          sourcePdfPath: resolvedPdfPath,
          copyPdf: copyPdfs,
        });
        targetItemId = created.item.id;
        targetDocId = created.item.pdfDocId;
        if (created.pdfCopied) pdfsCopied++;
        itemsImported++;
      }
      zKeyToLocalId.set(row.key, targetItemId);

      // Import secondary attachments (extra PDFs / links / files) idempotently
      if (secondaryAttachments.length > 0) {
        const existingAtts = params.libraryStore.listAttachments(targetItemId);
        const existingUrls = new Set(existingAtts.map((a) => a.url).filter(Boolean));
        const existingTitles = new Set(existingAtts.map((a) => a.title));
        for (const sec of secondaryAttachments) {
          if (sec.kind === 'link' && sec.url && !existingUrls.has(sec.url)) {
            await params.libraryStore.addAttachment({
              itemId: targetItemId,
              kind: 'link',
              url: sec.url,
              title: sec.title,
            });
          } else if (sec.kind !== 'link' && sec.path && (!sec.title || !existingTitles.has(sec.title))) {
            const addedSec = await params.libraryStore.addAttachment({
              itemId: targetItemId,
              kind: sec.kind,
              path: sec.path,
              title: sec.title,
              copyFile: copyPdfs,
              setPrimary: false,
            });
            if (addedSec.copied) pdfsCopied++;
          }
        }
      }

      // Import item notes (only when item has no notes yet on re-import, or simple title+content dedup)
      const existingNotes = params.libraryStore.getNotes(targetItemId);
      const existingNoteSet = new Set(existingNotes.map((n) => n.content.trim()));
      const zNotes = itemNotesQuery.all(row.itemID) as Array<{ note: string | null; title: string | null }>;
      for (const zn of zNotes) {
        const md = htmlNoteToMarkdown(zn.note || '');
        if (md && !existingNoteSet.has(md)) {
          params.libraryStore.saveNote({
            itemId: targetItemId,
            title: zn.title?.trim() || undefined,
            content: md,
          });
          notesImported++;
        }
      }

      // Import Zotero PDF annotations into PdfStore when PDF is attached
      if (primaryAttachmentItemId && targetDocId) {
        const zAnns = itemAnnQuery.all(primaryAttachmentItemId) as Array<{
          type: number;
          text: string | null;
          comment: string | null;
          color: string | null;
          position: string | null;
        }>;
        const existingAnns = params.pdfStore.getAnnotations(targetDocId);
        const existingQuotes = new Set(
          existingAnns.map((a) => `${a.page}|${a.quote ?? ''}|${a.comment ?? ''}`),
        );

        for (const za of zAnns) {
          let page = 1;
          let rects = [{ x: 0.1, y: 0.1, w: 0.3, h: 0.03 }];
          if (za.position) {
            try {
              const pos = JSON.parse(za.position) as {
                pageIndex?: number;
                rects?: number[][];
              };
              if (typeof pos.pageIndex === 'number') {
                page = pos.pageIndex + 1;
              }
              if (Array.isArray(pos.rects) && pos.rects.length > 0) {
                // Zotero rects are PDF coordinate [x1, y1, x2, y2] bottom-left origin on ~612x792; normalize safely
                rects = pos.rects
                  .filter((r) => Array.isArray(r) && r.length >= 4)
                  .map((r) => {
                    const x1 = Math.max(0, Math.min(1, r[0] / 612));
                    const x2 = Math.max(0, Math.min(1, r[2] / 612));
                    const yTop = Math.max(0, Math.min(1, 1 - r[3] / 792));
                    const yBot = Math.max(0, Math.min(1, 1 - r[1] / 792));
                    return {
                      x: Math.min(x1, x2),
                      y: Math.min(yTop, yBot),
                      w: Math.max(0.02, Math.abs(x2 - x1)),
                      h: Math.max(0.015, Math.abs(yBot - yTop)),
                    };
                  });
              }
            } catch {
              // Keep default rect
            }
          }
          const quote = (za.text || '').trim() || undefined;
          const comment = (za.comment || '').trim();
          const sig = `${page}|${quote ?? ''}|${comment}`;
          if (!existingQuotes.has(sig) && (quote || comment)) {
            params.pdfStore.addAnnotation({
              docId: targetDocId,
              page,
              style: mapZoteroAnnotationType(za.type),
              color: mapZoteroColor(za.color),
              rects,
              quote,
              comment,
              author: 'user',
            });
            annotationsImported++;
          }
        }
      }
    }

    // 3. Import Zotero itemRelations (dc:relation links)
    try {
      const relRows = zdb
        .prepare(`
          SELECT i.key AS sourceKey, ir.object AS targetUri
          FROM itemRelations ir
          JOIN items i ON ir.itemID = i.itemID
        `)
        .all() as Array<{ sourceKey: string; targetUri: string }>;
      for (const rr of relRows) {
        const sourceLocal = zKeyToLocalId.get(rr.sourceKey);
        const targetKey = rr.targetUri.split('/').pop() || '';
        const targetLocal = zKeyToLocalId.get(targetKey);
        if (sourceLocal && targetLocal && sourceLocal !== targetLocal) {
          params.libraryStore.addRelation(sourceLocal, targetLocal);
        }
      }
    } catch {
      // Ignore if older Zotero DB has no itemRelations rows
    }

    params.libraryStore.setZoteroDbPathHint(sourceDbPath);

    return {
      sourceDbPath,
      libraryRoot: params.libraryStore.getConfig().libraryRoot,
      collectionsImported,
      itemsImported,
      itemsUpdated,
      pdfsCopied,
      pdfsMissing,
      notesImported,
      annotationsImported,
      warnings: warnings.slice(0, 30),
    };
  } finally {
    cleanup();
  }
}
