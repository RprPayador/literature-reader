import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronUp,
  Copy,
  Search,
  X,
} from 'lucide-react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import type {
  AnnotationColor,
  AnnotationStatus,
  AnnotationStyle,
  LitItemDetail,
  NormalizedRect,
  OpenPdfTab,
  OpenPdfToolResult,
  PageLayoutMode,
  PdfAnnotation,
  PdfBootstrapPayload,
  PdfDocumentRecord,
  PdfFitMode,
  QaAskRouteMode,
  QaSettings,
  QaThread,
  QaThreadSummary,
  ReaderPreferences,
  StagedChatItem,
  TexLinksSummary,
  WorkspacePdfEntry,
} from '../../src/types.js';
import {
  buildModelContextBlocks,
  createAllAnnotationsChatItem,
  createAnnotationChatItem,
  createPageExcerptChatItem,
  createPdfDocumentChatItem,
  createSelectionChatItem,
} from './chatFormatter.js';
import {
  buildPageSpreads,
  computeSpreadFitScale,
  getPageOffsetTop,
  normalizeRotationDeg,
  stepPageForLayout,
} from './layoutMath.js';
import { extractHoveredParagraph } from './paragraphExtract.js';
import { reanchorAnnotationsForPdf } from './reanchor.js';
import {
  captureAnchorFromMetrics,
  computeRestoredScrollTop,
  type PageBoxMetric,
  type ScrollAnchor,
} from './scrollAnchor.js';
import { CommentFloatingPopover, QaFloatingPopover } from './components/AnnotationPopovers.js';
import {
  AnnotationsDrawer,
  COLOR_HEX,
  LibraryView,
  ReaderLitDrawer,
  TocDrawer,
  type OutlineNode,
} from './components/Drawers.js';
import { PdfPageView, type SearchHighlightRect, type SelectionDraft } from './components/PdfPageView.js';
import { NativeTranslateDrawer } from './components/NativeTranslateDrawer.js';
import {
  MarkdownViewer,
  scrollToMarkdownTarget,
  type HoveredMdBlockInfo,
} from './components/MarkdownViewer.js';
import type { MdHeading, MdSearchMatch } from './markdownEngine.js';
import { QaHubDrawer } from './components/QaDrawer.js';
import { SettingsDrawer, type SettingsTabKey } from './components/SettingsDrawer.js';
import { Toolbar, type InteractionMode } from './components/Toolbar.js';
import { DocumentTabBar } from './components/DocumentTabBar.js';
import {
  closeViewerTab,
  makeTabId,
  updateViewerTabMeta,
  upsertViewerTab,
  type ViewerTab,
} from './tabState.js';
import {
  AbortLoadError,
  base64ToUint8Array,
  McpBridge,
  type BrowseDirectoryResult,
  type HostCapabilitiesSummary,
  type WorkspaceTextFileResult,
} from './mcpBridge.js';
import {
  computeDocId,
  isSafeExternalUrl,
  loadPdfDocument,
  loadPdfDocumentFromRange,
  prewarmPdfjsWorker,
  resolveDestination,
  resolveOutlinePageNumberFast,
  searchPageTextItems,
  type McpPdfRangeTransport,
  type PdfTextItemLike,
} from './pdfEngine.js';

interface PageDim {
  width: number;
  height: number;
}

interface SearchMatch {
  pageNumber: number;
  rect: NormalizedRect;
}

interface NavPoint {
  page: number;
  scrollTop: number;
}

const DEFAULT_CAPS: HostCapabilitiesSummary = {
  connected: false,
  canUpdateModelContext: false,
  canSendMessage: false,
  canOpenLinks: false,
  canCallServerTools: false,
  supportsResourceLinks: false,
};

const DEFAULT_READER_PREFS: ReaderPreferences = {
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

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

/** Single unified fit-width calculation so initial mount & ResizeObserver never disagree and double-render! */
function computeFitWidthScale(viewportWidth: number, pageWidth: number): number {
  const usable = Math.max(240, viewportWidth - 28);
  return clamp(usable / (pageWidth || 612), 0.45, 2.4);
}

function normalizePathKey(p: string): string {
  return p.trim().replace(/^["']|["']$/g, '').toLowerCase();
}

export const App: React.FC = () => {
  const bridgeRef = useRef<McpBridge | null>(null);
  if (!bridgeRef.current) {
    bridgeRef.current = new McpBridge();
  }
  const bridge = bridgeRef.current;

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const mainBodyRef = useRef<HTMLDivElement | null>(null);
  const [viewportEl, setViewportEl] = useState<HTMLDivElement | null>(null);
  const [viewportReady, setViewportReady] = useState(false);

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const pageElementsRef = useRef<Map<number, HTMLDivElement>>(new Map());
  const pdfDocRef = useRef<PDFDocumentProxy | null>(null);
  const rangeTransportRef = useRef<McpPdfRangeTransport | null>(null);
  const pageTextCacheRef = useRef<Map<number, string>>(new Map());
  const searchRunIdRef = useRef(0);
  const lastCleanupPageRef = useRef(1);

  // Strict load generation & deduplication guards
  const loadSeqRef = useRef(0);
  const inFlightKeyRef = useRef<string | null>(null);
  const activeDocKeyRef = useRef<string | null>(null);
  const activePathKeyRef = useRef<string | null>(null);
  const inFlightPathKeyRef = useRef<string | null>(null);
  const toolInputSeqRef = useRef(0);
  const localPdfCacheRef = useRef<
    Map<
      string,
      {
        opened: Awaited<ReturnType<McpBridge['openLocalPath']>>;
        fullBytes?: Uint8Array;
        cachedAt: number;
      }
    >
  >(new Map());

  const [caps, setCaps] = useState<HostCapabilitiesSummary>(DEFAULT_CAPS);
  const capsRef = useRef<HostCapabilitiesSummary>(DEFAULT_CAPS);
  capsRef.current = caps;
  const [entrySurface, setEntrySurface] = useState<'plugin' | 'file'>('plugin');
  const entrySurfaceRef = useRef<'plugin' | 'file'>('plugin');
  const markEntrySurface = useCallback((surface: 'plugin' | 'file') => {
    entrySurfaceRef.current = surface;
    setEntrySurface(surface);
  }, []);
  const [openTabs, setOpenTabs] = useState<ViewerTab[]>([]);
  const openTabsRef = useRef<ViewerTab[]>([]);
  // Tab mutations update this ref synchronously. Scroll-only metadata lives here between renders.
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const activeTabIdRef = useRef<string | null>(null);
  activeTabIdRef.current = activeTabId;
  const uploadedFilesRef = useRef<Map<string, File>>(new Map());
  const saveTabsTimerRef = useRef<number | null>(null);
  const scheduleSaveOpenTabs = useCallback(
    (nextTabs: ViewerTab[], nextActiveId: string | null) => {
      if (entrySurfaceRef.current !== 'plugin' || !capsRef.current.canCallServerTools) return;
      if (saveTabsTimerRef.current) window.clearTimeout(saveTabsTimerRef.current);
      saveTabsTimerRef.current = window.setTimeout(() => {
        saveTabsTimerRef.current = null;
        if (entrySurfaceRef.current !== 'plugin' || !capsRef.current.canCallServerTools) return;
        const persistable: OpenPdfTab[] = nextTabs
          .filter((t) => Boolean(t.path || (t.docId && !t.docId.startsWith('pending_'))))
          .map((t) => ({
            id: t.id,
            ...(t.docId && !t.docId.startsWith('pending_') ? { docId: t.docId } : {}),
            ...(t.docKind ? { docKind: t.docKind } : {}),
            name: t.name,
            ...(t.path ? { path: t.path } : {}),
            ...(t.lastPage !== undefined ? { lastPage: t.lastPage } : {}),
            ...(t.lastScrollRatio !== undefined ? { lastScrollRatio: t.lastScrollRatio } : {}),
            ...(t.lastScale !== undefined ? { lastScale: t.lastScale } : {}),
            ...(t.fitWidth !== undefined ? { fitWidth: t.fitWidth } : {}),
            ...(t.darkPaper !== undefined ? { darkPaper: t.darkPaper } : {}),
          }));
        void bridge.saveOpenTabs(persistable, nextActiveId ?? undefined).catch(() => {});
      }, 350);
    },
    [bridge],
  );
  const [viewMode, setViewMode] = useState<'loading' | 'library' | 'reader' | 'markdown'>(() =>
    typeof window !== 'undefined' && window.self !== window.top ? 'loading' : 'library',
  );
  const [intersectingPages, setIntersectingPages] = useState<number[]>([]);
  const [loadStatus, setLoadStatus] = useState<{ label: string; progress?: number } | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  // Document state
  const [pdfDoc, setPdfDoc] = useState<PDFDocumentProxy | null>(null);
  const [docMeta, setDocMeta] = useState<PdfDocumentRecord | null>(null);
  const docMetaRef = useRef<PdfDocumentRecord | null>(null);
  docMetaRef.current = docMeta;
  const [pageDims, setPageDims] = useState<PageDim[]>([]);
  const [outline, setOutline] = useState<OutlineNode[]>([]);
  const outlinePagesRef = useRef<Array<{ page: number; title: string }>>([]);
  const [annotations, setAnnotations] = useState<PdfAnnotation[]>([]);
  const annotationsRef = useRef<PdfAnnotation[]>([]);
  annotationsRef.current = annotations;
  const lastAnnotationsRevisionRef = useRef<string>('');
  const reanchorRunKeyRef = useRef<string>('');
  const [recentDocs, setRecentDocs] = useState<PdfDocumentRecord[]>([]);
  const [workspacePdfs, setWorkspacePdfs] = useState<WorkspacePdfEntry[]>([]);
  const [workspaceRoot, setWorkspaceRoot] = useState<string>('');
  const [availableWorkspaceRoots, setAvailableWorkspaceRoots] = useState<string[]>([]);
  const [workspaceScanning, setWorkspaceScanning] = useState(false);
  const [workspaceScanned, setWorkspaceScanned] = useState(false);
  const [workspaceSyncing, setWorkspaceSyncing] = useState(false);
  const workspaceSyncTimerRef = useRef<number | null>(null);
  const activeConversationIdRef = useRef<string | undefined>(undefined);
  const [activeMarkdown, setActiveMarkdown] = useState<WorkspaceTextFileResult | null>(null);
  const activeMarkdownRef = useRef<WorkspaceTextFileResult | null>(null);
  activeMarkdownRef.current = activeMarkdown;
  const [mdScale, setMdScale] = useState(1.0);
  const [mdWideMode, setMdWideMode] = useState(false);
  const [mdShowRaw, setMdShowRaw] = useState(false);
  const [mdShowBilingual, setMdShowBilingual] = useState(false);
  const [mdProgressPct, setMdProgressPct] = useState(0);
  const [mdHeadings, setMdHeadings] = useState<MdHeading[]>([]);
  const [mdSearchMatches, setMdSearchMatches] = useState<MdSearchMatch[]>([]);
  const [mdJumpFlashAnnId, setMdJumpFlashAnnId] = useState<string | null>(null);
  const [mdBackStack, setMdBackStack] = useState<number[]>([]);
  const [mdForwardStack, setMdForwardStack] = useState<number[]>([]);
  const mdScrollRef = useRef<HTMLDivElement | null>(null);
  const readMdHoverRef = useRef<(() => HoveredMdBlockInfo | null) | null>(null);
  const lastMdPercent = useRef(-1);
  const activeTargetDoc = useMemo(() => {
    if (viewMode === 'markdown' && activeMarkdown) {
      return {
        kind: 'md' as const,
        docId: activeMarkdown.docId || `md_${normalizePathKey(activeMarkdown.path)}`,
        name: activeMarkdown.name,
        path: activeMarkdown.path,
        size: activeMarkdown.size,
        mtimeMs: activeMarkdown.mtimeMs,
      };
    }
    if (docMeta) {
      return {
        kind: 'pdf' as const,
        docId: docMeta.docId,
        name: docMeta.name,
        path: docMeta.path,
        size: docMeta.size,
        mtimeMs: docMeta.mtimeMs,
      };
    }
    return null;
  }, [viewMode, activeMarkdown, docMeta]);
  const activeTargetDocRef = useRef(activeTargetDoc);
  activeTargetDocRef.current = activeTargetDoc;
  const [browseResult, setBrowseResult] = useState<BrowseDirectoryResult | null>(null);

  // Reading & UI controls
  const [currentPage, setCurrentPage] = useState(1);
  const currentPageRef = useRef(1);
  currentPageRef.current = currentPage;
  const [initialTargetPage, setInitialTargetPage] = useState(1);
  const initialTargetPageRef = useRef(1);
  initialTargetPageRef.current = initialTargetPage;
  const [firstPagePainted, setFirstPagePainted] = useState(true);
  const firstPagePaintedRef = useRef(true);
  firstPagePaintedRef.current = firstPagePainted;
  const firstPageFallbackTimerRef = useRef<number | null>(null);
  const loadedOutlineDocRef = useRef<PDFDocumentProxy | null>(null);
  const scrollRatioRef = useRef(0);
  const [scale, setScale] = useState(1.1);
  const scaleRef = useRef(1.1);
  scaleRef.current = scale;
  const [fitWidth, setFitWidth] = useState(true);
  const fitWidthRef = useRef(true);
  fitWidthRef.current = fitWidth;
  const [readerSettings, setReaderSettings] = useState<ReaderPreferences>(DEFAULT_READER_PREFS);
  const readerSettingsLoadedRef = useRef(false);
  const [pageLayout, setPageLayout] = useState<PageLayoutMode>('single');
  const [fitMode, setFitMode] = useState<PdfFitMode>('width');
  const [extraRotation, setExtraRotation] = useState<0 | 90 | 180 | 270>(0);
  const [texLinks, setTexLinks] = useState<TexLinksSummary | null>(null);
  const [settingsTab, setSettingsTab] = useState<SettingsTabKey | null>(null);
  const [mode, setMode] = useState<InteractionMode>('select');
  const [darkPaper, setDarkPaper] = useState(false);
  const darkPaperRef = useRef(false);
  darkPaperRef.current = darkPaper;
  const [showToc, setShowToc] = useState(false);
  const [showAnnotations, setShowAnnotations] = useState(false);
  const [showQaHub, setShowQaHub] = useState(false);
  const [showLitDrawer, setShowLitDrawer] = useState(false);
  const [showNativeTranslate, setShowNativeTranslate] = useState(false);
  const [activeLitItem, setActiveLitItem] = useState<LitItemDetail | null>(null);
  const fulltextIndexedDocRef = useRef<Set<string>>(new Set());
  const [selectedAnnotationId, setSelectedAnnotationId] = useState<string | null>(null);

  // Highlight / Area AI Multi-Turn Q&A State
  const [qaSummaries, setQaSummaries] = useState<Record<string, QaThreadSummary>>({});
  const [qaSettings, setQaSettings] = useState<QaSettings | null>(null);
  const qaSettingsRef = useRef<QaSettings | null>(null);
  qaSettingsRef.current = qaSettings;
  const lastQaRevisionRef = useRef<string>('');
  const [openCommentFloat, setOpenCommentFloat] = useState<{
    annotationId: string;
    anchor: { x: number; y: number };
  } | null>(null);
  const [openQaFloat, setOpenQaFloat] = useState<{
    annotationId: string;
    anchor: { x: number; y: number };
    snipDataUrl?: string;
  } | null>(null);
  const openQaFloatRef = useRef(openQaFloat);
  openQaFloatRef.current = openQaFloat;
  const [activeQaThread, setActiveQaThread] = useState<QaThread | null>(null);
  const [qaAsking, setQaAsking] = useState(false);
  const [qaRouteOverride, setQaRouteOverride] = useState<QaAskRouteMode | null>(null);
  const pendingJumpQaAnnIdRef = useRef<string | null>(null);
  const [autoReload, setAutoReload] = useState(true);
  const [isReloading, setIsReloading] = useState(false);
  const isReloadingRef = useRef(false);
  const lastHostFileRef = useRef<{ name: string; resourceUri: string } | null>(null);
  const [cachedPreview, setCachedPreview] = useState<{
    dataUrl: string;
    name: string;
    page: number;
    darkPaper: boolean;
  } | null>(null);
  const lastCapturedPreviewKeyRef = useRef<string>('');
  const pendingRestoreRef = useRef<{ page: number; scrollRatio: number } | null>(null);
  const restoringScrollRef = useRef(false);
  const restoreTimerRef = useRef<number | null>(null);
  const previewFallbackTimerRef = useRef<number | null>(null);
  const scaleAnchorRef = useRef<ScrollAnchor | null>(null);
  const scaleAnchorClearTimerRef = useRef<number | null>(null);
  const scaleLockingRef = useRef(false);
  const lastViewportWidthRef = useRef(0);

  // Navigation history stack (back/forward after hyperlink or TOC jumps)
  const [backStack, setBackStack] = useState<NavPoint[]>([]);
  const [forwardStack, setForwardStack] = useState<NavPoint[]>([]);
  const [jumpFlash, setJumpFlash] = useState<{ page: number; topFraction: number } | null>(null);

  // Search state
  const [showSearch, setShowSearch] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchMatches, setSearchMatches] = useState<SearchMatch[]>([]);
  const [activeMatchIdx, setActiveMatchIdx] = useState(0);
  const [searching, setSearching] = useState(false);

  // Selection / Creation floating popover state
  const [draft, setDraft] = useState<SelectionDraft | null>(null);
  const [draftColor, setDraftColor] = useState<AnnotationColor>('yellow');
  const [defaultTextStyle, setDefaultTextStyle] = useState<AnnotationStyle>('highlight');
  const [draftStyle, setDraftStyle] = useState<AnnotationStyle>('highlight');
  const [draftComment, setDraftComment] = useState('');
  const [savingDraft, setSavingDraft] = useState(false);
  const draftTextareaRef = useRef<HTMLTextAreaElement | null>(null);

  // Hover + Shift paragraph translation card state
  const [hoverTranslation, setHoverTranslation] = useState<{
    source: string;
    translated: string;
    loading: boolean;
    left: number;
    top: number;
  } | null>(null);
  const lastPdfHoverRef = useRef<{ x: number; y: number; page: number } | null>(null);
  const shiftTapPendingRef = useRef(false);
  const hoverTrCacheRef = useRef<Map<string, string>>(new Map());
  const hoverTrSeqRef = useRef(0);

  // Toast feedback
  const [toast, setToast] = useState<string | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 2600);
  }, []);

  const setViewportNode = useCallback((node: HTMLDivElement | null) => {
    viewportRef.current = node;
    setViewportEl(node);
    if (node) {
      setViewportReady(node.clientWidth >= 100 && node.clientHeight >= 50);
    } else {
      setViewportReady(false);
    }
  }, []);

  const copyTextToClipboard = useCallback(
    async (text: string, successMsg = '已复制到剪贴板') => {
      try {
        await bridge.copyText(text);
        showToast(successMsg);
        return true;
      } catch {
        let copied = false;
        try {
          const ta = document.createElement('textarea');
          ta.value = text;
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          ta.style.pointerEvents = 'none';
          document.body.appendChild(ta);
          ta.select();
          copied = document.execCommand('copy');
          document.body.removeChild(ta);
        } catch {
          copied = false;
        }
        showToast(copied ? successMsg : '自动复制受限，请手动按 Ctrl+C 复制');
        return copied;
      }
    },
    [bridge, showToast],
  );

  // Push selected item(s) straight into Antigravity's chat context via updateModelContext without keeping
  // any sticky bottom ComposerTray bar (which wouldn't know when user submits in host chat input).
  const pushContextToHost = useCallback(
    async (items: StagedChatItem[]): Promise<{ ok: boolean; degradedTextOnly?: boolean; error?: string }> => {
      const curCaps = bridge.getCapabilities();
      if (!curCaps.canUpdateModelContext) {
        return { ok: false };
      }
      const blocks = buildModelContextBlocks(items, curCaps.supportsResourceLinks);
      try {
        await bridge.updateModelContext(blocks);
        return { ok: true };
      } catch (err) {
        const hasResourceLink = blocks.some((b) => b.type === 'resource_link');
        if (hasResourceLink) {
          try {
            const textOnly = buildModelContextBlocks(items, false);
            await bridge.updateModelContext(textOnly);
            return { ok: true, degradedTextOnly: true };
          } catch (retryErr) {
            const msg = retryErr instanceof Error ? retryErr.message : String(retryErr);
            console.warn('[PDF Reader] updateModelContext text-only fallback failed:', retryErr);
            return { ok: false, error: msg };
          }
        }
        const msg = err instanceof Error ? err.message : String(err);
        console.warn('[PDF Reader] updateModelContext failed:', err);
        return { ok: false, error: msg };
      }
    },
    [bridge],
  );

  const addStagedItem = useCallback(
    async (item: StagedChatItem) => {
      const res = await pushContextToHost([item]);
      if (res.ok) {
        showToast(
          res.degradedTextOnly
            ? '已注入当前会话上下文（纯文本模式）'
            : '已注入当前会话上下文',
        );
      } else if (res.error) {
        await copyTextToClipboard(item.markdown, `上下文注入失败，已复制引用内容：${res.error}`);
      } else {
        await copyTextToClipboard(item.markdown, '当前未打开会话，已复制引用内容');
      }
    },
    [pushContextToHost, showToast, copyTextToClipboard],
  );

  // Scroll helpers
  const scrollToPage = useCallback(
    (pageNumber: number, topFraction?: number, flash = false, recordHistory = false, instant = false) => {
      const vp = viewportRef.current;
      const targetEl = pageElementsRef.current.get(pageNumber);
      if (recordHistory && vp) {
        setBackStack((prev) => [...prev.slice(-24), { page: currentPageRef.current, scrollTop: vp.scrollTop }]);
        setForwardStack([]);
      }
      setCurrentPage(pageNumber);
      if (vp && targetEl) {
        const offsetInPage = topFraction ? topFraction * targetEl.clientHeight : 0;
        const pageTop = getPageOffsetTop(vp, targetEl);
        const targetTop = Math.max(0, pageTop + offsetInPage - (instant ? 0 : 24));
        if (instant) {
          vp.scrollTop = targetTop;
        } else {
          vp.scrollTo({ top: targetTop, behavior: 'smooth' });
        }
      }
      if (flash) {
        setJumpFlash({ page: pageNumber, topFraction: topFraction ?? 0.04 });
        window.setTimeout(() => setJumpFlash(null), 1600);
      }
    },
    [],
  );

  const handlePageDimensions = useCallback((pageNumber: number, width: number, height: number) => {
    setPageDims((prev) => {
      const cur = prev[pageNumber - 1];
      if (!cur || (Math.abs(cur.width - width) <= 1 && Math.abs(cur.height - height) <= 1)) {
        return prev;
      }
      const next = [...prev];
      next[pageNumber - 1] = { width, height };
      return next;
    });
  }, []);

  const handlePageRenderError = useCallback(
    (pageNumber: number, message: string) => {
      void bridge.logDiagnostic('error', 'page-render-error', `p${pageNumber}: ${message}`);
    },
    [bridge],
  );

  // Cancel any in-flight document load (e.g. when switching back B -> A -> B before A finishes!)
  const cancelInFlightLoad = useCallback(() => {
    if (inFlightKeyRef.current || inFlightPathKeyRef.current) {
      loadSeqRef.current++;
      inFlightKeyRef.current = null;
      inFlightPathKeyRef.current = null;
      setLoadStatus(null);
    }
  }, []);

  // Auto re-anchor migrated open annotations against a newly recompiled PDF
  const runReanchorIfNeeded = useCallback(
    async (doc: PDFDocumentProxy, docId: string, anns: PdfAnnotation[], seq: number, forceAllOpen = false) => {
      if (anns.length === 0) return;
      const runKey = `${seq}:${docId}:${forceAllOpen ? '1' : '0'}`;
      if (reanchorRunKeyRef.current === runKey) return;
      reanchorRunKeyRef.current = runKey;
      try {
        const res = await reanchorAnnotationsForPdf(doc, docId, anns, forceAllOpen);
        if (seq !== loadSeqRef.current || res.updates.length === 0) return;

        if (bridge.getCapabilities().canCallServerTools) {
          const updatedList = await bridge.batchReanchorAnnotations(docId, res.updates);
          if (seq !== loadSeqRef.current || (docMetaRef.current && docMetaRef.current.docId !== docId)) return;
          setAnnotations(updatedList);
        } else {
          const byId = new Map(res.updates.map((u) => [u.annotationId, u]));
          setAnnotations((prev) =>
            prev.map((a) => {
              const u = byId.get(a.id);
              if (!u || (a.status ?? 'open') === 'resolved') return a;
              return {
                ...a,
                page: u.page ?? a.page,
                rects: u.rects ?? a.rects,
                status: u.status,
                anchoredDocId: u.anchoredDocId,
              };
            }),
          );
        }

        if (res.reanchoredCount > 0 && res.outdatedCount > 0) {
          showToast(
            `PDF 变更同步：${res.reanchoredCount} 条批注已自动重定位，${res.outdatedCount} 条原文已变动已归档`,
          );
        } else if (res.outdatedCount > 0) {
          showToast(`PDF 原文已修改/删除：${res.outdatedCount} 条旧批注已自动归档至「已解决/已变动」`);
        } else if (res.reanchoredCount > 0) {
          showToast(`PDF 页码已变化：${res.reanchoredCount} 条批注已自动重定位到新位置`);
        }
      } catch (err) {
        console.warn('[PDF Reader] Re-anchor warning:', err);
      }
    },
    [bridge, showToast],
  );

  interface MountDocMeta {
    docId?: string;
    name: string;
    path?: string;
    size?: number;
    mtimeMs?: number;
    initialPage?: number;
    initialScrollRatio?: number;
    initialScale?: number;
    initialFitWidth?: boolean;
    initialDarkPaper?: boolean;
    initialQuery?: string;
    initialAnnotations?: PdfAnnotation[];
    initialQaSummaries?: Record<string, QaThreadSummary>;
    optimisticAnnotations?: PdfAnnotation[];
    optimisticQaSummaries?: Record<string, QaThreadSummary>;
    docKey?: string;
    silentReload?: boolean;
    optimisticDocId?: string;
    hostFile?: { name: string; resourceUri: string };
    uploadKey?: string;
  }

  // Finalize mounting any loaded PDFDocumentProxy (shared between full-bytes and on-demand range paths)
  const finalizeDocumentMount = useCallback(
    async (
      doc: PDFDocumentProxy,
      meta: MountDocMeta,
      seq: number,
      options?: {
        transport?: McpPdfRangeTransport;
        deferHashBytes?: Uint8Array | null;
      },
    ) => {
      if (seq !== loadSeqRef.current) {
        options?.transport?.abort();
        void doc.destroy().catch(() => {});
        return;
      }

      const isSilent = Boolean(meta.silentReload && pdfDocRef.current);
      const preservedScrollTop = isSilent ? viewportRef.current?.scrollTop ?? 0 : 0;
      const preservedPage = isSilent ? currentPageRef.current : 1;

      const targetPage = isSilent
        ? clamp(preservedPage, 1, doc.numPages)
        : clamp(meta.initialPage ?? 1, 1, doc.numPages);

      // Probe ONLY targetPage before first paint: warms PDF.js cache for the exact visible page
      // AND yields accurate page dimensions with zero extra getPage(1) decode round-trip!
      const targetPageProxy = await doc.getPage(targetPage);
      if (seq !== loadSeqRef.current) {
        options?.transport?.abort();
        void doc.destroy().catch(() => {});
        return;
      }
      const vpTarget = targetPageProxy.getViewport({ scale: 1 });
      const dims: PageDim[] = Array.from({ length: doc.numPages }, () => ({
        width: vpTarget.width,
        height: vpTarget.height,
      }));

      // Dispose previous PDF.js document & range transport cleanly only once the new document is ready
      const oldTransport = rangeTransportRef.current;
      rangeTransportRef.current = options?.transport ?? null;
      if (oldTransport && oldTransport !== options?.transport) {
        oldTransport.abort();
      }
      const oldDoc = pdfDocRef.current;
      pdfDocRef.current = doc;
      if (oldDoc && oldDoc !== doc) {
        try {
          void Promise.resolve(oldDoc.cleanup()).catch(() => {});
        } catch {
          // Ignore cleanup error
        }
        void oldDoc.destroy().catch(() => {});
      }

      const docSizeBytes = meta.size ?? 0;
      const initialDocId = meta.docId || meta.optimisticDocId || `pending_${seq}`;
      const isPendingHash = initialDocId.startsWith('pending_');

      pageTextCacheRef.current.clear();
      searchRunIdRef.current++;
      lastCleanupPageRef.current = targetPage;

      if (!isSilent) {
        lastAnnotationsRevisionRef.current = '';
        lastQaRevisionRef.current = '';
        setSearchMatches([]);
        setActiveMatchIdx(0);
        setDraft(null);
        setSelectedAnnotationId(null);
        setOpenCommentFloat(null);
        setOpenQaFloat(null);
        setActiveQaThread(null);
        setBackStack([]);
        setForwardStack([]);
        setOutline([]);
        outlinePagesRef.current = [];
        loadedOutlineDocRef.current = null;
        setIntersectingPages([targetPage]);

        // Clear stale search bar/query unless the new open explicitly supplied initialQuery
        if (meta.initialQuery) {
          setShowSearch(true);
          setSearchQuery(meta.initialQuery);
        } else {
          setShowSearch(false);
          setSearchQuery('');
        }
      }

      const displayAnnotations = meta.initialAnnotations ?? meta.optimisticAnnotations;
      const resolvedRecord: PdfDocumentRecord = {
        docId: initialDocId,
        name: meta.name,
        path: meta.path,
        size: docSizeBytes,
        mtimeMs: meta.mtimeMs,
        lastOpenedAt: new Date().toISOString(),
        lastPage: targetPage,
        lastScrollRatio: meta.initialScrollRatio,
        lastScale: meta.initialScale,
        fitWidth: meta.initialFitWidth,
        darkPaper: meta.initialDarkPaper,
        annotationCount: displayAnnotations?.length ?? 0,
      };

      activeDocKeyRef.current = meta.docKey ?? `doc:${initialDocId}`;
      activePathKeyRef.current = meta.path ? normalizePathKey(meta.path) : null;
      inFlightKeyRef.current = null;
      inFlightPathKeyRef.current = null;

      const mountedTabId = makeTabId({
        path: meta.path,
        docId: !isPendingHash ? initialDocId : undefined,
        file: meta.hostFile,
        uploadKey: meta.uploadKey,
        name: meta.name,
      });
      const tabUpsert = upsertViewerTab(openTabsRef.current, {
        id: mountedTabId,
        ...(!isPendingHash ? { docId: initialDocId } : {}),
        name: meta.name,
        ...(meta.path ? { path: meta.path } : {}),
        lastPage: targetPage,
        lastScrollRatio: meta.initialScrollRatio,
        lastScale: meta.initialScale,
        fitWidth: meta.initialFitWidth,
        darkPaper: meta.initialDarkPaper,
        ...(meta.hostFile ? { file: meta.hostFile } : {}),
        ...(meta.uploadKey ? { uploadKey: meta.uploadKey } : {}),
      });
      openTabsRef.current = tabUpsert.tabs;
      activeTabIdRef.current = tabUpsert.activeTabId;
      setOpenTabs(tabUpsert.tabs);
      setActiveTabId(tabUpsert.activeTabId);
      scheduleSaveOpenTabs(tabUpsert.tabs, tabUpsert.activeTabId);

      setPdfDoc(doc);
      setDocMeta(resolvedRecord);
      setPageDims(dims);
      if (meta.initialAnnotations !== undefined) {
        setAnnotations(meta.initialAnnotations);
        setQaSummaries(meta.initialQaSummaries ?? {});
        if (!isPendingHash) {
          void runReanchorIfNeeded(doc, initialDocId, meta.initialAnnotations, seq, isSilent);
        }
      } else if (meta.optimisticAnnotations !== undefined) {
        setAnnotations(meta.optimisticAnnotations);
        if (meta.optimisticQaSummaries) {
          setQaSummaries(meta.optimisticQaSummaries);
        }
      } else if (meta.optimisticQaSummaries) {
        setQaSummaries(meta.optimisticQaSummaries);
      }

      if (!isSilent) {
        const vpEl = viewportRef.current;
        const measuredViewportWidth =
          vpEl?.clientWidth ||
          (mainBodyRef.current?.clientWidth ? Math.max(240, mainBodyRef.current.clientWidth - 14) : 0) ||
          window.innerWidth;
        const measuredViewportHeight = vpEl?.clientHeight || window.innerHeight - 80;
        const effectiveFitMode: PdfFitMode =
          meta.initialFitWidth === false ? 'manual' : readerSettings.fitMode === 'manual' ? 'width' : readerSettings.fitMode;
        const shouldFit = effectiveFitMode !== 'manual';
        const nextScale =
          !shouldFit && (meta.initialScale || readerSettings.defaultScale)
            ? clamp(meta.initialScale ?? readerSettings.defaultScale, 0.45, 3.0)
            : computeSpreadFitScale(
                measuredViewportWidth >= 100 ? measuredViewportWidth : 480,
                measuredViewportHeight,
                vpTarget.width,
                vpTarget.height,
                pageLayout,
                effectiveFitMode,
                0,
              );
        setExtraRotation(0);
        setFitMode(effectiveFitMode);
        setScale(nextScale);
        setFitWidth(shouldFit);
        if (meta.initialDarkPaper !== undefined) {
          setDarkPaper(meta.initialDarkPaper);
        }
        setInitialTargetPage(targetPage);
        setCurrentPage(targetPage);
        setLoadStatus(null);
        lastCapturedPreviewKeyRef.current = '';

        // Give targetPage exclusive main-thread priority until its canvas paints (2000ms safety fallback)
        setFirstPagePainted(false);
        if (firstPageFallbackTimerRef.current) window.clearTimeout(firstPageFallbackTimerRef.current);
        firstPageFallbackTimerRef.current = window.setTimeout(() => {
          firstPageFallbackTimerRef.current = null;
          setFirstPagePainted(true);
        }, 2000);

        // Keep cached preview alive across the brief first-canvas render so PdfPageView swaps seamlessly
        if (previewFallbackTimerRef.current) window.clearTimeout(previewFallbackTimerRef.current);
        previewFallbackTimerRef.current = window.setTimeout(() => {
          previewFallbackTimerRef.current = null;
          setCachedPreview(null);
        }, 1800);

        const savedRatio = meta.initialScrollRatio ?? 0;
        pendingRestoreRef.current = { page: targetPage, scrollRatio: savedRatio };
        restoringScrollRef.current = targetPage > 1 || savedRatio > 0.01;
        setViewMode('reader');
      } else {
        lastCapturedPreviewKeyRef.current = '';
        setCurrentPage(targetPage);
        window.requestAnimationFrame(() => {
          if (seq !== loadSeqRef.current || !viewportRef.current) return;
          const maxScroll = Math.max(0, viewportRef.current.scrollHeight - viewportRef.current.clientHeight);
          viewportRef.current.scrollTop = Math.min(preservedScrollTop, maxScroll);
        });
      }

      // Background non-blocking SHA-256 verification + opaque doc registration & annotation sync
      let hashBytes = options?.deferHashBytes ?? null;
      if (bridge.getCapabilities().canCallServerTools && !meta.docId) {
        const registerAsync = async () => {
          try {
            if (seq !== loadSeqRef.current || !hashBytes) return;
            const verifiedDocId = await computeDocId(hashBytes);
            hashBytes = null;
            if (seq !== loadSeqRef.current) return;
            const reg = await bridge.registerOpaqueDoc({
              docId: verifiedDocId,
              name: meta.name,
              size: docSizeBytes,
              path: meta.path,
            });
            if (seq !== loadSeqRef.current) return;
            setDocMeta(reg.doc);
            setAnnotations(reg.annotations);
            if (reg.qaSummaries) {
              setQaSummaries(reg.qaSummaries);
            }
            setRecentDocs(reg.recentDocs);
            void runReanchorIfNeeded(doc, reg.doc.docId, reg.annotations, seq, isSilent);
            if (reg.doc.path) {
              activePathKeyRef.current = normalizePathKey(reg.doc.path);
            }
            const nextTabs = updateViewerTabMeta(openTabsRef.current, mountedTabId, {
              docId: reg.doc.docId,
              name: reg.doc.name,
              ...(reg.doc.path ? { path: reg.doc.path } : {}),
            });
            openTabsRef.current = nextTabs;
            setOpenTabs(nextTabs);
            scheduleSaveOpenTabs(nextTabs, activeTabIdRef.current);

            // File-entrypoint parity: resolve local disk path asynchronously so auto-reload & native TeX translate enable seamlessly
            if (entrySurfaceRef.current === 'file' && !reg.doc.path && reg.doc.name) {
              window.setTimeout(() => {
                if (seq !== loadSeqRef.current) return;
                void bridge
                  .findPdfByName({ name: reg.doc.name, size: reg.doc.size, docId: reg.doc.docId })
                  .then((matches) => {
                    if (seq !== loadSeqRef.current || matches.length === 0) return;
                    const resolvedPath = matches[0].path;
                    activePathKeyRef.current = normalizePathKey(resolvedPath);
                    setDocMeta((prev) =>
                      prev && prev.docId === reg.doc.docId ? { ...prev, path: resolvedPath } : prev,
                    );
                    const patched = updateViewerTabMeta(openTabsRef.current, mountedTabId, { path: resolvedPath });
                    openTabsRef.current = patched;
                    setOpenTabs(patched);
                  })
                  .catch(() => {});
              }, 1500);
            }
            if (!isSilent && !meta.initialPage && reg.doc.lastPage && reg.doc.lastPage > 1) {
              const savedPage = clamp(reg.doc.lastPage, 1, doc.numPages);
              setCurrentPage(savedPage);
              window.setTimeout(() => {
                if (seq === loadSeqRef.current) {
                  scrollToPage(savedPage, reg.doc.lastScrollRatio ?? 0, false, false, true);
                }
              }, 60);
            }
          } finally {
            hashBytes = null;
          }
        };
        window.setTimeout(() => {
          void registerAsync().catch((err) => {
            console.warn('[PDF Reader] registerOpaqueDoc warning:', err);
          });
        }, 350);
      } else {
        hashBytes = null;
      }
    },
    [bridge, runReanchorIfNeeded, scheduleSaveOpenTabs, scrollToPage],
  );

  // Mount full in-memory PDF binary bytes (small local PDFs, antigravity-file://, or browser file upload)
  const mountPdfBytes = useCallback(
    async (
      bytes: Uint8Array,
      meta: MountDocMeta,
      seq: number,
      opts?: { skipLoadingState?: boolean },
    ) => {
      if (seq !== loadSeqRef.current) return;
      const isSilent = Boolean(meta.silentReload && pdfDocRef.current);
      if (!isSilent && !opts?.skipLoadingState) {
        setViewMode('loading');
        setErrorBanner(null);
        setLoadStatus({ label: `正在解析「${meta.name}」...`, progress: 85 });
      }
      const needsDeferredHash = !meta.docId;
      const doc = await loadPdfDocument(bytes, bridge, { keepBytesIntact: needsDeferredHash });
      if (seq !== loadSeqRef.current) {
        void doc.destroy().catch(() => {});
        return;
      }
      await finalizeDocumentMount(
        doc,
        { ...meta, size: meta.size ?? bytes.byteLength },
        seq,
        { deferHashBytes: needsDeferredHash ? bytes : null },
      );
    },
    [bridge, finalizeDocumentMount],
  );

  // Mount local disk PDF on demand via PDFDataRangeTransport (only head + tail + Page 1 chunks transferred!)
  const mountPdfRange = useCallback(
    async (
      source: {
        path?: string;
        docId: string;
        bootstrap: PdfBootstrapPayload;
      },
      meta: MountDocMeta,
      seq: number,
    ) => {
      if (seq !== loadSeqRef.current) return;
      const isSilent = Boolean(meta.silentReload && pdfDocRef.current);
      if (!isSilent) {
        setViewMode('loading');
        setErrorBanner(null);
        setLoadStatus({ label: `正在解析「${meta.name}」...`, progress: 65 });
      }
      const initialHead = base64ToUint8Array(source.bootstrap.headBase64);
      const initialTail = source.bootstrap.tailBase64
        ? base64ToUint8Array(source.bootstrap.tailBase64)
        : undefined;
      const { doc, transport } = await loadPdfDocumentFromRange(
        {
          path: source.path,
          docId: source.docId,
          totalSize: source.bootstrap.totalSize,
          initialHead,
          tailOffset: source.bootstrap.tailOffset,
          initialTail,
        },
        bridge,
      );
      if (seq !== loadSeqRef.current) {
        transport.abort();
        void doc.destroy().catch(() => {});
        return;
      }
      await finalizeDocumentMount(
        doc,
        { ...meta, size: meta.size ?? source.bootstrap.totalSize },
        seq,
        { transport },
      );
    },
    [bridge, finalizeDocumentMount],
  );

  // Open local disk PDF via single-RPC bootstrap + on-demand PDF.js range streaming!
  const openLocalPath = useCallback(
    async (
      filePath: string,
      initialPage?: number,
      initialQuery?: string,
      existingSeq?: number,
      silentReload = false,
    ) => {
      const seq = existingSeq ?? ++loadSeqRef.current;
      const pathKey = normalizePathKey(filePath);
      inFlightPathKeyRef.current = pathKey;
      inFlightKeyRef.current = `path:${pathKey}`;
      if (silentReload) {
        isReloadingRef.current = true;
        setIsReloading(true);
      }

      try {
        if (!silentReload) {
          // Immediately abort any stale document range stream so Semaphore(3) serves the new PDF exclusively
          if (rangeTransportRef.current) {
            rangeTransportRef.current.abort();
            rangeTransportRef.current = null;
          }
          const cacheHit = localPdfCacheRef.current.get(pathKey);
          if (cacheHit && Date.now() - cacheHit.cachedAt < 180_000) {
            // Bump MRU
            localPdfCacheRef.current.delete(pathKey);
            localPdfCacheRef.current.set(pathKey, cacheHit);
            const cachedOpened = cacheHit.opened;
            const cachedDocKey = `doc:${cachedOpened.doc.docId}`;
            inFlightKeyRef.current = cachedDocKey;
            const targetPage = initialPage ?? cachedOpened.doc.lastPage ?? 1;
            const fastMeta: MountDocMeta = {
              docId: cachedOpened.doc.docId,
              name: cachedOpened.doc.name,
              path: cachedOpened.doc.path,
              size: cachedOpened.doc.size,
              mtimeMs: cachedOpened.doc.mtimeMs,
              initialPage: targetPage,
              initialScrollRatio: initialPage !== undefined ? 0 : cachedOpened.doc.lastScrollRatio,
              initialScale: cachedOpened.doc.lastScale,
              initialFitWidth: cachedOpened.doc.fitWidth,
              initialDarkPaper: cachedOpened.doc.darkPaper,
              initialQuery,
              initialAnnotations: cachedOpened.annotations,
              initialQaSummaries: cachedOpened.qaSummaries,
              docKey: cachedDocKey,
              silentReload: false,
            };
            if (cacheHit.fullBytes) {
              await mountPdfBytes(cacheHit.fullBytes.slice(), fastMeta, seq, { skipLoadingState: true });
              void bridge
                .openLocalPath(filePath, false)
                .then((fresh) => {
                  if (seq !== loadSeqRef.current) return;
                  setAnnotations(fresh.annotations);
                  setQaSummaries(fresh.qaSummaries ?? {});
                  setRecentDocs(fresh.recentDocs);
                  cacheHit.opened = fresh;
                })
                .catch(() => {});
              return;
            }
            if (cachedOpened.bootstrap?.mode === 'head_tail' && (cachedOpened.doc.path || cachedOpened.doc.docId)) {
              await mountPdfRange(
                {
                  path: cachedOpened.doc.path ?? filePath,
                  docId: cachedOpened.doc.docId,
                  bootstrap: cachedOpened.bootstrap,
                },
                fastMeta,
                seq,
              );
              return;
            }
          }
          setViewMode('loading');
          setErrorBanner(null);
          setLoadStatus({ label: `正在打开 ${filePath}...`, progress: 15 });
          if (!existingSeq) {
            setCachedPreview(null);
          }
        } else {
          localPdfCacheRef.current.delete(pathKey);
        }

        const opened = await bridge.openLocalPath(filePath, true);
        if (seq !== loadSeqRef.current) return;

        const docKey = `doc:${opened.doc.docId}`;
        inFlightKeyRef.current = docKey;
        setRecentDocs(opened.recentDocs);

        const targetPage = initialPage ?? opened.doc.lastPage ?? 1;
        if (!silentReload && opened.previewDataUrl && (!initialPage || initialPage === (opened.doc.lastPage ?? 1))) {
          setDocMeta(opened.doc);
          setCachedPreview({
            dataUrl: opened.previewDataUrl,
            name: opened.doc.name,
            page: targetPage,
            darkPaper: Boolean(opened.doc.darkPaper),
          });
        }

        const mountMeta: MountDocMeta = {
          docId: opened.doc.docId,
          name: opened.doc.name,
          path: opened.doc.path,
          size: opened.doc.size,
          mtimeMs: opened.doc.mtimeMs,
          initialPage: targetPage,
          initialScrollRatio: initialPage !== undefined ? 0 : opened.doc.lastScrollRatio,
          initialScale: opened.doc.lastScale,
          initialFitWidth: opened.doc.fitWidth,
          initialDarkPaper: opened.doc.darkPaper,
          initialQuery,
          initialAnnotations: opened.annotations,
          initialQaSummaries: opened.qaSummaries,
          docKey,
          silentReload,
        };

        const putLocalCache = (fullBytes?: Uint8Array) => {
          localPdfCacheRef.current.delete(pathKey);
          localPdfCacheRef.current.set(pathKey, {
            opened,
            ...(fullBytes ? { fullBytes: fullBytes.slice() } : {}),
            cachedAt: Date.now(),
          });
          while (localPdfCacheRef.current.size > 3) {
            const oldestKey = localPdfCacheRef.current.keys().next().value;
            if (!oldestKey) break;
            localPdfCacheRef.current.delete(oldestKey);
          }
        };

        if (opened.bootstrap?.mode === 'full') {
          const fullBytes = base64ToUint8Array(opened.bootstrap.headBase64);
          if (fullBytes.byteLength <= 6 * 1024 * 1024) {
            putLocalCache(fullBytes);
          }
          await mountPdfBytes(fullBytes, mountMeta, seq);
          return;
        }

        if (opened.bootstrap?.mode === 'head_tail' && (opened.doc.path || opened.doc.docId)) {
          putLocalCache(undefined);
          await mountPdfRange(
            {
              path: opened.doc.path ?? filePath,
              docId: opened.doc.docId,
              bootstrap: opened.bootstrap,
            },
            mountMeta,
            seq,
          );
          return;
        }

        const bytes = await bridge.readPdfBytesChunked(
          { path: opened.doc.path, docId: opened.doc.docId, totalSize: opened.doc.size },
          (loaded, total) => {
            if (silentReload || seq !== loadSeqRef.current) return;
            const pct = total > 0 ? Math.min(80, Math.round((loaded / total) * 80)) : 50;
            setLoadStatus({
              label: `正在读取「${opened.doc.name}」 (${(loaded / 1024).toFixed(0)} / ${(total / 1024).toFixed(0)} KB)`,
              progress: pct,
            });
          },
          () => seq !== loadSeqRef.current,
        );
        if (seq !== loadSeqRef.current) return;

        await mountPdfBytes(bytes, mountMeta, seq);
      } catch (err) {
        if (err instanceof AbortLoadError || seq !== loadSeqRef.current) {
          return;
        }
        inFlightKeyRef.current = null;
        inFlightPathKeyRef.current = null;
        if (!silentReload) {
          setLoadStatus(null);
          setCachedPreview(null);
          setViewMode(pdfDocRef.current ? 'reader' : 'library');
          const msg = err instanceof Error ? err.message : String(err);
          void bridge.logDiagnostic('error', 'open-local-path-failed', `${filePath}: ${msg}`);
          setErrorBanner(`无法打开 PDF：${msg}`);
        } else {
          const msg = err instanceof Error ? err.message : String(err);
          void bridge.logDiagnostic('warn', 'hot-reload-failed', `${filePath}: ${msg}`);
        }
      } finally {
        if (silentReload) {
          isReloadingRef.current = false;
          setIsReloading(false);
        }
      }
    },
    [bridge, mountPdfBytes, mountPdfRange],
  );

  // Open PDF delivered via Antigravity `file` entrypoint (`antigravity-file://...`)
  // Fetches saved view-state hint in parallel for instant session-switch restoration, and
  // automatically falls back to local chunked streaming if >10 MiB or expired after restart.
  const openHostFileResource = useCallback(
    async (fileInfo: { name: string; resourceUri: string }, silentReload = false) => {
      const key = `file:${fileInfo.resourceUri}`;
      lastHostFileRef.current = fileInfo;
      if (!silentReload && inFlightKeyRef.current === key) return;
      if (!silentReload && activeDocKeyRef.current === key && pdfDocRef.current) {
        cancelInFlightLoad();
        setViewMode('reader');
        return;
      }

      const seq = ++loadSeqRef.current;
      inFlightKeyRef.current = key;
      inFlightPathKeyRef.current = null;
      if (silentReload) {
        isReloadingRef.current = true;
        setIsReloading(true);
      }

      try {
        if (!silentReload) {
          setViewMode('loading');
          setErrorBanner(null);
          setLoadStatus({ label: `正在加载「${fileInfo.name}」...`, progress: 35 });
        }

        // Fetch instant (<5ms) saved view-state hint, annotations & cached page snapshot in parallel with host PDF bytes!
        const hintPromise = silentReload
          ? Promise.resolve({
              doc: null as PdfDocumentRecord | null,
              previewDataUrl: null as string | null,
              annotations: [] as PdfAnnotation[],
              qaSummaries: {} as Record<string, QaThreadSummary>,
            })
          : bridge.getDocHint(fileInfo.name).then((res) => {
              if (seq === loadSeqRef.current && res.previewDataUrl) {
                setCachedPreview({
                  dataUrl: res.previewDataUrl,
                  name: fileInfo.name,
                  page: res.doc?.lastPage ?? 1,
                  darkPaper: Boolean(res.doc?.darkPaper),
                });
              }
              return res;
            });

        const [bytes, hintRes] = await Promise.all([
          bridge.readHostFileResource(fileInfo.resourceUri),
          hintPromise,
        ]);
        if (seq !== loadSeqRef.current) return;

        const hint = hintRes.doc;
        const sizeMatchesHint = Boolean(hint && hint.size === bytes.byteLength);
        await mountPdfBytes(
          bytes,
          {
            name: fileInfo.name,
            path: hint?.path,
            size: bytes.byteLength,
            mtimeMs: hint?.mtimeMs,
            initialPage: hint?.lastPage,
            initialScrollRatio: hint?.lastScrollRatio,
            initialScale: hint?.lastScale,
            initialFitWidth: hint?.fitWidth,
            initialDarkPaper: hint?.darkPaper,
            optimisticAnnotations: sizeMatchesHint && hintRes.annotations.length > 0 ? hintRes.annotations : undefined,
            optimisticQaSummaries: sizeMatchesHint ? hintRes.qaSummaries : undefined,
            docKey: key,
            silentReload,
            optimisticDocId: sizeMatchesHint ? hint!.docId : undefined,
            hostFile: fileInfo,
          },
          seq,
        );
      } catch (err) {
        if (err instanceof AbortLoadError || seq !== loadSeqRef.current) {
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        void bridge.logDiagnostic('warn', 'open-host-file-fallback', `${fileInfo.name}: ${msg}`);

        // Seamless automatic fallback: locate the file on disk and stream via chunked MCP tool (no 10 MiB limit!)
        if (bridge.getCapabilities().canCallServerTools && fileInfo.name) {
          try {
            if (!silentReload) {
              setLoadStatus({ label: `文件较大或连接重置，正在本地定位「${fileInfo.name}」...`, progress: 20 });
            }
            const matches = await bridge.findPdfByName({ name: fileInfo.name });
            if (seq !== loadSeqRef.current) return;
            if (matches.length > 0) {
              await openLocalPath(matches[0].path, undefined, undefined, seq, silentReload);
              if (!silentReload && seq === loadSeqRef.current) {
                showToast(`已切换本地分块模式打开「${fileInfo.name}」`);
              }
              return;
            }
          } catch (fallbackErr) {
            if (seq !== loadSeqRef.current) return;
            void bridge.logDiagnostic(
              'error',
              'open-host-file-fallback-failed',
              fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr),
            );
          }
        }

        if (seq !== loadSeqRef.current) return;
        inFlightKeyRef.current = null;
        if (!silentReload) {
          setLoadStatus(null);
          setCachedPreview(null);
          setViewMode(pdfDocRef.current ? 'reader' : 'library');
          setErrorBanner(
            `读取「${fileInfo.name}」失败（Antigravity 文件视图上限 10 MiB，或重启后临时文件令牌失效）：${msg}。` +
              `可在下方输入本地路径或直接拖拽该 PDF 打开（本地分块模式无大小限制）。`,
          );
        }
      } finally {
        if (silentReload) {
          isReloadingRef.current = false;
          setIsReloading(false);
        }
      }
    },
    [bridge, cancelInFlightLoad, mountPdfBytes, openLocalPath, showToast],
  );

  // Open a recent document — works even when originally opened via opaque antigravity-file:// without a stored path
  const openRecentDoc = useCallback(
    async (doc: PdfDocumentRecord) => {
      if (doc.path) {
        await openPdfWithPref(doc.path, doc.lastPage);
        return;
      }
      if (bridge.getCapabilities().canCallServerTools) {
        const seq = ++loadSeqRef.current;
        inFlightKeyRef.current = `recent:${doc.docId}`;
        setViewMode('loading');
        setLoadStatus({ label: `正在本地查找「${doc.name}」...`, progress: 25 });
        try {
          const matches = await bridge.findPdfByName({ name: doc.name, size: doc.size, docId: doc.docId });
          if (seq !== loadSeqRef.current) return;
          if (matches.length > 0) {
            await openLocalPath(matches[0].path, doc.lastPage, undefined, seq);
            return;
          }
        } catch {
          if (seq !== loadSeqRef.current) return;
        }
        inFlightKeyRef.current = null;
        setLoadStatus(null);
        setViewMode('library');
      }
      showToast(`未自动找到「${doc.name}」路径，请在下方文件夹浏览、输入路径或直接拖拽打开`);
    },
    [bridge, openLocalPath, showToast],
  );

  // Open PDF chosen via <input type="file"> or drag-and-drop
  const openBrowserFile = useCallback(
    async (file: File) => {
      const seq = ++loadSeqRef.current;
      const uploadKey = `${file.name}:${file.size}:${file.lastModified}`;
      uploadedFilesRef.current.set(uploadKey, file);
      inFlightKeyRef.current = `upload:${uploadKey}`;
      inFlightPathKeyRef.current = null;
      try {
        setViewMode('loading');
        setCachedPreview(null);
        setErrorBanner(null);
        setLoadStatus({ label: `正在读取「${file.name}」...`, progress: 30 });
        const buf = await file.arrayBuffer();
        if (seq !== loadSeqRef.current) return;
        await mountPdfBytes(
          new Uint8Array(buf),
          {
            name: file.name,
            size: file.size,
            uploadKey,
          },
          seq,
        );
      } catch (err) {
        if (err instanceof AbortLoadError || seq !== loadSeqRef.current) return;
        inFlightKeyRef.current = null;
        setLoadStatus(null);
        setCachedPreview(null);
        setViewMode(pdfDocRef.current ? 'reader' : 'library');
        setErrorBanner(`无法解析 PDF：${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [mountPdfBytes],
  );

  const handleOpenMarkdownPathRef = useRef<((filePath: string, opts?: { preserveScroll?: boolean }) => Promise<void>) | null>(null);

  // Switch cleanly to any open document tab (supports both PDF and Markdown tabs seamlessly)
  const handleSelectTab = useCallback(
    async (tab: ViewerTab) => {
      const curTabId = activeTabIdRef.current;
      if (curTabId && pdfDocRef.current && viewMode === 'reader') {
        const synced = updateViewerTabMeta(openTabsRef.current, curTabId, {
          lastPage: currentPageRef.current,
          lastScrollRatio: scrollRatioRef.current,
          lastScale: scaleRef.current,
          fitWidth: fitWidthRef.current,
          darkPaper: darkPaperRef.current,
        });
        openTabsRef.current = synced;
        setOpenTabs(synced);
      }

      const isMdTab =
        tab.docKind === 'md' || Boolean(tab.path && /\.(?:md|markdown|txt)$/i.test(tab.path));
      if (isMdTab && tab.path) {
        if (
          tab.id === activeTabIdRef.current &&
          activeMarkdownRef.current &&
          normalizePathKey(activeMarkdownRef.current.path) === normalizePathKey(tab.path)
        ) {
          cancelInFlightLoad();
          setViewMode('markdown');
          if (capsRef.current.canCallServerTools && activeMarkdownRef.current.docId) {
            bridge.getAnnotations(activeMarkdownRef.current.docId).then(setAnnotations).catch(() => {});
          }
          return;
        }
        await handleOpenMarkdownPathRef.current?.(tab.path);
        return;
      }

      if (pdfDocRef.current && docMetaRef.current) {
        const samePath =
          Boolean(tab.path && docMetaRef.current.path && normalizePathKey(docMetaRef.current.path) === normalizePathKey(tab.path)) ||
          tab.id === activeTabIdRef.current;
        if (samePath) {
          cancelInFlightLoad();
          activeTabIdRef.current = tab.id;
          setActiveTabId(tab.id);
          setViewMode('reader');
          if (capsRef.current.canCallServerTools) {
            bridge.getAnnotations(docMetaRef.current.docId).then(setAnnotations).catch(() => {});
          }
          return;
        }
      }

      activeTabIdRef.current = tab.id;
      setActiveTabId(tab.id);
      scheduleSaveOpenTabs(openTabsRef.current, tab.id);

      if (tab.path) {
        await openLocalPath(tab.path, tab.lastPage);
        return;
      }
      if (tab.file) {
        await openHostFileResource(tab.file);
        return;
      }
      if (tab.uploadKey) {
        const f = uploadedFilesRef.current.get(tab.uploadKey);
        if (f) {
          await openBrowserFile(f);
          return;
        }
      }
      await openRecentDoc({
        docId: tab.docId || tab.id,
        name: tab.name,
        path: tab.path,
        size: 0,
        lastOpenedAt: new Date().toISOString(),
        lastPage: tab.lastPage ?? 1,
        annotationCount: 0,
      });
    },
    [cancelInFlightLoad, openBrowserFile, openHostFileResource, openLocalPath, openRecentDoc, scheduleSaveOpenTabs, viewMode],
  );

  const handleCloseTab = useCallback(
    (tabId: string) => {
      const closing = openTabsRef.current.find((t) => t.id === tabId);
      if (closing?.uploadKey) {
        uploadedFilesRef.current.delete(closing.uploadKey);
      }
      const res = closeViewerTab(openTabsRef.current, tabId, activeTabIdRef.current);
      openTabsRef.current = res.tabs;
      setOpenTabs(res.tabs);

      if (tabId !== activeTabIdRef.current) {
        scheduleSaveOpenTabs(res.tabs, activeTabIdRef.current);
        return;
      }

      if (res.nextActiveTab) {
        scheduleSaveOpenTabs(res.tabs, res.nextActiveTab.id);
        void handleSelectTab(res.nextActiveTab);
        return;
      }

      // Closed the last remaining tab: release GPU/decoded buffers and return to Library
      cancelInFlightLoad();
      rangeTransportRef.current?.abort();
      rangeTransportRef.current = null;
      const oldDoc = pdfDocRef.current;
      pdfDocRef.current = null;
      if (oldDoc) {
        try {
          void Promise.resolve(oldDoc.cleanup()).catch(() => {});
        } catch {}
        void oldDoc.destroy().catch(() => {});
      }
      activeDocKeyRef.current = null;
      activePathKeyRef.current = null;
      activeTabIdRef.current = null;
      setActiveTabId(null);
      setPdfDoc(null);
      setDocMeta(null);
      setPageDims([]);
      setAnnotations([]);
      setOutline([]);
      setShowToc(false);
      setShowAnnotations(false);
      setShowLitDrawer(false);
      setShowNativeTranslate(false);
      setCachedPreview(null);
      setActiveMarkdown(null);
      setViewMode('library');
      scheduleSaveOpenTabs([], null);
    },
    [cancelInFlightLoad, handleSelectTab, scheduleSaveOpenTabs],
  );

  // Open any local PDF path in a separate native Antigravity side-pane tab (`fileView`)
  const openPathInHostTab = useCallback(
    async (filePath: string) => {
      const ok = await bridge.openFileInHostEditor(filePath);
      if (!ok) {
        showToast('当前视图不支持拉起独立宿主标签，已改为在阅读器多标签栏打开');
        await openLocalPath(filePath);
      }
    },
    [bridge, openLocalPath, showToast],
  );

  const openPdfWithPref = useCallback(
    async (filePath: string, initialPage?: number) => {
      if (readerSettings.openPdfTarget === 'host-tab' && capsRef.current.connected) {
        const ok = await bridge.openFileInHostEditor(filePath);
        if (ok) return;
      }
      await openLocalPath(filePath, initialPage);
    },
    [bridge, openLocalPath, readerSettings.openPdfTarget],
  );

  // Handle incoming tool input/result from Antigravity host
  const handleToolPayload = useCallback(
    async (payload: OpenPdfToolResult, isErr?: boolean, errorText?: string) => {
      if (payload.conversationId) {
        activeConversationIdRef.current = payload.conversationId;
      }
      if (payload.readerSettings && !readerSettingsLoadedRef.current) {
        readerSettingsLoadedRef.current = true;
        setReaderSettings(payload.readerSettings);
        setPageLayout(payload.readerSettings.pageLayout);
        setFitMode(payload.readerSettings.fitMode);
        setFitWidth(payload.readerSettings.fitMode !== 'manual');
        setDarkPaper(payload.readerSettings.darkPaper);
        setAutoReload(payload.readerSettings.autoReload);
      }
      if (payload.recentDocs) setRecentDocs(payload.recentDocs);
      if (payload.workspacePdfs) {
        setWorkspacePdfs(payload.workspacePdfs);
        setWorkspaceScanned(true);
      }
      if (payload.workspaceRoot !== undefined) setWorkspaceRoot(payload.workspaceRoot);
      if (payload.availableWorkspaceRoots) setAvailableWorkspaceRoots(payload.availableWorkspaceRoots);
      if (isErr && errorText) {
        setErrorBanner(errorText);
      }

      if (payload.mode === 'file' && payload.file?.resourceUri) {
        markEntrySurface('file');
        await openHostFileResource(payload.file);
        return;
      }

      if (
        entrySurfaceRef.current === 'plugin' &&
        payload.openTabs &&
        payload.openTabs.length > 0 &&
        openTabsRef.current.length === 0
      ) {
        openTabsRef.current = payload.openTabs;
        setOpenTabs(payload.openTabs);
        if (payload.mode !== 'document' && payload.activeTabId) {
          activeTabIdRef.current = payload.activeTabId;
          setActiveTabId(payload.activeTabId);
        }
      }

      if (payload.mode === 'document' && payload.path) {
        const docKey = `doc:${payload.docId ?? payload.path}`;
        const pathKey = normalizePathKey(payload.path);

        // If already in-flight for the exact same document/path (e.g. started by ontoolinput fallback), do not duplicate!
        if (inFlightKeyRef.current === docKey || inFlightPathKeyRef.current === pathKey) {
          return;
        }

        // Same PDF with IDENTICAL content hash already mounted: cancel any OTHER in-flight load (B -> A -> B race),
        // refresh annotations & jump to requested page/search.
        // If same PATH has a NEW docId (recompiled on disk!), trigger zero-flicker silent hot reload!
        if (activeDocKeyRef.current === docKey && pdfDocRef.current) {
          cancelInFlightLoad();
          if (payload.annotations) {
            setAnnotations(payload.annotations);
          } else if (payload.docId && bridge.getCapabilities().canCallServerTools) {
            bridge
              .getAnnotations(payload.docId)
              .then(setAnnotations)
              .catch(() => {});
          }
          if (payload.initialPage) scrollToPage(payload.initialPage, 0, true, false);
          if (payload.initialQuery) {
            setShowSearch(true);
            setSearchQuery(payload.initialQuery);
          }
          setViewMode('reader');
          return;
        }

        const isSamePathUpdated = Boolean(
          activePathKeyRef.current === pathKey && pdfDocRef.current && payload.docId && activeDocKeyRef.current !== docKey,
        );
        await openLocalPath(payload.path, payload.initialPage, payload.initialQuery, undefined, isSamePathUpdated);
        if (isSamePathUpdated) {
          showToast(`PDF 已更新，已自动刷新（第 ${currentPageRef.current} 页）`);
        }
        return;
      }

      if (payload.mode === 'browser' && !pdfDocRef.current) {
        setViewMode('library');
      }
    },
    [bridge, cancelInFlightLoad, markEntrySurface, openHostFileResource, openLocalPath, scrollToPage],
  );

  // Keep latest handlers in refs so MCP handshake runs strictly ONCE on mount
  const didInitRef = useRef(false);
  const handleToolPayloadRef = useRef(handleToolPayload);
  handleToolPayloadRef.current = handleToolPayload;
  const openHostFileResourceRef = useRef(openHostFileResource);
  openHostFileResourceRef.current = openHostFileResource;
  const openLocalPathRef = useRef(openLocalPath);
  openLocalPathRef.current = openLocalPath;
  const scrollToPageRef = useRef(scrollToPage);
  scrollToPageRef.current = scrollToPage;
  const cancelInFlightLoadRef = useRef(cancelInFlightLoad);
  cancelInFlightLoadRef.current = cancelInFlightLoad;
  const pendingInputPathTimerRef = useRef<number | null>(null);

  // Initialize MCP App host handshake once on mount
  useEffect(() => {
    if (didInitRef.current) return;
    didInitRef.current = true;
    const inIframe = typeof window !== 'undefined' && window.self !== window.top;
    let fallbackLibraryTimer: number | null = inIframe
      ? window.setTimeout(() => {
          if (loadSeqRef.current === 0 && !pdfDocRef.current && !inFlightKeyRef.current) {
            setViewMode((v) => (v === 'loading' ? 'library' : v));
          }
        }, 220)
      : null;

    const prewarmTimer = window.setTimeout(() => prewarmPdfjsWorker(), 0);

    bridge.init({
      onCapabilitiesChange: (nextCaps) => {
        setCaps(nextCaps);
        if (bridge.getHostContextSummary().toolName === 'view_pdf_file') {
          markEntrySurface('file');
        }
        if (nextCaps.connected && nextCaps.canCallServerTools) {
          window.setTimeout(() => {
            void bridge.getQaSettings().then(setQaSettings).catch(() => {});
          }, 1200);
        }
      },
      onToolInput: (args) => {
        const inputSeq = ++toolInputSeqRef.current;
        if (fallbackLibraryTimer !== null) {
          window.clearTimeout(fallbackLibraryTimer);
          fallbackLibraryTimer = null;
        }
        const maybeFile = args.file as { name?: string; resourceUri?: string } | undefined;
        if (maybeFile?.resourceUri && maybeFile?.name) {
          markEntrySurface('file');
          void openHostFileResourceRef.current({ name: maybeFile.name, resourceUri: maybeFile.resourceUri });
          return;
        }
        // Fallback if CallToolResult > 1 MiB was omitted by host and only tool-input arrived
        const maybePath = typeof args.path === 'string' ? args.path.trim() : '';
        if (maybePath) {
          if (pendingInputPathTimerRef.current) window.clearTimeout(pendingInputPathTimerRef.current);
          if (/\.(md|markdown|txt)$/i.test(maybePath)) {
            void handleOpenMarkdownPathRef.current?.(maybePath);
            return;
          }
          const page = typeof args.page === 'number' ? args.page : undefined;
          const search = typeof args.search === 'string' ? args.search : undefined;
          const expectedPathKey = normalizePathKey(maybePath);

          pendingInputPathTimerRef.current = window.setTimeout(() => {
            pendingInputPathTimerRef.current = null;
            if (toolInputSeqRef.current !== inputSeq) return;
            // Already loading this exact path
            if (inFlightPathKeyRef.current === expectedPathKey) return;
            // Already mounted this exact path: cancel any OTHER in-flight load & honor page/search update
            if (activePathKeyRef.current === expectedPathKey && pdfDocRef.current) {
              cancelInFlightLoadRef.current();
              if (page) scrollToPageRef.current(page, 0, true, false);
              if (search) {
                setShowSearch(true);
                setSearchQuery(search);
              }
              setViewMode('reader');
              return;
            }
            void openLocalPathRef.current(maybePath, page, search);
          }, 120);
        }
      },
      onToolResult: (sc, isErr, errorText) => {
        if (fallbackLibraryTimer !== null) {
          window.clearTimeout(fallbackLibraryTimer);
          fallbackLibraryTimer = null;
        }
        if (pendingInputPathTimerRef.current) {
          window.clearTimeout(pendingInputPathTimerRef.current);
          pendingInputPathTimerRef.current = null;
        }
        if ((sc && sc.mode) || (isErr && errorText)) {
          void handleToolPayloadRef.current(sc ?? ({ mode: 'browser' } as OpenPdfToolResult), isErr, errorText);
        }
      },
    });
    return () => {
      window.clearTimeout(prewarmTimer);
      if (fallbackLibraryTimer !== null) window.clearTimeout(fallbackLibraryTimer);
      rangeTransportRef.current?.abort();
      rangeTransportRef.current = null;
      if (pdfDocRef.current) {
        void pdfDocRef.current.destroy().catch(() => {});
        pdfDocRef.current = null;
      }
    };
  }, [bridge]);

  // Snapshot the exact visible page + reading line BEFORE any scale/drawer/fullscreen resize
  const snapshotScrollAnchor = useCallback((forceRefresh = false) => {
    if (restoringScrollRef.current) return;
    if (!forceRefresh && scaleAnchorRef.current) return;
    const vp = viewportRef.current;
    if (!vp || pageElementsRef.current.size === 0) return;
    const metrics: PageBoxMetric[] = [];
    pageElementsRef.current.forEach((el, page) => {
      metrics.push({ page, offsetTop: getPageOffsetTop(vp, el), height: el.clientHeight });
    });
    const anchor = captureAnchorFromMetrics(vp.scrollTop, vp.clientHeight, metrics);
    if (anchor) {
      scaleAnchorRef.current = anchor;
    }
  }, []);

  const firstPageWidth = pageDims[0]?.width || 612;
  const firstPageHeight = pageDims[0]?.height || 792;

  // Keep fit-width/page synced & track containerReady when side pane is revealed, drawer toggled, layout/rotation changes, or maximized full screen.
  useEffect(() => {
    const vp = viewportEl;
    if (!vp) return;
    let timer = 0;

    const syncMetrics = (immediate: boolean) => {
      const w = vp.clientWidth;
      const h = vp.clientHeight;
      const ready = w >= 100 && h >= 50;
      setViewportReady(ready);
      if (!ready || !fitWidth || !pdfDoc || pageDims.length === 0) return;

      const prevW = lastViewportWidthRef.current;
      const deltaW = Math.abs(w - prevW);
      lastViewportWidthRef.current = w;

      const applyScale = () => {
        const nextScale = computeSpreadFitScale(
          vp.clientWidth,
          vp.clientHeight,
          firstPageWidth,
          firstPageHeight,
          pageLayout,
          fitMode,
          extraRotation,
        );
        setScale((prev) => {
          if (Math.abs(prev - nextScale) > 0.02) {
            snapshotScrollAnchor(false);
            return nextScale;
          }
          return prev;
        });
      };

      if (deltaW > 4) {
        snapshotScrollAnchor(false);
      }

      window.clearTimeout(timer);
      if (immediate || (prevW > 0 && deltaW >= 60)) {
        applyScale();
      } else {
        timer = window.setTimeout(applyScale, 60);
      }
    };

    syncMetrics(true);
    const ro = new ResizeObserver(() => syncMetrics(false));
    ro.observe(vp);
    return () => {
      ro.disconnect();
      window.clearTimeout(timer);
    };
  }, [viewportEl, fitWidth, fitMode, pageLayout, extraRotation, pdfDoc, pageDims.length, firstPageWidth, firstPageHeight, snapshotScrollAnchor]);

  // Synchronously restore the exact anchored reading line right after `scale` updates DOM page heights
  useLayoutEffect(() => {
    if (viewMode !== 'reader' || !viewportEl || !pdfDoc || restoringScrollRef.current) return;
    const anchor = scaleAnchorRef.current;
    if (!anchor) return;
    const pageEl = pageElementsRef.current.get(anchor.page);
    if (!pageEl) return;

    const maxScroll = Math.max(0, viewportEl.scrollHeight - viewportEl.clientHeight);
    const targetTop = computeRestoredScrollTop(
      anchor,
      { offsetTop: getPageOffsetTop(viewportEl, pageEl), height: pageEl.clientHeight },
      maxScroll,
    );

    scaleLockingRef.current = true;
    viewportEl.scrollTop = targetTop;
    setCurrentPage(anchor.page);
    scrollRatioRef.current = clamp(anchor.fraction, 0, 0.98);

    if (scaleAnchorClearTimerRef.current) window.clearTimeout(scaleAnchorClearTimerRef.current);
    scaleAnchorClearTimerRef.current = window.setTimeout(() => {
      scaleAnchorClearTimerRef.current = null;
      scaleAnchorRef.current = null;
      scaleLockingRef.current = false;
    }, 180);
  }, [scale, viewMode, viewportEl, pdfDoc]);

  // Capture a tiny (~35KB JPEG) preview of the currently rendered page for instant zero-spinner restore on session switch.
  // Strictly requires data-rendered="1" so we never capture an unrendered default 300x150 blank canvas!
  const captureCurrentPagePreview = useCallback((docId: string, pageNum: number): string | undefined => {
    const key = `${docId}_${pageNum}`;
    if (lastCapturedPreviewKeyRef.current === key) return undefined;
    const pageEl = pageElementsRef.current.get(pageNum);
    const canvas = pageEl?.querySelector('canvas');
    if (!canvas || canvas.dataset.rendered !== '1' || canvas.width < 60 || canvas.height < 60) return undefined;
    const out = document.createElement('canvas');
    try {
      const maxW = 560;
      const ratio = Math.min(1, maxW / canvas.width);
      out.width = Math.max(1, Math.round(canvas.width * ratio));
      out.height = Math.max(1, Math.round(canvas.height * ratio));
      const ctx = out.getContext('2d');
      if (!ctx) return undefined;
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, out.width, out.height);
      ctx.drawImage(canvas, 0, 0, out.width, out.height);
      let dataUrl = out.toDataURL('image/jpeg', 0.62);
      if (dataUrl.length >= 120_000) {
        dataUrl = out.toDataURL('image/jpeg', 0.48);
      }
      if (dataUrl.length < 120_000) {
        lastCapturedPreviewKeyRef.current = key;
        return dataUrl;
      }
    } catch {
      // Ignore canvas export error
    } finally {
      out.width = 0;
      out.height = 0;
    }
    return undefined;
  }, []);

  // Track current visible page & fractional offset within page during scrolling
  const viewStateSaveTimerRef = useRef<number | null>(null);
  const persistViewStateNow = useCallback(() => {
    if (activeTargetDocRef.current?.kind === 'md' || restoringScrollRef.current || !firstPagePaintedRef.current) return;
    const meta = docMetaRef.current;
    if (!pdfDocRef.current || !meta?.docId || currentPageRef.current < 1) return;
    const curTabId = activeTabIdRef.current;
    if (curTabId) {
      const prevTab = openTabsRef.current.find((t) => t.id === curTabId);
      const updated = updateViewerTabMeta(openTabsRef.current, curTabId, {
        lastPage: currentPageRef.current,
        lastScrollRatio: scrollRatioRef.current,
        lastScale: scaleRef.current,
        fitWidth: fitWidthRef.current,
        darkPaper: darkPaperRef.current,
      });
      openTabsRef.current = updated;
      if (prevTab && prevTab.lastPage !== currentPageRef.current) {
        setOpenTabs(updated);
      }
      scheduleSaveOpenTabs(updated, curTabId);
    }
    const previewDataUrl = captureCurrentPagePreview(meta.docId, currentPageRef.current);
    void bridge.updateViewState(meta.docId, {
      page: currentPageRef.current,
      scrollRatio: scrollRatioRef.current,
      scale: scaleRef.current,
      fitWidth: fitWidthRef.current,
      darkPaper: darkPaperRef.current,
      ...(previewDataUrl ? { previewDataUrl } : {}),
    });
  }, [bridge, captureCurrentPagePreview, scheduleSaveOpenTabs]);

  const scheduleViewStateSave = useCallback(() => {
    if (restoringScrollRef.current || !firstPagePaintedRef.current) return;
    if (viewStateSaveTimerRef.current) window.clearTimeout(viewStateSaveTimerRef.current);
    viewStateSaveTimerRef.current = window.setTimeout(() => {
      viewStateSaveTimerRef.current = null;
      persistViewStateNow();
    }, 250);
  }, [persistViewStateNow]);

  // Deterministic scroll restoration once reader viewport & all page wrappers are actually mounted in DOM
  useEffect(() => {
    if (viewMode !== 'reader' || !viewportEl || !pdfDoc || !pendingRestoreRef.current) return;
    const target = pendingRestoreRef.current;
    pendingRestoreRef.current = null;

    const applyTarget = () => {
      if (target.page <= 1 && target.scrollRatio <= 0.01) {
        viewportEl.scrollTop = 0;
      } else {
        scrollToPage(target.page, target.scrollRatio, false, false, true);
      }
    };

    applyTarget();
    const rafId = window.requestAnimationFrame(applyTarget);
    if (restoreTimerRef.current) window.clearTimeout(restoreTimerRef.current);
    restoreTimerRef.current = window.setTimeout(() => {
      restoreTimerRef.current = null;
      if (restoringScrollRef.current) {
        applyTarget();
        restoringScrollRef.current = false;
      }
    }, 180);

    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, [viewMode, viewportEl, pdfDoc, scrollToPage]);

  const handlePageRendered = useCallback(
    (pageNumber: number) => {
      if (pageNumber === initialTargetPageRef.current || pageNumber === currentPageRef.current) {
        if (firstPageFallbackTimerRef.current) {
          window.clearTimeout(firstPageFallbackTimerRef.current);
          firstPageFallbackTimerRef.current = null;
        }
        setFirstPagePainted(true);
      }
      if (pageNumber === currentPageRef.current) {
        if (previewFallbackTimerRef.current) {
          window.clearTimeout(previewFallbackTimerRef.current);
          previewFallbackTimerRef.current = null;
        }
        setCachedPreview((prev) => (prev && prev.page === pageNumber ? null : prev));
        // Defer preview JPEG capture briefly so neighbor pages & TextLayer finish smoothly first
        window.setTimeout(() => {
          if (!restoringScrollRef.current) {
            persistViewStateNow();
          }
        }, 350);
      }
    },
    [persistViewStateNow],
  );

  useEffect(() => {
    const vp = viewportEl;
    if (!vp || !pdfDoc) return;
    let rafId = 0;

    const endRestoreGuard = () => {
      setFirstPagePainted(true);
      if (restoringScrollRef.current) {
        restoringScrollRef.current = false;
        if (restoreTimerRef.current) {
          window.clearTimeout(restoreTimerRef.current);
          restoreTimerRef.current = null;
        }
      }
      if (scaleLockingRef.current || scaleAnchorRef.current) {
        scaleLockingRef.current = false;
        scaleAnchorRef.current = null;
        if (scaleAnchorClearTimerRef.current) {
          window.clearTimeout(scaleAnchorClearTimerRef.current);
          scaleAnchorClearTimerRef.current = null;
        }
      }
    };

    const onScroll = () => {
      if (restoringScrollRef.current || scaleLockingRef.current) return;
      if (rafId) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        if (restoringScrollRef.current || scaleLockingRef.current) return;
        const vpCenter = vp.scrollTop + vp.clientHeight * 0.35;
        let bestPage = currentPageRef.current;
        let bestDist = Infinity;
        let bestEl: HTMLDivElement | null = null;
        pageElementsRef.current.forEach((el, pNum) => {
          const elTop = getPageOffsetTop(vp, el);
          const mid = elTop + el.clientHeight / 2;
          const dist = Math.abs(mid - vpCenter);
          if (dist < bestDist) {
            bestDist = dist;
            bestPage = pNum;
            bestEl = el;
          }
        });
        if (bestEl) {
          const pageEl = bestEl as HTMLDivElement;
          const relOffset = vp.scrollTop - getPageOffsetTop(vp, pageEl);
          scrollRatioRef.current =
            pageEl.clientHeight > 0 ? clamp(relOffset / pageEl.clientHeight, 0, 0.98) : 0;
        }
        if (bestPage !== currentPageRef.current) {
          setCurrentPage(bestPage);
        }
        scheduleViewStateSave();
      });
    };

    vp.addEventListener('scroll', onScroll, { passive: true });
    vp.addEventListener('wheel', endRestoreGuard, { passive: true });
    vp.addEventListener('pointerdown', endRestoreGuard, { passive: true });
    vp.addEventListener('touchstart', endRestoreGuard, { passive: true });
    return () => {
      vp.removeEventListener('scroll', onScroll);
      vp.removeEventListener('wheel', endRestoreGuard);
      vp.removeEventListener('pointerdown', endRestoreGuard);
      vp.removeEventListener('touchstart', endRestoreGuard);
      window.cancelAnimationFrame(rafId);
    };
  }, [viewportEl, pdfDoc, scheduleViewStateSave]);

  // Link active PDF document to literature library item + TeX original/translated versions
  const refreshActiveLitItem = useCallback(
    async (docId: string) => {
      if (!caps.canCallServerTools) {
        setActiveLitItem(null);
        setTexLinks(null);
        return;
      }
      const [item, links] = await Promise.all([
        bridge.litGetByDocId(docId),
        bridge.getTexLinks(docId),
      ]);
      setActiveLitItem(item);
      setTexLinks(links);
    },
    [bridge, caps.canCallServerTools],
  );

  const handleAttachPdfToChat = useCallback(
    async (file: { path?: string; name: string; docId?: string; numPages?: number; currentPage?: number }) => {
      let resolvedId = file.docId;
      if ((!resolvedId || resolvedId.startsWith('pending_')) && file.path && caps.canCallServerTools) {
        try {
          const res = await bridge.openLocalPath(file.path, false);
          resolvedId = res.doc.docId;
        } catch {
          // fallback to filename
        }
      }
      const item = createPdfDocumentChatItem({
        docId: resolvedId || 'local',
        docName: file.name,
        docPath: file.path,
        numPages: file.numPages,
        currentPage: file.currentPage,
      });
      await addStagedItem(item);
    },
    [addStagedItem, bridge, caps.canCallServerTools],
  );

  useEffect(() => {
    if (!firstPagePainted || viewMode !== 'reader' || !docMeta?.docId || !caps.canCallServerTools) {
      if (!docMeta?.docId || !caps.canCallServerTools) {
        setActiveLitItem(null);
        setShowLitDrawer(false);
      }
      return;
    }
    const targetDocId = docMeta.docId;
    if (targetDocId.startsWith('pending_')) return;
    const timer = window.setTimeout(() => {
      void refreshActiveLitItem(targetDocId);
    }, 400);
    return () => window.clearTimeout(timer);
  }, [firstPagePainted, viewMode, docMeta?.docId, caps.canCallServerTools, refreshActiveLitItem]);

  useEffect(() => {
    if (
      !firstPagePainted ||
      !pdfDoc ||
      !activeLitItem ||
      activeLitItem.hasFulltext ||
      !caps.canCallServerTools ||
      fulltextIndexedDocRef.current.has(activeLitItem.id)
    ) {
      return;
    }
    fulltextIndexedDocRef.current.add(activeLitItem.id);
    const targetItemId = activeLitItem.id;
    const doc = pdfDoc;
    const expectedSeq = loadSeqRef.current;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const maxPages = Math.min(doc.numPages, 60);
          const chunks: string[] = [];
          for (let p = 1; p <= maxPages; p++) {
            if (cancelled || expectedSeq !== loadSeqRef.current) return;
            const page = await doc.getPage(p);
            const tc = await page.getTextContent();
            chunks.push(
              tc.items
                .map((it) => ('str' in it ? it.str : ''))
                .join(' ')
                .replace(/\s+/g, ' ')
                .trim(),
            );
            try {
              if (!activePagesRef.current.has(p)) page.cleanup();
            } catch {
              // Ignore cleanup failure
            }
            await new Promise<void>((r) => window.setTimeout(r, 12));
          }
          if (cancelled || expectedSeq !== loadSeqRef.current) return;
          const fullText = chunks.filter(Boolean).join('\n');
          if (fullText.trim()) {
            await bridge.litSetFulltext(targetItemId, fullText);
          }
          try {
            doc.cleanup();
          } catch {
            // Ignore cleanup failure
          }
        } catch {
          // Best-effort background indexing
        }
      })();
    }, 3000);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [firstPagePainted, pdfDoc, activeLitItem, caps.canCallServerTools, bridge]);

  // Deferred non-blocking Outline / TOC extraction ONLY after first page has painted
  useEffect(() => {
    if (!firstPagePainted || viewMode !== 'reader' || !pdfDoc) return;
    if (loadedOutlineDocRef.current === pdfDoc) return;
    loadedOutlineDocRef.current = pdfDoc;
    const doc = pdfDoc;
    const seq = loadSeqRef.current;
    const timer = window.setTimeout(() => {
      if (seq !== loadSeqRef.current) return;
      void doc
        .getOutline()
        .then((rawOutline) => {
          if (seq !== loadSeqRef.current) return;
          if (rawOutline && rawOutline.length > 0) {
            const mapItems = (items: unknown[]): OutlineNode[] =>
              items.map((it) => {
                const obj = it as {
                  title?: string;
                  dest?: string | unknown[] | null;
                  url?: string | null;
                  items?: unknown[];
                };
                return {
                  title: obj.title ?? '',
                  dest: obj.dest ?? null,
                  url: obj.url ?? null,
                  items: Array.isArray(obj.items) ? mapItems(obj.items) : [],
                };
              });
            const mapped = mapItems(rawOutline);
            setOutline(mapped);

            const flat: Array<{ title: string; dest: string | unknown[] | null }> = [];
            const walk = (nodes: OutlineNode[]) => {
              for (const n of nodes) {
                if (flat.length >= 120) return;
                if (n.title.trim() && n.dest) {
                  flat.push({ title: n.title.trim(), dest: n.dest });
                }
                if (n.items.length > 0) walk(n.items);
              }
            };
            walk(mapped);
            void (async () => {
              const resolved: Array<{ page: number; title: string }> = [];
              for (let i = 0; i < flat.length; i++) {
                if (seq !== loadSeqRef.current) return;
                const item = flat[i];
                try {
                  const pageNumber = await resolveOutlinePageNumberFast(doc, item.dest);
                  if (pageNumber) {
                    resolved.push({ page: pageNumber, title: item.title });
                  }
                } catch {
                  // Skip unresolved outline entry
                }
              }
              if (seq === loadSeqRef.current) {
                resolved.sort((a, b) => a.page - b.page);
                outlinePagesRef.current = resolved;
              }
            })();
          } else {
            setOutline([]);
            outlinePagesRef.current = [];
          }
        })
        .catch(() => {
          // Non-fatal: PDF has no outline
        });
    }, 60);
    return () => window.clearTimeout(timer);
  }, [firstPagePainted, viewMode, pdfDoc]);

  // Periodically flush off-screen PDF.js decoded image/font caches after scrolling >= 3 pages
  useEffect(() => {
    if (!pdfDoc || viewMode !== 'reader') return;
    if (Math.abs(currentPage - lastCleanupPageRef.current) < 3) return;
    const timer = window.setTimeout(() => {
      lastCleanupPageRef.current = currentPage;
      try {
        pdfDoc.cleanup();
      } catch {
        // Ignore cleanup error
      }
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [pdfDoc, viewMode, currentPage]);

  // Persist page / zoom / darkPaper changes rapidly & flush immediately when tab hides (conversation switch!)
  useEffect(() => {
    if (!pdfDoc || !docMeta?.docId || currentPage < 1) return;
    scheduleViewStateSave();
    return () => {
      if (viewStateSaveTimerRef.current) {
        window.clearTimeout(viewStateSaveTimerRef.current);
        viewStateSaveTimerRef.current = null;
      }
    };
  }, [pdfDoc, docMeta?.docId, currentPage, scale, fitWidth, darkPaper, scheduleViewStateSave]);

  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        persistViewStateNow();
      }
    };
    const onPageHide = () => persistViewStateNow();
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', onPageHide);
    };
  }, [persistViewStateNow]);

  // Live Disk Change Auto-Reload Watcher (detects XeLaTeX/Word/Typst PDF rebuilds & agent annotations automatically!)
  const checkForUpdates = useCallback(
    async (manual = false) => {
      if (viewMode === 'markdown' && activeMarkdownRef.current) {
        const md = activeMarkdownRef.current;
        const mdDocId = md.docId || `md_${normalizePathKey(md.path)}`;
        if (!bridge.getCapabilities().canCallServerTools || isReloadingRef.current) return;
        try {
          const status = await bridge.checkFileStatus({
            docId: mdDocId,
            path: md.path,
            name: md.name,
            size: md.size,
            lastMtimeMs: md.mtimeMs,
          });
          if (status.exists && status.path && status.changed && status.ready) {
            await handleOpenMarkdownPathRef.current?.(status.path, { preserveScroll: true });
            showToast('Markdown 已更新，已自动刷新');
            return;
          }
          if (manual && status.exists && status.path) {
            await handleOpenMarkdownPathRef.current?.(status.path, { preserveScroll: true });
            showToast('已刷新 Markdown 与最新批注');
            return;
          }
          const revChanged = Boolean(
            status.annotationsRevision &&
              lastAnnotationsRevisionRef.current &&
              status.annotationsRevision !== lastAnnotationsRevisionRef.current,
          );
          if (status.annotationsRevision) lastAnnotationsRevisionRef.current = status.annotationsRevision;
          if (manual || revChanged || status.annotationCount !== annotationsRef.current.length) {
            const fresh = await bridge.getAnnotations(mdDocId);
            setAnnotations(fresh);
            if (manual) showToast(`已同步最新批注（共 ${fresh.length} 条）`);
          }
        } catch (err) {
          if (manual) showToast(`刷新失败：${err instanceof Error ? err.message : String(err)}`);
        }
        return;
      }

      const meta = docMetaRef.current;
      if (!meta || !pdfDocRef.current || !bridge.getCapabilities().canCallServerTools) return;
      if (isReloadingRef.current || inFlightKeyRef.current) return;

      try {
        const status = await bridge.checkFileStatus({
          docId: meta.docId,
          path: meta.path,
          name: meta.name,
          size: meta.size,
          lastMtimeMs: meta.mtimeMs,
        });

        // Pick up background-resolved local path & initial mtimeMs once available
        if (status.exists && status.path && (!meta.path || !meta.mtimeMs)) {
          activePathKeyRef.current = normalizePathKey(status.path);
          setDocMeta((prev) =>
            prev && prev.docId === meta.docId
              ? { ...prev, path: status.path, mtimeMs: status.mtimeMs ?? prev.mtimeMs }
              : prev,
          );
        }

        // File changed on disk & finished writing (%%EOF verified) -> seamless zero-flicker hot reload!
        if (status.exists && status.path && status.changed && status.ready) {
          await openLocalPath(status.path, undefined, undefined, undefined, true);
          showToast(`PDF 已更新，已自动刷新（第 ${currentPageRef.current} 页）`);
          return;
        }

        if (manual) {
          if (status.exists && status.path && status.changed && !status.ready) {
            showToast('检测到 PDF 正在写入，稍后将自动刷新...');
            return;
          }
          if (status.exists && status.path) {
            await openLocalPath(status.path, undefined, undefined, undefined, true);
            showToast(`已重新加载 PDF 与最新批注（第 ${currentPageRef.current} 页）`);
            return;
          }
          if (lastHostFileRef.current) {
            await openHostFileResource(lastHostFileRef.current, true);
            showToast(`已重新加载 PDF 与最新批注（第 ${currentPageRef.current} 页）`);
            return;
          }
        }

        // Lightweight annotation sync when agent adds, replies to, or resolves notes from chat
        const revChanged = Boolean(
          status.annotationsRevision &&
            lastAnnotationsRevisionRef.current &&
            status.annotationsRevision !== lastAnnotationsRevisionRef.current,
        );
        if (status.annotationsRevision) {
          lastAnnotationsRevisionRef.current = status.annotationsRevision;
        }
        if (manual || revChanged || status.annotationCount !== annotationsRef.current.length) {
          const fresh = await bridge.getAnnotations(meta.docId);
          setAnnotations(fresh);
          if (manual) {
            showToast(`已同步最新批注（共 ${fresh.length} 条）`);
          }
        }

        // Lightweight Q&A sync when AGY chat replies via `reply_pdf_qa`
        const qaRevChanged = Boolean(
          status.qaRevision &&
            lastQaRevisionRef.current &&
            status.qaRevision !== lastQaRevisionRef.current,
        );
        if (status.qaRevision) {
          lastQaRevisionRef.current = status.qaRevision;
        }
        if (manual || qaRevChanged) {
          const openFloat = openQaFloatRef.current;
          const qaRes = await bridge.getQaThreads({
            docId: meta.docId,
            annotationId: openFloat?.annotationId,
          });
          setQaSummaries((prev) => ({ ...prev, ...qaRes.summaries }));
          if (openFloat) {
            const matched = qaRes.threads.find((t) => t.annotationId === openFloat.annotationId) ?? null;
            setActiveQaThread(matched);
          }
        }
      } catch (err) {
        if (manual) {
          showToast(`刷新失败：${err instanceof Error ? err.message : String(err)}`);
        }
      }
    },
    [bridge, openLocalPath, openHostFileResource, showToast, viewMode],
  );

  useEffect(() => {
    if (!autoReload || !caps.canCallServerTools) return;
    const watchingPdf = viewMode === 'reader' && Boolean(pdfDoc && docMeta?.docId);
    const watchingMd = viewMode === 'markdown' && Boolean(activeMarkdown?.path);
    if (!watchingPdf && !watchingMd) return;

    const tick = () => {
      if (document.visibilityState === 'visible') {
        void checkForUpdates(false);
      }
    };

    const intervalId = window.setInterval(tick, 1500);
    const onFocus = () => tick();
    const onVisChange = () => {
      if (document.visibilityState === 'visible') tick();
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisChange);
    return () => {
      window.clearInterval(intervalId);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisChange);
    };
  }, [autoReload, viewMode, pdfDoc, docMeta?.docId, activeMarkdown?.path, caps.canCallServerTools, checkForUpdates]);

  // Cross-span & CJK-aware full-text search across all pages
  useEffect(() => {
    if (viewMode !== 'reader' || !pdfDoc || !showSearch) {
      setSearchMatches([]);
      setSearching(false);
      return;
    }
    const q = searchQuery.trim();
    if (!q) {
      setSearchMatches([]);
      setActiveMatchIdx(0);
      setSearching(false);
      return;
    }

    const runId = ++searchRunIdRef.current;
    const timer = window.setTimeout(async () => {
      setSearching(true);
      const found: SearchMatch[] = [];
      try {
        for (let p = 1; p <= pdfDoc.numPages; p++) {
          if (runId !== searchRunIdRef.current) return;
          const page = await pdfDoc.getPage(p);
          if (runId !== searchRunIdRef.current) return;
          const vp = page.getViewport({ scale: 1 });
          const tc = await page.getTextContent();
          if (runId !== searchRunIdRef.current) return;
          const items = tc.items as PdfTextItemLike[];
          const pageRects = searchPageTextItems(vp, items, q);
          for (const rect of pageRects) {
            found.push({ pageNumber: p, rect });
          }
          if (!activePagesRef.current.has(p)) {
            try {
              page.cleanup();
            } catch {
              // Ignore cleanup error
            }
          }
        }
        try {
          pdfDoc.cleanup();
        } catch {
          // Ignore cleanup error
        }
      } catch {
        // Ignore cancelled search errors
      }
      if (runId !== searchRunIdRef.current) return;
      setSearchMatches(found);
      setActiveMatchIdx(0);
      setSearching(false);
      if (found.length > 0) {
        scrollToPage(found[0].pageNumber, found[0].rect.y, false, false);
      }
    }, 220);

    return () => {
      window.clearTimeout(timer);
      searchRunIdRef.current++;
    };
  }, [viewMode, pdfDoc, showSearch, searchQuery, scrollToPage]);

  const jumpSearchMatch = useCallback(
    (delta: number) => {
      if (viewMode === 'markdown') {
        if (mdSearchMatches.length === 0) return;
        const next = (activeMatchIdx + delta + mdSearchMatches.length) % mdSearchMatches.length;
        setActiveMatchIdx(next);
        return;
      }
      if (searchMatches.length === 0) return;
      const next = (activeMatchIdx + delta + searchMatches.length) % searchMatches.length;
      setActiveMatchIdx(next);
      const hit = searchMatches[next];
      scrollToPage(hit.pageNumber, hit.rect.y, false, false);
    },
    [viewMode, mdSearchMatches.length, searchMatches, activeMatchIdx, scrollToPage],
  );

  // Navigation history Back & Forward (shared by PDF and Markdown)
  const handleGoBack = useCallback(() => {
    if (viewMode === 'markdown') {
      const container = mdScrollRef.current;
      if (mdBackStack.length === 0 || !container) return;
      const prevTop = mdBackStack[mdBackStack.length - 1];
      setMdBackStack((s) => s.slice(0, -1));
      setMdForwardStack((s) => [...s, container.scrollTop]);
      container.scrollTo({ top: prevTop, behavior: 'smooth' });
      return;
    }
    const vp = viewportRef.current;
    if (backStack.length === 0 || !vp) return;
    const prev = backStack[backStack.length - 1];
    setBackStack((s) => s.slice(0, -1));
    setForwardStack((s) => [...s, { page: currentPageRef.current, scrollTop: vp.scrollTop }]);
    setCurrentPage(prev.page);
    vp.scrollTo({ top: prev.scrollTop, behavior: 'smooth' });
  }, [viewMode, mdBackStack, backStack]);

  const handleGoForward = useCallback(() => {
    if (viewMode === 'markdown') {
      const container = mdScrollRef.current;
      if (mdForwardStack.length === 0 || !container) return;
      const nextTop = mdForwardStack[mdForwardStack.length - 1];
      setMdForwardStack((s) => s.slice(0, -1));
      setMdBackStack((s) => [...s, container.scrollTop]);
      container.scrollTo({ top: nextTop, behavior: 'smooth' });
      return;
    }
    const vp = viewportRef.current;
    if (forwardStack.length === 0 || !vp) return;
    const next = forwardStack[forwardStack.length - 1];
    setForwardStack((s) => s.slice(0, -1));
    setBackStack((s) => [...s, { page: currentPageRef.current, scrollTop: vp.scrollTop }]);
    setCurrentPage(next.page);
    vp.scrollTo({ top: next.scrollTop, behavior: 'smooth' });
  }, [viewMode, mdForwardStack, forwardStack]);

  const openSearchByUser = useCallback(() => {
    if (activeTargetDocRef.current?.kind === 'md') setMdShowRaw(false);
    setShowSearch(true);
    window.requestAnimationFrame(() => {
      try {
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      } catch {
        // Ignore permissions policy focus restrictions
      }
    });
  }, []);

  // Global keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const inInput =
        target?.tagName === 'INPUT' ||
        target?.tagName === 'TEXTAREA' ||
        target?.tagName === 'SELECT' ||
        target?.isContentEditable;

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
        if ((viewMode === 'reader' && pdfDoc) || (viewMode === 'markdown' && activeMarkdown)) {
          e.preventDefault();
          openSearchByUser();
        }
      } else if ((e.ctrlKey || e.metaKey) && (e.key === '=' || e.key === '+')) {
        if (pdfDoc && viewMode === 'reader') {
          e.preventDefault();
          snapshotScrollAnchor(true);
          setFitWidth(false);
          setFitMode('manual');
          setScale((s) => clamp(Number((s + 0.15).toFixed(2)), 0.45, 3.0));
        } else if (activeMarkdown && viewMode === 'markdown') {
          e.preventDefault();
          setMdScale((s) => clamp(Number((s + 0.1).toFixed(2)), 0.7, 1.8));
        }
      } else if ((e.ctrlKey || e.metaKey) && e.key === '-') {
        if (pdfDoc && viewMode === 'reader') {
          e.preventDefault();
          snapshotScrollAnchor(true);
          setFitWidth(false);
          setFitMode('manual');
          setScale((s) => clamp(Number((s - 0.15).toFixed(2)), 0.45, 3.0));
        } else if (activeMarkdown && viewMode === 'markdown') {
          e.preventDefault();
          setMdScale((s) => clamp(Number((s - 0.1).toFixed(2)), 0.7, 1.8));
        }
      } else if ((e.ctrlKey || e.metaKey) && e.key === '0') {
        if (pdfDoc && viewMode === 'reader') {
          e.preventDefault();
          snapshotScrollAnchor(true);
          setFitWidth(true);
          setFitMode('width');
        } else if (activeMarkdown && viewMode === 'markdown') {
          e.preventDefault();
          setMdScale(1.0);
        }
      } else if (!inInput && !e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === 'r' && pdfDoc && viewMode === 'reader') {
        e.preventDefault();
        snapshotScrollAnchor(true);
        setExtraRotation((prev) => normalizeRotationDeg(prev + 90));
      } else if (!inInput && !e.ctrlKey && !e.metaKey && !e.altKey && (e.key === 'PageDown' || (e.key === 'ArrowRight' && pageLayout !== 'single')) && pdfDoc && viewMode === 'reader') {
        e.preventDefault();
        const nextP = stepPageForLayout(currentPageRef.current, 1, pdfDoc.numPages, pageLayout);
        scrollToPage(nextP, 0, false, true);
      } else if (!inInput && !e.ctrlKey && !e.metaKey && !e.altKey && (e.key === 'PageUp' || (e.key === 'ArrowLeft' && pageLayout !== 'single')) && pdfDoc && viewMode === 'reader') {
        e.preventDefault();
        const prevP = stepPageForLayout(currentPageRef.current, -1, pdfDoc.numPages, pageLayout);
        scrollToPage(prevP, 0, false, true);
      } else if (e.key === 'Escape') {
        if (hoverTranslation) {
          setHoverTranslation(null);
        } else if (settingsTab) {
          setSettingsTab(null);
        } else if (openCommentFloat || openQaFloat) {
          setOpenCommentFloat(null);
          setOpenQaFloat(null);
        } else if (draft) {
          setDraft(null);
          window.getSelection()?.removeAllRanges();
        } else if (showSearch) {
          setShowSearch(false);
        } else if (mode !== 'select') {
          setMode('select');
        }
      } else if (e.altKey && e.key === 'ArrowLeft') {
        e.preventDefault();
        handleGoBack();
      } else if (e.altKey && e.key === 'ArrowRight') {
        e.preventDefault();
        handleGoForward();
      } else if (!e.ctrlKey && !e.metaKey && !e.shiftKey && e.altKey && e.key >= '1' && e.key <= '9') {
        const idx = Number(e.key) - 1;
        const targetTab = openTabsRef.current[idx];
        if (targetTab) {
          e.preventDefault();
          void handleSelectTab(targetTab);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [pdfDoc, activeMarkdown, viewMode, pageLayout, hoverTranslation, settingsTab, openCommentFloat, openQaFloat, draft, showSearch, mode, handleGoBack, handleGoForward, openSearchByUser, handleSelectTab, scrollToPage, snapshotScrollAnchor]);

  // Hyperlink handlers
  const handleOpenExternalUrl = useCallback(
    async (url: string) => {
      if (!isSafeExternalUrl(url)) return;
      try {
        const opened = await bridge.openExternalLink(url);
        if (opened) {
          showToast(`正在打开外部链接：${url}`);
        } else {
          await copyTextToClipboard(url, `当前环境禁止直接外链跳转，已复制网址：${url}`);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await copyTextToClipboard(url, `外链打开失败（${msg}），已复制网址`);
      }
    },
    [bridge, showToast, copyTextToClipboard],
  );

  const handleInternalJump = useCallback(
    async (dest: string | unknown[] | null | undefined, action?: string) => {
      if (!pdfDoc) return;
      if (action === 'GoBack') {
        handleGoBack();
        return;
      }
      if (action === 'GoForward') {
        handleGoForward();
        return;
      }
      if (action === 'NextPage') {
        scrollToPage(Math.min(pdfDoc.numPages, currentPageRef.current + 1), 0, true, true);
        return;
      }
      if (action === 'PrevPage') {
        scrollToPage(Math.max(1, currentPageRef.current - 1), 0, true, true);
        return;
      }
      if (action === 'FirstPage') {
        scrollToPage(1, 0, true, true);
        return;
      }
      if (action === 'LastPage') {
        scrollToPage(pdfDoc.numPages, 0, true, true);
        return;
      }
      const target = await resolveDestination(pdfDoc, dest);
      if (target) {
        scrollToPage(target.pageNumber, target.topFraction, true, true);
        showToast(`已跳转到第 ${target.pageNumber} 页（点击顶部 ← 可返回）`);
      } else {
        showToast('未能解析该内部链接的目标位置');
      }
    },
    [pdfDoc, handleGoBack, handleGoForward, scrollToPage, showToast],
  );

  // Resolve the best section/caption label for a page (prefer inline caption/heading, fall back to PDF outline TOC)
  const resolveEffectiveSection = useCallback((pageNum: number, inlineSection?: string): string | undefined => {
    if (inlineSection?.trim()) return inlineSection.trim();
    const list = outlinePagesRef.current;
    let matched: string | undefined;
    for (const item of list) {
      if (item.page <= pageNum) {
        matched = item.title;
      } else {
        break;
      }
    }
    return matched;
  }, []);

  // Annotation CRUD
  const handleTextOrAreaSelected = useCallback(
    (nextDraft: SelectionDraft) => {
      setDraft(nextDraft);
      setDraftStyle(nextDraft.suggestedStyle === 'highlight' ? defaultTextStyle : nextDraft.suggestedStyle);
      setDraftComment('');
      setHoverTranslation(null);
    },
    [defaultTextStyle],
  );

  useEffect(() => {
    const el = draftTextareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(180, Math.max(42, el.scrollHeight))}px`;
  }, [draft, draftComment]);

  useEffect(() => {
    if (!draft) return;
    if (typeof navigator !== 'undefined' && navigator.userActivation && !navigator.userActivation.isActive) {
      return;
    }
    const t = window.setTimeout(() => {
      draftTextareaRef.current?.focus({ preventScroll: true });
    }, 10);
    return () => window.clearTimeout(t);
  }, [draft]);

  useEffect(() => {
    if (!draft) return;
    const handleOutsideMouseDown = (ev: MouseEvent) => {
      const target = ev.target as HTMLElement | null;
      if (target?.closest('.draft-minimal-popover')) return;
      setDraft(null);
      setDraftComment('');
      window.getSelection()?.removeAllRanges();
    };
    const handleEscapeKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape' && !ev.isComposing) {
        ev.preventDefault();
        setDraft(null);
        setDraftComment('');
        window.getSelection()?.removeAllRanges();
      }
    };
    window.addEventListener('mousedown', handleOutsideMouseDown, true);
    window.addEventListener('keydown', handleEscapeKey);
    return () => {
      window.removeEventListener('mousedown', handleOutsideMouseDown, true);
      window.removeEventListener('keydown', handleEscapeKey);
    };
  }, [draft]);

  const saveDraftAnnotation = useCallback(
    async (
      options: { color?: AnnotationColor; style?: AnnotationStyle; alsoInsertToChat?: boolean; commentOverride?: string } = {},
    ) => {
      const targetDoc = activeTargetDocRef.current;
      if (!draft || !targetDoc || savingDraft) return;
      const color = options.color ?? draftColor;
      const style = options.style ?? draftStyle;
      const resolvedSection = targetDoc.kind === 'md' ? draft.section?.trim() || undefined : resolveEffectiveSection(draft.page, draft.section);
      const effectiveComment = (options.commentOverride !== undefined ? options.commentOverride : draftComment).trim();
      setSavingDraft(true);
      try {
        let saved: PdfAnnotation;
        if (bridge.getCapabilities().canCallServerTools) {
          saved = await bridge.saveAnnotation({
            docId: targetDoc.docId,
            page: draft.page,
            style,
            color,
            rects: draft.rects,
            quote: draft.quote || undefined,
            context: draft.context || undefined,
            section: resolvedSection,
            comment: effectiveComment,
            snapshotBase64: draft.snapshotBase64,
          });
        } else {
          const now = new Date().toISOString();
          saved = {
            id: `local_${Date.now().toString(36)}`,
            docId: targetDoc.docId,
            page: draft.page,
            style,
            color,
            rects: draft.rects,
            quote: draft.quote || undefined,
            context: draft.context || undefined,
            section: resolvedSection,
            comment: effectiveComment,
            replies: [],
            hasSnapshot: Boolean(draft.snapshotBase64),
            author: 'user',
            createdAt: now,
            updatedAt: now,
          };
        }

        setAnnotations((prev) =>
          [...prev, saved].sort((a, b) => a.page - b.page || a.createdAt.localeCompare(b.createdAt)),
        );
        setDraft(null);
        setDraftComment('');
        window.getSelection()?.removeAllRanges();
        if (mode !== 'select') setMode('select');

        if (options.alsoInsertToChat) {
          const item = createAnnotationChatItem({
            docName: targetDoc.name,
            docPath: targetDoc.path,
            annotation: saved,
          });
          await addStagedItem(item);
        } else {
          showToast('批注已保存');
        }
        return saved;
      } catch (err) {
        showToast(`保存失败：${err instanceof Error ? err.message : String(err)}`);
        return undefined;
      } finally {
        setSavingDraft(false);
      }
    },
    [draft, savingDraft, draftColor, draftStyle, draftComment, bridge, mode, addStagedItem, showToast, resolveEffectiveSection],
  );

  // Open Comment and/or Multi-turn AI Q&A Floating Popovers for an existing annotation
  const loadQaThreadForAnnotation = useCallback(
    async (ann: PdfAnnotation) => {
      if (!docMetaRef.current || !bridge.getCapabilities().canCallServerTools) {
        setActiveQaThread(null);
        return;
      }
      try {
        const res = await bridge.getQaThreads({
          docId: docMetaRef.current.docId,
          annotationId: ann.id,
        });
        setQaSummaries((prev) => ({ ...prev, ...res.summaries }));
        const thread = res.threads.find((t) => t.annotationId === ann.id) ?? null;
        setActiveQaThread(thread);
        if (res.snapshotDataUrl) {
          setOpenQaFloat((prev) =>
            prev && prev.annotationId === ann.id ? { ...prev, snipDataUrl: res.snapshotDataUrl || undefined } : prev,
          );
        }
      } catch {
        setActiveQaThread(null);
      }
    },
    [bridge],
  );

  const openFloatingForAnnotation = useCallback(
    (ann: PdfAnnotation, target: 'comment' | 'qa' | 'both', anchor: { x: number; y: number }, snipOverride?: string) => {
      setSelectedAnnotationId(ann.id);
      if (target === 'comment') {
        setOpenCommentFloat({ annotationId: ann.id, anchor });
        setOpenQaFloat(null);
      } else if (target === 'qa') {
        setOpenCommentFloat(null);
        setOpenQaFloat({ annotationId: ann.id, anchor, snipDataUrl: snipOverride });
        void loadQaThreadForAnnotation(ann);
      } else {
        setOpenCommentFloat({ annotationId: ann.id, anchor });
        setOpenQaFloat({ annotationId: ann.id, anchor, snipDataUrl: snipOverride });
        void loadQaThreadForAnnotation(ann);
      }
    },
    [loadQaThreadForAnnotation],
  );

  const handleOpenAnnotationSidebar = useCallback(
    (ann: PdfAnnotation) => {
      snapshotScrollAnchor(true);
      setOpenCommentFloat(null);
      setOpenQaFloat(null);
      setSelectedAnnotationId(ann.id);
      setShowQaHub(false);
      setShowLitDrawer(false);
      setShowAnnotations(true);
    },
    [snapshotScrollAnchor],
  );

  const handleAskQaQuestion = useCallback(
    async (ann: PdfAnnotation, question: string) => {
      const meta = docMetaRef.current;
      if (!meta || qaAsking) return;
      const cleanQ = question.trim();
      if (!cleanQ) return;

      const curSettings = qaSettingsRef.current;
      const activeProfile =
        curSettings?.profiles.find((p) => p.id === curSettings.activeProfileId) ?? curSettings?.profiles[0] ?? null;
      const effectiveMode: QaAskRouteMode = qaRouteOverride ?? curSettings?.askMode ?? 'auto';
      const resolvedAction: 'agy_session' | 'custom_api' | 'record_only' =
        effectiveMode === 'custom_api'
          ? 'custom_api'
          : effectiveMode === 'agy_session'
            ? caps.canSendMessage
              ? 'agy_session'
              : 'record_only'
            : caps.canSendMessage
              ? 'agy_session'
              : activeProfile
                ? 'custom_api'
                : 'record_only';

      if (resolvedAction === 'custom_api' && !activeProfile) {
        showToast('尚未配置自定义模型，请点击悬浮窗右上角 ⚙️ 添加模型配置');
        return;
      }

      setQaAsking(true);
      try {
        if (!bridge.getCapabilities().canCallServerTools) {
          showToast('当前离线预览模式无法连接本地问答数据库');
          return;
        }

        const priorMessages = activeQaThread?.annotationId === ann.id ? activeQaThread.messages : [];
        const res = await bridge.askQa({
          docId: meta.docId,
          docName: meta.name,
          docPath: meta.path,
          annotationId: ann.id,
          page: ann.page,
          quote: ann.quote,
          context: ann.context,
          section: resolveEffectiveSection(ann.page, ann.section),
          hasSnapshot: ann.hasSnapshot,
          question: cleanQ,
          mode: resolvedAction,
          profileId: activeProfile?.id,
        });
        setActiveQaThread(res.thread);
        if (res.summary) {
          const summary = res.summary;
          setQaSummaries((prev) => ({ ...prev, [ann.id]: summary }));
        }

        if (resolvedAction === 'agy_session') {
          const item = createAnnotationChatItem({
            docName: meta.name,
            docPath: meta.path,
            annotation: ann,
          });
          const attachedTempSnapshot = Boolean(
            ann.hasSnapshot && caps.canUpdateModelContext && caps.supportsResourceLinks,
          );
          if (attachedTempSnapshot) {
            await pushContextToHost([item]);
          }

          const historyTurns = priorMessages
            .filter((m) => (m.role === 'user' || m.role === 'assistant') && m.content.trim())
            .slice(-6)
            .map((m) => `- ${m.role === 'user' ? '我' : 'AI'}：${m.content.trim()}`)
            .join('\n');

          const promptParts = [
            item.markdown,
            historyTurns ? `\n此前针对该位置的问答上下文：\n${historyTurns}` : '',
            `\n**我的提问**：${cleanQ}`,
            `\n[PDF-QA docId="${meta.docId}" annotationId="${ann.id}"] 请解答上述问题，同时调用 \`reply_pdf_qa\`（参数 docId="${meta.docId}", annotationId="${ann.id}", answer=你的完整解答）将回答同步写入该高亮位置的悬浮问答窗与默认库。`,
          ].filter(Boolean);

          const ok = await bridge.sendMessage(promptParts.join('\n'));
          if (ok && attachedTempSnapshot) {
            await pushContextToHost([]);
          }
          showToast(ok ? '已发送至当前会话，回答将自动同步回悬浮窗' : '发送会话失败，已保存在默认问答库');
        } else if (resolvedAction === 'record_only') {
          showToast('当前无绑定会话且未配置自定义模型，问题已记录到默认问答库');
        } else if (res.assistantMessage?.status === 'error') {
          showToast(`模型请求出错：${res.assistantMessage.errorText}`);
        }
      } catch (err) {
        showToast(`提问失败：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setQaAsking(false);
      }
    },
    [
      qaAsking,
      qaRouteOverride,
      caps,
      bridge,
      activeQaThread,
      resolveEffectiveSection,
      pushContextToHost,
      showToast,
    ],
  );

  const insertDraftOnlyToChat = useCallback(async () => {
    const targetDoc = activeTargetDocRef.current;
    if (!draft || !targetDoc) return;
    const item = createSelectionChatItem({
      docId: targetDoc.docId,
      docName: targetDoc.name,
      docPath: targetDoc.path,
      page: draft.page,
      rects: draft.rects,
      quote: draft.quote || (draft.snapshotBase64 ? '[框选区域截图]' : '空批注'),
      context: draft.context,
      section: targetDoc.kind === 'md' ? draft.section?.trim() || undefined : resolveEffectiveSection(draft.page, draft.section),
      comment: draftComment,
    });
    await addStagedItem(item);
    setDraft(null);
    setDraftComment('');
    window.getSelection()?.removeAllRanges();
  }, [draft, draftComment, resolveEffectiveSection, addStagedItem]);

  const handleJumpToQaThread = useCallback(
    async (thread: QaThread) => {
      if (docMetaRef.current?.docId === thread.docId) {
        scrollToPage(thread.page, 0.1, true, false);
        const matchedAnn = annotationsRef.current.find((a) => a.id === thread.annotationId);
        if (matchedAnn) {
          openFloatingForAnnotation(matchedAnn, 'qa', {
            x: Math.round(window.innerWidth * 0.48),
            y: Math.round(window.innerHeight * 0.25),
          });
        }
        return;
      }
      if (thread.docPath) {
        pendingJumpQaAnnIdRef.current = thread.annotationId;
        await openLocalPath(thread.docPath, thread.page);
      } else {
        showToast(`未记录「${thread.docName}」的本地路径，请先打开该 PDF 文件`);
      }
    },
    [scrollToPage, openFloatingForAnnotation, openLocalPath, showToast],
  );

  // Automatically open target annotation Q&A popover after jumping from another PDF via QaHubDrawer
  useEffect(() => {
    const targetAnnId = pendingJumpQaAnnIdRef.current;
    if (!targetAnnId || viewMode !== 'reader' || annotations.length === 0) return;
    const hit = annotations.find((a) => a.id === targetAnnId);
    if (!hit) return;
    pendingJumpQaAnnIdRef.current = null;
    openFloatingForAnnotation(hit, 'qa', {
      x: Math.round(window.innerWidth * 0.48),
      y: Math.round(window.innerHeight * 0.25),
    });
  }, [annotations, viewMode, openFloatingForAnnotation]);

  const handleUpdateAnnotation = useCallback(
    async (
      annotationId: string,
      patch: { comment?: string; color?: AnnotationColor; style?: AnnotationStyle; status?: AnnotationStatus },
    ) => {
      const targetDoc = activeTargetDocRef.current;
      if (!targetDoc) return;
      try {
        if (bridge.getCapabilities().canCallServerTools) {
          const updated = await bridge.updateAnnotation({ docId: targetDoc.docId, annotationId, ...patch });
          setAnnotations((prev) => prev.map((a) => (a.id === annotationId ? updated : a)));
        } else {
          setAnnotations((prev) =>
            prev.map((a) => (a.id === annotationId ? { ...a, ...patch, updatedAt: new Date().toISOString() } : a)),
          );
        }
        if (patch.status === 'resolved') {
          showToast('已标记为「已解决」并从画布归档');
        } else if (patch.status === 'open') {
          showToast('已重新打开此批注');
        } else {
          showToast('批注已更新');
        }
      } catch (err) {
        showToast(`更新失败：${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [bridge, showToast],
  );

  const handleClearAnnotations = useCallback(
    async (mode: 'resolved_and_outdated' | 'all') => {
      const targetDoc = activeTargetDocRef.current;
      if (!targetDoc) return;
      try {
        if (bridge.getCapabilities().canCallServerTools) {
          const res = await bridge.clearAnnotations(targetDoc.docId, mode);
          setAnnotations(res.annotations);
          if (mode === 'all') {
            setSelectedAnnotationId(null);
            await pushContextToHost([]);
          }
          showToast(
            mode === 'all'
              ? `已清空全部 ${res.removedCount} 条批注`
              : `已清理 ${res.removedCount} 条已解决/已变动批注`,
          );
        } else {
          setAnnotations((prev) =>
            mode === 'all' ? [] : prev.filter((a) => (a.status ?? 'open') === 'open'),
          );
          showToast(mode === 'all' ? '已清空全部批注' : '已清理历史批注');
        }
      } catch (err) {
        showToast(`清理失败：${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [bridge, pushContextToHost, showToast],
  );

  const handleAddReply = useCallback(
    async (annotationId: string, text: string) => {
      const targetDoc = activeTargetDocRef.current;
      if (!targetDoc) return;
      try {
        if (bridge.getCapabilities().canCallServerTools) {
          const updated = await bridge.addReply({ docId: targetDoc.docId, annotationId, text });
          setAnnotations((prev) => prev.map((a) => (a.id === annotationId ? updated : a)));
        } else {
          setAnnotations((prev) =>
            prev.map((a) =>
              a.id === annotationId
                ? {
                    ...a,
                    replies: [
                      ...a.replies,
                      { id: `rep_${Date.now()}`, author: 'user', text, createdAt: new Date().toISOString() },
                    ],
                  }
                : a,
            ),
          );
        }
        showToast('已添加回复');
      } catch (err) {
        showToast(`回复失败：${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [bridge, showToast],
  );

  const handleDeleteAnnotation = useCallback(
    async (annotationId: string) => {
      const targetDoc = activeTargetDocRef.current;
      if (!targetDoc) return;
      try {
        if (bridge.getCapabilities().canCallServerTools) {
          await bridge.deleteAnnotation(targetDoc.docId, annotationId);
        }
        setAnnotations((prev) => prev.filter((a) => a.id !== annotationId));
        if (selectedAnnotationId === annotationId) setSelectedAnnotationId(null);
        showToast('批注已删除');
      } catch (err) {
        showToast(`删除失败：${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [bridge, selectedAnnotationId, showToast],
  );

  const handleRefreshDocAndAnnotations = useCallback(() => {
    void checkForUpdates(true);
  }, [checkForUpdates]);

  // Insert current page or Markdown excerpt into chat
  const handleInsertCurrentPage = useCallback(async () => {
    if (viewMode === 'markdown' && activeMarkdownRef.current) {
      const md = activeMarkdownRef.current;
      const mdId = md.docId || `md_${normalizePathKey(md.path)}`;
      await addStagedItem({
        id: `md_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        kind: 'annotation',
        docId: mdId,
        docName: md.name,
        docPath: md.path,
        label: `MD: ${md.name}`,
        markdown: `[Markdown 文档: ${md.name}](${md.path})\n\n${md.content.slice(0, 6000)}`,
      });
      return;
    }
    if (!pdfDoc || !docMeta) return;
    const pageNum = currentPageRef.current;
    let text = pageTextCacheRef.current.get(pageNum);
    if (text === undefined) {
      try {
        const page = await pdfDoc.getPage(pageNum);
        const tc = await page.getTextContent();
        text = (tc.items as Array<{ str?: string; hasEOL?: boolean }>)
          .map((it) => (it.str ?? '') + (it.hasEOL ? '\n' : ' '))
          .join('')
          .replace(/[ \t]+\n/g, '\n')
          .trim();
        if (pageTextCacheRef.current.size >= 30) {
          const oldest = pageTextCacheRef.current.keys().next().value;
          if (oldest !== undefined) pageTextCacheRef.current.delete(oldest);
        }
        pageTextCacheRef.current.set(pageNum, text);
      } catch {
        text = '';
      }
    }
    const item = createPageExcerptChatItem({
      docId: docMeta.docId,
      docName: docMeta.name,
      docPath: docMeta.path,
      page: pageNum,
      pageText: text,
    });
    await addStagedItem(item);
  }, [pdfDoc, docMeta, addStagedItem, viewMode]);

  // Only active ('open') annotations are painted onto the PDF canvas so resolved/outdated
  // comments from previous revisions NEVER float over unrelated text!
  const openAnnotations = useMemo(
    () => annotations.filter((ann) => (ann.status ?? 'open') === 'open'),
    [annotations],
  );

  // Group open annotations & search highlights by page for O(1) lookup
  const annotationsByPage = useMemo(() => {
    const map = new Map<number, PdfAnnotation[]>();
    for (const ann of openAnnotations) {
      const arr = map.get(ann.page) ?? [];
      arr.push(ann);
      map.set(ann.page, arr);
    }
    return map;
  }, [openAnnotations]);

  const searchByPage = useMemo(() => {
    const map = new Map<number, SearchHighlightRect[]>();
    searchMatches.forEach((m, idx) => {
      const arr = map.get(m.pageNumber) ?? [];
      arr.push({ matchIndex: idx, rect: m.rect });
      map.set(m.pageNumber, arr);
    });
    return map;
  }, [searchMatches]);

  const sharedObserverRef = useRef<IntersectionObserver | null>(null);
  const visiblePagesSetRef = useRef<Set<number>>(new Set());

  const registerPageElement = useCallback((pageNumber: number, el: HTMLDivElement | null) => {
    const prev = pageElementsRef.current.get(pageNumber);
    if (prev && prev !== el) {
      sharedObserverRef.current?.unobserve(prev);
    }
    if (el) {
      pageElementsRef.current.set(pageNumber, el);
      sharedObserverRef.current?.observe(el);
    } else {
      pageElementsRef.current.delete(pageNumber);
      visiblePagesSetRef.current.delete(pageNumber);
    }
  }, []);

  useEffect(() => {
    const vp = viewportEl;
    if (!vp || !pdfDoc || viewMode !== 'reader') {
      sharedObserverRef.current?.disconnect();
      sharedObserverRef.current = null;
      return;
    }
    const visSet = visiblePagesSetRef.current;
    visSet.clear();
    const observer = new IntersectionObserver(
      (entries) => {
        let changed = false;
        for (const entry of entries) {
          const pNum = Number((entry.target as HTMLElement).dataset.pageNumber || 0);
          if (!pNum) continue;
          if (entry.isIntersecting) {
            if (!visSet.has(pNum)) {
              visSet.add(pNum);
              changed = true;
            }
          } else if (visSet.delete(pNum)) {
            changed = true;
          }
        }
        if (changed) {
          setIntersectingPages(Array.from(visSet));
        }
      },
      { root: vp, rootMargin: '260px 0px 260px 0px' },
    );
    sharedObserverRef.current = observer;
    pageElementsRef.current.forEach((el) => observer.observe(el));
    return () => {
      observer.disconnect();
      if (sharedObserverRef.current === observer) {
        sharedObserverRef.current = null;
      }
    };
  }, [viewportEl, pdfDoc, pageDims.length, viewMode, pageLayout]);

  const activePages = useMemo(() => {
    const baseCap = pageLayout === 'single' ? 4 : 6;
    const cap = Math.min(8, Math.max(baseCap, readerSettings.maxActivePages || baseCap));
    const anchor = firstPagePainted ? currentPage : initialTargetPage;
    const active = new Set<number>([anchor]);
    if (pageLayout !== 'single' && anchor + 1 <= pageDims.length) {
      active.add(anchor + 1);
    }
    if (firstPagePainted) {
      const sorted = [...intersectingPages]
        .filter((p) => !active.has(p))
        .sort((a, b) => Math.abs(a - anchor) - Math.abs(b - anchor));
      for (const p of sorted) {
        if (active.size >= cap) break;
        active.add(p);
      }
    }
    return active;
  }, [firstPagePainted, currentPage, initialTargetPage, intersectingPages, pageLayout, pageDims.length, readerSettings.maxActivePages]);
  const activePagesRef = useRef(activePages);
  activePagesRef.current = activePages;

  // Floating popover safe screen coordinates
  const popoverStyle = useMemo<React.CSSProperties | undefined>(() => {
    if (!draft) return undefined;
    const width = Math.min(352, Math.max(240, window.innerWidth - 20));
    const left = clamp(draft.anchorX - width / 2, 10, Math.max(10, window.innerWidth - width - 10));
    const estHeight = 114;
    const preferAbove = draft.anchorY > estHeight + 30;
    const top = preferAbove
      ? Math.max(48, draft.anchorY - estHeight)
      : Math.min(window.innerHeight - estHeight - 14, draft.anchorY + 14);
    return { left, top };
  }, [draft]);

  const triggerHoverParagraphTranslate = useCallback(async () => {
    const targetDoc = activeTargetDocRef.current;
    if (!targetDoc) return;

    let sourceText = '';
    let anchorRect: { left: number; top: number; bottom: number } | null = null;
    let targetPage = 1;

    if (viewMode === 'markdown') {
      const hover = readMdHoverRef.current?.();
      if (!hover) return;
      sourceText = hover.text.trim();
      anchorRect = hover.rect;
      targetPage = hover.blockIdx + 1;
    } else if (viewMode === 'reader') {
      const hover = lastPdfHoverRef.current;
      if (!hover || !hover.page) return;
      const vpEl = viewportRef.current;
      if (!vpEl) return;
      const pageEl = vpEl.querySelector(`.pdf-page-wrapper[data-page-number="${hover.page}"]`) as HTMLElement | null;
      const textLayer = pageEl?.querySelector('.textLayer') as HTMLElement | null;
      if (!pageEl || !textLayer) return;

      const extracted = extractHoveredParagraph(textLayer, pageEl, hover.x, hover.y);
      if (!extracted || !extracted.text.trim()) return;
      sourceText = extracted.text;
      anchorRect = extracted.rect;
      targetPage = hover.page;
    } else {
      return;
    }

    if (!sourceText || !anchorRect) return;

    const cardW = Math.min(350, Math.max(220, window.innerWidth - 24));
    const left = clamp(anchorRect.left, 10, Math.max(10, window.innerWidth - cardW - 10));
    const top =
      anchorRect.bottom + 140 < window.innerHeight
        ? anchorRect.bottom + 8
        : Math.max(44, anchorRect.top - 150);

    const cached = hoverTrCacheRef.current.get(sourceText);
    if (cached) {
      setHoverTranslation({
        source: sourceText,
        translated: cached,
        loading: false,
        left,
        top,
      });
      return;
    }

    if (!capsRef.current.canCallServerTools) {
      setHoverTranslation({
        source: sourceText,
        translated: '当前预览模式暂不支持段落翻译。',
        loading: false,
        left,
        top,
      });
      return;
    }

    const reqSeq = ++hoverTrSeqRef.current;
    setHoverTranslation({
      source: sourceText,
      translated: '',
      loading: true,
      left,
      top,
    });
    try {
      const res = await bridge.translateSegments({
        docId: targetDoc.docId,
        page: targetPage,
        segments: [{ segmentId: `hover_${reqSeq}`, text: sourceText }],
        targetLang: 'zh-CN',
        engine: readerSettings.defaultTranslateEngine === 'custom_api' ? 'custom_api' : 'auto',
      });
      if (hoverTrSeqRef.current !== reqSeq) return;
      const translated = res.entries[0]?.translatedText?.trim() || '未返回译文';
      hoverTrCacheRef.current.set(sourceText, translated);
      while (hoverTrCacheRef.current.size > 40) {
        const oldest = hoverTrCacheRef.current.keys().next().value;
        if (!oldest) break;
        hoverTrCacheRef.current.delete(oldest);
      }
      setHoverTranslation({
        source: sourceText,
        translated,
        loading: false,
        left,
        top,
      });
    } catch (err) {
      if (hoverTrSeqRef.current !== reqSeq) return;
      setHoverTranslation({
        source: sourceText,
        translated: `翻译失败：${err instanceof Error ? err.message : String(err)}`,
        loading: false,
        left,
        top,
      });
    }
  }, [bridge, readerSettings.defaultTranslateEngine, viewMode]);

  useEffect(() => {
    const onWinKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Shift' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.repeat) {
        const tag = (document.activeElement as HTMLElement | null)?.tagName;
        const inInput = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
        if (!inInput && !window.getSelection()?.toString().trim()) {
          shiftTapPendingRef.current = true;
        }
      } else {
        shiftTapPendingRef.current = false;
      }
    };
    const onWinKeyUp = (e: KeyboardEvent) => {
      if (e.key === 'Shift' && shiftTapPendingRef.current) {
        shiftTapPendingRef.current = false;
        void triggerHoverParagraphTranslate();
      } else if (e.key !== 'Shift') {
        shiftTapPendingRef.current = false;
      }
    };
    const onWinMouseDown = () => {
      shiftTapPendingRef.current = false;
    };
    window.addEventListener('keydown', onWinKeyDown);
    window.addEventListener('keyup', onWinKeyUp);
    window.addEventListener('mousedown', onWinMouseDown);
    return () => {
      window.removeEventListener('keydown', onWinKeyDown);
      window.removeEventListener('keyup', onWinKeyUp);
      window.removeEventListener('mousedown', onWinMouseDown);
    };
  }, [triggerHoverParagraphTranslate]);

  const handleBrowseDir = useCallback(
    (dir?: string) => {
      bridge
        .browseDirectory(dir)
        .then(setBrowseResult)
        .catch((err) => showToast(`无法读取目录：${err instanceof Error ? err.message : String(err)}`));
    },
    [bridge, showToast],
  );

  const handleScanWorkspace = useCallback(
    (rootDir?: string) => {
      setWorkspaceScanning(true);
      const convId = activeConversationIdRef.current;
      bridge
        .scanWorkspace({
          ...(rootDir ? { rootDir } : {}),
          ...(convId ? { conversationId: convId } : {}),
        })
        .then((res) => {
          setWorkspacePdfs(res.entries);
          setWorkspaceRoot(res.rootDir);
          setAvailableWorkspaceRoots(res.availableRoots ?? []);
          setWorkspaceScanned(true);
        })
        .catch((err) => showToast(`扫描工作区失败：${err instanceof Error ? err.message : String(err)}`))
        .finally(() => setWorkspaceScanning(false));
    },
    [bridge, showToast],
  );

  useEffect(() => {
    return () => {
      if (workspaceSyncTimerRef.current !== null) {
        window.clearTimeout(workspaceSyncTimerRef.current);
      }
    };
  }, []);

  const handleSyncSessionWorkspace = useCallback(async () => {
    if (workspaceSyncing) return;
    if (workspaceSyncTimerRef.current !== null) {
      window.clearTimeout(workspaceSyncTimerRef.current);
      workspaceSyncTimerRef.current = null;
    }
    const syncStartedAt = Date.now();
    setWorkspaceSyncing(true);
    try {
      const sent = await bridge.sendMessage(
        '[PDF-WORKSPACE-SYNC] 请调用 pdf-reader_viewer 的 set_workspace_root 工具将当前会话的工作区根目录绑定到 PDF Reader，以便展示工作区 PDF / Markdown 文件树。',
      );
      if (!sent) {
        setWorkspaceSyncing(false);
        showToast('当前视图不支持直接向会话发送消息');
        return;
      }
      showToast('已向当前会话请求绑定工作区根目录，正在自动同步...');
      let attempts = 0;
      const poll = () => {
        attempts++;
        const convId = activeConversationIdRef.current;
        bridge
          .scanWorkspace(convId ? { conversationId: convId } : {})
          .then((res) => {
            const isFresh = (res.updatedAt ?? 0) >= syncStartedAt - 1000;
            if (res.rootDir && isFresh) {
              setWorkspacePdfs(res.entries);
              setWorkspaceRoot(res.rootDir);
              setAvailableWorkspaceRoots(res.availableRoots ?? []);
              setWorkspaceScanned(true);
              setWorkspaceSyncing(false);
              showToast(`已关联工作区：${res.rootDir}`);
              return;
            }
            if (attempts < 15) {
              workspaceSyncTimerRef.current = window.setTimeout(poll, 1000);
            } else {
              setWorkspaceSyncing(false);
            }
          })
          .catch(() => {
            setWorkspaceSyncing(false);
          });
      };
      workspaceSyncTimerRef.current = window.setTimeout(poll, 1000);
    } catch (err) {
      setWorkspaceSyncing(false);
      showToast(`同步失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }, [bridge, showToast, workspaceSyncing]);

  const handleOpenMarkdownPath = useCallback(
    async (filePath: string, opts?: { preserveScroll?: boolean }) => {
      const prevTop = opts?.preserveScroll ? (mdScrollRef.current?.scrollTop ?? 0) : 0;
      try {
        const res = await bridge.readTextFile(filePath);
        const mdId = res.docId || `md_${normalizePathKey(res.path)}`;
        if (!opts?.preserveScroll) {
          cancelInFlightLoad();
          setOpenCommentFloat(null);
          setOpenQaFloat(null);
          setDraft(null);
          setHoverTranslation(null);
          setMdSearchMatches([]);
          setActiveMatchIdx(0);
          setMdJumpFlashAnnId(null);
          setMdBackStack([]);
          setMdForwardStack([]);
          lastMdPercent.current = -1;
        }
        setActiveMarkdown(res);
        setAnnotations(res.annotations ?? []);
        setSelectedAnnotationId(null);
        setViewMode('markdown');

        const tabId = makeTabId({ path: res.path });
        const tabRes = upsertViewerTab(openTabsRef.current, {
          id: tabId,
          docId: mdId,
          docKind: 'md',
          name: res.name,
          path: res.path,
        });
        openTabsRef.current = tabRes.tabs;
        activeTabIdRef.current = tabRes.activeTabId;
        setOpenTabs(tabRes.tabs);
        setActiveTabId(tabRes.activeTabId);
        scheduleSaveOpenTabs(tabRes.tabs, tabRes.activeTabId);

        if (opts?.preserveScroll) {
          window.requestAnimationFrame(() => {
            if (activeMarkdownRef.current?.path === res.path) mdScrollRef.current?.scrollTo({ top: prevTop, behavior: 'instant' });
          });
        }
      } catch (err) {
        showToast(`无法打开 Markdown：${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [bridge, cancelInFlightLoad, scheduleSaveOpenTabs, showToast],
  );
  handleOpenMarkdownPathRef.current = handleOpenMarkdownPath;

  const handleOpenWorkspaceEntry = useCallback(
    (entry: WorkspacePdfEntry) => {
      const lower = entry.name.toLowerCase();
      if (entry.fileType === 'md' || lower.endsWith('.md') || lower.endsWith('.markdown')) {
        handleOpenMarkdownPath(entry.path);
      } else {
        void openPdfWithPref(entry.path);
      }
    },
    [handleOpenMarkdownPath, openPdfWithPref],
  );

  const mdPath = activeMarkdown?.path;
  useLayoutEffect(() => {
    if (viewMode !== 'markdown' || !mdPath || !mdScrollRef.current) return;
    const tab = openTabsRef.current.find(t => t.id === makeTabId({ path: mdPath }));
    const el = mdScrollRef.current;
    el.scrollTo({ top: (tab?.lastScrollRatio ?? 0) * (el.scrollHeight - el.clientHeight), behavior: 'instant' });
  }, [viewMode, mdPath]);

  const handleMdProgress = useCallback((pct: number, ratio: number) => {
    if (pct !== lastMdPercent.current) {
      lastMdPercent.current = pct;
      setMdProgressPct(pct);
    }
    const id = activeTabIdRef.current;
    const tabs = openTabsRef.current;
    const tab = tabs.find(t => t.id === id);
    if (!tab || tab.docKind !== 'md' || tab.path !== mdPath || (tab.lastScrollRatio ?? 0) === ratio) return;
    const next = updateViewerTabMeta(tabs, tab.id, { lastScrollRatio: ratio });
    openTabsRef.current = next;
    scheduleSaveOpenTabs(next, id);
  }, [mdPath, scheduleSaveOpenTabs]);

  const openMdAnnotation = useCallback((ann: PdfAnnotation, anchor: { x: number; y: number }) => {
    openFloatingForAnnotation(ann, 'comment', anchor);
  }, [openFloatingForAnnotation]);
  const openMdRelativeDoc = useCallback((path: string, kind: 'pdf' | 'md') => {
    if (kind === 'pdf') void openPdfWithPref(path);
    else void handleOpenMarkdownPath(path);
  }, [openPdfWithPref, handleOpenMarkdownPath]);
  const recordMdJump = useCallback((top: number) => {
    setMdBackStack(s => [...s.slice(-24), top]);
    setMdForwardStack([]);
  }, []);
  const closeMdToc = useCallback(() => setShowToc(false), []);
  const closeMdBilingual = useCallback(() => setMdShowBilingual(false), []);
  const openMdSettings = useCallback(() => setSettingsTab('qa'), []);
  const insertMdToChat = useCallback((markdown: string, label: string) => {
    const target = activeTargetDocRef.current;
    if (target?.kind !== 'md') return;
    void addStagedItem({
      id: `md_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      kind: 'annotation', docId: target.docId, docName: label, docPath: target.path, label, markdown,
    });
  }, [addStagedItem]);

  const openNewTabPicker = () => {
    cancelInFlightLoad();
    setCachedPreview(null);
    setViewMode('library');
    if (caps.canCallServerTools && !browseResult) {
      handleBrowseDir();
    }
  };

  const showTabBar = openTabs.length > 0;

  return (
    <div className="app-shell" data-entry-surface={entrySurface} data-doc-name={activeTargetDoc?.name ?? ''}>
      {showTabBar && (
        <DocumentTabBar
          tabs={openTabs}
          activeTabId={activeTabId}
          isLibraryActive={viewMode === 'library'}
          canPopOut={caps.connected}
          onSelectLibrary={openNewTabPicker}
          onSelectTab={(tab) => void handleSelectTab(tab)}
          onCloseTab={handleCloseTab}
          onNewTab={openNewTabPicker}
          onPopOutTab={(tab) => {
            if (tab.path) void openPathInHostTab(tab.path);
          }}
          onAttachTabToChat={(tab) =>
            void handleAttachPdfToChat({
              path: tab.path,
              name: tab.name,
              docId: tab.docId,
              numPages: tab.id === activeTabId ? pdfDoc?.numPages : undefined,
              currentPage: tab.id === activeTabId ? currentPage : tab.lastPage,
            })
          }
        />
      )}

      <Toolbar
        hasDoc={Boolean(activeTargetDoc) && (viewMode === 'reader' || viewMode === 'markdown')}
        docKind={viewMode === 'markdown' ? 'md' : 'pdf'}
        currentDocId={activeTargetDoc?.docId}
        docName={activeTargetDoc?.name ?? ''}
        currentPage={currentPage}
        numPages={pdfDoc?.numPages ?? 0}
        mdProgressPct={mdProgressPct}
        mdSectionCount={mdHeadings.length}
        showMdRaw={mdShowRaw}
        mdWideMode={mdWideMode}
        scale={viewMode === 'markdown' ? mdScale : scale}
        fitWidth={fitWidth}
        fitMode={fitMode}
        pageLayout={pageLayout}
        extraRotation={extraRotation}
        mode={mode}
        annotationColor={draftColor}
        annotationStyle={defaultTextStyle}
        darkPaper={darkPaper}
        showToc={showToc}
        hasToc={viewMode === 'markdown' ? mdHeadings.length > 0 : outline.length > 0}
        showAnnotations={showAnnotations}
        showQaHub={showQaHub}
        qaCount={Object.keys(qaSummaries).length}
        hasLitItem={viewMode === 'reader' && Boolean(activeLitItem)}
        showLitDrawer={showLitDrawer}
        showBilingual={viewMode === 'markdown' ? mdShowBilingual : showNativeTranslate}
        showSettings={settingsTab !== null}
        texLinks={viewMode === 'reader' ? texLinks : null}
        showSearch={showSearch}
        annotationCount={openAnnotations.length}
        canGoBack={viewMode === 'markdown' ? mdBackStack.length > 0 : backStack.length > 0}
        canGoForward={viewMode === 'markdown' ? mdForwardStack.length > 0 : forwardStack.length > 0}
        autoReload={autoReload}
        isWatchingFile={Boolean(activeTargetDoc?.path)}
        isReloading={isReloading}
        caps={caps}
        hideDocTitle={showTabBar || entrySurface === 'file'}
        hideLibraryBtn={showTabBar}
        onOpenLibrary={() => {
          setCachedPreview(null);
          setViewMode((v) => {
            if (v === 'library') {
              if (activeMarkdown) return 'markdown';
              if (pdfDoc) return 'reader';
            }
            return 'library';
          });
          if (caps.canCallServerTools && !browseResult) {
            handleBrowseDir();
          }
        }}
        onNewTab={openNewTabPicker}
        onToggleToc={() => {
          if (viewMode === 'markdown' && !showToc) setMdShowRaw(false);
          if (viewMode === 'reader') snapshotScrollAnchor(true);
          setShowToc((v) => !v);
        }}
        onToggleAnnotations={() => {
          if (viewMode === 'reader') snapshotScrollAnchor(true);
          setShowAnnotations((v) => {
            const next = !v;
            if (next) {
              setShowLitDrawer(false);
              setShowQaHub(false);
              setShowNativeTranslate(false);
              setMdShowBilingual(false);
              setSettingsTab(null);
            }
            return next;
          });
        }}
        onToggleQaHub={() => {
          if (viewMode === 'reader') snapshotScrollAnchor(true);
          setShowQaHub((v) => {
            const next = !v;
            if (next) {
              setShowAnnotations(false);
              setShowLitDrawer(false);
              setShowNativeTranslate(false);
              setMdShowBilingual(false);
              setSettingsTab(null);
            }
            return next;
          });
        }}
        onToggleLitDrawer={() => {
          snapshotScrollAnchor(true);
          setShowLitDrawer((v) => {
            const next = !v;
            if (next) {
              setShowAnnotations(false);
              setShowQaHub(false);
              setShowNativeTranslate(false);
              setSettingsTab(null);
            }
            return next;
          });
        }}
        onToggleBilingual={() => {
          if (viewMode === 'markdown') {
            setMdShowBilingual((v) => {
              const next = !v;
              if (next) {
                setShowAnnotations(false);
                setShowQaHub(false);
                setSettingsTab(null);
              }
              return next;
            });
            return;
          }
          snapshotScrollAnchor(true);
          setShowNativeTranslate((v) => {
            const next = !v;
            if (next) {
              setShowAnnotations(false);
              setShowLitDrawer(false);
              setShowQaHub(false);
              setSettingsTab(null);
            }
            return next;
          });
        }}
        onToggleMdRaw={() => {
          if (!mdShowRaw) {
            setShowSearch(false);
            setShowToc(false);
          }
          setMdShowRaw(v => !v);
        }}
        onToggleMdWideMode={() => setMdWideMode((v) => !v)}
        onScrollToTop={() => mdScrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' })}
        onToggleSettings={() => {
          if (viewMode === 'reader') snapshotScrollAnchor(true);
          setSettingsTab((prev) => {
            if (prev) return null;
            setShowAnnotations(false);
            setShowLitDrawer(false);
            setShowQaHub(false);
            setShowNativeTranslate(false);
            setMdShowBilingual(false);
            return viewMode === 'library' ? 'library' : 'reading';
          });
        }}
        onCyclePageLayout={() => {
          snapshotScrollAnchor(true);
          setPageLayout((prev) => (prev === 'single' ? 'double' : prev === 'double' ? 'double-cover' : 'single'));
        }}
        onCycleFitMode={() => {
          snapshotScrollAnchor(true);
          const nextMode: PdfFitMode = !fitWidth ? 'width' : fitMode === 'width' ? 'page' : 'width';
          setFitMode(nextMode);
          setFitWidth(true);
          const vp = viewportRef.current;
          if (vp && vp.clientWidth >= 100) {
            setScale(
              computeSpreadFitScale(
                vp.clientWidth,
                vp.clientHeight,
                firstPageWidth,
                firstPageHeight,
                pageLayout,
                nextMode,
                extraRotation,
              ),
            );
          }
        }}
        onRotateCw={() => {
          snapshotScrollAnchor(true);
          setExtraRotation((prev) => normalizeRotationDeg(prev + 90));
        }}
        onOpenLinkedPdf={(pdfPath) => {
          void openPdfWithPref(pdfPath, 1);
        }}
        onAttachPdfToChat={
          activeTargetDoc
            ? () =>
                void handleAttachPdfToChat({
                  path: activeTargetDoc.path,
                  name: activeTargetDoc.name,
                  docId: activeTargetDoc.docId,
                  numPages: activeTargetDoc.kind === 'pdf' ? pdfDoc?.numPages : undefined,
                  currentPage: activeTargetDoc.kind === 'pdf' ? currentPage : undefined,
                })
            : undefined
        }
        onToggleSearch={() => {
          if (showSearch) {
            setShowSearch(false);
          } else {
            openSearchByUser();
          }
        }}
        onGoBack={handleGoBack}
        onGoForward={handleGoForward}
        onJumpPage={(p) => scrollToPage(p, 0, false, true)}
        onZoomIn={() => {
          if (viewMode === 'markdown') {
            setMdScale((s) => clamp(Number((s + 0.1).toFixed(2)), 0.7, 1.8));
            return;
          }
          snapshotScrollAnchor(true);
          setFitWidth(false);
          setFitMode('manual');
          setScale((s) => clamp(Number((s + 0.15).toFixed(2)), 0.45, 3.0));
        }}
        onZoomOut={() => {
          if (viewMode === 'markdown') {
            setMdScale((s) => clamp(Number((s - 0.1).toFixed(2)), 0.7, 1.8));
            return;
          }
          snapshotScrollAnchor(true);
          setFitWidth(false);
          setFitMode('manual');
          setScale((s) => clamp(Number((s - 0.15).toFixed(2)), 0.45, 3.0));
        }}
        onToggleFitWidth={() => {
          snapshotScrollAnchor(true);
          if (fitWidth) {
            setFitWidth(false);
            setFitMode('manual');
            setScale(1.0);
          } else {
            setFitWidth(true);
            setFitMode('width');
            const vp = viewportRef.current;
            if (vp && vp.clientWidth >= 100) {
              setScale(
                computeSpreadFitScale(
                  vp.clientWidth,
                  vp.clientHeight,
                  firstPageWidth,
                  firstPageHeight,
                  pageLayout,
                  'width',
                  extraRotation,
                ),
              );
            }
          }
        }}
        onSetMode={(nextMode) => {
          setMode(nextMode);
          setDraft(null);
          if (nextMode === 'area') showToast('框选模式：在 PDF 上拖动矩形框选公式或图表');
          else if (nextMode === 'note') showToast('便签模式：在 PDF 任意位置点击即可添加便签批注');
        }}
        onChangeAnnotationColor={setDraftColor}
        onChangeAnnotationStyle={setDefaultTextStyle}
        onToggleDarkPaper={() => setDarkPaper((v) => !v)}
        onToggleAutoReload={() => {
          setAutoReload((prev) => {
            const next = !prev;
            showToast(next ? '已开启文档磁盘变更自动热更新' : '已暂停自动热更新（点击刷新按钮可手动重载）');
            return next;
          });
        }}
        onRefreshDocAndAnnotations={handleRefreshDocAndAnnotations}
        onInsertCurrentPage={handleInsertCurrentPage}
      />

      {errorBanner && (
        <div
          style={{
            background: 'var(--bg-danger)',
            color: 'var(--text-danger)',
            padding: '7px 12px',
            fontSize: 12,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            borderBottom: '1px solid var(--border-primary)',
          }}
        >
          <span>{errorBanner}</span>
          <button type="button" className="icon-btn" onClick={() => setErrorBanner(null)}>
            <X size={13} />
          </button>
        </div>
      )}

      {/* Search bar (unified across PDF & Markdown; no autoFocus to avoid focus-without-user-activation warnings) */}
      {showSearch && ((pdfDoc && viewMode === 'reader') || (activeMarkdown && viewMode === 'markdown')) && (() => {
        const hitCount = viewMode === 'markdown' ? mdSearchMatches.length : searchMatches.length;
        const isBusy = viewMode === 'reader' && searching;
        return (
          <div className="search-bar">
            <div className="search-input-wrap">
              <Search size={13} style={{ color: 'var(--text-tertiary)' }} />
              <input
                ref={searchInputRef}
                placeholder={viewMode === 'markdown' ? '在当前 Markdown 中全文搜索...' : '在当前 PDF 中全文搜索...'}
                value={searchQuery}
                onChange={(e) => {
                  setSearchQuery(e.target.value);
                  setActiveMatchIdx(0);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    jumpSearchMatch(e.shiftKey ? -1 : 1);
                  } else if (e.key === 'Escape') {
                    setShowSearch(false);
                  }
                }}
              />
              <span className="search-count">
                {isBusy
                  ? '搜索中...'
                  : searchQuery.trim()
                    ? hitCount > 0
                      ? `${activeMatchIdx + 1} / ${hitCount}`
                      : '0 个结果'
                    : ''}
              </span>
            </div>
            <button type="button" className="icon-btn" disabled={hitCount === 0} onClick={() => jumpSearchMatch(-1)}>
              <ChevronUp size={14} />
            </button>
            <button type="button" className="icon-btn" disabled={hitCount === 0} onClick={() => jumpSearchMatch(1)}>
              <ChevronDown size={14} />
            </button>
            <button type="button" className="icon-btn" onClick={() => setShowSearch(false)}>
              <X size={14} />
            </button>
          </div>
        );
      })()}

      {/* Main content area */}
      <div
        className="main-body"
        ref={mainBodyRef}
        onClick={(e) => {
          if (viewMode === 'markdown' && (e.target as HTMLElement | null)?.closest('.md-viewer-body')) {
            setHoverTranslation(null);
            setOpenCommentFloat(null);
            setOpenQaFloat(null);
          }
        }}
      >
        {viewMode === 'loading' && cachedPreview && (
          <div className="pdf-viewport" style={{ position: 'relative' }}>
            <div className="cached-preview-badge">
              正在恢复第 {cachedPreview.page} 页…
            </div>
            <div className="pdf-page-wrapper" style={{ width: 'calc(100% - 8px)', maxWidth: 820 }}>
              <img
                src={cachedPreview.dataUrl}
                alt={cachedPreview.name}
                className={`pdf-page-canvas ${cachedPreview.darkPaper ? 'dark-paper' : ''}`}
                style={{ width: '100%', height: 'auto', display: 'block' }}
              />
            </div>
          </div>
        )}

        {viewMode === 'loading' && !cachedPreview && (
          <div className="loading-overlay">
            <div style={{ fontWeight: 500 }}>{loadStatus?.label ?? '正在加载 PDF...'}</div>
            <div className="progress-track">
              <div className="progress-fill" style={{ width: `${loadStatus?.progress ?? 40}%` }} />
            </div>
          </div>
        )}

        {viewMode === 'library' && (
          <LibraryView
            bridge={bridge}
            recentDocs={recentDocs}
            workspacePdfs={workspacePdfs}
            workspaceRoot={workspaceRoot}
            availableWorkspaceRoots={availableWorkspaceRoots}
            workspaceScanning={workspaceScanning}
            workspaceScanned={workspaceScanned}
            workspaceSyncing={workspaceSyncing}
            browseResult={browseResult}
            caps={caps}
            hasActiveDoc={Boolean(pdfDoc || activeMarkdown)}
            onBackToDoc={() => {
              cancelInFlightLoad();
              if (activeMarkdown) {
                setViewMode('markdown');
              } else {
                setViewMode('reader');
              }
            }}
            onOpenLocalPath={(p) => void openPdfWithPref(p)}
            onOpenInNewHostTab={(p) => void openPathInHostTab(p)}
            onOpenWorkspaceEntry={handleOpenWorkspaceEntry}
            onScanWorkspace={handleScanWorkspace}
            onSyncSessionWorkspace={() => void handleSyncSessionWorkspace()}
            onOpenRecentDoc={openRecentDoc}
            onOpenLocalFile={openBrowserFile}
            onBrowseDir={handleBrowseDir}
            onOpenSettings={() => setSettingsTab('library')}
            onAttachPdfToChat={(file) => void handleAttachPdfToChat(file)}
            onInsertTextToChat={async (markdown, label) => {
              await addStagedItem({
                id: `lit_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
                kind: 'annotation',
                docId: 'literature',
                docName: label,
                label,
                markdown,
              });
            }}
            onCopyText={copyTextToClipboard}
            showToast={showToast}
          />
        )}

        {viewMode === 'markdown' && activeMarkdown && activeTargetDoc && (
          <MarkdownViewer
            key={activeMarkdown.path}
            file={activeMarkdown}
            docId={activeTargetDoc.docId}
            bridge={bridge}
            qaSettings={qaSettings}
            scale={mdScale}
            darkPaper={darkPaper}
            wideMode={mdWideMode}
            showRaw={mdShowRaw}
            showToc={showToc}
            showBilingual={mdShowBilingual}
            annotations={openAnnotations}
            selectedAnnotationId={selectedAnnotationId}
            searchQuery={showSearch ? searchQuery : ''}
            activeMatchIndex={activeMatchIdx}
            jumpFlashAnnId={mdJumpFlashAnnId}
            canCallServerTools={caps.canCallServerTools}
            canInsertChat={caps.canUpdateModelContext}
            canSendMessage={caps.canSendMessage}
            scrollContainerRef={mdScrollRef}
            onHeadingsParsed={setMdHeadings}
            onProgressChange={handleMdProgress}
            onSearchMatchesChange={setMdSearchMatches}
            onTextSelected={handleTextOrAreaSelected}
            onOpenAnnotationFloat={openMdAnnotation}
            readHoverRef={readMdHoverRef}
            onOpenExternalUrl={handleOpenExternalUrl}
            onOpenRelativeDoc={openMdRelativeDoc}
            onNavigateJump={recordMdJump}
            onCloseToc={closeMdToc}
            onCloseBilingual={closeMdBilingual}
            onInsertToChat={insertMdToChat}
            onCopyContent={copyTextToClipboard}
            onOpenModelSettings={openMdSettings}
            showToast={showToast}
          />
        )}

        {viewMode === 'reader' && pdfDoc && docMeta && (
          <>
            {showToc && (
              <TocDrawer
                outline={outline}
                pdfDoc={pdfDoc}
                numPages={pdfDoc.numPages}
                currentPage={currentPage}
                onClose={() => {
                  snapshotScrollAnchor(true);
                  setShowToc(false);
                }}
                onJumpDest={(dest, url) => {
                  if (url && isSafeExternalUrl(url)) {
                    void handleOpenExternalUrl(url);
                  } else {
                    void handleInternalJump(dest);
                  }
                }}
                onJumpPage={(p) => scrollToPage(p, 0, false, true)}
              />
            )}

            <div
              ref={setViewportNode}
              className={`pdf-viewport ${pageLayout !== 'single' ? 'pdf-viewport-spread' : ''}`}
              onMouseMove={(e) => {
                const pageEl = (e.target as HTMLElement | null)?.closest('.pdf-page-wrapper') as HTMLElement | null;
                const pAttr = pageEl?.getAttribute('data-page-number');
                const page = pAttr ? Number(pAttr) : 0;
                if (page > 0) {
                  lastPdfHoverRef.current = { x: e.clientX, y: e.clientY, page };
                }
              }}
              onMouseLeave={() => {
                lastPdfHoverRef.current = null;
              }}
              onClick={() => {
                setHoverTranslation(null);
                if (draft && !window.getSelection()?.toString().trim()) {
                  setDraft(null);
                  setDraftComment('');
                }
                setOpenCommentFloat(null);
                setOpenQaFloat(null);
              }}
            >
              {buildPageSpreads(pageDims.length, pageLayout).map((pair, spreadIdx) => {
                const docInstanceKey = docMeta.path ? normalizePathKey(docMeta.path) : docMeta.docId;
                const maxCanvasPx = readerSettings.canvasQuality === 'high' ? 6_000_000 : 4_000_000;
                const renderSinglePage = (pNum: number) => {
                  const dim = pageDims[pNum - 1] || { width: 612, height: 792 };
                  return (
                    <PdfPageView
                      key={`${docInstanceKey}_${pNum}`}
                      pdfDoc={pdfDoc}
                      pageNumber={pNum}
                      scale={scale}
                      baseWidth={dim.width}
                      baseHeight={dim.height}
                      extraRotation={extraRotation}
                      maxCanvasPixels={maxCanvasPx}
                      mode={mode}
                      darkPaper={darkPaper}
                      isVisible={activePages.has(pNum)}
                      containerReady={viewportReady}
                      allowRender={firstPagePainted || pNum === initialTargetPage}
                      previewDataUrl={cachedPreview && pNum === cachedPreview.page ? cachedPreview.dataUrl : undefined}
                      annotations={annotationsByPage.get(pNum) ?? []}
                      qaSummaries={qaSummaries}
                      selectedAnnotationId={selectedAnnotationId}
                      searchHighlights={searchByPage.get(pNum) ?? []}
                      activeSearchMatchIndex={activeMatchIdx}
                      flashTopFraction={jumpFlash?.page === pNum ? jumpFlash.topFraction : null}
                      registerPageElement={registerPageElement}
                      onPageDimensions={handlePageDimensions}
                      onPageRendered={handlePageRendered}
                      onRenderError={handlePageRenderError}
                      onTextOrAreaSelected={handleTextOrAreaSelected}
                      onOpenAnnotationFloat={openFloatingForAnnotation}
                      onOpenAnnotationSidebar={handleOpenAnnotationSidebar}
                      onOpenExternalUrl={handleOpenExternalUrl}
                      onInternalJump={handleInternalJump}
                    />
                  );
                };

                if (pageLayout === 'single') {
                  return renderSinglePage(pair[0]);
                }
                return (
                  <div key={`spread_${spreadIdx}_${pair.join('_')}`} className="pdf-spread-row">
                    {pair.map((pNum) => renderSinglePage(pNum))}
                  </div>
                );
              })}
            </div>

            {showLitDrawer && activeLitItem && (
              <ReaderLitDrawer
                item={activeLitItem}
                annotationCount={annotations.length}
                onClose={() => {
                  snapshotScrollAnchor(true);
                  setShowLitDrawer(false);
                }}
                onUpdateStatus={async (readStatus) => {
                  await bridge.litUpdateItem(activeLitItem.id, { readStatus });
                  await refreshActiveLitItem(docMeta.docId);
                }}
                onUpdateRating={async (rating) => {
                  await bridge.litUpdateItem(activeLitItem.id, { rating });
                  await refreshActiveLitItem(docMeta.docId);
                }}
                onToggleStar={async () => {
                  await bridge.litUpdateItem(activeLitItem.id, { starred: !activeLitItem.starred });
                  await refreshActiveLitItem(docMeta.docId);
                }}
                onSaveNote={async (title, content, noteId) => {
                  await bridge.litSaveNote({ itemId: activeLitItem.id, noteId, title, content });
                  showToast('已保存文献笔记');
                  await refreshActiveLitItem(docMeta.docId);
                }}
                onDeleteNote={async (noteId) => {
                  await bridge.litDeleteNote(noteId);
                  await refreshActiveLitItem(docMeta.docId);
                }}
                onSynthesizeAnnotationsNote={async () => {
                  const res = await bridge.exportAnnotationsMarkdown(docMeta.docId, false);
                  await bridge.litSaveNote({
                    itemId: activeLitItem.id,
                    title: `PDF 批注汇总 (${annotations.length} 条)`,
                    content: res.markdown,
                  });
                  showToast('已将 PDF 批注汇总写入文献笔记');
                  await refreshActiveLitItem(docMeta.docId);
                }}
                onCopyText={copyTextToClipboard}
                onInsertTextToChat={async (markdown, label) => {
                  await addStagedItem({
                    id: `lit_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
                    kind: 'annotation',
                    docId: docMeta.docId,
                    docName: label,
                    label,
                    markdown,
                  });
                }}
              />
            )}

            {showNativeTranslate && (
              <NativeTranslateDrawer
                bridge={bridge}
                docMeta={docMeta}
                numPages={pdfDoc.numPages}
                qaSettings={qaSettings}
                readerSettings={readerSettings}
                texLinks={texLinks}
                caps={caps}
                onLinksUpdated={setTexLinks}
                onOpenCompiledPdf={async (pdfPath) => {
                  await openPdfWithPref(pdfPath);
                }}
                onOpenInNewHostTab={(pdfPath) => void openPathInHostTab(pdfPath)}
                onOpenTexFile={async (texPath) => {
                  await handleOpenMarkdownPath(texPath);
                }}
                onOpenSettings={() => {
                  setShowNativeTranslate(false);
                  setSettingsTab('translate');
                }}
                onShowToast={showToast}
                onClose={() => {
                  snapshotScrollAnchor(true);
                  setShowNativeTranslate(false);
                }}
              />
            )}
          </>
        )}

        {showAnnotations && activeTargetDoc && (viewMode === 'reader' || viewMode === 'markdown') && (
          <AnnotationsDrawer
            annotations={annotations}
            selectedAnnotationId={selectedAnnotationId}
            caps={caps}
            canSaveBesidePdf={Boolean(activeTargetDoc.path && caps.canCallServerTools)}
            onClose={() => {
              if (viewMode === 'reader') snapshotScrollAnchor(true);
              setShowAnnotations(false);
            }}
            onSelectAnnotation={(ann) => {
              setSelectedAnnotationId(ann.id);
              if (viewMode === 'markdown') {
                const container = mdScrollRef.current;
                if (container) {
                  setMdBackStack((s) => [...s.slice(-24), container.scrollTop]);
                  setMdForwardStack([]);
                  setMdShowRaw(false);
                  setMdJumpFlashAnnId(ann.id);
                  window.requestAnimationFrame(() => {
                    const target = container.querySelector(`[data-ann-id="${CSS.escape(ann.id)}"]`) ??
                      container.querySelector(`[data-md-block-idx="${Math.max(0, ann.page - 1)}"]`);
                    if (target) scrollToMarkdownTarget(target, 'center');
                  });
                  window.setTimeout(() => setMdJumpFlashAnnId(cur => cur === ann.id ? null : cur), 1600);
                }
                return;
              }
              const topY = ann.rects[0]?.y ?? 0.05;
              scrollToPage(ann.page, topY, true, false);
            }}
            onUpdateAnnotation={handleUpdateAnnotation}
            onAddReply={handleAddReply}
            onDeleteAnnotation={handleDeleteAnnotation}
            onClearAnnotations={handleClearAnnotations}
            onInsertAnnotation={(ann) => {
              const item = createAnnotationChatItem({
                docName: activeTargetDoc.name,
                docPath: activeTargetDoc.path,
                annotation: ann,
              });
              void addStagedItem(item);
            }}
            onOpenQaFloat={(ann) => {
              openFloatingForAnnotation(ann, 'qa', {
                x: Math.round(window.innerWidth * 0.45),
                y: Math.round(window.innerHeight * 0.25),
              });
            }}
            onCopyAnnotation={(ann) => {
              const item = createAnnotationChatItem({
                docName: activeTargetDoc.name,
                docPath: activeTargetDoc.path,
                annotation: ann,
              });
              void copyTextToClipboard(item.markdown, '已复制批注引用（可直接 Ctrl+V 粘贴到任意对话）');
            }}
            onSendAnnotation={async (ann) => {
              try {
                const item = createAnnotationChatItem({
                  docName: activeTargetDoc.name,
                  docPath: activeTargetDoc.path,
                  annotation: ann,
                });
                const attachedTempSnapshot = Boolean(
                  ann.hasSnapshot && caps.canUpdateModelContext && caps.supportsResourceLinks,
                );
                if (attachedTempSnapshot) {
                  await pushContextToHost([item]);
                }
                const ok = await bridge.sendMessage(
                  `${item.markdown}\n\n请帮我结合这段文档内容和我的批注进行分析解答。`,
                );
                if (ok && attachedTempSnapshot) {
                  await pushContextToHost([]);
                }
                showToast(ok ? '已直接发送到对话' : '发送失败（当前视图不支持直接发消息）');
              } catch (err) {
                showToast(`发送失败：${err instanceof Error ? err.message : String(err)}`);
              }
            }}
            onInsertAll={() => {
              if (openAnnotations.length === 0) {
                showToast('当前没有待处理的批注');
                return;
              }
              const item = createAllAnnotationsChatItem({
                docId: activeTargetDoc.docId,
                docName: activeTargetDoc.name,
                docPath: activeTargetDoc.path,
                annotations: openAnnotations,
              });
              void addStagedItem(item);
            }}
            onExportMarkdown={async (saveBesidePdf) => {
              try {
                if (caps.canCallServerTools) {
                  const res = await bridge.exportAnnotationsMarkdown(activeTargetDoc.docId, saveBesidePdf);
                  const msg = res.savedPath
                    ? `已导出至 ${res.savedPath} 并复制 Markdown`
                    : res.saveError
                      ? `写入文件失败（${res.saveError}），已复制 Markdown`
                      : '已复制全部批注 Markdown';
                  await copyTextToClipboard(res.markdown, msg);
                } else {
                  const item = createAllAnnotationsChatItem({
                    docId: activeTargetDoc.docId,
                    docName: activeTargetDoc.name,
                    docPath: activeTargetDoc.path,
                    annotations,
                  });
                  await copyTextToClipboard(item.markdown, '已复制全部批注 Markdown');
                }
              } catch (err) {
                showToast(`导出失败：${err instanceof Error ? err.message : String(err)}`);
              }
            }}
          />
        )}

        {showQaHub && (
          <QaHubDrawer
            bridge={bridge}
            currentDocId={activeTargetDoc?.docId}
            currentDocName={activeTargetDoc?.name}
            settings={qaSettings}
            onOpenSettings={() => {
              setShowQaHub(false);
              setSettingsTab('qa');
            }}
            onJumpToThread={(t) => void handleJumpToQaThread(t)}
            onClose={() => {
              snapshotScrollAnchor(true);
              setShowQaHub(false);
            }}
            onShowToast={showToast}
          />
        )}

        {settingsTab && (
          <SettingsDrawer
            bridge={bridge}
            caps={caps}
            initialTab={settingsTab}
            readerSettings={readerSettings}
            qaSettings={qaSettings}
            onReaderSettingsSaved={(next) => {
              setReaderSettings(next);
              setPageLayout(next.pageLayout);
              setFitMode(next.fitMode);
              setFitWidth(next.fitMode !== 'manual');
              setDarkPaper(next.darkPaper);
              setAutoReload(next.autoReload);
            }}
            onQaSettingsSaved={setQaSettings}
            onShowToast={showToast}
            onClose={() => {
              snapshotScrollAnchor(true);
              setSettingsTab(null);
            }}
          />
        )}

        {/* Transient toast inside .main-body */}
        {toast && <div className="toast">{toast}</div>}
      </div>

      {/* Dual Independent Floating Popovers (Comment 💬 & Multi-Turn AI Q&A ✨) */}
      {(viewMode === 'reader' || viewMode === 'markdown') && activeTargetDoc && openCommentFloat && (() => {
        const ann = annotations.find((a) => a.id === openCommentFloat.annotationId);
        if (!ann) return null;
        return (
          <CommentFloatingPopover
            annotation={ann}
            anchor={openCommentFloat.anchor}
            dualMode={Boolean(openQaFloat && openQaFloat.annotationId === ann.id)}
            caps={caps}
            onClose={() => {
              setOpenCommentFloat(null);
              if (!openQaFloat && !showAnnotations) setSelectedAnnotationId(null);
            }}
            onOpenSidebar={handleOpenAnnotationSidebar}
            onOpenQaAlso={() => {
              setOpenQaFloat({ annotationId: ann.id, anchor: openCommentFloat.anchor });
              void loadQaThreadForAnnotation(ann);
            }}
            onUpdateAnnotation={handleUpdateAnnotation}
            onAddReply={handleAddReply}
            onDeleteAnnotation={handleDeleteAnnotation}
            onInsertAnnotation={(targetAnn) => {
              const item = createAnnotationChatItem({
                docName: activeTargetDoc.name,
                docPath: activeTargetDoc.path,
                annotation: targetAnn,
              });
              void addStagedItem(item);
            }}
            onCopyAnnotation={(targetAnn) => {
              const item = createAnnotationChatItem({
                docName: activeTargetDoc.name,
                docPath: activeTargetDoc.path,
                annotation: targetAnn,
              });
              void copyTextToClipboard(item.markdown, '已复制批注引用（可直接粘贴到任意对话）');
            }}
          />
        );
      })()}

      {viewMode === 'reader' && docMeta && openQaFloat && (() => {
        const ann = annotations.find((a) => a.id === openQaFloat.annotationId);
        if (!ann) return null;
        const thread = activeQaThread?.annotationId === ann.id ? activeQaThread : null;
        return (
          <QaFloatingPopover
            docId={docMeta.docId}
            annotation={ann}
            thread={thread}
            snapshotDataUrl={openQaFloat.snipDataUrl}
            anchor={openQaFloat.anchor}
            dualMode={Boolean(openCommentFloat && openCommentFloat.annotationId === ann.id)}
            asking={qaAsking}
            caps={caps}
            qaSettings={qaSettings}
            routeOverride={qaRouteOverride}
            onChangeRouteOverride={setQaRouteOverride}
            onAskQuestion={(q) => handleAskQaQuestion(ann, q)}
            onDeleteMessage={async (messageId) => {
              const res = await bridge.deleteQaMessage({
                docId: docMeta.docId,
                annotationId: ann.id,
                messageId,
              });
              setActiveQaThread(res.thread);
              setQaSummaries(res.summaries);
            }}
            onClearThread={async () => {
              const res = await bridge.deleteQaMessage({
                docId: docMeta.docId,
                annotationId: ann.id,
              });
              setActiveQaThread(null);
              setQaSummaries(res.summaries);
              showToast('已清空该处多轮 AI 问答记录');
            }}
            onOpenSettings={() => {
              setShowAnnotations(false);
              setShowLitDrawer(false);
              setShowQaHub(false);
              setSettingsTab('qa');
            }}
            onOpenSidebar={handleOpenAnnotationSidebar}
            onInsertThreadToChat={(t) => {
              const transcript = t.messages
                .map((m) => `**${m.role === 'user' ? '我' : m.model || 'AI'}**：${m.content}`)
                .join('\n\n');
              const markdown = `📄 ${t.docName}（第 ${t.page} 页）\n${t.quote ? `> ${t.quote}\n\n` : ''}${transcript}`;
              void addStagedItem({
                id: `qa_${t.id}_${t.messages.length}`,
                kind: 'annotation',
                docId: t.docId,
                docName: t.docName,
                docPath: t.docPath,
                page: t.page,
                quote: t.quote,
                label: `AI问答 p.${t.page}`,
                markdown,
              });
            }}
            onCopyThread={(t) => {
              const transcript = t.messages
                .map((m) => `${m.role === 'user' ? '【问】' : `【${m.model || 'AI'}】`}\n${m.content}`)
                .join('\n\n');
              const txt = `${t.docName} · 第 ${t.page} 页\n${t.quote ? `摘录：${t.quote}\n\n` : ''}${transcript}`;
              void copyTextToClipboard(txt, '已复制本处全部多轮 AI 问答记录');
            }}
            onClose={() => setOpenQaFloat(null)}
          />
        );
      })()}

      {/* Hover + Shift Paragraph Translation Card */}
      {hoverTranslation && (
        <div
          className="hover-translate-card"
          style={{ left: hoverTranslation.left, top: hoverTranslation.top }}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="hover-translate-head">
            <span>段落译文</span>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}>
              {!hoverTranslation.loading && (
                <button
                  type="button"
                  className="comment-micro-close"
                  title="复制译文"
                  aria-label="复制译文"
                  onClick={() => void copyTextToClipboard(hoverTranslation.translated, '已复制段落译文')}
                >
                  <Copy size={12} />
                </button>
              )}
              <button
                type="button"
                className="comment-micro-close"
                title="关闭"
                aria-label="关闭"
                onClick={() => setHoverTranslation(null)}
              >
                <X size={13} />
              </button>
            </div>
          </div>
          <div className="hover-translate-body">
            {hoverTranslation.loading ? '正在翻译段落...' : hoverTranslation.translated}
          </div>
        </div>
      )}

      {/* Minimal Keyboard-Driven Floating Comment Popover */}
      {draft && activeTargetDoc && (
        <div
          className="draft-minimal-popover"
          style={popoverStyle}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="draft-minimal-top">
            <span className="pop-color-dot" style={{ background: COLOR_HEX[draftColor] }} />
            <textarea
              ref={draftTextareaRef}
              className="borderless-textarea"
              rows={1}
              placeholder="输入评论（可留空）..."
              value={draftComment}
              onChange={(e) => setDraftComment(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === 'Escape') {
                  e.preventDefault();
                  setDraft(null);
                  setDraftComment('');
                  window.getSelection()?.removeAllRanges();
                  return;
                }
                if (e.key === 'Enter') {
                  e.preventDefault();
                  if (e.ctrlKey || e.metaKey) {
                    void saveDraftAnnotation({ alsoInsertToChat: true });
                  } else if (e.shiftKey) {
                    void insertDraftOnlyToChat();
                  } else {
                    void saveDraftAnnotation();
                  }
                }
              }}
            />
          </div>
          <div className="draft-kbd-hints">
            <span><b>Enter</b> 保存</span>
            <span><b>Ctrl+Enter</b> 保存并插入</span>
            <span><b>Shift+Enter</b> 仅插入</span>
            <span><b>Esc</b> 取消</span>
          </div>
        </div>
      )}
    </div>
  );
};
