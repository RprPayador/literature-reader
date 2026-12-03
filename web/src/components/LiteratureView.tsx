import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  BookMarked,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Database,
  Download,
  ExternalLink,
  FileText,
  Folder,
  FolderPlus,
  LayoutGrid,
  Library,
  Link2,
  List,
  MessageSquarePlus,
  Paperclip,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Settings,
  Sparkles,
  Star,
  StickyNote,
  Tag,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type {
  CitationFormat,
  LitCollection,
  LitCreator,
  LitDuplicateGroup,
  LitImportZoteroResult,
  LitItem,
  LitItemDetail,
  LitItemType,
  LitOverviewResult,
  LitReadStatus,
  LitSortField,
} from '../../../src/types.js';
import type { HostCapabilitiesSummary, McpBridge } from '../mcpBridge.js';
import { loadPdfDocument } from '../pdfEngine.js';
import { attachPdfDragData } from '../tabState.js';

interface LiteratureViewProps {
  bridge: McpBridge;
  caps: HostCapabilitiesSummary;
  onOpenPdfPath: (path: string) => void;
  onOpenInNewHostTab?: (path: string) => void;
  onOpenSettings?: () => void;
  onAttachPdfToChat?: (file: { path: string; name: string; docId?: string }) => void;
  onInsertTextToChat: (markdown: string, label: string) => Promise<void>;
  onCopyText: (text: string, toastMsg: string) => Promise<boolean | void>;
  showToast: (msg: string) => void;
}

const READ_STATUS_LABELS: Record<LitReadStatus, string> = {
  unread: '未读',
  reading: '精读中',
  read: '已读',
};

const ITEM_TYPE_LABELS: Record<LitItemType, string> = {
  journalArticle: '期刊论文',
  conferencePaper: '会议论文',
  bookSection: '书籍章节',
  book: '专著/书籍',
  thesis: '学位论文',
  preprint: '预印本',
  report: '技术报告',
  webpage: '网页文献',
  misc: '其他文献',
};

function formatAuthorsShort(item: { creators?: LitCreator[] }): string {
  if (!item.creators || item.creators.length === 0) return 'Unknown';
  const authors = item.creators.filter((c) => c.creatorType === 'author');
  const list = authors.length > 0 ? authors : item.creators;
  const labelOf = (c: LitCreator) => {
    const f = c.firstName.trim();
    const l = c.lastName.trim();
    if (!f) return l || 'Unknown';
    if (!l) return f;
    return /[\u4e00-\u9fff]/.test(f + l) ? `${l}${f}` : l;
  };
  if (list.length === 1) return labelOf(list[0]);
  if (list.length === 2) return `${labelOf(list[0])} & ${labelOf(list[1])}`;
  return `${labelOf(list[0])} et al.`;
}

function nextReadStatus(cur: LitReadStatus): LitReadStatus {
  if (cur === 'unread') return 'reading';
  if (cur === 'reading') return 'read';
  return 'unread';
}

async function extractPdfTextFromBytes(
  bytes: Uint8Array,
  bridge: McpBridge,
  maxPages = 40,
): Promise<{ headText: string; fullText: string }> {
  const doc = await loadPdfDocument(bytes, bridge, { keepBytesIntact: false });
  try {
    const limit = Math.min(doc.numPages, maxPages);
    const pages: string[] = [];
    let headText = '';
    for (let p = 1; p <= limit; p++) {
      const page = await doc.getPage(p);
      const tc = await page.getTextContent();
      const text = tc.items
        .map((it) => (it && typeof it === 'object' && 'str' in it ? String((it as { str: unknown }).str) : ''))
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
      pages.push(text);
      if (p <= 2) {
        headText += (headText ? '\n' : '') + text;
      }
      try {
        page.cleanup();
      } catch {
        // Ignore cleanup failure
      }
    }
    return { headText, fullText: pages.join('\n') };
  } finally {
    await doc.destroy();
  }
}

export const LiteratureView: React.FC<LiteratureViewProps> = ({
  bridge,
  caps,
  onOpenPdfPath,
  onOpenInNewHostTab,
  onOpenSettings,
  onAttachPdfToChat,
  onInsertTextToChat,
  onCopyText,
  showToast,
}) => {
  const [overview, setOverview] = useState<LitOverviewResult | null>(null);
  const [loading, setLoading] = useState(false);

  // View mode & sorting
  const [viewLayout, setViewLayout] = useState<'table' | 'card'>('table');
  const [sortBy, setSortBy] = useState<LitSortField>('updatedAt');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');

  // Navigation scope & filters
  const [scope, setScope] = useState<
    'all' | 'starred' | 'unread' | 'reading' | 'unfiled' | 'collection' | 'tag' | 'savedSearch' | 'duplicates' | 'trash'
  >('all');
  const [selectedCollectionId, setSelectedCollectionId] = useState<string | null>(null);
  const [selectedTag, setSelectedTag] = useState<string | null>(null);
  const [selectedSavedSearchId, setSelectedSavedSearchId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [filterItemType, setFilterItemType] = useState<LitItemType | ''>('');
  const [filterHasPdf, setFilterHasPdf] = useState<'' | 'yes' | 'no'>('');
  const [filterMinRating, setFilterMinRating] = useState<number>(0);

  // Special views data
  const [trashItems, setTrashItems] = useState<LitItem[]>([]);
  const [dupGroups, setDupGroups] = useState<LitDuplicateGroup[]>([]);
  const [dupKeepChoice, setDupKeepChoice] = useState<Record<string, string>>({});

  // Multi-select & drag-drop
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [batchColId, setBatchColId] = useState('');
  const [batchTagInput, setBatchTagInput] = useState('');
  const [dragOverColId, setDragOverColId] = useState<string | null>(null);

  // Detail inspector & resizable 3-pane splitters
  const [selectedItemId, setSelectedItemId] = useState<string | null>(null);
  const [detail, setDetail] = useState<LitItemDetail | null>(null);
  const [detailTab, setDetailTab] = useState<'meta' | 'notes' | 'attachments' | 'citations'>('meta');
  const [editingMeta, setEditingMeta] = useState(false);
  const litWorkspaceRef = useRef<HTMLDivElement | null>(null);
  const [railWidth, setRailWidth] = useState(235);
  const [detailWidth, setDetailWidth] = useState(390);
  const [draggingSplit, setDraggingSplit] = useState<'rail' | 'detail' | null>(null);
  const rowClickTimerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (rowClickTimerRef.current) window.clearTimeout(rowClickTimerRef.current);
    },
    [],
  );

  const handleRowSingleClick = (item: LitItem) => {
    if (rowClickTimerRef.current) {
      window.clearTimeout(rowClickTimerRef.current);
      rowClickTimerRef.current = null;
    }
    rowClickTimerRef.current = window.setTimeout(() => {
      rowClickTimerRef.current = null;
      setSelectedItemId((prev) => (prev === item.id ? null : item.id));
    }, 220);
  };

  const handleRowDoubleClick = (item: LitItem) => {
    if (rowClickTimerRef.current) {
      window.clearTimeout(rowClickTimerRef.current);
      rowClickTimerRef.current = null;
    }
    if (item.pdfPath) {
      onOpenPdfPath(item.pdfPath);
    } else {
      showToast('该文献暂无关联 PDF，请先在右侧添加或绑定 PDF');
      setSelectedItemId(item.id);
    }
  };

  const startSplitDrag = (side: 'rail' | 'detail', e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const orig = side === 'rail' ? railWidth : detailWidth;
    const totalW = litWorkspaceRef.current?.clientWidth || window.innerWidth;
    setDraggingSplit(side);

    const onMove = (ev: MouseEvent) => {
      const dx = ev.clientX - startX;
      if (side === 'rail') {
        const maxRail = Math.max(200, totalW - (detail ? detailWidth : 0) - 260);
        setRailWidth(Math.max(150, Math.min(Math.min(440, maxRail), orig + dx)));
      } else {
        const maxDetail = Math.max(280, totalW - railWidth - 260);
        setDetailWidth(Math.max(260, Math.min(Math.min(680, maxDetail), orig - dx)));
      }
    };
    const onUp = () => {
      setDraggingSplit(null);
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const [metaDraft, setMetaDraft] = useState({
    title: '',
    citationKey: '',
    itemType: 'journalArticle' as LitItemType,
    creators: [] as LitCreator[],
    year: '',
    publicationTitle: '',
    volume: '',
    issue: '',
    pages: '',
    publisher: '',
    doi: '',
    arxivId: '',
    url: '',
    isbn: '',
    issn: '',
    language: '',
    extra: '',
    abstractNote: '',
  });
  const [newTagInput, setNewTagInput] = useState('');
  const [attachPdfDraft, setAttachPdfDraft] = useState('');
  const [attachLinkDraft, setAttachLinkDraft] = useState('');
  const [attachLinkTitle, setAttachLinkTitle] = useState('');
  const [relSearchDraft, setRelSearchDraft] = useState('');
  const [indexingFulltext, setIndexingFulltext] = useState(false);

  // Note draft
  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [noteTitleDraft, setNoteTitleDraft] = useState('');
  const [noteContentDraft, setNoteContentDraft] = useState('');

  // Modal / Drawer panels
  const [activePanel, setActivePanel] = useState<'none' | 'add' | 'zotero' | 'export' | 'saveSearch'>('none');
  const [addMode, setAddMode] = useState<'identifier' | 'bibtex' | 'pdf' | 'manual'>('identifier');
  const [identifierInput, setIdentifierInput] = useState('');
  const [bibtexInput, setBibtexInput] = useState('');
  const [pdfPathInput, setPdfPathInput] = useState('');
  const [pdfDragging, setPdfDragging] = useState(false);
  const pdfDropInputRef = useRef<HTMLInputElement>(null);
  const [downloadPdfFlag, setDownloadPdfFlag] = useState(true);
  const [addTagsInput, setAddTagsInput] = useState('');
  const [addCollectionId, setAddCollectionId] = useState('');
  const [manualTitle, setManualTitle] = useState('');
  const [manualAuthors, setManualAuthors] = useState('');
  const [manualYear, setManualYear] = useState('');
  const [manualVenue, setManualVenue] = useState('');
  const [manualDoi, setManualDoi] = useState('');
  const [submittingAdd, setSubmittingAdd] = useState(false);

  // Zotero import
  const [zoteroPathDraft, setZoteroPathDraft] = useState('');
  const [zoteroCopyPdfs, setZoteroCopyPdfs] = useState(true);
  const [importingZotero, setImportingZotero] = useState(false);
  const [zoteroResult, setZoteroResult] = useState<LitImportZoteroResult | null>(null);

  // Export
  const [exportFormat, setExportFormat] = useState<CitationFormat>('bibtex');
  const [exportSavePath, setExportSavePath] = useState('');
  const [exportPreview, setExportPreview] = useState('');

  // Saved search name
  const [savedSearchNameDraft, setSavedSearchNameDraft] = useState('');

  // Collection management
  const [newColName, setNewColName] = useState('');
  const [creatingColParentId, setCreatingColParentId] = useState<string | null | undefined>(undefined);
  const [renamingColId, setRenamingColId] = useState<string | null>(null);
  const [renameColDraft, setRenameColDraft] = useState('');
  const [expandedCols, setExpandedCols] = useState<Set<string>>(new Set());

  const loadOverview = useCallback(async () => {
    if (!caps.canCallServerTools) return;
    setLoading(true);
    try {
      const filter: Parameters<McpBridge['litGetOverview']>[0] = {
        limit: 400,
        sortBy,
        sortDir,
      };
      if (searchQuery.trim()) filter.query = searchQuery.trim();
      if (filterItemType) filter.itemType = filterItemType;
      if (filterHasPdf === 'yes') filter.hasPdf = true;
      else if (filterHasPdf === 'no') filter.hasPdf = false;
      if (filterMinRating > 0) filter.minRating = filterMinRating;

      if (scope === 'starred') filter.starredOnly = true;
      else if (scope === 'unread') filter.readStatus = 'unread';
      else if (scope === 'reading') filter.readStatus = 'reading';
      else if (scope === 'unfiled') filter.unfiledOnly = true;
      else if (scope === 'collection' && selectedCollectionId) filter.collectionId = selectedCollectionId;
      else if (scope === 'tag' && selectedTag) filter.tag = selectedTag;
      else if (scope === 'savedSearch' && selectedSavedSearchId) filter.savedSearchId = selectedSavedSearchId;

      const data = await bridge.litGetOverview(filter);
      setOverview(data);
      if (data.zoteroDetectedPath) {
        setZoteroPathDraft((prev) => prev || data.zoteroDetectedPath!);
      }
      setExpandedCols((prev) => {
        if (prev.size > 0) return prev;
        return new Set(data.collections.filter((c) => !c.parentId).map((c) => c.id));
      });

      if (scope === 'trash') {
        const tr = await bridge.litTrashAction('list');
        setTrashItems(tr.items ?? []);
      } else if (scope === 'duplicates') {
        const grps = await bridge.litFindDuplicates();
        setDupGroups(grps);
      }
    } catch (err) {
      showToast(`加载文献库失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLoading(false);
    }
  }, [
    bridge,
    caps.canCallServerTools,
    scope,
    selectedCollectionId,
    selectedTag,
    selectedSavedSearchId,
    searchQuery,
    filterItemType,
    filterHasPdf,
    filterMinRating,
    sortBy,
    sortDir,
    showToast,
  ]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void loadOverview();
    }, searchQuery ? 180 : 0);
    return () => window.clearTimeout(timer);
  }, [loadOverview, searchQuery]);

  const loadItemDetail = useCallback(
    async (itemId: string) => {
      if (!caps.canCallServerTools) return;
      try {
        const d = await bridge.litGetItemDetail(itemId);
        setDetail(d);
        setMetaDraft({
          title: d.title,
          citationKey: d.citationKey,
          itemType: d.itemType,
          creators: d.creators.map((c) => ({ ...c })),
          year: d.year,
          publicationTitle: d.publicationTitle,
          volume: d.volume,
          issue: d.issue,
          pages: d.pages,
          publisher: d.publisher,
          doi: d.doi,
          arxivId: d.arxivId,
          url: d.url,
          isbn: d.isbn ?? '',
          issn: d.issn ?? '',
          language: d.language ?? '',
          extra: d.extra ?? '',
          abstractNote: d.abstractNote,
        });
        setEditingMeta(false);
        setEditingNoteId(null);
        setNoteTitleDraft('');
        setNoteContentDraft('');
      } catch (err) {
        showToast(`加载文献详情失败：${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [bridge, caps.canCallServerTools, showToast],
  );

  useEffect(() => {
    if (selectedItemId && scope !== 'trash' && scope !== 'duplicates') {
      void loadItemDetail(selectedItemId);
    } else {
      setDetail(null);
    }
  }, [selectedItemId, scope, loadItemDetail]);

  useEffect(() => {
    if (!selectedItemId) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !editingMeta) {
        setSelectedItemId(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectedItemId, editingMeta]);

  const collectionsByParent = useMemo(() => {
    const map = new Map<string | null, LitCollection[]>();
    for (const c of overview?.collections ?? []) {
      const list = map.get(c.parentId) ?? [];
      list.push(c);
      map.set(c.parentId, list);
    }
    return map;
  }, [overview?.collections]);

  const toggleSort = (col: LitSortField) => {
    if (sortBy === col) {
      setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortBy(col);
      setSortDir(col === 'year' || col === 'rating' ? 'desc' : 'asc');
    }
  };

  const toggleSelectItem = (itemId: string, e?: React.MouseEvent | React.ChangeEvent) => {
    e?.stopPropagation();
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(itemId)) next.delete(itemId);
      else next.add(itemId);
      return next;
    });
  };

  const handleToggleStar = async (item: LitItem, e?: React.MouseEvent) => {
    e?.stopPropagation();
    try {
      await bridge.litUpdateItem(item.id, { starred: !item.starred });
      await loadOverview();
      if (selectedItemId === item.id) await loadItemDetail(item.id);
    } catch (err) {
      showToast(`更新失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleCycleStatus = async (item: LitItem, e?: React.MouseEvent) => {
    e?.stopPropagation();
    const next = nextReadStatus(item.readStatus);
    try {
      await bridge.litUpdateItem(item.id, { readStatus: next });
      await loadOverview();
      if (selectedItemId === item.id) await loadItemDetail(item.id);
    } catch (err) {
      showToast(`更新失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleSetRating = async (itemId: string, rating: number) => {
    try {
      await bridge.litUpdateItem(itemId, { rating });
      await loadOverview();
      if (selectedItemId === itemId) await loadItemDetail(itemId);
    } catch (err) {
      showToast(`评分更新失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleBatchUpdate = async (patch: Parameters<McpBridge['litBatchUpdate']>[1], msg: string) => {
    if (selectedIds.size === 0) return;
    try {
      const res = await bridge.litBatchUpdate(Array.from(selectedIds), patch);
      showToast(`${msg}（${res.updatedCount} 篇）`);
      if (patch.trash) setSelectedIds(new Set());
      await loadOverview();
      if (selectedItemId) await loadItemDetail(selectedItemId);
    } catch (err) {
      showToast(`批量操作失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleUploadedPdfFile = async (file: File) => {
    if (!file.name.toLowerCase().endsWith('.pdf')) {
      showToast('请选择 .pdf 格式文件');
      return;
    }
    setSubmittingAdd(true);
    try {
      const buf = new Uint8Array(await file.arrayBuffer());
      let headText = '';
      let fullText = '';
      try {
        const extracted = await extractPdfTextFromBytes(buf, bridge, 40);
        headText = extracted.headText;
        fullText = extracted.fullText;
      } catch {
        // Continue upload even if text extraction fails on scanned PDF
      }
      const tags = addTagsInput
        .split(/[,，;；]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const collectionIds = addCollectionId
        ? [addCollectionId]
        : scope === 'collection' && selectedCollectionId
          ? [selectedCollectionId]
          : [];

      const res = await bridge.litUploadPdfAndIngest({
        fileName: file.name,
        bytes: buf,
        extractedText: headText,
        fulltext: fullText,
        collectionIds,
        tags,
      });
      showToast(
        res.warnings.length > 0
          ? `已入库「${res.items[0]?.title ?? file.name}」（${res.warnings[0]}）`
          : `已识别元数据并归档入库「${res.items[0]?.title ?? file.name}」`,
      );
      setActivePanel('none');
      await loadOverview();
      if (res.items[0]) setSelectedItemId(res.items[0].id);
    } catch (err) {
      showToast(`PDF 拖入入库失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSubmittingAdd(false);
    }
  };

  const handleIndexItemFulltext = async (item: LitItemDetail | LitItem) => {
    if (!item.pdfPath) return;
    setIndexingFulltext(true);
    try {
      const bytes = await bridge.readPdfBytesChunked({ path: item.pdfPath, docId: item.pdfDocId });
      const { fullText } = await extractPdfTextFromBytes(bytes, bridge, 80);
      if (!fullText.trim()) {
        showToast('该 PDF 未检测到可提取的文本层（可能是纯扫描件）');
        return;
      }
      await bridge.litSetFulltext(item.id, fullText);
      showToast(`已完成全文索引（约 ${fullText.length} 字符）`);
      await loadOverview();
      if (selectedItemId === item.id) await loadItemDetail(item.id);
    } catch (err) {
      showToast(`全文索引失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setIndexingFulltext(false);
    }
  };

  const handleAddSubmit = async () => {
    setSubmittingAdd(true);
    try {
      const tags = addTagsInput
        .split(/[,，;；]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const collectionIds = addCollectionId
        ? [addCollectionId]
        : scope === 'collection' && selectedCollectionId
          ? [selectedCollectionId]
          : [];

      let res: { items: LitItem[]; warnings: string[] };
      if (addMode === 'identifier') {
        res = await bridge.litAddByInput({
          identifier: identifierInput,
          collectionIds,
          tags,
          downloadPdf: downloadPdfFlag,
        });
      } else if (addMode === 'bibtex') {
        res = await bridge.litAddByInput({
          bibtexOrRis: bibtexInput,
          collectionIds,
          tags,
        });
      } else if (addMode === 'pdf') {
        res = await bridge.litAddByInput({
          pdfPath: pdfPathInput,
          collectionIds,
          tags,
        });
      } else {
        const creators = manualAuthors
          .split(/[;；]+/)
          .map((s) => s.trim())
          .filter(Boolean)
          .map((name) => {
            if (name.includes(',')) {
              const [last, ...rest] = name.split(',');
              return { lastName: last.trim(), firstName: rest.join(',').trim(), creatorType: 'author' as const };
            }
            const parts = name.split(/\s+/);
            return {
              firstName: parts.slice(0, -1).join(' '),
              lastName: parts[parts.length - 1] || '',
              creatorType: 'author' as const,
            };
          });
        res = await bridge.litAddByInput({
          title: manualTitle,
          creators,
          year: manualYear,
          publicationTitle: manualVenue,
          doi: manualDoi,
          collectionIds,
          tags,
        });
      }

      showToast(
        res.warnings.length > 0
          ? `已入库 ${res.items.length} 篇（${res.warnings[0]}）`
          : `成功入库 ${res.items.length} 篇文献`,
      );
      setIdentifierInput('');
      setBibtexInput('');
      setPdfPathInput('');
      setManualTitle('');
      setManualAuthors('');
      setManualYear('');
      setManualVenue('');
      setManualDoi('');
      setAddTagsInput('');
      setActivePanel('none');
      await loadOverview();
      if (res.items[0]) {
        setSelectedItemId(res.items[0].id);
      }
    } catch (err) {
      showToast(`入库失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSubmittingAdd(false);
    }
  };

  const handleImportZotero = async () => {
    setImportingZotero(true);
    setZoteroResult(null);
    try {
      const res = await bridge.litImportZotero({
        zoteroDbPath: zoteroPathDraft.trim() || undefined,
        copyPdfs: zoteroCopyPdfs,
      });
      setZoteroResult(res);
      showToast(`已从 Zotero 导入 ${res.itemsImported} 篇文献、${res.pdfsCopied} 个 PDF`);
      await loadOverview();
    } catch (err) {
      showToast(`Zotero 导入失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setImportingZotero(false);
    }
  };

  const handleExportCitations = async (saveToDisk: boolean) => {
    try {
      const itemIds =
        selectedIds.size > 0
          ? Array.from(selectedIds)
          : overview?.items.map((i) => i.id);
      const res = await bridge.litExportCitations({
        format: exportFormat,
        itemIds,
        saveToPath: saveToDisk && exportSavePath.trim() ? exportSavePath.trim() : undefined,
      });
      setExportPreview(res.text);
      if (res.savedPath) {
        showToast(`已导出 ${res.count} 条引文至 ${res.savedPath}`);
      } else {
        await onCopyText(res.text, `已生成并复制 ${res.count} 条 ${exportFormat.toUpperCase()} 引文`);
      }
    } catch (err) {
      showToast(`导出失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleCreateCollection = async (parentId: string | null) => {
    if (!newColName.trim()) return;
    try {
      await bridge.litManageCollection({ action: 'create', name: newColName.trim(), parentId });
      setNewColName('');
      setCreatingColParentId(undefined);
      if (parentId) {
        setExpandedCols((prev) => new Set([...prev, parentId]));
      }
      await loadOverview();
    } catch (err) {
      showToast(`创建合集失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleSaveMeta = async () => {
    if (!detail) return;
    try {
      await bridge.litUpdateItem(detail.id, {
        ...metaDraft,
        creators: metaDraft.creators.filter((c) => c.lastName.trim() || c.firstName.trim()),
      });
      setEditingMeta(false);
      showToast('已保存文献元数据');
      await loadOverview();
      await loadItemDetail(detail.id);
    } catch (err) {
      showToast(`保存失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleSaveNote = async () => {
    if (!detail || !noteContentDraft.trim()) return;
    try {
      await bridge.litSaveNote({
        itemId: detail.id,
        noteId: editingNoteId ?? undefined,
        title: noteTitleDraft.trim() || undefined,
        content: noteContentDraft,
      });
      setEditingNoteId(null);
      setNoteTitleDraft('');
      setNoteContentDraft('');
      showToast('已保存文献笔记');
      await loadOverview();
      await loadItemDetail(detail.id);
    } catch (err) {
      showToast(`保存笔记失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleDropOnCollection = async (collectionId: string, colName: string, e: React.DragEvent) => {
    e.preventDefault();
    setDragOverColId(null);
    const raw = e.dataTransfer.getData('application/x-lit-items');
    if (!raw) return;
    try {
      const ids = JSON.parse(raw) as string[];
      if (ids.length === 0) return;
      await bridge.litBatchUpdate(ids, { addCollectionIds: [collectionId] });
      showToast(`已将 ${ids.length} 篇文献归入合集「${colName}」`);
      await loadOverview();
      if (selectedItemId && ids.includes(selectedItemId)) {
        await loadItemDetail(selectedItemId);
      }
    } catch {
      // Ignore invalid drag payload
    }
  };

  const renderCollectionNode = (col: LitCollection, depth: number) => {
    const children = collectionsByParent.get(col.id) ?? [];
    const expanded = expandedCols.has(col.id);
    const active = scope === 'collection' && selectedCollectionId === col.id;
    const isDragTarget = dragOverColId === col.id;

    return (
      <div key={col.id}>
        <div
          className={`lit-tree-row ${active ? 'active' : ''} ${isDragTarget ? 'drag-over' : ''}`}
          style={{ paddingLeft: 8 + depth * 12 }}
          onClick={() => {
            setScope('collection');
            setSelectedCollectionId(col.id);
          }}
          onDragOver={(e) => {
            if (e.dataTransfer.types.includes('application/x-lit-items')) {
              e.preventDefault();
              setDragOverColId(col.id);
            }
          }}
          onDragLeave={() => {
            if (dragOverColId === col.id) setDragOverColId(null);
          }}
          onDrop={(e) => void handleDropOnCollection(col.id, col.name, e)}
        >
          {children.length > 0 ? (
            <span
              className="lit-tree-caret"
              onClick={(e) => {
                e.stopPropagation();
                setExpandedCols((prev) => {
                  const next = new Set(prev);
                  if (next.has(col.id)) next.delete(col.id);
                  else next.add(col.id);
                  return next;
                });
              }}
            >
              {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            </span>
          ) : (
            <span style={{ width: 12, flexShrink: 0 }} />
          )}
          <Folder size={13} style={{ flexShrink: 0, color: active ? 'var(--text-info)' : 'var(--text-tertiary)' }} />
          {renamingColId === col.id ? (
            <input
              className="lit-inline-input"
              value={renameColDraft}
              onClick={(e) => e.stopPropagation()}
              onChange={(e) => setRenameColDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  void bridge
                    .litManageCollection({ action: 'rename', collectionId: col.id, name: renameColDraft })
                    .then(() => {
                      setRenamingColId(null);
                      return loadOverview();
                    });
                } else if (e.key === 'Escape') {
                  setRenamingColId(null);
                }
              }}
              onBlur={() => setRenamingColId(null)}
            />
          ) : (
            <span className="lit-tree-label" title={col.name}>
              {col.name}
            </span>
          )}
          <span className="lit-tree-count">{col.itemCount}</span>
          <span className="lit-tree-actions" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              className="icon-btn"
              title="新建子合集"
              onClick={() => {
                setCreatingColParentId(col.id);
                setNewColName('');
              }}
            >
              <Plus size={11} />
            </button>
            <button
              type="button"
              className="icon-btn"
              title="重命名"
              onClick={() => {
                setRenamingColId(col.id);
                setRenameColDraft(col.name);
              }}
            >
              <Pencil size={11} />
            </button>
            <button
              type="button"
              className="icon-btn"
              title="删除合集"
              onClick={() => {
                void bridge.litManageCollection({ action: 'delete', collectionId: col.id }).then(() => {
                  if (selectedCollectionId === col.id) {
                    setScope('all');
                    setSelectedCollectionId(null);
                  }
                  return loadOverview();
                });
              }}
            >
              <Trash2 size={11} />
            </button>
          </span>
        </div>

        {creatingColParentId === col.id && (
          <div className="lit-inline-create" style={{ paddingLeft: 24 + depth * 12 }}>
            <input
              placeholder="子合集名称..."
              value={newColName}
              onChange={(e) => setNewColName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void handleCreateCollection(col.id);
                else if (e.key === 'Escape') setCreatingColParentId(undefined);
              }}
            />
            <button type="button" className="mini-btn accent" onClick={() => void handleCreateCollection(col.id)}>
              创建
            </button>
          </div>
        )}

        {expanded && children.map((child) => renderCollectionNode(child, depth + 1))}
      </div>
    );
  };

  if (!caps.canCallServerTools) {
    return (
      <div className="empty-state">
        独立文献库需要连接 Antigravity MCP 服务后使用。请通过侧边栏或 <code>open_pdf</code> 打开本插件。
      </div>
    );
  }

  const visibleItems = overview?.items ?? [];
  const allChecked = visibleItems.length > 0 && visibleItems.every((it) => selectedIds.has(it.id));

  const renderSortIcon = (field: LitSortField) => {
    if (sortBy !== field) return null;
    return sortDir === 'asc' ? <ArrowUp size={10} /> : <ArrowDown size={10} />;
  };

  const relCandidates = useMemo(() => {
    if (!detail || !relSearchDraft.trim()) return [];
    const q = relSearchDraft.trim().toLowerCase();
    const already = new Set([detail.id, ...detail.relatedItems.map((r) => r.id)]);
    return visibleItems
      .filter((it) => !already.has(it.id) && (it.title.toLowerCase().includes(q) || it.citationKey.toLowerCase().includes(q)))
      .slice(0, 6);
  }, [detail, relSearchDraft, visibleItems]);

  return (
    <div className="lit-workbench">
      {/* Top Action Header */}
      <div className="lit-header">
        <div className="lit-header-left">
          <Library size={15} style={{ color: 'var(--text-info)' }} />
          <span style={{ fontWeight: 700, fontSize: 13.5 }}>个人文献库</span>
          <span className="lit-root-badge" title={`独立库路径: ${overview?.config.libraryRoot ?? '...'}`}>
            {overview?.config.libraryRoot ?? '加载中...'}
          </span>
        </div>
        <div className="lit-header-actions">
          <button
            type="button"
            className={`mini-btn ${activePanel === 'add' ? 'accent' : 'primary'}`}
            onClick={() => setActivePanel((p) => (p === 'add' ? 'none' : 'add'))}
          >
            <Plus size={12} /> 导入文献
          </button>
          <button
            type="button"
            className={`mini-btn ${activePanel === 'zotero' ? 'accent' : ''}`}
            onClick={() => setActivePanel((p) => (p === 'zotero' ? 'none' : 'zotero'))}
            title="从本地 Zotero 一键迁移合集、文献、笔记与 PDF"
          >
            <Database size={12} /> Zotero 迁移
          </button>
          <button
            type="button"
            className={`mini-btn ${activePanel === 'export' ? 'accent' : ''}`}
            onClick={() => {
              setActivePanel((p) => (p === 'export' ? 'none' : 'export'));
              setExportPreview('');
            }}
          >
            <Download size={12} /> 导出引文
          </button>
          {onOpenSettings && (
            <button
              type="button"
              className="icon-btn"
              onClick={onOpenSettings}
              title="设置"
            >
              <Settings size={13} />
            </button>
          )}
          <button type="button" className="icon-btn" onClick={() => void loadOverview()} title="刷新">
            <RefreshCw size={13} className={loading ? 'spin-icon' : undefined} />
          </button>
        </div>
      </div>

      {/* Empty Library Zotero Migration Banner */}
      {overview && overview.totalItems === 0 && overview.zoteroDetectedPath && activePanel === 'none' && (
        <div className="lit-banner">
          <div>
            <strong>检测到 Zotero 库</strong>：<code>{overview.zoteroDetectedPath}</code>
          </div>
          <button type="button" className="mini-btn accent" onClick={() => setActivePanel('zotero')}>
            <Database size={12} /> 立即迁移
          </button>
        </div>
      )}

      {/* Collapsible Sub-Panels (div-based inputs for strict iframe CSP) */}
      {activePanel === 'add' && (
        <div className="lit-panel-card">
          <div className="lit-panel-head">
            <div className="tab-strip" style={{ borderBottom: 0, paddingBottom: 0 }}>
              <button
                type="button"
                className={`tab-btn ${addMode === 'identifier' ? 'active' : ''}`}
                onClick={() => setAddMode('identifier')}
              >
                DOI / arXiv / 网址
              </button>
              <button
                type="button"
                className={`tab-btn ${addMode === 'bibtex' ? 'active' : ''}`}
                onClick={() => setAddMode('bibtex')}
              >
                BibTeX / RIS
              </button>
              <button
                type="button"
                className={`tab-btn ${addMode === 'pdf' ? 'active' : ''}`}
                onClick={() => setAddMode('pdf')}
              >
                本地 / 拖入 PDF 入库
              </button>
              <button
                type="button"
                className={`tab-btn ${addMode === 'manual' ? 'active' : ''}`}
                onClick={() => setAddMode('manual')}
              >
                手动新建
              </button>
            </div>
            <button type="button" className="icon-btn" onClick={() => setActivePanel('none')}>
              <X size={13} />
            </button>
          </div>

          {addMode === 'identifier' && (
            <div className="lit-panel-body">
              <input
                className="lit-input"
                placeholder="输入 DOI（10.1109/...）、arXiv ID（2401.12345）或论文网页链接..."
                value={identifierInput}
                onChange={(e) => setIdentifierInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handleAddSubmit();
                }}
              />
              <label className="lit-checkbox-row">
                <input
                  type="checkbox"
                  checked={downloadPdfFlag}
                  onChange={(e) => setDownloadPdfFlag(e.target.checked)}
                />
                自动尝试下载开放获取 PDF（arXiv / OpenAlex OA）并归档到本地库
              </label>
            </div>
          )}

          {addMode === 'bibtex' && (
            <div className="lit-panel-body">
              <textarea
                className="lit-textarea"
                rows={4}
                placeholder="粘贴一条或多条 BibTeX (@article{...}) 或 RIS (TY  - JOUR...) 文本..."
                value={bibtexInput}
                onChange={(e) => setBibtexInput(e.target.value)}
              />
            </div>
          )}

          {addMode === 'pdf' && (
            <div className="lit-panel-body">
              <div
                className={`dropzone ${pdfDragging ? 'dragging' : ''}`}
                onClick={() => pdfDropInputRef.current?.click()}
                onDragOver={(e) => {
                  e.preventDefault();
                  setPdfDragging(true);
                }}
                onDragLeave={() => setPdfDragging(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setPdfDragging(false);
                  const f = e.dataTransfer.files?.[0];
                  if (f) void handleUploadedPdfFile(f);
                }}
              >
                <input
                  ref={pdfDropInputRef}
                  type="file"
                  accept=".pdf,application/pdf"
                  style={{ display: 'none' }}
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) void handleUploadedPdfFile(f);
                    e.target.value = '';
                  }}
                />
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontWeight: 500 }}>
                  <Upload size={14} /> 拖入或点击选择 PDF：自动提取首页 DOI/arXiv 联网补全元数据 + 建立全文索引
                </div>
              </div>
              <input
                className="lit-input"
                placeholder="或者直接粘贴本地 PDF 路径（例如 D:\downloads\paper.pdf）..."
                value={pdfPathInput}
                onChange={(e) => setPdfPathInput(e.target.value)}
              />
            </div>
          )}

          {addMode === 'manual' && (
            <div className="lit-panel-body" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
              <input
                className="lit-input"
                style={{ gridColumn: '1 / -1' }}
                placeholder="论文标题 *"
                value={manualTitle}
                onChange={(e) => setManualTitle(e.target.value)}
              />
              <input
                className="lit-input"
                placeholder="作者（多位用分号隔开，如 Wang, Wei; Li, Ming）"
                value={manualAuthors}
                onChange={(e) => setManualAuthors(e.target.value)}
              />
              <input
                className="lit-input"
                placeholder="年份（如 2024）"
                value={manualYear}
                onChange={(e) => setManualYear(e.target.value)}
              />
              <input
                className="lit-input"
                placeholder="期刊 / 会议名称"
                value={manualVenue}
                onChange={(e) => setManualVenue(e.target.value)}
              />
              <input
                className="lit-input"
                placeholder="DOI（选填）"
                value={manualDoi}
                onChange={(e) => setManualDoi(e.target.value)}
              />
            </div>
          )}

          <div className="lit-panel-foot">
            <select
              className="lit-select"
              value={addCollectionId}
              onChange={(e) => setAddCollectionId(e.target.value)}
            >
              <option value="">归入合集（默认当前选中合集）</option>
              {(overview?.collections ?? []).map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
            <input
              className="lit-input"
              style={{ maxWidth: 220 }}
              placeholder="标签（逗号隔开，选填）"
              value={addTagsInput}
              onChange={(e) => setAddTagsInput(e.target.value)}
            />
            <button
              type="button"
              className="mini-btn accent"
              disabled={submittingAdd}
              onClick={() => void handleAddSubmit()}
            >
              <Check size={12} /> {submittingAdd ? '处理中...' : '确认入库'}
            </button>
          </div>
        </div>
      )}

      {activePanel === 'zotero' && (
        <div className="lit-panel-card">
          <div className="lit-panel-head">
            <span style={{ fontWeight: 600 }}>从本地 Zotero 数据库一键迁移</span>
            <button type="button" className="icon-btn" onClick={() => setActivePanel('none')}>
              <X size={13} />
            </button>
          </div>
          <div className="lit-panel-body">
            <input
              className="lit-input"
              placeholder="zotero.sqlite 路径（留空默认 ~/Zotero/zotero.sqlite）"
              value={zoteroPathDraft}
              onChange={(e) => setZoteroPathDraft(e.target.value)}
            />
            <label className="lit-checkbox-row">
              <input
                type="checkbox"
                checked={zoteroCopyPdfs}
                onChange={(e) => setZoteroCopyPdfs(e.target.checked)}
              />
              复制并按「年份_第一作者_标题.pdf」重命名归档到独立库（推荐：之后可彻底脱离/卸载 Zotero）
            </label>
            {zoteroResult && (
              <div
                className="lit-import-report"
                style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}
              >
                <span>
                  迁移完成：合集 +{zoteroResult.collectionsImported} · 新增文献 {zoteroResult.itemsImported} · 更新{' '}
                  {zoteroResult.itemsUpdated} · 复制 PDF {zoteroResult.pdfsCopied} · 缺失 {zoteroResult.pdfsMissing} · 笔记{' '}
                  {zoteroResult.notesImported} · 批注 {zoteroResult.annotationsImported}
                </span>
                <button type="button" className="mini-btn accent" onClick={() => setActivePanel('none')}>
                  完成并收起
                </button>
              </div>
            )}
          </div>
          <div className="lit-panel-foot">
            <span style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>
              全程只读访问原库，支持增量重复执行不产生重复条目
            </span>
            <button
              type="button"
              className="mini-btn accent"
              disabled={importingZotero}
              onClick={() => void handleImportZotero()}
            >
              <Database size={12} /> {importingZotero ? '正在迁移...' : '开始迁移'}
            </button>
          </div>
        </div>
      )}

      {activePanel === 'export' && (
        <div className="lit-panel-card">
          <div className="lit-panel-head">
            <span style={{ fontWeight: 600 }}>
              {selectedIds.size > 0
                ? `导出已勾选的 ${selectedIds.size} 篇文献引文`
                : `导出当前列表引文（共 ${visibleItems.length} 篇）`}
            </span>
            <button type="button" className="icon-btn" onClick={() => setActivePanel('none')}>
              <X size={13} />
            </button>
          </div>
          <div className="lit-panel-body">
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
              <select
                className="lit-select"
                value={exportFormat}
                onChange={(e) => setExportFormat(e.target.value as CitationFormat)}
              >
                <option value="bibtex">BibTeX (.bib)</option>
                <option value="gbt7714">GB/T 7714-2015</option>
                <option value="ieee">IEEE</option>
                <option value="apa">APA</option>
                <option value="ris">RIS</option>
                <option value="csljson">CSL-JSON (.json)</option>
                <option value="csv">CSV 表格 (.csv)</option>
                <option value="markdown">Markdown</option>
              </select>
              <input
                className="lit-input"
                style={{ flex: 1, minWidth: 200 }}
                placeholder="可选：直接保存到本地路径（如 D:\report\refs.bib）"
                value={exportSavePath}
                onChange={(e) => setExportSavePath(e.target.value)}
              />
              <button type="button" className="mini-btn accent" onClick={() => void handleExportCitations(false)}>
                <Copy size={12} /> 生成并复制
              </button>
              {exportSavePath.trim() && (
                <button type="button" className="mini-btn" onClick={() => void handleExportCitations(true)}>
                  <Download size={12} /> 写入文件
                </button>
              )}
            </div>
            {exportPreview && <textarea className="lit-textarea" rows={5} readOnly value={exportPreview} />}
          </div>
        </div>
      )}

      {activePanel === 'saveSearch' && (
        <div className="lit-panel-card">
          <div className="lit-panel-head">
            <span style={{ fontWeight: 600 }}>保存当前筛选条件为智能搜索</span>
            <button type="button" className="icon-btn" onClick={() => setActivePanel('none')}>
              <X size={13} />
            </button>
          </div>
          <div className="lit-panel-foot">
            <input
              className="lit-input"
              style={{ flex: 1 }}
              placeholder="输入智能搜索名称（如：2024未读GNSS论文）"
              value={savedSearchNameDraft}
              onChange={(e) => setSavedSearchNameDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && savedSearchNameDraft.trim()) {
                  void bridge
                    .litManageSavedSearch({
                      action: 'save',
                      name: savedSearchNameDraft.trim(),
                      criteria: {
                        query: searchQuery.trim() || undefined,
                        itemType: filterItemType || undefined,
                        hasPdf: filterHasPdf === 'yes' ? true : filterHasPdf === 'no' ? false : undefined,
                        minRating: filterMinRating || undefined,
                        collectionId: scope === 'collection' ? selectedCollectionId ?? undefined : undefined,
                        tag: scope === 'tag' ? selectedTag ?? undefined : undefined,
                        starredOnly: scope === 'starred' ? true : undefined,
                        readStatus: scope === 'unread' ? 'unread' : scope === 'reading' ? 'reading' : undefined,
                      },
                    })
                    .then(() => {
                      setSavedSearchNameDraft('');
                      setActivePanel('none');
                      showToast('已保存智能搜索');
                      return loadOverview();
                    });
                }
              }}
            />
            <button
              type="button"
              className="mini-btn accent"
              onClick={() => {
                if (!savedSearchNameDraft.trim()) return;
                void bridge
                  .litManageSavedSearch({
                    action: 'save',
                    name: savedSearchNameDraft.trim(),
                    criteria: {
                      query: searchQuery.trim() || undefined,
                      itemType: filterItemType || undefined,
                      hasPdf: filterHasPdf === 'yes' ? true : filterHasPdf === 'no' ? false : undefined,
                      minRating: filterMinRating || undefined,
                      collectionId: scope === 'collection' ? selectedCollectionId ?? undefined : undefined,
                      tag: scope === 'tag' ? selectedTag ?? undefined : undefined,
                      starredOnly: scope === 'starred' ? true : undefined,
                      readStatus: scope === 'unread' ? 'unread' : scope === 'reading' ? 'reading' : undefined,
                    },
                  })
                  .then(() => {
                    setSavedSearchNameDraft('');
                    setActivePanel('none');
                    showToast('已保存智能搜索');
                    return loadOverview();
                  });
              }}
            >
              保存
            </button>
          </div>
        </div>
      )}

      {/* Main 3-Pane Zotero Workbench (with draggable splitters) */}
      <div
        ref={litWorkspaceRef}
        className={`lit-workspace ${detail ? 'has-detail' : ''} ${draggingSplit ? 'is-resizing' : ''}`}
        style={
          {
            '--lit-rail-w': `${railWidth}px`,
            '--lit-detail-w': `${detailWidth}px`,
          } as React.CSSProperties
        }
      >
        {/* Left Rail */}
        <aside className="lit-rail">
          <div className="lit-rail-section">
            <div
              className={`lit-tree-row ${scope === 'all' ? 'active' : ''}`}
              onClick={() => {
                setScope('all');
                setSelectedCollectionId(null);
                setSelectedTag(null);
                setSelectedSavedSearchId(null);
              }}
            >
              <Library size={13} />
              <span className="lit-tree-label">全部文献</span>
              <span className="lit-tree-count">{overview?.totalItems ?? 0}</span>
            </div>
            <div className={`lit-tree-row ${scope === 'starred' ? 'active' : ''}`} onClick={() => setScope('starred')}>
              <Star size={13} />
              <span className="lit-tree-label">星标重点</span>
              <span className="lit-tree-count">{overview?.starredCount ?? 0}</span>
            </div>
            <div className={`lit-tree-row ${scope === 'unread' ? 'active' : ''}`} onClick={() => setScope('unread')}>
              <BookMarked size={13} />
              <span className="lit-tree-label">待读 / 未读</span>
              <span className="lit-tree-count">{overview?.unreadCount ?? 0}</span>
            </div>
            <div className={`lit-tree-row ${scope === 'reading' ? 'active' : ''}`} onClick={() => setScope('reading')}>
              <FileText size={13} />
              <span className="lit-tree-label">精读中</span>
              <span className="lit-tree-count">{overview?.readingCount ?? 0}</span>
            </div>
            <div className={`lit-tree-row ${scope === 'unfiled' ? 'active' : ''}`} onClick={() => setScope('unfiled')}>
              <Folder size={13} />
              <span className="lit-tree-label">未分类条目</span>
              <span className="lit-tree-count">{overview?.unfiledCount ?? 0}</span>
            </div>
            <div
              className={`lit-tree-row ${scope === 'duplicates' ? 'active' : ''}`}
              onClick={() => {
                setScope('duplicates');
                setSelectedItemId(null);
              }}
            >
              <Sparkles size={13} />
              <span className="lit-tree-label">重复条目</span>
              <span className="lit-tree-count">{overview?.duplicateGroupCount ?? 0}</span>
            </div>
            <div
              className={`lit-tree-row ${scope === 'trash' ? 'active' : ''}`}
              onClick={() => {
                setScope('trash');
                setSelectedItemId(null);
              }}
            >
              <Trash2 size={13} />
              <span className="lit-tree-label">回收站</span>
              <span className="lit-tree-count">{overview?.trashCount ?? 0}</span>
            </div>
          </div>

          <div className="lit-rail-section">
            <div className="lit-rail-title">
              <span>合集树（支持拖入归类）</span>
              <button
                type="button"
                className="icon-btn"
                title="新建根合集"
                onClick={() => {
                  setCreatingColParentId(null);
                  setNewColName('');
                }}
              >
                <FolderPlus size={12} />
              </button>
            </div>
            {creatingColParentId === null && (
              <div className="lit-inline-create">
                <input
                  placeholder="新合集名称..."
                  value={newColName}
                  onChange={(e) => setNewColName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void handleCreateCollection(null);
                    else if (e.key === 'Escape') setCreatingColParentId(undefined);
                  }}
                />
                <button type="button" className="mini-btn accent" onClick={() => void handleCreateCollection(null)}>
                  创建
                </button>
              </div>
            )}
            {(collectionsByParent.get(null) ?? []).map((col) => renderCollectionNode(col, 0))}
          </div>

          {(overview?.savedSearches?.length ?? 0) > 0 && (
            <div className="lit-rail-section">
              <div className="lit-rail-title">
                <span>智能搜索</span>
              </div>
              {overview!.savedSearches.map((ss) => (
                <div
                  key={ss.id}
                  className={`lit-tree-row ${scope === 'savedSearch' && selectedSavedSearchId === ss.id ? 'active' : ''}`}
                  onClick={() => {
                    setScope('savedSearch');
                    setSelectedSavedSearchId(ss.id);
                  }}
                >
                  <Search size={12} />
                  <span className="lit-tree-label">{ss.name}</span>
                  <span className="lit-tree-actions" onClick={(e) => e.stopPropagation()}>
                    <button
                      type="button"
                      className="icon-btn"
                      title="删除智能搜索"
                      onClick={() => {
                        void bridge.litManageSavedSearch({ action: 'delete', savedSearchId: ss.id }).then(() => {
                          if (selectedSavedSearchId === ss.id) setScope('all');
                          return loadOverview();
                        });
                      }}
                    >
                      <X size={11} />
                    </button>
                  </span>
                </div>
              ))}
            </div>
          )}

          {(overview?.tags?.length ?? 0) > 0 && (
            <div className="lit-rail-section">
              <div className="lit-rail-title">
                <span>标签</span>
              </div>
              <div className="lit-tag-cloud">
                {overview!.tags.map((t) => (
                  <button
                    type="button"
                    key={t.id}
                    className={`lit-tag-pill ${scope === 'tag' && selectedTag === t.name ? 'active' : ''}`}
                    onClick={() => {
                      if (scope === 'tag' && selectedTag === t.name) {
                        setScope('all');
                        setSelectedTag(null);
                      } else {
                        setScope('tag');
                        setSelectedTag(t.name);
                      }
                    }}
                  >
                    #{t.name} ({t.itemCount})
                  </button>
                ))}
              </div>
            </div>
          )}
        </aside>

        <div
          className={`lit-splitter ${draggingSplit === 'rail' ? 'active' : ''}`}
          onMouseDown={(e) => startSplitDrag('rail', e)}
          onDoubleClick={() => setRailWidth(235)}
          title="左右拖动调整合集栏宽度 · 双击恢复默认"
        />

        {/* Center Pane */}
        <section className="lit-list-pane">
          {/* Duplicates Special View */}
          {scope === 'duplicates' && (
            <div className="lit-items-scroll" style={{ padding: 12 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                <strong>重复文献检测（共 {dupGroups.length} 组）</strong>
                <button type="button" className="mini-btn" onClick={() => void loadOverview()}>
                  <RefreshCw size={11} /> 重新扫描
                </button>
              </div>
              {dupGroups.length === 0 ? (
                <div className="empty-state">太棒了，当前文献库中没有检测到重复文献！</div>
              ) : (
                dupGroups.map((grp, gIdx) => {
                  const keepId = dupKeepChoice[grp.matchKey] || grp.items[0].id;
                  return (
                    <div key={`${grp.reason}_${gIdx}`} className="lit-panel-card">
                      <div className="lit-panel-head">
                        <span style={{ fontSize: 12, fontWeight: 600 }}>
                          重复依据: {grp.reason.toUpperCase()} ({grp.matchKey})
                        </span>
                        <button
                          type="button"
                          className="mini-btn accent"
                          onClick={() => {
                            const mergeIds = grp.items.map((i) => i.id).filter((id) => id !== keepId);
                            void bridge.litMergeItems(keepId, mergeIds).then(() => {
                              showToast(`已将 ${mergeIds.length} 篇重复条目合并`);
                              return loadOverview();
                            });
                          }}
                        >
                          保留选中并合并其余 {grp.items.length - 1} 篇
                        </button>
                      </div>
                      {grp.items.map((it) => (
                        <label
                          key={it.id}
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            gap: 8,
                            padding: '5px 8px',
                            borderRadius: 6,
                            background: keepId === it.id ? 'var(--bg-info)' : 'var(--bg-primary)',
                            border: '1px solid var(--border-primary)',
                            cursor: 'pointer',
                            fontSize: 12,
                          }}
                        >
                          <input
                            type="radio"
                            name={`dup_${gIdx}`}
                            checked={keepId === it.id}
                            onChange={() => setDupKeepChoice((prev) => ({ ...prev, [grp.matchKey]: it.id }))}
                          />
                          <div style={{ flex: 1 }}>
                            <div style={{ fontWeight: 600 }}>{it.title}</div>
                            <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                              {formatAuthorsShort(it)} · {it.year || 'n.d.'} · @{it.citationKey} ·{' '}
                              {it.pdfPath ? '有PDF' : '无PDF'} · 笔记 {it.noteCount}
                            </div>
                          </div>
                        </label>
                      ))}
                    </div>
                  );
                })
              )}
            </div>
          )}

          {/* Trash Special View */}
          {scope === 'trash' && (
            <div className="lit-items-scroll" style={{ padding: 12 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                <strong>回收站（{trashItems.length} 篇）</strong>
                {trashItems.length > 0 && (
                  <button
                    type="button"
                    className="mini-btn"
                    style={{ color: 'var(--text-danger)' }}
                    onClick={() => {
                      void bridge.litTrashAction('empty', { deletePdfFiles: true }).then((res) => {
                        showToast(`已清空回收站（彻底删除 ${res.removedCount ?? 0} 篇）`);
                        return loadOverview();
                      });
                    }}
                  >
                    <Trash2 size={11} /> 清空回收站
                  </button>
                )}
              </div>
              {trashItems.length === 0 ? (
                <div className="empty-state">回收站为空。</div>
              ) : (
                trashItems.map((it) => (
                  <div key={it.id} className="lit-item-card">
                    <div className="lit-item-top">
                      <span className="lit-item-title">{it.title}</span>
                      <div style={{ display: 'flex', gap: 5 }}>
                        <button
                          type="button"
                          className="mini-btn accent"
                          onClick={() => {
                            void bridge.litTrashAction('restore', { itemIds: [it.id] }).then(() => {
                              showToast(`已还原「${it.title}」`);
                              return loadOverview();
                            });
                          }}
                        >
                          <RotateCcw size={11} /> 还原
                        </button>
                        <button
                          type="button"
                          className="mini-btn"
                          style={{ color: 'var(--text-danger)' }}
                          onClick={() => {
                            void bridge.litDeleteItem(it.id, true, true).then(() => {
                              showToast('已彻底删除');
                              return loadOverview();
                            });
                          }}
                        >
                          彻底删除
                        </button>
                      </div>
                    </div>
                    <div className="lit-item-meta">
                      {formatAuthorsShort(it)} · {it.year || 'n.d.'} · 删除于 {it.deletedAt?.slice(0, 10)}
                    </div>
                  </div>
                ))
              )}
            </div>
          )}

          {/* Standard Search + Filter + View Mode + Items */}
          {scope !== 'duplicates' && scope !== 'trash' && (
            <>
              <div className="lit-search-toolbar">
                <div className="lit-search-row" style={{ flex: 1, borderBottom: 0 }}>
                  <Search size={13} style={{ color: 'var(--text-tertiary)', flexShrink: 0 }} />
                  <input
                    placeholder="搜索标题、作者、期刊、DOI、Citation Key、笔记或 PDF 全文..."
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                  />
                  {searchQuery && (
                    <button type="button" className="icon-btn" onClick={() => setSearchQuery('')}>
                      <X size={12} />
                    </button>
                  )}
                </div>

                <div className="lit-filter-controls">
                  <select
                    className="lit-select-mini"
                    value={filterItemType}
                    onChange={(e) => setFilterItemType(e.target.value as LitItemType | '')}
                    title="按文献类型筛选"
                  >
                    <option value="">全部类型</option>
                    {(Object.keys(ITEM_TYPE_LABELS) as LitItemType[]).map((k) => (
                      <option key={k} value={k}>
                        {ITEM_TYPE_LABELS[k]}
                      </option>
                    ))}
                  </select>
                  <select
                    className="lit-select-mini"
                    value={filterHasPdf}
                    onChange={(e) => setFilterHasPdf(e.target.value as '' | 'yes' | 'no')}
                    title="按是否有 PDF 筛选"
                  >
                    <option value="">PDF: 全部</option>
                    <option value="yes">仅有 PDF</option>
                    <option value="no">缺少 PDF</option>
                  </select>
                  <select
                    className="lit-select-mini"
                    value={String(filterMinRating)}
                    onChange={(e) => setFilterMinRating(Number(e.target.value))}
                    title="按最低评分筛选"
                  >
                    <option value="0">评分: 全部</option>
                    <option value="3">≥ 3 星</option>
                    <option value="4">≥ 4 星</option>
                    <option value="5">5 星</option>
                  </select>
                  <button
                    type="button"
                    className="mini-btn"
                    title="将当前筛选条件保存为智能搜索"
                    onClick={() => setActivePanel((p) => (p === 'saveSearch' ? 'none' : 'saveSearch'))}
                  >
                    <Plus size={11} /> 存为搜索
                  </button>
                  <div className="toolbar-sep" />
                  <button
                    type="button"
                    className={`icon-btn ${viewLayout === 'table' ? 'active' : ''}`}
                    onClick={() => setViewLayout('table')}
                    title="表格视图（支持按列排序）"
                  >
                    <List size={13} />
                  </button>
                  <button
                    type="button"
                    className={`icon-btn ${viewLayout === 'card' ? 'active' : ''}`}
                    onClick={() => setViewLayout('card')}
                    title="卡片视图"
                  >
                    <LayoutGrid size={13} />
                  </button>
                </div>
              </div>

              {/* Multi-select Batch Action Bar */}
              {selectedIds.size > 0 && (
                <div className="lit-batch-bar">
                  <span style={{ fontWeight: 600 }}>已选 {selectedIds.size} 篇</span>
                  <select
                    className="lit-select-mini"
                    value={batchColId}
                    onChange={(e) => {
                      const cid = e.target.value;
                      setBatchColId('');
                      if (cid) void handleBatchUpdate({ addCollectionIds: [cid] }, '已批量加入合集');
                    }}
                  >
                    <option value="">+ 加入合集...</option>
                    {(overview?.collections ?? []).map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                  <input
                    className="lit-input"
                    style={{ width: 130, padding: '2px 6px' }}
                    placeholder="批量加标签(回车)"
                    value={batchTagInput}
                    onChange={(e) => setBatchTagInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && batchTagInput.trim()) {
                        const t = batchTagInput.trim();
                        setBatchTagInput('');
                        void handleBatchUpdate({ addTags: [t] }, `已批量添加标签 #${t}`);
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="mini-btn"
                    onClick={() => void handleBatchUpdate({ readStatus: 'read' }, '已批量设为已读')}
                  >
                    标为已读
                  </button>
                  <button
                    type="button"
                    className="mini-btn"
                    onClick={() => void handleBatchUpdate({ starred: true }, '已批量星标')}
                  >
                    批量星标
                  </button>
                  <button
                    type="button"
                    className="mini-btn"
                    style={{ color: 'var(--text-danger)' }}
                    onClick={() => void handleBatchUpdate({ trash: true }, '已批量移入回收站')}
                  >
                    移入回收站
                  </button>
                  <button type="button" className="mini-btn" onClick={() => setSelectedIds(new Set())}>
                    取消全选
                  </button>
                </div>
              )}

              <div className="lit-items-scroll">
                {visibleItems.length === 0 ? (
                  <div className="empty-state">
                    {searchQuery
                      ? `未找到匹配「${searchQuery}」的文献。`
                      : '当前视图暂无文献。点击上方「导入文献」或「Zotero 迁移」开始使用。'}
                  </div>
                ) : viewLayout === 'table' ? (
                  <table className="lit-table">
                    <thead>
                      <tr>
                        <th style={{ width: 28 }}>
                          <input
                            type="checkbox"
                            checked={allChecked}
                            onChange={(e) => {
                              if (e.target.checked) {
                                setSelectedIds(new Set(visibleItems.map((i) => i.id)));
                              } else {
                                setSelectedIds(new Set());
                              }
                            }}
                          />
                        </th>
                        <th style={{ width: 24 }}>★</th>
                        <th className="sortable" onClick={() => toggleSort('title')}>
                          标题 {renderSortIcon('title')}
                        </th>
                        <th className="sortable" style={{ width: 130 }} onClick={() => toggleSort('author')}>
                          作者 {renderSortIcon('author')}
                        </th>
                        <th className="sortable" style={{ width: 58 }} onClick={() => toggleSort('year')}>
                          年份 {renderSortIcon('year')}
                        </th>
                        <th className="sortable" style={{ width: 150 }} onClick={() => toggleSort('publicationTitle')}>
                          期刊/会议 {renderSortIcon('publicationTitle')}
                        </th>
                        <th className="sortable" style={{ width: 66 }} onClick={() => toggleSort('readStatus')}>
                          状态 {renderSortIcon('readStatus')}
                        </th>
                        <th className="sortable" style={{ width: 56 }} onClick={() => toggleSort('rating')}>
                          评分 {renderSortIcon('rating')}
                        </th>
                        <th style={{ width: 72 }}>PDF</th>
                      </tr>
                    </thead>
                    <tbody>
                      {visibleItems.map((item) => {
                        const selected = selectedItemId === item.id;
                        const checked = selectedIds.has(item.id);
                        return (
                          <tr
                            key={item.id}
                            className={selected ? 'selected' : ''}
                            draggable
                            onDragStart={(e) => {
                              const dragIds = checked && selectedIds.size > 0 ? Array.from(selectedIds) : [item.id];
                              e.dataTransfer.setData('application/x-lit-items', JSON.stringify(dragIds));
                              if (item.pdfPath) {
                                const fileName = item.pdfPath.split(/[/\\]/).pop() || `${item.title}.pdf`;
                                attachPdfDragData(
                                  e.dataTransfer,
                                  { path: item.pdfPath, name: fileName, docId: item.pdfDocId },
                                  { preserveInternal: true },
                                );
                              }
                            }}
                            onClick={() => handleRowSingleClick(item)}
                            onDoubleClick={() => handleRowDoubleClick(item)}
                          >
                            <td onClick={(e) => e.stopPropagation()}>
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={(e) => toggleSelectItem(item.id, e)}
                              />
                            </td>
                            <td>
                              <button
                                type="button"
                                className={`icon-btn ${item.starred ? 'lit-star-on' : ''}`}
                                style={{ height: 22, minWidth: 22, padding: 0 }}
                                onClick={(e) => void handleToggleStar(item, e)}
                              >
                                <Star size={12} fill={item.starred ? 'currentColor' : 'none'} />
                              </button>
                            </td>
                            <td>
                              <div className="lit-table-title" title={item.title}>
                                {item.title}
                              </div>
                              <div className="lit-table-sub">
                                @{item.citationKey}
                                {item.noteCount > 0 && ` · 📝${item.noteCount}`}
                                {item.annotationCount > 0 && ` · 🖍${item.annotationCount}`}
                                {item.hasFulltext && (
                                  <span title="已抽取 PDF 正文并建立本地全文检索索引，可直接按正文关键词搜索">
                                    {' · 🔍已索引'}
                                  </span>
                                )}
                              </div>
                            </td>
                            <td title={formatAuthorsShort(item)}>{formatAuthorsShort(item)}</td>
                            <td>{item.year || '—'}</td>
                            <td title={item.publicationTitle}>{item.publicationTitle || '—'}</td>
                            <td>
                              <button
                                type="button"
                                className={`lit-status-chip status-${item.readStatus}`}
                                onClick={(e) => void handleCycleStatus(item, e)}
                              >
                                {READ_STATUS_LABELS[item.readStatus]}
                              </button>
                            </td>
                            <td>{item.rating > 0 ? `${item.rating}★` : '—'}</td>
                            <td>
                              {item.pdfPath ? (
                                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3, flexWrap: 'wrap' }}>
                                  <button
                                    type="button"
                                    className="mini-btn accent"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      if ((e.ctrlKey || e.metaKey) && onOpenInNewHostTab) {
                                        onOpenInNewHostTab(item.pdfPath!);
                                        return;
                                      }
                                      onOpenPdfPath(item.pdfPath!);
                                    }}
                                    title="打开 PDF"
                                  >
                                    <FileText size={10} /> 打开
                                  </button>
                                  {item.translatedBadges?.map((b) => (
                                    <button
                                      key={b.mode}
                                      type="button"
                                      className="lit-tr-badge"
                                      title={b.title}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        if ((e.ctrlKey || e.metaKey) && onOpenInNewHostTab) {
                                          onOpenInNewHostTab(b.path);
                                          return;
                                        }
                                        onOpenPdfPath(b.path);
                                      }}
                                    >
                                      {b.mode === 'bilingual' ? '双语' : '中译'}
                                    </button>
                                  ))}
                                  {onAttachPdfToChat && (
                                    <button
                                      type="button"
                                      className="file-row-popout"
                                      title="附加到对话"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        const fileName = item.pdfPath!.split(/[/\\]/).pop() || `${item.title}.pdf`;
                                        onAttachPdfToChat({ path: item.pdfPath!, name: fileName, docId: item.pdfDocId });
                                      }}
                                    >
                                      <Paperclip size={10} />
                                    </button>
                                  )}
                                  {onOpenInNewHostTab && (
                                    <button
                                      type="button"
                                      className="file-row-popout"
                                      title="独立标签"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        onOpenInNewHostTab(item.pdfPath!);
                                      }}
                                    >
                                      <ExternalLink size={11} />
                                    </button>
                                  )}
                                </span>
                              ) : (
                                <span style={{ color: 'var(--text-tertiary)', fontSize: 11 }}>无</span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                ) : (
                  visibleItems.map((item) => {
                    const selected = selectedItemId === item.id;
                    const checked = selectedIds.has(item.id);
                    return (
                      <div
                        key={item.id}
                        className={`lit-item-card ${selected ? 'selected' : ''}`}
                        draggable
                        onDragStart={(e) => {
                          const dragIds = checked && selectedIds.size > 0 ? Array.from(selectedIds) : [item.id];
                          e.dataTransfer.setData('application/x-lit-items', JSON.stringify(dragIds));
                          if (item.pdfPath) {
                            const fileName = item.pdfPath.split(/[/\\]/).pop() || `${item.title}.pdf`;
                            attachPdfDragData(
                              e.dataTransfer,
                              { path: item.pdfPath, name: fileName, docId: item.pdfDocId },
                              { preserveInternal: true },
                            );
                          }
                        }}
                        onClick={() => handleRowSingleClick(item)}
                        onDoubleClick={() => handleRowDoubleClick(item)}
                      >
                        <div className="lit-item-top">
                          <div style={{ display: 'flex', alignItems: 'flex-start', gap: 6, minWidth: 0 }}>
                            <input
                              type="checkbox"
                              checked={checked}
                              onClick={(e) => e.stopPropagation()}
                              onChange={(e) => toggleSelectItem(item.id, e)}
                            />
                            <span className="lit-item-title">{item.title}</span>
                          </div>
                          <button
                            type="button"
                            className={`icon-btn ${item.starred ? 'lit-star-on' : ''}`}
                            onClick={(e) => void handleToggleStar(item, e)}
                            title={item.starred ? '取消星标' : '星标'}
                          >
                            <Star size={12} fill={item.starred ? 'currentColor' : 'none'} />
                          </button>
                        </div>
                        <div className="lit-item-meta">
                          <span>{formatAuthorsShort(item)}</span>
                          <span>· {item.year || 'n.d.'}</span>
                          {item.publicationTitle && (
                            <span className="lit-venue" title={item.publicationTitle}>
                              · {item.publicationTitle}
                            </span>
                          )}
                        </div>
                        <div className="lit-item-badges">
                          <button
                            type="button"
                            className={`lit-status-chip status-${item.readStatus}`}
                            onClick={(e) => void handleCycleStatus(item, e)}
                            title="点击切换阅读状态"
                          >
                            {READ_STATUS_LABELS[item.readStatus]}
                          </button>
                          <span className="lit-key-chip">@{item.citationKey}</span>
                          {item.pdfPath ? (
                            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                              <button
                                type="button"
                                className="mini-btn accent"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  if ((e.ctrlKey || e.metaKey) && onOpenInNewHostTab) {
                                    onOpenInNewHostTab(item.pdfPath!);
                                    return;
                                  }
                                  onOpenPdfPath(item.pdfPath!);
                                }}
                                title="打开 PDF"
                              >
                                <FileText size={10} /> 打开 PDF
                              </button>
                              {item.translatedBadges?.map((b) => (
                                <button
                                  key={b.mode}
                                  type="button"
                                  className="lit-tr-badge"
                                  title={b.title}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    if ((e.ctrlKey || e.metaKey) && onOpenInNewHostTab) {
                                      onOpenInNewHostTab(b.path);
                                      return;
                                    }
                                    onOpenPdfPath(b.path);
                                  }}
                                >
                                  {b.mode === 'bilingual' ? '双语' : '中译'}
                                </button>
                              ))}
                              {onAttachPdfToChat && (
                                <button
                                  type="button"
                                  className="file-row-popout"
                                  title="附加到对话"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    const fileName = item.pdfPath!.split(/[/\\]/).pop() || `${item.title}.pdf`;
                                    onAttachPdfToChat({ path: item.pdfPath!, name: fileName, docId: item.pdfDocId });
                                  }}
                                >
                                  <Paperclip size={10} />
                                </button>
                              )}
                              {onOpenInNewHostTab && (
                                <button
                                  type="button"
                                  className="file-row-popout"
                                  title="独立标签"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    onOpenInNewHostTab(item.pdfPath!);
                                  }}
                                >
                                  <ExternalLink size={11} />
                                </button>
                              )}
                            </span>
                          ) : (
                            <span style={{ fontSize: 10.5, color: 'var(--text-tertiary)' }}>无 PDF</span>
                          )}
                          {item.noteCount > 0 && <span style={{ fontSize: 10.5 }}>📝 {item.noteCount}</span>}
                          {item.annotationCount > 0 && (
                            <span style={{ fontSize: 10.5, color: 'var(--text-info)' }}>🖍 {item.annotationCount}</span>
                          )}
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </>
          )}
        </section>

        {/* Right Detail Inspector */}
        {detail && (
          <>
            <div
              className={`lit-splitter ${draggingSplit === 'detail' ? 'active' : ''}`}
              onMouseDown={(e) => startSplitDrag('detail', e)}
              onDoubleClick={() => setDetailWidth(390)}
              title="左右拖动调整右侧详情栏宽度 · 双击恢复默认"
            />
            <aside className="lit-detail-pane">
              <div className="lit-detail-topbar">
                <button
                  type="button"
                  className="mini-btn lit-detail-back"
                  onClick={() => setSelectedItemId(null)}
                >
                  <ArrowLeft size={12} /> 列表
                </button>
                <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap', alignItems: 'center', flex: 1 }}>
                  {detail.pdfPath && (
                    <button
                      type="button"
                      className="mini-btn accent"
                      onClick={() => onOpenPdfPath(detail.pdfPath!)}
                    >
                      <FileText size={12} /> 阅读 PDF
                    </button>
                  )}
                  {detail.pdfPath && (
                    <button
                      type="button"
                      className="mini-btn"
                      disabled={indexingFulltext}
                      onClick={() => void handleIndexItemFulltext(detail)}
                      title={detail.hasFulltext ? '重新提取 PDF 正文建立全文检索索引' : '提取 PDF 正文建立全文检索索引'}
                    >
                      <Search size={11} /> {indexingFulltext ? '索引中...' : detail.hasFulltext ? '已全文索引' : '全文索引'}
                    </button>
                  )}
                  <button
                    type="button"
                    className="mini-btn"
                    onClick={() =>
                      void onInsertTextToChat(
                        `[文献引用 @${detail.citationKey}]\n${detail.citations.markdown}\n\n\`\`\`bibtex\n${detail.citations.bibtex}\n\`\`\`${detail.abstractNote ? `\n\n> 摘要：${detail.abstractNote}` : ''}`,
                        `@${detail.citationKey}`,
                      )
                    }
                  >
                    <MessageSquarePlus size={12} /> 插入对话框
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    title="移入回收站"
                    onClick={() => {
                      void bridge.litDeleteItem(detail.id, false, false).then(() => {
                        setSelectedItemId(null);
                        showToast('已移入回收站');
                        return loadOverview();
                      });
                    }}
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
                <button
                  type="button"
                  className="icon-btn"
                  style={{ marginLeft: 'auto' }}
                  onClick={() => setSelectedItemId(null)}
                  title="关闭右侧详情栏（也可再次点击当前文献取消选中）"
                >
                  <X size={14} />
                </button>
              </div>

            {/* Quick Rating & Status Row */}
            <div className="lit-rating-strip">
              <button
                type="button"
                className={`lit-status-chip status-${detail.readStatus}`}
                onClick={() => void handleCycleStatus(detail)}
              >
                {READ_STATUS_LABELS[detail.readStatus]}
              </button>
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }} title="文献评分（点击设置，再次点击清零）">
                {[1, 2, 3, 4, 5].map((starVal) => (
                  <button
                    key={starVal}
                    type="button"
                    className={`icon-btn ${detail.rating >= starVal ? 'lit-star-on' : ''}`}
                    style={{ height: 20, minWidth: 20, padding: 0 }}
                    onClick={() => void handleSetRating(detail.id, detail.rating === starVal ? 0 : starVal)}
                  >
                    <Star size={12} fill={detail.rating >= starVal ? 'currentColor' : 'none'} />
                  </button>
                ))}
              </div>
              <button
                type="button"
                className="mini-btn"
                style={{ marginLeft: 'auto' }}
                onClick={() => void onCopyText(detail.citations.bibtex, '已复制 BibTeX')}
              >
                <Copy size={11} /> BibTeX
              </button>
            </div>

            <div className="tab-strip">
              <button
                type="button"
                className={`tab-btn ${detailTab === 'meta' ? 'active' : ''}`}
                onClick={() => setDetailTab('meta')}
              >
                信息与关联
              </button>
              <button
                type="button"
                className={`tab-btn ${detailTab === 'notes' ? 'active' : ''}`}
                onClick={() => setDetailTab('notes')}
              >
                笔记 ({detail.notes.length})
              </button>
              <button
                type="button"
                className={`tab-btn ${detailTab === 'attachments' ? 'active' : ''}`}
                onClick={() => setDetailTab('attachments')}
              >
                附件 ({detail.attachments.length})
              </button>
              <button
                type="button"
                className={`tab-btn ${detailTab === 'citations' ? 'active' : ''}`}
                onClick={() => setDetailTab('citations')}
              >
                引用格式
              </button>
            </div>

            <div className="lit-detail-scroll">
              {detailTab === 'meta' && (
                <div className="lit-meta-body">
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8 }}>
                    <div style={{ fontWeight: 700, fontSize: 14, lineHeight: 1.35 }}>{detail.title}</div>
                    <button
                      type="button"
                      className="mini-btn"
                      onClick={() => setEditingMeta((v) => !v)}
                    >
                      <Pencil size={11} /> {editingMeta ? '取消' : '编辑'}
                    </button>
                  </div>

                  {!editingMeta ? (
                    <>
                      <div className="lit-meta-grid">
                        <span>类型</span>
                        <span>{ITEM_TYPE_LABELS[detail.itemType]}</span>
                        <span>Citation Key</span>
                        <code>{detail.citationKey}</code>
                        <span>作者</span>
                        <span>
                          {detail.creators.map((c) => `${c.firstName} ${c.lastName}`.trim()).join(', ') || '—'}
                        </span>
                        <span>年份</span>
                        <span>{detail.year || '—'}</span>
                        <span>期刊/会议</span>
                        <span>{detail.publicationTitle || '—'}</span>
                        <span>卷 / 期 / 页</span>
                        <span>
                          {[detail.volume, detail.issue && `(${detail.issue})`, detail.pages]
                            .filter(Boolean)
                            .join(' ') || '—'}
                        </span>
                        {detail.publisher && (
                          <>
                            <span>出版社</span>
                            <span>{detail.publisher}</span>
                          </>
                        )}
                        <span>DOI / arXiv</span>
                        <span>{detail.doi || detail.arxivId || '—'}</span>
                        {(detail.isbn || detail.issn) && (
                          <>
                            <span>ISBN / ISSN</span>
                            <span>{detail.isbn || detail.issn}</span>
                          </>
                        )}
                        {detail.language && (
                          <>
                            <span>语言</span>
                            <span>{detail.language}</span>
                          </>
                        )}
                        {detail.url && (
                          <>
                            <span>链接</span>
                            <button
                              type="button"
                              className="lit-link-btn"
                              onClick={() => void bridge.openExternalLink(detail.url)}
                            >
                              {detail.url} <ExternalLink size={10} />
                            </button>
                          </>
                        )}
                      </div>

                      {detail.abstractNote && (
                        <div className="lit-abstract-box">
                          <div style={{ fontWeight: 600, fontSize: 11.5, marginBottom: 4 }}>摘要</div>
                          <div>{detail.abstractNote}</div>
                        </div>
                      )}
                      {detail.extra && (
                        <div className="lit-abstract-box">
                          <div style={{ fontWeight: 600, fontSize: 11.5, marginBottom: 4 }}>Extra 扩展信息</div>
                          <div style={{ whiteSpace: 'pre-wrap' }}>{detail.extra}</div>
                        </div>
                      )}
                    </>
                  ) : (
                    <div className="lit-edit-form">
                      <label>标题</label>
                      <input
                        className="lit-input"
                        value={metaDraft.title}
                        onChange={(e) => setMetaDraft((m) => ({ ...m, title: e.target.value }))}
                      />
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <label>作者 / 编者</label>
                        <button
                          type="button"
                          className="mini-btn"
                          onClick={() =>
                            setMetaDraft((m) => ({
                              ...m,
                              creators: [...m.creators, { firstName: '', lastName: '', creatorType: 'author' }],
                            }))
                          }
                        >
                          <Plus size={10} /> 添加作者
                        </button>
                      </div>
                      {metaDraft.creators.map((cr, idx) => (
                        <div key={idx} style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
                          <select
                            className="lit-select-mini"
                            value={cr.creatorType}
                            onChange={(e) =>
                              setMetaDraft((m) => {
                                const next = [...m.creators];
                                next[idx] = { ...cr, creatorType: e.target.value as LitCreator['creatorType'] };
                                return { ...m, creators: next };
                              })
                            }
                          >
                            <option value="author">作者</option>
                            <option value="editor">编者</option>
                            <option value="translator">译者</option>
                          </select>
                          <input
                            className="lit-input"
                            placeholder="姓 (Last)"
                            value={cr.lastName}
                            onChange={(e) =>
                              setMetaDraft((m) => {
                                const next = [...m.creators];
                                next[idx] = { ...cr, lastName: e.target.value };
                                return { ...m, creators: next };
                              })
                            }
                          />
                          <input
                            className="lit-input"
                            placeholder="名 (First)"
                            value={cr.firstName}
                            onChange={(e) =>
                              setMetaDraft((m) => {
                                const next = [...m.creators];
                                next[idx] = { ...cr, firstName: e.target.value };
                                return { ...m, creators: next };
                              })
                            }
                          />
                          <button
                            type="button"
                            className="icon-btn"
                            onClick={() =>
                              setMetaDraft((m) => ({
                                ...m,
                                creators: m.creators.filter((_, j) => j !== idx),
                              }))
                            }
                          >
                            <X size={11} />
                          </button>
                        </div>
                      ))}

                      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
                        <div>
                          <label>Citation Key</label>
                          <input
                            className="lit-input"
                            value={metaDraft.citationKey}
                            onChange={(e) => setMetaDraft((m) => ({ ...m, citationKey: e.target.value }))}
                          />
                        </div>
                        <div>
                          <label>年份</label>
                          <input
                            className="lit-input"
                            value={metaDraft.year}
                            onChange={(e) => setMetaDraft((m) => ({ ...m, year: e.target.value }))}
                          />
                        </div>
                      </div>
                      <label>文献类型</label>
                      <select
                        className="lit-select"
                        value={metaDraft.itemType}
                        onChange={(e) => setMetaDraft((m) => ({ ...m, itemType: e.target.value as LitItemType }))}
                      >
                        {(Object.keys(ITEM_TYPE_LABELS) as LitItemType[]).map((k) => (
                          <option key={k} value={k}>
                            {ITEM_TYPE_LABELS[k]}
                          </option>
                        ))}
                      </select>
                      <label>期刊 / 会议</label>
                      <input
                        className="lit-input"
                        value={metaDraft.publicationTitle}
                        onChange={(e) => setMetaDraft((m) => ({ ...m, publicationTitle: e.target.value }))}
                      />
                      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 6 }}>
                        <input
                          className="lit-input"
                          placeholder="卷"
                          value={metaDraft.volume}
                          onChange={(e) => setMetaDraft((m) => ({ ...m, volume: e.target.value }))}
                        />
                        <input
                          className="lit-input"
                          placeholder="期"
                          value={metaDraft.issue}
                          onChange={(e) => setMetaDraft((m) => ({ ...m, issue: e.target.value }))}
                        />
                        <input
                          className="lit-input"
                          placeholder="页码"
                          value={metaDraft.pages}
                          onChange={(e) => setMetaDraft((m) => ({ ...m, pages: e.target.value }))}
                        />
                      </div>
                      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
                        <input
                          className="lit-input"
                          placeholder="出版社"
                          value={metaDraft.publisher}
                          onChange={(e) => setMetaDraft((m) => ({ ...m, publisher: e.target.value }))}
                        />
                        <input
                          className="lit-input"
                          placeholder="语言 (如 en/zh)"
                          value={metaDraft.language}
                          onChange={(e) => setMetaDraft((m) => ({ ...m, language: e.target.value }))}
                        />
                      </div>
                      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
                        <input
                          className="lit-input"
                          placeholder="DOI"
                          value={metaDraft.doi}
                          onChange={(e) => setMetaDraft((m) => ({ ...m, doi: e.target.value }))}
                        />
                        <input
                          className="lit-input"
                          placeholder="arXiv ID"
                          value={metaDraft.arxivId}
                          onChange={(e) => setMetaDraft((m) => ({ ...m, arxivId: e.target.value }))}
                        />
                      </div>
                      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
                        <input
                          className="lit-input"
                          placeholder="ISBN"
                          value={metaDraft.isbn}
                          onChange={(e) => setMetaDraft((m) => ({ ...m, isbn: e.target.value }))}
                        />
                        <input
                          className="lit-input"
                          placeholder="ISSN"
                          value={metaDraft.issn}
                          onChange={(e) => setMetaDraft((m) => ({ ...m, issn: e.target.value }))}
                        />
                      </div>
                      <label>URL</label>
                      <input
                        className="lit-input"
                        value={metaDraft.url}
                        onChange={(e) => setMetaDraft((m) => ({ ...m, url: e.target.value }))}
                      />
                      <label>摘要</label>
                      <textarea
                        className="lit-textarea"
                        rows={4}
                        value={metaDraft.abstractNote}
                        onChange={(e) => setMetaDraft((m) => ({ ...m, abstractNote: e.target.value }))}
                      />
                      <label>Extra</label>
                      <textarea
                        className="lit-textarea"
                        rows={2}
                        value={metaDraft.extra}
                        onChange={(e) => setMetaDraft((m) => ({ ...m, extra: e.target.value }))}
                      />
                      <button type="button" className="mini-btn accent" onClick={() => void handleSaveMeta()}>
                        <Check size={12} /> 保存元数据
                      </button>
                    </div>
                  )}

                  {/* Collections assignment */}
                  {(overview?.collections.length ?? 0) > 0 && (
                    <div className="lit-sub-section">
                      <div className="lit-sub-title">所属合集（点击切换）</div>
                      <div className="lit-tag-cloud">
                        {overview!.collections.map((c) => {
                          const member = detail.collectionIds.includes(c.id);
                          return (
                            <button
                              type="button"
                              key={c.id}
                              className={`lit-tag-pill ${member ? 'active' : ''}`}
                              onClick={() => {
                                const next = member
                                  ? detail.collectionIds.filter((id) => id !== c.id)
                                  : [...detail.collectionIds, c.id];
                                void bridge
                                  .litUpdateItem(detail.id, { collectionIds: next })
                                  .then(() => Promise.all([loadOverview(), loadItemDetail(detail.id)]));
                              }}
                            >
                              <Folder size={10} /> {c.name}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {/* Tags editor */}
                  <div className="lit-sub-section">
                    <div className="lit-sub-title">标签</div>
                    <div className="lit-tag-cloud">
                      {detail.tags.map((t) => (
                        <span key={t} className="lit-tag-pill active">
                          <Tag size={10} /> {t}
                          <button
                            type="button"
                            className="lit-tag-del"
                            onClick={() => {
                              const next = detail.tags.filter((x) => x !== t);
                              void bridge
                                .litUpdateItem(detail.id, { tags: next })
                                .then(() => Promise.all([loadOverview(), loadItemDetail(detail.id)]));
                            }}
                          >
                            ×
                          </button>
                        </span>
                      ))}
                    </div>
                    <div style={{ display: 'flex', gap: 5, marginTop: 6 }}>
                      <input
                        className="lit-input"
                        placeholder="添加标签（回车确认）..."
                        value={newTagInput}
                        onChange={(e) => setNewTagInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && newTagInput.trim()) {
                            const next = Array.from(new Set([...detail.tags, newTagInput.trim()]));
                            setNewTagInput('');
                            void bridge
                              .litUpdateItem(detail.id, { tags: next })
                              .then(() => Promise.all([loadOverview(), loadItemDetail(detail.id)]));
                          }
                        }}
                      />
                    </div>
                  </div>

                  {/* Related Papers */}
                  <div className="lit-sub-section">
                    <div className="lit-sub-title">关联文献 ({detail.relatedItems.length})</div>
                    {detail.relatedItems.map((rel) => (
                      <div key={rel.id} className="lit-rel-row">
                        <span
                          className="lit-rel-link"
                          onClick={() => setSelectedItemId(rel.id)}
                          title="点击跳转到该关联文献"
                        >
                          <Link2 size={11} /> {rel.title} ({rel.year || 'n.d.'})
                        </span>
                        <button
                          type="button"
                          className="icon-btn"
                          onClick={() => {
                            void bridge
                              .litManageRelations({ action: 'remove', itemId: detail.id, relatedItemId: rel.id })
                              .then(() => loadItemDetail(detail.id));
                          }}
                        >
                          <X size={11} />
                        </button>
                      </div>
                    ))}
                    <input
                      className="lit-input"
                      placeholder="搜索库内文献并关联..."
                      value={relSearchDraft}
                      onChange={(e) => setRelSearchDraft(e.target.value)}
                    />
                    {relCandidates.map((cand) => (
                      <div
                        key={cand.id}
                        className="lit-rel-candidate"
                        onClick={() => {
                          setRelSearchDraft('');
                          void bridge
                            .litManageRelations({ action: 'add', itemId: detail.id, relatedItemId: cand.id })
                            .then(() => loadItemDetail(detail.id));
                        }}
                      >
                        <Plus size={11} /> {cand.title} (@{cand.citationKey})
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {detailTab === 'notes' && (
                <div className="lit-notes-body">
                  <div className="lit-note-editor">
                    <input
                      className="lit-input"
                      placeholder="笔记标题（选填）"
                      value={noteTitleDraft}
                      onChange={(e) => setNoteTitleDraft(e.target.value)}
                    />
                    <textarea
                      className="lit-textarea"
                      rows={4}
                      placeholder="撰写 Markdown 精读笔记、方法总结或公式推导..."
                      value={noteContentDraft}
                      onChange={(e) => setNoteContentDraft(e.target.value)}
                    />
                    <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
                      {editingNoteId && (
                        <button
                          type="button"
                          className="mini-btn"
                          onClick={() => {
                            setEditingNoteId(null);
                            setNoteTitleDraft('');
                            setNoteContentDraft('');
                          }}
                        >
                          取消编辑
                        </button>
                      )}
                      <button type="button" className="mini-btn accent" onClick={() => void handleSaveNote()}>
                        <StickyNote size={12} /> {editingNoteId ? '更新笔记' : '保存笔记'}
                      </button>
                    </div>
                  </div>

                  {detail.notes.length === 0 ? (
                    <div className="empty-state">暂无文献笔记。可在上方添加，或让 AI 帮你在阅读后自动写入。</div>
                  ) : (
                    detail.notes.map((n) => (
                      <div key={n.id} className="lit-note-card">
                        <div className="lit-note-card-head">
                          <strong>{n.title || '文献笔记'}</strong>
                          <div style={{ display: 'flex', gap: 4 }}>
                            <button
                              type="button"
                              className="icon-btn"
                              title="插入此笔记到对话框"
                              onClick={() =>
                                void onInsertTextToChat(
                                  `[文献笔记 @${detail.citationKey} · ${n.title}]\n${n.content}`,
                                  `${n.title}`,
                                )
                              }
                            >
                              <MessageSquarePlus size={12} />
                            </button>
                            <button
                              type="button"
                              className="icon-btn"
                              title="编辑笔记"
                              onClick={() => {
                                setEditingNoteId(n.id);
                                setNoteTitleDraft(n.title);
                                setNoteContentDraft(n.content);
                              }}
                            >
                              <Pencil size={12} />
                            </button>
                            <button
                              type="button"
                              className="icon-btn"
                              title="删除笔记"
                              onClick={() => {
                                void bridge.litDeleteNote(n.id).then(() => {
                                  return Promise.all([loadOverview(), loadItemDetail(detail.id)]);
                                });
                              }}
                            >
                              <Trash2 size={12} />
                            </button>
                          </div>
                        </div>
                        <div className="lit-note-content">{n.content}</div>
                      </div>
                    ))
                  )}
                </div>
              )}

              {detailTab === 'attachments' && (
                <div className="lit-meta-body">
                  {detail.attachments.length === 0 ? (
                    <div className="empty-state">暂无附件。可在下方添加本地 PDF 或外部代码/数据链接。</div>
                  ) : (
                    detail.attachments.map((att) => (
                      <div
                        key={att.id}
                        className="lit-att-card"
                        draggable={att.kind === 'pdf' && Boolean(att.path)}
                        onDragStart={(e) => {
                          if (att.kind === 'pdf' && att.path) {
                            attachPdfDragData(e.dataTransfer, {
                              path: att.path,
                              name: att.path.split(/[/\\]/).pop() || att.title,
                              docId: att.docId,
                            });
                          }
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                          <Paperclip size={12} style={{ flexShrink: 0 }} />
                          <span style={{ fontWeight: 600, fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {att.title}
                          </span>
                          {att.isPrimary && <span className="lit-status-chip status-read">主 PDF</span>}
                        </div>
                        <div style={{ fontSize: 11, color: 'var(--text-tertiary)', wordBreak: 'break-all' }}>
                          {att.path || att.url}
                        </div>
                        <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                          {att.kind === 'pdf' && att.path && (
                            <>
                              <button
                                type="button"
                                className="mini-btn accent"
                                onClick={(e) => {
                                  if ((e.ctrlKey || e.metaKey) && onOpenInNewHostTab) {
                                    onOpenInNewHostTab(att.path!);
                                    return;
                                  }
                                  onOpenPdfPath(att.path!);
                                }}
                              >
                                <FileText size={11} /> 打开阅读
                              </button>
                              {onAttachPdfToChat && (
                                <button
                                  type="button"
                                  className="mini-btn"
                                  onClick={() =>
                                    onAttachPdfToChat({
                                      path: att.path!,
                                      name: att.path!.split(/[/\\]/).pop() || att.title,
                                      docId: att.docId,
                                    })
                                  }
                                  title="附加到对话"
                                >
                                  <Paperclip size={11} /> 附加
                                </button>
                              )}
                              {onOpenInNewHostTab && (
                                <button
                                  type="button"
                                  className="mini-btn"
                                  onClick={() => onOpenInNewHostTab(att.path!)}
                                  title="独立标签"
                                >
                                  <ExternalLink size={11} /> 独立标签
                                </button>
                              )}
                            </>
                          )}
                          {att.kind === 'pdf' && !att.isPrimary && (
                            <button
                              type="button"
                              className="mini-btn"
                              onClick={() => {
                                void bridge
                                  .litManageAttachments({ action: 'set_primary', itemId: detail.id, attachmentId: att.id })
                                  .then(() => Promise.all([loadOverview(), loadItemDetail(detail.id)]));
                              }}
                            >
                              设为主 PDF
                            </button>
                          )}
                          {att.kind === 'link' && att.url && (
                            <button
                              type="button"
                              className="mini-btn"
                              onClick={() => void bridge.openExternalLink(att.url!)}
                            >
                              <ExternalLink size={11} /> 打开链接
                            </button>
                          )}
                          <button
                            type="button"
                            className="mini-btn"
                            style={{ color: 'var(--text-danger)' }}
                            onClick={() => {
                              void bridge
                                .litManageAttachments({ action: 'remove', attachmentId: att.id, deleteFile: false })
                                .then(() => Promise.all([loadOverview(), loadItemDetail(detail.id)]));
                            }}
                          >
                            移除
                          </button>
                        </div>
                      </div>
                    ))
                  )}

                  <div className="lit-sub-section">
                    <div className="lit-sub-title">添加本地 PDF / 文件附件</div>
                    <div style={{ display: 'flex', gap: 5 }}>
                      <input
                        className="lit-input"
                        placeholder="粘贴本地 PDF 或补充文件绝对路径..."
                        value={attachPdfDraft}
                        onChange={(e) => setAttachPdfDraft(e.target.value)}
                      />
                      <button
                        type="button"
                        className="mini-btn accent"
                        onClick={() => {
                          if (!attachPdfDraft.trim()) return;
                          void bridge
                            .litManageAttachments({
                              action: 'add',
                              itemId: detail.id,
                              kind: attachPdfDraft.trim().toLowerCase().endsWith('.pdf') ? 'pdf' : 'file',
                              path: attachPdfDraft.trim(),
                            })
                            .then(() => {
                              setAttachPdfDraft('');
                              showToast('已添加文件附件');
                              return Promise.all([loadOverview(), loadItemDetail(detail.id)]);
                            })
                            .catch((err) => showToast(`添加失败：${err instanceof Error ? err.message : String(err)}`));
                        }}
                      >
                        添加
                      </button>
                    </div>
                  </div>

                  <div className="lit-sub-section">
                    <div className="lit-sub-title">添加相关链接附件（GitHub / 数据集 / 补充材料）</div>
                    <input
                      className="lit-input"
                      placeholder="链接标题（如 GitHub Code）"
                      value={attachLinkTitle}
                      onChange={(e) => setAttachLinkTitle(e.target.value)}
                    />
                    <div style={{ display: 'flex', gap: 5 }}>
                      <input
                        className="lit-input"
                        placeholder="https://..."
                        value={attachLinkDraft}
                        onChange={(e) => setAttachLinkDraft(e.target.value)}
                      />
                      <button
                        type="button"
                        className="mini-btn accent"
                        onClick={() => {
                          if (!attachLinkDraft.trim()) return;
                          void bridge
                            .litManageAttachments({
                              action: 'add',
                              itemId: detail.id,
                              kind: 'link',
                              url: attachLinkDraft.trim(),
                              title: attachLinkTitle.trim() || undefined,
                            })
                            .then(() => {
                              setAttachLinkDraft('');
                              setAttachLinkTitle('');
                              showToast('已添加链接附件');
                              return Promise.all([loadOverview(), loadItemDetail(detail.id)]);
                            })
                            .catch((err) => showToast(`添加失败：${err instanceof Error ? err.message : String(err)}`));
                        }}
                      >
                        添加
                      </button>
                    </div>
                  </div>
                </div>
              )}

              {detailTab === 'citations' && (
                <div className="lit-citations-body">
                  {(
                    [
                      ['BibTeX (LaTeX)', detail.citations.bibtex],
                      ['GB/T 7714-2015', detail.citations.gbt7714],
                      ['IEEE', detail.citations.ieee],
                      ['APA', detail.citations.apa],
                    ] as const
                  ).map(([label, text]) => (
                    <div key={label} className="lit-cite-block">
                      <div className="lit-cite-head">
                        <span>{label}</span>
                        <div style={{ display: 'flex', gap: 4 }}>
                          <button
                            type="button"
                            className="mini-btn"
                            onClick={() => void onCopyText(text, `已复制 ${label}`)}
                          >
                            <Copy size={11} /> 复制
                          </button>
                          <button
                            type="button"
                            className="mini-btn accent"
                            onClick={() => void onInsertTextToChat(text, `${detail.citationKey} (${label})`)}
                          >
                            <MessageSquarePlus size={11} /> 插入
                          </button>
                        </div>
                      </div>
                      <pre className="lit-cite-pre">{text}</pre>
                    </div>
                  ))}
                </div>
              )}
            </div>
            </aside>
          </>
        )}
      </div>
    </div>
  );
};
