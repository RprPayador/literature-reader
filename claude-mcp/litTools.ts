import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  parseBibtexEntries,
  parseRisEntries,
} from '../src/citationFormatter.js';
import type { LibraryStore } from '../src/libraryStore.js';
import {
  downloadPdfFile,
  extractArxivIdFromText,
  extractDoiFromText,
  fetchMetadataByIdentifier,
} from '../src/metadataFetcher.js';
import type { PdfStore } from '../src/store.js';
import { normalizeInputPath } from '../src/store.js';
import type {
  CitationFormat,
  LitCollection,
  LitCreator,
  LitItem,
  LitItemType,
  LitReadStatus,
} from '../src/types.js';
import type { importFromZoteroSqlite as ImportFromZoteroSqliteFn } from '../src/zoteroImporter.js';
import {
  CitationFormatEnum,
  LitCreatorSchema,
  LitItemTypeEnum,
  LitReadStatusEnum,
  LitSearchCriteriaSchema,
  LitSortFieldEnum,
} from './schemas.js';

export interface LitToolDeps {
  server: McpServer;
  libraryStore: LibraryStore;
  store: PdfStore;
  importFromZoteroSqlite: typeof ImportFromZoteroSqliteFn;
}

function formatLitItemsMarkdown(items: LitItem[]): string {
  if (items.length === 0) return '未检索到符合条件的文献条目。';
  return items
    .map((it, idx) => {
      const author = formatCreatorShortSafe(it);
      const venue = it.publicationTitle ? ` · *${it.publicationTitle}*` : '';
      const pdf = it.pdfPath ? ' · 📄有PDF' : ' · 无PDF';
      const star = it.starred ? ' ★' : '';
      const tags = it.tags.length > 0 ? ` · 标签: ${it.tags.map((t) => `#${t}`).join(' ')}` : '';
      return `${idx + 1}. **${it.title}**${star} (\`${it.citationKey}\` / \`${it.id}\`)\n   ${author} (${it.year || 'n.d.'})${venue} · 状态: ${it.readStatus}${pdf} · 笔记: ${it.noteCount} · 批注: ${it.annotationCount}${tags}`;
    })
    .join('\n');
}

function formatCreatorShortSafe(it: LitItem): string {
  const authors = it.creators
    .filter((c) => c.creatorType === 'author' || c.creatorType === undefined)
    .map((c) => c.lastName || c.firstName)
    .filter(Boolean);
  if (authors.length === 0) return 'Unknown';
  if (authors.length === 1) return authors[0];
  if (authors.length === 2) return `${authors[0]} & ${authors[1]}`;
  return `${authors[0]} et al.`;
}

/** Render the (flat) collection list as an indented tree, same shape as the AGY tool. */
function renderCollectionTree(collections: LitCollection[]): string {
  if (collections.length === 0) return '- （暂无合集）';
  const byParent = new Map<string | null, LitCollection[]>();
  for (const c of collections) {
    const arr = byParent.get(c.parentId) ?? [];
    arr.push(c);
    byParent.set(c.parentId, arr);
  }
  const lines: string[] = [];
  const walk = (parentId: string | null, depth: number) => {
    for (const c of byParent.get(parentId) ?? []) {
      lines.push(`${'  '.repeat(depth)}- **${c.name}** (\`${c.id}\`, ${c.itemCount} 篇)`);
      walk(c.id, depth + 1);
    }
  };
  walk(null, 0);
  return lines.join('\n');
}

async function resolveCollectionIdsByInput(
  libraryStore: LibraryStore,
  collectionIds?: string[],
  collectionName?: string,
): Promise<string[]> {
  const out = new Set<string>(collectionIds ?? []);
  if (collectionName?.trim()) {
    const clean = collectionName.trim();
    const cols = libraryStore.listCollections();
    const hit = cols.find((c) => c.name.toLowerCase() === clean.toLowerCase());
    if (hit) {
      out.add(hit.id);
    } else {
      const created = libraryStore.createCollection(clean);
      out.add(created.id);
    }
  }
  return Array.from(out);
}

async function ingestLiteratureEntries(
  libraryStore: LibraryStore,
  params: {
    identifier?: string;
    bibtexOrRis?: string;
    pdfPath?: string;
    title?: string;
    itemType?: LitItemType;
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
    citationKey?: string;
    readStatus?: LitReadStatus;
    starred?: boolean;
    collectionIds?: string[];
    tags?: string[];
    note?: string;
    downloadPdf?: boolean;
    copyPdf?: boolean;
  },
): Promise<{ items: LitItem[]; warnings: string[] }> {
  const warnings: string[] = [];
  const createdItems: LitItem[] = [];
  const colIds = params.collectionIds ?? [];

  // 1. BibTeX / RIS batch import
  if (params.bibtexOrRis?.trim()) {
    const raw = params.bibtexOrRis.trim();
    const parsed = raw.includes('@') ? parseBibtexEntries(raw) : parseRisEntries(raw);
    if (parsed.length === 0) {
      throw new Error('未能从输入文本中解析出有效的 BibTeX 或 RIS 条目。');
    }
    for (const entry of parsed) {
      const existing = libraryStore.findItemByIdentifier(entry.doi, entry.arxivId);
      if (existing) {
        createdItems.push(existing);
        warnings.push(`跳过已存在文献: ${existing.title} (${existing.citationKey})`);
        continue;
      }
      const { item } = await libraryStore.addItem({
        ...entry,
        collectionIds: colIds,
        tags: Array.from(new Set([...(entry.tags ?? []), ...(params.tags ?? [])])),
        sourcePdfPath: parsed.length === 1 ? params.pdfPath : undefined,
        copyPdf: params.copyPdf ?? true,
      });
      if (params.note?.trim() && parsed.length === 1) {
        libraryStore.saveNote({ itemId: item.id, content: params.note.trim() });
      }
      createdItems.push(libraryStore.getItem(item.id)!);
    }
    return { items: createdItems, warnings };
  }

  // 2. Identifier (DOI / arXiv / URL)
  let resolvedMeta: Awaited<ReturnType<typeof fetchMetadataByIdentifier>> | null = null;
  const ident = params.identifier?.trim() || '';
  if (ident) {
    resolvedMeta = await fetchMetadataByIdentifier(ident);
  }

  const dup = libraryStore.findItemByIdentifier(
    resolvedMeta?.doi || params.doi,
    resolvedMeta?.arxivId || params.arxivId,
  );
  if (dup && !params.pdfPath) {
    if (colIds.length > 0) {
      for (const cid of colIds) libraryStore.addItemsToCollection(cid, [dup.id]);
    }
    if (params.note?.trim()) {
      libraryStore.saveNote({ itemId: dup.id, content: params.note.trim() });
    }
    warnings.push(`文献已存在，已自动归并到目标合集: ${dup.title} (${dup.citationKey})`);
    return { items: [libraryStore.getItem(dup.id)!], warnings };
  }

  let localPdfPath = params.pdfPath?.trim() ? normalizeInputPath(params.pdfPath) : undefined;
  let tempDownloadedPdf: string | undefined;

  if (!localPdfPath && (params.downloadPdf ?? true) && resolvedMeta?.pdfDownloadUrl) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lit-dl-'));
    tempDownloadedPdf = path.join(tmpDir, 'paper.pdf');
    try {
      await downloadPdfFile(resolvedMeta.pdfDownloadUrl, tempDownloadedPdf);
      localPdfPath = tempDownloadedPdf;
    } catch (err) {
      warnings.push(`已获取元数据，但自动下载 PDF 失败（可能受出版商限制）: ${err instanceof Error ? err.message : String(err)}`);
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tempDownloadedPdf = undefined;
      localPdfPath = undefined;
    }
  }

  try {
    const title =
      params.title?.trim() ||
      resolvedMeta?.title ||
      (localPdfPath ? path.parse(localPdfPath).name : '');
    if (!title) {
      throw new Error('请提供文献标题、DOI/arXiv ID、BibTeX 或 PDF 路径。');
    }

    const { item } = await libraryStore.addItem({
      itemType: params.itemType ?? resolvedMeta?.itemType ?? 'misc',
      title,
      creators: params.creators?.length ? params.creators : resolvedMeta?.creators ?? [],
      year: params.year ?? resolvedMeta?.year ?? '',
      date: params.date ?? resolvedMeta?.date ?? '',
      publicationTitle: params.publicationTitle ?? resolvedMeta?.publicationTitle ?? '',
      volume: params.volume ?? resolvedMeta?.volume ?? '',
      issue: params.issue ?? resolvedMeta?.issue ?? '',
      pages: params.pages ?? resolvedMeta?.pages ?? '',
      publisher: params.publisher ?? resolvedMeta?.publisher ?? '',
      doi: params.doi ?? resolvedMeta?.doi ?? '',
      arxivId: params.arxivId ?? resolvedMeta?.arxivId ?? '',
      url: params.url ?? resolvedMeta?.url ?? '',
      abstractNote: params.abstractNote ?? resolvedMeta?.abstractNote ?? '',
      citationKey: params.citationKey,
      readStatus: params.readStatus ?? 'unread',
      starred: params.starred ?? false,
      collectionIds: colIds,
      tags: params.tags ?? [],
      sourcePdfPath: localPdfPath,
      copyPdf: params.copyPdf ?? true,
    });

    if (params.note?.trim()) {
      libraryStore.saveNote({ itemId: item.id, content: params.note.trim() });
    }
    createdItems.push(libraryStore.getItem(item.id)!);
    return { items: createdItems, warnings };
  } finally {
    if (tempDownloadedPdf) {
      fs.rmSync(path.dirname(tempDownloadedPdf), { recursive: true, force: true });
    }
  }
}

export function registerLiteratureTools(deps: LitToolDeps): void {
  const { server, libraryStore, store, importFromZoteroSqlite } = deps;

  // --------------------------------------------------------------------------
  // Read-only overview
  // --------------------------------------------------------------------------

  server.registerTool(
    'lit_get_overview',
    {
      title: 'Literature Library Overview',
      description:
        'Get the shared literature library overview: library root path, counts (total/unread/reading/starred/unfiled/trash), ' +
        'the full collection tree, tags, saved searches, and (optionally filtered) items. Start here to orient yourself.',
      inputSchema: {
        query: z.string().optional().describe('Optional full-text filter for the items list.'),
        collectionId: z.string().optional(),
        tag: z.string().optional(),
        readStatus: LitReadStatusEnum.optional(),
        starredOnly: z.boolean().optional(),
        hasPdf: z.boolean().optional(),
        yearFrom: z.string().optional(),
        yearTo: z.string().optional(),
        minRating: z.number().int().min(0).max(5).optional(),
        unfiledOnly: z.boolean().optional(),
        itemType: LitItemTypeEnum.optional(),
        sortBy: LitSortFieldEnum.optional(),
        sortDir: z.enum(['asc', 'desc']).optional(),
        limit: z.number().int().min(1).max(200).optional().default(50),
      },
    },
    async (args) => {
      const overview = libraryStore.getOverview(args);
      const header =
        `文献库位置: \`${overview.config.libraryRoot}\`（共 ${overview.totalItems} 篇 · 未读 ${overview.unreadCount} · ` +
        `精读中 ${overview.readingCount} · 星标 ${overview.starredCount} · 未分类 ${overview.unfiledCount} · 回收站 ${overview.trashCount}）`;
      const colLines = overview.collections.length
        ? '\n\n## 合集树\n' + renderCollectionTree(overview.collections)
        : '';
      const tagLines = overview.tags.length
        ? '\n\n## 标签\n' + overview.tags.map((t) => `#${t.name}`).join(' · ')
        : '';
      return {
        content: [{ type: 'text', text: `${header}${colLines}${tagLines}\n\n## 条目\n${formatLitItemsMarkdown(overview.items)}` }],
        structuredContent: overview as unknown as Record<string, unknown>,
      };
    },
  );

  // --------------------------------------------------------------------------
  // Search / get
  // --------------------------------------------------------------------------

  server.registerTool(
    'lit_search',
    {
      title: 'Search Literature Library',
      description:
        'Full-text search of the shared literature library across title, authors, venue, abstract, DOI, citationKey, tags, notes, ' +
        'and indexed PDF body text. Filter by collection, tag, readStatus, year, rating, etc.',
      inputSchema: {
        query: z.string().optional().describe('Search keywords, DOI, arXiv ID, author, citationKey, or PDF fulltext.'),
        collectionId: z.string().optional().describe('Filter by collection ID (includes nested subcollections).'),
        unfiledOnly: z.boolean().optional(),
        tag: z.string().optional().describe('Filter by exact tag name.'),
        readStatus: LitReadStatusEnum.optional(),
        starredOnly: z.boolean().optional(),
        itemType: LitItemTypeEnum.optional(),
        year: z.string().optional(),
        yearFrom: z.string().optional(),
        yearTo: z.string().optional(),
        hasPdf: z.boolean().optional(),
        minRating: z.number().int().min(0).max(5).optional(),
        savedSearchId: z.string().optional(),
        sortBy: LitSortFieldEnum.optional(),
        sortDir: z.enum(['asc', 'desc']).optional(),
        limit: z.number().int().min(1).max(200).optional().default(50),
      },
    },
    async (args) => {
      const items = libraryStore.searchItems(args);
      return {
        content: [{ type: 'text', text: formatLitItemsMarkdown(items) }],
        structuredContent: { items, count: items.length },
      };
    },
  );

  server.registerTool(
    'lit_get_item',
    {
      title: 'Get Literature Item Details',
      description:
        'Retrieve full metadata, Markdown notes, formatted citations, PDF path, and linked PDF annotations for a library item ' +
        'by itemId or BibTeX citationKey.',
      inputSchema: {
        itemId: z.string().describe('Literature item ID (e.g. lit_...) or BibTeX citationKey.'),
      },
    },
    async (args) => {
      const detail = libraryStore.getItemDetail(args.itemId);
      if (!detail) {
        return {
          isError: true,
          content: [{ type: 'text', text: `未找到文献条目: ${args.itemId}` }],
        };
      }
      const annotations = detail.pdfDocId ? store.getAnnotations(detail.pdfDocId) : [];
      const lines = [
        `# ${detail.title}`,
        `- **ID**: \`${detail.id}\` | **Citation Key**: \`${detail.citationKey}\``,
        `- **类型**: ${detail.itemType} | **年份**: ${detail.year || 'n.d.'} | **状态**: ${detail.readStatus}${detail.starred ? ' | ★星标' : ''}`,
        `- **作者**: ${detail.creators.map((c) => `${c.firstName} ${c.lastName}`.trim()).join(', ') || 'Unknown'}`,
        detail.publicationTitle ? `- **期刊/会议**: ${detail.publicationTitle}` : '',
        detail.doi ? `- **DOI**: ${detail.doi}` : '',
        detail.arxivId ? `- **arXiv**: ${detail.arxivId}` : '',
        detail.pdfPath ? `- **PDF 路径**: \`${detail.pdfPath}\` (docId: \`${detail.pdfDocId}\`, 批注: ${annotations.length})` : '- **PDF**: 尚未关联',
        detail.tags.length ? `- **标签**: ${detail.tags.join(', ')}` : '',
        detail.abstractNote ? `\n## 摘要\n${detail.abstractNote}` : '',
        detail.notes.length
          ? `\n## 文献笔记 (${detail.notes.length})\n` + detail.notes.map((n) => `### ${n.title} (\`${n.id}\`)\n${n.content}`).join('\n\n')
          : '',
        `\n## BibTeX\n\`\`\`bibtex\n${detail.citations.bibtex}\n\`\`\``,
      ].filter(Boolean);

      return {
        content: [{ type: 'text', text: lines.join('\n') }],
        structuredContent: { item: detail, annotations },
      };
    },
  );

  server.registerTool(
    'lit_list_collections',
    {
      title: 'List Collections & Tags',
      description: 'List the hierarchical collection tree, tags, library root path, and summary counts of the shared library.',
      inputSchema: {},
    },
    async () => {
      const cols = libraryStore.listCollections();
      const tags = libraryStore.listTags();
      const cfg = libraryStore.getConfig();
      const lines = [
        `文献库位置: \`${cfg.libraryRoot}\``,
        '',
        '## 合集',
        renderCollectionTree(cols),
        '',
        '## 标签',
        tags.length ? tags.map((t) => `\`${t.name}\` (${t.itemCount})`).join(' · ') : '（无）',
      ];
      return {
        content: [{ type: 'text', text: lines.join('\n') }],
        structuredContent: { collections: cols, tags, config: cfg },
      };
    },
  );

  // --------------------------------------------------------------------------
  // Create / update / delete
  // --------------------------------------------------------------------------

  server.registerTool(
    'lit_add_item',
    {
      title: 'Add Literature Item',
      description:
        'Add one or more papers to the shared literature library via DOI, arXiv ID, paper URL, BibTeX/RIS text, local PDF path, ' +
        'or manual metadata. Automatically fetches metadata from Crossref/OpenAlex/arXiv and optionally downloads open-access PDFs.',
      inputSchema: {
        identifier: z.string().optional().describe('DOI (e.g. 10.1109/...), arXiv ID (e.g. 2401.12345), or paper landing URL.'),
        bibtexOrRis: z.string().optional().describe('Raw BibTeX or RIS text (supports multiple entries).'),
        pdfPath: z.string().optional().describe('Optional local PDF file path to attach and archive into the library.'),
        title: z.string().optional(),
        itemType: LitItemTypeEnum.optional(),
        creators: z.array(LitCreatorSchema).optional(),
        year: z.string().optional(),
        publicationTitle: z.string().optional(),
        volume: z.string().optional(),
        issue: z.string().optional(),
        pages: z.string().optional(),
        publisher: z.string().optional(),
        doi: z.string().optional(),
        arxivId: z.string().optional(),
        url: z.string().optional(),
        abstractNote: z.string().optional(),
        citationKey: z.string().optional(),
        collectionIds: z.array(z.string()).optional(),
        collectionName: z.string().optional().describe('Optional collection name; created automatically if not found.'),
        tags: z.array(z.string()).optional(),
        note: z.string().optional().describe('Optional initial Markdown reading note.'),
        readStatus: LitReadStatusEnum.optional(),
        starred: z.boolean().optional(),
        downloadPdf: z.boolean().optional().default(true),
        copyPdf: z.boolean().optional().default(true).describe('Copy and rename PDF into libraryRoot/pdfs/.'),
      },
    },
    async (args) => {
      const colIds = await resolveCollectionIdsByInput(libraryStore, args.collectionIds, args.collectionName);
      const res = await ingestLiteratureEntries(libraryStore, {
        ...args,
        collectionIds: colIds,
        pdfPath: args.pdfPath ? normalizeInputPath(args.pdfPath) : undefined,
      });
      const summary = formatLitItemsMarkdown(res.items);
      const warnText = res.warnings.length ? `\n\n提示：\n- ${res.warnings.join('\n- ')}` : '';
      return {
        content: [{ type: 'text', text: `已入库 ${res.items.length} 条文献：\n${summary}${warnText}` }],
        structuredContent: res,
      };
    },
  );

  server.registerTool(
    'lit_update_item',
    {
      title: 'Update Literature Item',
      description:
        'Update metadata, readStatus, rating, starred flag, citationKey, collections, tags, or attach a PDF for a library item.',
      inputSchema: {
        itemId: z.string().describe('Target item ID or citationKey.'),
        title: z.string().optional(),
        itemType: LitItemTypeEnum.optional(),
        creators: z.array(LitCreatorSchema).optional(),
        year: z.string().optional(),
        date: z.string().optional(),
        publicationTitle: z.string().optional(),
        volume: z.string().optional(),
        issue: z.string().optional(),
        pages: z.string().optional(),
        publisher: z.string().optional(),
        doi: z.string().optional(),
        arxivId: z.string().optional(),
        url: z.string().optional(),
        abstractNote: z.string().optional(),
        isbn: z.string().optional(),
        issn: z.string().optional(),
        language: z.string().optional(),
        extra: z.string().optional(),
        citationKey: z.string().optional(),
        readStatus: LitReadStatusEnum.optional(),
        rating: z.number().int().min(0).max(5).optional(),
        starred: z.boolean().optional(),
        collectionIds: z.array(z.string()).optional(),
        tags: z.array(z.string()).optional(),
        attachPdfPath: z.string().optional().describe('Optional local PDF path to attach/replace on this item.'),
      },
    },
    async (args) => {
      const target = libraryStore.getItem(args.itemId);
      if (!target) {
        return { isError: true, content: [{ type: 'text', text: `未找到文献: ${args.itemId}` }] };
      }
      const { itemId: _id, attachPdfPath, ...patch } = args;
      let updated = libraryStore.updateItem(target.id, patch);
      if (attachPdfPath?.trim()) {
        const attached = await libraryStore.attachPdfToItem(target.id, normalizeInputPath(attachPdfPath), true);
        updated = attached.item;
      }
      return {
        content: [{ type: 'text', text: `已更新文献「${updated.title}」(\`${updated.citationKey}\`)。` }],
        structuredContent: { item: updated },
      };
    },
  );

  server.registerTool(
    'lit_delete_item',
    {
      title: 'Delete Literature Item',
      description: 'Move an item to Trash (default), or permanently delete it when permanent=true.',
      inputSchema: {
        itemId: z.string(),
        permanent: z.boolean().optional().default(false),
        deletePdfFile: z.boolean().optional().default(false).describe('When permanent=true, also remove unreferenced archived PDF files.'),
      },
    },
    async (args) => {
      const target = libraryStore.getItem(args.itemId, true);
      const deleted = target
        ? libraryStore.deleteItem(target.id, { permanent: args.permanent, deletePdfFile: args.deletePdfFile })
        : false;
      return {
        content: [
          {
            type: 'text',
            text: deleted
              ? args.permanent
                ? `已彻底删除文献 ${args.itemId}。`
                : `已将文献 ${args.itemId} 移入回收站。`
              : `未找到文献 ${args.itemId}。`,
          },
        ],
        structuredContent: { deleted },
      };
    },
  );

  server.registerTool(
    'lit_batch_update',
    {
      title: 'Batch Update Literature Items',
      description:
        'Batch add/remove collections or tags, set readStatus/starred, or move to/restore from Trash for multiple items.',
      inputSchema: {
        itemIds: z.array(z.string()).min(1),
        addCollectionIds: z.array(z.string()).optional(),
        removeCollectionIds: z.array(z.string()).optional(),
        addTags: z.array(z.string()).optional(),
        removeTags: z.array(z.string()).optional(),
        readStatus: LitReadStatusEnum.optional(),
        starred: z.boolean().optional(),
        trash: z.boolean().optional(),
        restore: z.boolean().optional(),
      },
    },
    async (args) => {
      const { itemIds, ...patch } = args;
      const res = libraryStore.batchUpdateItems(itemIds, patch);
      return {
        content: [{ type: 'text', text: `已批量处理 ${res.updatedCount} 条文献。` }],
        structuredContent: res,
      };
    },
  );

  server.registerTool(
    'lit_trash',
    {
      title: 'Manage Literature Trash',
      description: 'List trashed items, restore items from Trash, or empty the Trash.',
      inputSchema: {
        action: z.enum(['list', 'restore', 'empty']),
        itemIds: z.array(z.string()).optional(),
        deletePdfFiles: z.boolean().optional().default(false),
      },
    },
    async (args) => {
      if (args.action === 'list') {
        const items = libraryStore.listTrash();
        return {
          content: [{ type: 'text', text: items.length ? formatLitItemsMarkdown(items) : '回收站为空。' }],
          structuredContent: { items, count: items.length },
        };
      }
      if (args.action === 'restore') {
        const res = libraryStore.batchUpdateItems(args.itemIds ?? [], { restore: true });
        return {
          content: [{ type: 'text', text: `已从回收站恢复 ${res.updatedCount} 条文献。` }],
          structuredContent: res,
        };
      }
      const removedCount = libraryStore.emptyTrash(args.deletePdfFiles);
      return {
        content: [{ type: 'text', text: `已清空回收站（彻底移除 ${removedCount} 条文献）。` }],
        structuredContent: { removedCount },
      };
    },
  );

  // --------------------------------------------------------------------------
  // Duplicates & merge
  // --------------------------------------------------------------------------

  server.registerTool(
    'lit_find_duplicates',
    {
      title: 'Find Duplicate Literature Items',
      description: 'Detect duplicate papers by matching DOI, arXiv ID, or normalized title.',
      inputSchema: {},
    },
    async () => {
      const groups = libraryStore.findDuplicates();
      const text =
        groups.length === 0
          ? '未检测到重复文献。'
          : groups
              .map(
                (g, idx) =>
                  `${idx + 1}. [${g.reason}] ${g.matchKey} (${g.items.length} 篇): ` +
                  g.items.map((it) => `\`${it.id}\` (${it.title})`).join(' | '),
              )
              .join('\n');
      return {
        content: [{ type: 'text', text }],
        structuredContent: { groups, count: groups.length },
      };
    },
  );

  server.registerTool(
    'lit_merge_items',
    {
      title: 'Merge Duplicate Literature Items',
      description:
        'Merge duplicate items into a single kept item (preserving collections, tags, notes, attachments, and relations).',
      inputSchema: {
        keepId: z.string(),
        mergeIds: z.array(z.string()).min(1),
      },
    },
    async (args) => {
      const merged = libraryStore.mergeItems(args.keepId, args.mergeIds);
      return {
        content: [{ type: 'text', text: `已将 ${args.mergeIds.length} 条重复项合并到「${merged.title}」(\`${merged.citationKey}\`)。` }],
        structuredContent: { item: merged },
      };
    },
  );

  // --------------------------------------------------------------------------
  // Attachments / relations / saved searches
  // --------------------------------------------------------------------------

  server.registerTool(
    'lit_manage_attachments',
    {
      title: 'Manage Item Attachments',
      description: 'List, add (local PDF/file or URL link), remove, or set primary PDF attachment on a literature item.',
      inputSchema: {
        action: z.enum(['list', 'add', 'remove', 'set_primary']),
        itemId: z.string().optional(),
        attachmentId: z.string().optional(),
        kind: z.enum(['pdf', 'file', 'link']).optional(),
        path: z.string().optional(),
        url: z.string().optional(),
        title: z.string().optional(),
        setPrimary: z.boolean().optional(),
        deleteFile: z.boolean().optional().default(false),
      },
    },
    async (args) => {
      if (args.action === 'list') {
        if (!args.itemId) throw new Error('列出附件需要 itemId');
        const attachments = libraryStore.listAttachments(args.itemId);
        return {
          content: [{ type: 'text', text: `共 ${attachments.length} 个附件。` }],
          structuredContent: { attachments },
        };
      }
      if (args.action === 'add') {
        if (!args.itemId) throw new Error('添加附件需要 itemId');
        const res = await libraryStore.addAttachment({
          itemId: args.itemId,
          kind: args.kind ?? (args.url ? 'link' : 'pdf'),
          path: args.path ? normalizeInputPath(args.path) : undefined,
          url: args.url,
          title: args.title,
          copyFile: true,
          setPrimary: args.setPrimary,
        });
        return {
          content: [{ type: 'text', text: `已添加附件「${res.attachment.title}」(\`${res.attachment.id}\`)。` }],
          structuredContent: res,
        };
      }
      if (args.action === 'set_primary') {
        if (!args.itemId || !args.attachmentId) throw new Error('需要 itemId 与 attachmentId');
        const item = libraryStore.setPrimaryAttachment(args.itemId, args.attachmentId);
        return {
          content: [{ type: 'text', text: `已将附件 ${args.attachmentId} 设为主 PDF。` }],
          structuredContent: { item },
        };
      }
      if (!args.attachmentId) throw new Error('删除附件需要 attachmentId');
      const removed = libraryStore.removeAttachment(args.attachmentId, args.deleteFile);
      return {
        content: [{ type: 'text', text: removed ? '已移除附件。' : '未找到附件。' }],
        structuredContent: { removed },
      };
    },
  );

  server.registerTool(
    'lit_manage_relations',
    {
      title: 'Manage Related Literature Items',
      description: 'List, link, or unlink related papers in the library.',
      inputSchema: {
        action: z.enum(['list', 'add', 'remove']),
        itemId: z.string(),
        relatedItemId: z.string().optional(),
      },
    },
    async (args) => {
      if (args.action === 'add') {
        if (!args.relatedItemId) throw new Error('需要 relatedItemId');
        libraryStore.addRelation(args.itemId, args.relatedItemId);
      } else if (args.action === 'remove') {
        if (!args.relatedItemId) throw new Error('需要 relatedItemId');
        libraryStore.removeRelation(args.itemId, args.relatedItemId);
      }
      const relatedItems = libraryStore.getRelatedItems(args.itemId);
      return {
        content: [{ type: 'text', text: `当前共关联 ${relatedItems.length} 篇文献。` }],
        structuredContent: { relatedItems },
      };
    },
  );

  server.registerTool(
    'lit_manage_saved_search',
    {
      title: 'Manage Saved Searches',
      description: 'List, create/update, or delete saved smart searches.',
      inputSchema: {
        action: z.enum(['list', 'save', 'delete']),
        savedSearchId: z.string().optional(),
        name: z.string().optional(),
        criteria: LitSearchCriteriaSchema.optional(),
      },
    },
    async (args) => {
      if (args.action === 'list') {
        const savedSearches = libraryStore.listSavedSearches();
        return {
          content: [{ type: 'text', text: `共 ${savedSearches.length} 个保存的智能搜索。` }],
          structuredContent: { savedSearches },
        };
      }
      if (args.action === 'delete') {
        if (!args.savedSearchId) throw new Error('删除需要 savedSearchId');
        const deleted = libraryStore.deleteSavedSearch(args.savedSearchId);
        return {
          content: [{ type: 'text', text: deleted ? '已删除智能搜索。' : '未找到智能搜索。' }],
          structuredContent: { deleted },
        };
      }
      const saved = libraryStore.saveSavedSearch({
        id: args.savedSearchId,
        name: args.name || '智能搜索',
        criteria: args.criteria ?? {},
      });
      return {
        content: [{ type: 'text', text: `已保存智能搜索「${saved.name}」(\`${saved.id}\`)。` }],
        structuredContent: { savedSearch: saved },
      };
    },
  );

  server.registerTool(
    'lit_set_fulltext',
    {
      title: 'Index PDF Fulltext for Literature Item',
      description: 'Store extracted PDF body fulltext on a library item so lit_search indexes full paper text.',
      inputSchema: {
        itemId: z.string(),
        fulltext: z.string(),
      },
    },
    async (args) => {
      const item = libraryStore.setItemFulltext(args.itemId, args.fulltext);
      return {
        content: [{ type: 'text', text: `已为「${item.title}」更新 PDF 全文检索索引。` }],
        structuredContent: { item },
      };
    },
  );

  // --------------------------------------------------------------------------
  // Collections & notes
  // --------------------------------------------------------------------------

  server.registerTool(
    'lit_manage_collection',
    {
      title: 'Manage Literature Collections',
      description: 'Create, rename, move, or delete collections, or add/remove items from a collection.',
      inputSchema: {
        action: z.enum(['create', 'rename', 'move', 'delete', 'add_items', 'remove_items']),
        collectionId: z.string().optional(),
        name: z.string().optional(),
        parentId: z.string().nullable().optional(),
        itemIds: z.array(z.string()).optional(),
      },
    },
    async (args) => {
      if (args.action === 'create') {
        const col = libraryStore.createCollection(args.name || '新合集', args.parentId ?? null);
        return {
          content: [{ type: 'text', text: `已创建合集「${col.name}」(\`${col.id}\`)。` }],
          structuredContent: { collection: col },
        };
      }
      if (!args.collectionId) {
        throw new Error('该操作必须提供 collectionId');
      }
      if (args.action === 'rename') {
        const col = libraryStore.renameCollection(args.collectionId, args.name || '未命名合集');
        return { content: [{ type: 'text', text: `已重命名合集为「${col.name}」。` }], structuredContent: { collection: col } };
      }
      if (args.action === 'move') {
        const col = libraryStore.moveCollection(args.collectionId, args.parentId ?? null);
        return { content: [{ type: 'text', text: `已移动合集「${col.name}」。` }], structuredContent: { collection: col } };
      }
      if (args.action === 'delete') {
        const deleted = libraryStore.deleteCollection(args.collectionId);
        return { content: [{ type: 'text', text: deleted ? '已删除合集。' : '未找到合集。' }], structuredContent: { deleted } };
      }
      if (args.action === 'add_items') {
        libraryStore.addItemsToCollection(args.collectionId, args.itemIds ?? []);
        return { content: [{ type: 'text', text: `已将 ${args.itemIds?.length ?? 0} 篇文献加入合集。` }], structuredContent: { ok: true } };
      }
      libraryStore.removeItemsFromCollection(args.collectionId, args.itemIds ?? []);
      return { content: [{ type: 'text', text: `已从合集移除 ${args.itemIds?.length ?? 0} 篇文献。` }], structuredContent: { ok: true } };
    },
  );

  server.registerTool(
    'lit_manage_note',
    {
      title: 'Manage Literature Notes',
      description: 'Create, update, or delete Markdown notes attached to a literature item.',
      inputSchema: {
        action: z.enum(['save', 'delete']),
        itemId: z.string().optional().describe('Required for save.'),
        noteId: z.string().optional().describe('Provide noteId to update an existing note, or required for delete.'),
        title: z.string().optional(),
        content: z.string().optional().describe('Markdown note content (required for save).'),
      },
    },
    async (args) => {
      if (args.action === 'delete') {
        if (!args.noteId) throw new Error('删除笔记需要 noteId');
        const deleted = libraryStore.deleteNote(args.noteId);
        return { content: [{ type: 'text', text: deleted ? '已删除笔记。' : '未找到笔记。' }], structuredContent: { deleted } };
      }
      if (!args.itemId || !args.content) {
        throw new Error('保存笔记需要提供 itemId 和 content');
      }
      const target = libraryStore.getItem(args.itemId);
      if (!target) throw new Error(`未找到文献: ${args.itemId}`);
      const note = libraryStore.saveNote({
        itemId: target.id,
        noteId: args.noteId,
        title: args.title,
        content: args.content,
      });
      return {
        content: [{ type: 'text', text: `已保存「${target.title}」的笔记「${note.title}」(\`${note.id}\`)。` }],
        structuredContent: { note },
      };
    },
  );

  // --------------------------------------------------------------------------
  // Export & Zotero import
  // --------------------------------------------------------------------------

  server.registerTool(
    'lit_export_citations',
    {
      title: 'Export Citations / BibTeX',
      description:
        'Export citations in BibTeX, GB/T 7714, IEEE, APA, RIS, or Markdown for selected items, a collection, or the whole library. ' +
        'Optionally writes a .bib file directly to a LaTeX workspace path via saveToPath.',
      inputSchema: {
        format: CitationFormatEnum.optional().default('bibtex'),
        itemIds: z.array(z.string()).optional(),
        collectionId: z.string().optional(),
        saveToPath: z.string().optional().describe('Optional local file path (e.g. D:\\paper\\refs.bib) to save directly.'),
      },
    },
    async (args) => {
      const res = libraryStore.exportCitations({
        itemIds: args.itemIds,
        collectionId: args.collectionId,
        format: args.format as CitationFormat,
        saveToPath: args.saveToPath ? normalizeInputPath(args.saveToPath) : undefined,
      });
      const header = res.savedPath
        ? `已导出 ${res.count} 条 ${args.format} 引文并保存到 \`${res.savedPath}\`：\n\n`
        : `已生成 ${res.count} 条 ${args.format} 引文：\n\n`;
      return {
        content: [{ type: 'text', text: `${header}${res.text}` }],
        structuredContent: res,
      };
    },
  );

  server.registerTool(
    'lit_import_zotero',
    {
      title: 'Import from Local Zotero SQLite',
      description:
        'One-time or incremental read-only migration from local Zotero (zotero.sqlite) into the shared literature library, ' +
        'importing collections, metadata, tags, notes, PDF attachments (copied & renamed cleanly), and Zotero PDF annotations.',
      inputSchema: {
        zoteroDbPath: z.string().optional().describe('Path to zotero.sqlite (defaults to ~/Zotero/zotero.sqlite).'),
        copyPdfs: z.boolean().optional().default(true),
      },
    },
    async (args) => {
      const res = await importFromZoteroSqlite({
        zoteroDbPath: args.zoteroDbPath ? normalizeInputPath(args.zoteroDbPath) : undefined,
        libraryStore,
        pdfStore: store,
        copyPdfs: args.copyPdfs,
      });
      const msg =
        `Zotero 迁移完成（来源: \`${res.sourceDbPath}\` -> 独立库: \`${res.libraryRoot}\`）：\n` +
        `- 导入合集: ${res.collectionsImported}\n` +
        `- 新增文献: ${res.itemsImported}，更新已有: ${res.itemsUpdated}\n` +
        `- 复制归档 PDF: ${res.pdfsCopied}，缺失附件: ${res.pdfsMissing}\n` +
        `- 导入笔记: ${res.notesImported}，导入 PDF 批注: ${res.annotationsImported}` +
        (res.warnings.length ? `\n\n警告：\n- ${res.warnings.join('\n- ')}` : '');
      return {
        content: [{ type: 'text', text: msg }],
        structuredContent: res as unknown as Record<string, unknown>,
      };
    },
  );
}
