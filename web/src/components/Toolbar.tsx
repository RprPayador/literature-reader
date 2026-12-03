import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  BookMarked,
  BookOpen,
  ChevronLeft,
  ChevronRight,
  Code2,
  Columns2,
  Eye,
  FolderOpen,
  Highlighter,
  Languages,
  ListTree,
  Maximize2,
  MessageSquarePlus,
  MessageSquareText,
  Moon,
  Paperclip,
  Plus,
  RefreshCw,
  RotateCw,
  Search,
  Send,
  Settings,
  Sparkles,
  Square,
  SquareDashedMousePointer,
  StickyNote,
  Strikethrough,
  Sun,
  Underline,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type {
  AnnotationColor,
  AnnotationStyle,
  PageLayoutMode,
  PdfFitMode,
  TexLinksSummary,
} from '../../../src/types.js';
import type { HostCapabilitiesSummary } from '../mcpBridge.js';
import { COLOR_HEX } from './Drawers.js';

export type InteractionMode = 'select' | 'area' | 'note';

interface ToolbarProps {
  hasDoc: boolean;
  docKind?: 'pdf' | 'md';
  currentDocId?: string;
  docName: string;
  currentPage: number;
  numPages: number;
  mdProgressPct?: number;
  mdSectionCount?: number;
  showMdRaw?: boolean;
  mdWideMode?: boolean;
  scale: number;
  fitWidth: boolean;
  fitMode?: PdfFitMode;
  pageLayout?: PageLayoutMode;
  extraRotation?: 0 | 90 | 180 | 270;
  mode: InteractionMode;
  annotationColor?: AnnotationColor;
  annotationStyle?: AnnotationStyle;
  darkPaper: boolean;
  showToc: boolean;
  hasToc: boolean;
  showAnnotations: boolean;
  showQaHub?: boolean;
  qaCount?: number;
  hasLitItem?: boolean;
  showLitDrawer?: boolean;
  showBilingual?: boolean;
  showSettings?: boolean;
  texLinks?: TexLinksSummary | null;
  showSearch: boolean;
  annotationCount: number;
  canGoBack: boolean;
  canGoForward: boolean;
  autoReload: boolean;
  isWatchingFile: boolean;
  isReloading: boolean;
  caps: HostCapabilitiesSummary;
  hideDocTitle?: boolean;
  hideLibraryBtn?: boolean;
  onOpenLibrary: () => void;
  onNewTab?: () => void;
  onToggleToc: () => void;
  onToggleAnnotations: () => void;
  onToggleQaHub?: () => void;
  onToggleLitDrawer?: () => void;
  onToggleBilingual?: () => void;
  onToggleSettings?: () => void;
  onToggleMdRaw?: () => void;
  onToggleMdWideMode?: () => void;
  onScrollToTop?: () => void;
  onCyclePageLayout?: () => void;
  onCycleFitMode?: () => void;
  onRotateCw?: () => void;
  onOpenLinkedPdf?: (pdfPath: string, docId?: string) => void;
  onAttachPdfToChat?: () => void;
  onToggleSearch: () => void;
  onGoBack: () => void;
  onGoForward: () => void;
  onJumpPage: (page: number) => void;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onToggleFitWidth: () => void;
  onSetMode: (mode: InteractionMode) => void;
  onChangeAnnotationColor?: (color: AnnotationColor) => void;
  onChangeAnnotationStyle?: (style: AnnotationStyle) => void;
  onToggleDarkPaper: () => void;
  onToggleAutoReload: () => void;
  onRefreshDocAndAnnotations: () => void;
  onInsertCurrentPage: () => void;
}

export const Toolbar: React.FC<ToolbarProps> = ({
  hasDoc,
  docKind = 'pdf',
  currentDocId,
  docName,
  currentPage,
  numPages,
  mdProgressPct = 0,
  mdSectionCount = 0,
  showMdRaw = false,
  mdWideMode = false,
  scale,
  fitWidth,
  fitMode = 'width',
  pageLayout = 'single',
  extraRotation = 0,
  mode,
  annotationColor = 'yellow',
  annotationStyle = 'highlight',
  darkPaper,
  showToc,
  hasToc,
  showAnnotations,
  showQaHub,
  qaCount = 0,
  hasLitItem,
  showLitDrawer,
  showBilingual,
  showSettings,
  texLinks,
  showSearch,
  annotationCount,
  canGoBack,
  canGoForward,
  autoReload,
  isWatchingFile,
  isReloading,
  caps,
  hideDocTitle = false,
  hideLibraryBtn = false,
  onOpenLibrary,
  onNewTab,
  onToggleToc,
  onToggleAnnotations,
  onToggleQaHub,
  onToggleLitDrawer,
  onToggleBilingual,
  onToggleSettings,
  onToggleMdRaw,
  onToggleMdWideMode,
  onScrollToTop,
  onCyclePageLayout,
  onCycleFitMode,
  onRotateCw,
  onOpenLinkedPdf,
  onAttachPdfToChat,
  onToggleSearch,
  onGoBack,
  onGoForward,
  onJumpPage,
  onZoomIn,
  onZoomOut,
  onToggleFitWidth,
  onSetMode,
  onChangeAnnotationColor,
  onChangeAnnotationStyle,
  onToggleDarkPaper,
  onToggleAutoReload,
  onRefreshDocAndAnnotations,
  onInsertCurrentPage,
}) => {
  const [pageDraft, setPageDraft] = useState(String(currentPage));
  const [showStyleMenu, setShowStyleMenu] = useState(false);
  const [styleMenuPos, setStyleMenuPos] = useState<{ left: number; top: number }>({ left: 10, top: 44 });
  const styleBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    setPageDraft(String(currentPage));
  }, [currentPage]);

  useEffect(() => {
    if (!showStyleMenu) return;
    const onDocDown = (ev: MouseEvent) => {
      const target = ev.target as HTMLElement | null;
      if (target?.closest('.toolbar-style-menu') || styleBtnRef.current?.contains(target)) {
        return;
      }
      setShowStyleMenu(false);
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') setShowStyleMenu(false);
    };
    window.addEventListener('mousedown', onDocDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDocDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [showStyleMenu]);

  const submitPage = () => {
    const parsed = parseInt(pageDraft, 10);
    if (!Number.isNaN(parsed) && parsed >= 1 && parsed <= numPages) {
      onJumpPage(parsed);
    } else {
      setPageDraft(String(currentPage));
    }
  };

  return (
    <div className="toolbar">
      {/* Left: File switcher / New Tab + TOC + Nav history + Page jump */}
      <div className="toolbar-group">
        {!hideLibraryBtn && (
          <>
            <button className="icon-btn" onClick={onOpenLibrary} title="文献库 / 打开或切换 PDF">
              <FolderOpen size={15} />
            </button>
            {onNewTab && (
              <button className="icon-btn" onClick={onNewTab} title="多开更多 PDF 标签">
                <Plus size={14} />
              </button>
            )}
          </>
        )}

        {hasDoc && (
          <>
            {!hideDocTitle && (
              <span className="doc-title-pill" title={docName}>
                {docName}
              </span>
            )}

            <button
              className={`icon-btn ${showToc ? 'active' : ''}`}
              onClick={onToggleToc}
              title={
                docKind === 'md'
                  ? hasToc
                    ? `目录大纲 (${mdSectionCount} 节)`
                    : '目录大纲 (当前文档无标题)'
                  : hasToc
                    ? '目录大纲 (TOC)'
                    : '目录大纲 (当前 PDF 无书签)'
              }
            >
              <ListTree size={15} />
            </button>

            <div className="toolbar-sep" />

            <button
              className="icon-btn"
              disabled={!canGoBack}
              onClick={onGoBack}
              title="后退到上一个跳转位置 (Alt+←)"
            >
              <ArrowLeft size={14} />
            </button>
            <button
              className="icon-btn"
              disabled={!canGoForward}
              onClick={onGoForward}
              title="前进 (Alt+→)"
            >
              <ArrowRight size={14} />
            </button>

            {docKind === 'md' ? (
              <button
                type="button"
                className="zoom-label"
                onClick={onScrollToTop}
                title="阅读进度（点击回到顶部）"
              >
                {Math.round(mdProgressPct)}%
              </button>
            ) : (
              <div className="page-jump">
                <button
                  className="icon-btn"
                  disabled={currentPage <= 1}
                  onClick={() => onJumpPage(currentPage - 1)}
                  title="上一页"
                >
                  <ChevronLeft size={14} />
                </button>
                <input
                  className="page-input"
                  value={pageDraft}
                  onChange={(e) => setPageDraft(e.target.value)}
                  onBlur={submitPage}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      submitPage();
                      (e.target as HTMLInputElement).blur();
                    }
                  }}
                  aria-label="当前页码"
                />
                <span>/ {numPages}</span>
                <button
                  className="icon-btn"
                  disabled={currentPage >= numPages}
                  onClick={() => onJumpPage(currentPage + 1)}
                  title="下一页"
                >
                  <ChevronRight size={14} />
                </button>
              </div>
            )}
          </>
        )}
      </div>

      {/* Right: Zoom + Modes + Search + Dark paper + Insert Page + Annotations */}
      {hasDoc && (
        <div className="toolbar-group">
          {docKind === 'pdf' && (
            <>
              <button className="icon-btn" onClick={onZoomOut} title="缩小">
                <ZoomOut size={14} />
              </button>
              <span
                className="zoom-label"
                onClick={onCycleFitMode ?? onToggleFitWidth}
                title={
                  fitMode === 'page'
                    ? '适应整页'
                    : fitWidth
                      ? '适应宽度'
                      : '固定比例'
                }
              >
                {Math.round(scale * 100)}%
              </span>
              <button className="icon-btn" onClick={onZoomIn} title="放大">
                <ZoomIn size={14} />
              </button>
              <button
                className={`icon-btn ${fitWidth ? 'active' : ''}`}
                onClick={onCycleFitMode ?? onToggleFitWidth}
                title={fitMode === 'page' ? '整页适应' : '宽度适应'}
              >
                <Maximize2 size={13} />
              </button>

              {onCyclePageLayout && (
                <button
                  className={`icon-btn ${pageLayout !== 'single' ? 'active' : ''}`}
                  onClick={onCyclePageLayout}
                  title={
                    pageLayout === 'single'
                      ? '单页视图（点击切换双页）'
                      : pageLayout === 'double'
                        ? '双页视图（点击切换封面双页）'
                        : '封面双页（点击切回单页）'
                  }
                >
                  {pageLayout === 'single' ? (
                    <Square size={13} />
                  ) : pageLayout === 'double' ? (
                    <Columns2 size={14} />
                  ) : (
                    <BookOpen size={14} />
                  )}
                </button>
              )}

              {onRotateCw && (
                <button
                  className={`icon-btn ${extraRotation !== 0 ? 'active' : ''}`}
                  onClick={onRotateCw}
                  title={`顺时针旋转 90°${extraRotation ? ` (${extraRotation}°)` : ''}`}
                >
                  <RotateCw size={13} />
                </button>
              )}

              <div className="toolbar-sep" />
            </>
          )}

          <button
            className={`icon-btn ${mode === 'select' ? 'active' : ''}`}
            onClick={() => onSetMode('select')}
            title={docKind === 'md' ? '划词批注' : '划词高亮 / 右键框选'}
          >
            <Highlighter size={14} />
          </button>
          {(onChangeAnnotationColor || onChangeAnnotationStyle) && (
            <button
              ref={styleBtnRef}
              type="button"
              className="toolbar-style-trigger"
              title="预设标注颜色与样式"
              onClick={() => {
                const rect = styleBtnRef.current?.getBoundingClientRect();
                if (rect) {
                  setStyleMenuPos({
                    left: Math.max(8, Math.min(window.innerWidth - 184, rect.left)),
                    top: Math.min(window.innerHeight - 110, rect.bottom + 4),
                  });
                }
                setShowStyleMenu((v) => !v);
              }}
            >
              <span className="toolbar-style-dot" style={{ background: COLOR_HEX[annotationColor] }} />
              {annotationStyle === 'underline' ? (
                <Underline size={11} />
              ) : annotationStyle === 'strike' ? (
                <Strikethrough size={11} />
              ) : (
                <Highlighter size={11} />
              )}
            </button>
          )}
          {docKind === 'pdf' && (
            <>
              <button
                className={`icon-btn ${mode === 'area' ? 'active' : ''}`}
                onClick={() => onSetMode(mode === 'area' ? 'select' : 'area')}
                title="框选区域（或直接右键拖拽）"
              >
                <SquareDashedMousePointer size={14} />
              </button>
              <button
                className={`icon-btn ${mode === 'note' ? 'active' : ''}`}
                onClick={() => onSetMode(mode === 'note' ? 'select' : 'note')}
                title="添加便签"
              >
                <StickyNote size={14} />
              </button>
            </>
          )}
          {docKind === 'md' && onToggleMdRaw && (
            <button
              className={`icon-btn ${showMdRaw ? 'active' : ''}`}
              onClick={onToggleMdRaw}
              title={showMdRaw ? '切换为排版预览' : '查看 Markdown 源码'}
            >
              {showMdRaw ? <Eye size={14} /> : <Code2 size={14} />}
            </button>
          )}

          {showStyleMenu && (
            <div className="toolbar-style-menu" style={{ left: styleMenuPos.left, top: styleMenuPos.top }}>
              {onChangeAnnotationColor && (
                <div className="toolbar-style-row">
                  {(Object.keys(COLOR_HEX) as AnnotationColor[]).map((c) => (
                    <button
                      key={c}
                      type="button"
                      className={`color-swatch ${annotationColor === c ? 'selected' : ''}`}
                      style={{ background: COLOR_HEX[c] }}
                      title={`颜色: ${c}`}
                      onClick={() => onChangeAnnotationColor(c)}
                    />
                  ))}
                </div>
              )}
              {onChangeAnnotationStyle && (
                <div className="toolbar-style-row">
                  {(
                    [
                      ['highlight', '高亮', <Highlighter key="h" size={12} />],
                      ['underline', '下划线', <Underline key="u" size={12} />],
                      ['strike', '删除线', <Strikethrough key="s" size={12} />],
                    ] as Array<[AnnotationStyle, string, React.ReactNode]>
                  ).map(([s, label, icon]) => (
                    <button
                      key={s}
                      type="button"
                      className={`mini-btn ${annotationStyle === s ? 'accent' : ''}`}
                      title={label}
                      onClick={() => {
                        onChangeAnnotationStyle(s);
                        setShowStyleMenu(false);
                      }}
                    >
                      {icon} {label}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          <div className="toolbar-sep" />

          <button
            className={`icon-btn ${showSearch ? 'active' : ''}`}
            onClick={onToggleSearch}
            title="全文搜索 (Ctrl+F)"
          >
            <Search size={14} />
          </button>

          {onToggleBilingual && caps.canCallServerTools && (
            <button
              className={`icon-btn ${showBilingual ? 'active' : ''}`}
              onClick={onToggleBilingual}
              title={docKind === 'md' ? '双语对照翻译' : '原生 TeX 翻译'}
            >
              <Languages size={14} />
            </button>
          )}

          {docKind === 'pdf' && onOpenLinkedPdf && texLinks?.isTranslatedDoc && texLinks.originalPdfPath && (
            <button
              type="button"
              className="toolbar-link-pill"
              onClick={() => onOpenLinkedPdf(texLinks.originalPdfPath!, texLinks.originalDocId)}
              title="切换原版 PDF"
            >
              原版
            </button>
          )}

          {docKind === 'pdf' &&
            onOpenLinkedPdf &&
            texLinks?.builds
              ?.filter((b) => !currentDocId || b.compiledDocId !== currentDocId)
              .slice(0, 2)
              .map((b) => (
                <button
                  key={`${b.mode}-${b.updatedAt}`}
                  type="button"
                  className="toolbar-link-pill"
                  onClick={() => onOpenLinkedPdf(b.pdfPath, b.compiledDocId)}
                  title={b.mode === 'bilingual' ? '打开双语译版' : '打开纯中文版'}
                >
                  {b.mode === 'bilingual' ? '双语' : '中译'}
                </button>
              ))}

          <button
            className={`icon-btn ${darkPaper ? 'active' : ''}`}
            onClick={onToggleDarkPaper}
            title={darkPaper ? '浅色纸面' : '暗色护眼'}
          >
            {darkPaper ? <Sun size={14} /> : <Moon size={14} />}
          </button>

          <button
            className="icon-btn"
            onClick={onInsertCurrentPage}
            title={caps.canUpdateModelContext
              ? (docKind === 'md' ? '插入全文摘要到对话' : '插入当前页内容到对话')
              : (docKind === 'md' ? '复制 Markdown 摘录' : '复制本页摘录')}
          >
            <MessageSquarePlus size={14} />
          </button>

          {onAttachPdfToChat && (
            <button
              className="icon-btn"
              onClick={onAttachPdfToChat}
              title={caps.canUpdateModelContext
                ? (docKind === 'md' ? '附加文档到对话' : '附加 PDF 到对话')
                : '复制文档引用'}
            >
              <Paperclip size={13} />
            </button>
          )}

          {caps.canCallServerTools && (
            <button
              className={`icon-btn ${autoReload && isWatchingFile ? 'watching' : ''}`}
              onClick={onRefreshDocAndAnnotations}
              onContextMenu={(e) => {
                e.preventDefault();
                onToggleAutoReload();
              }}
              title="刷新重载（右键切换自动热更）"
            >
              <RefreshCw size={13} className={isReloading ? 'spin-icon' : undefined} />
              {autoReload && isWatchingFile && <span className="watch-live-dot" />}
            </button>
          )}

          {docKind === 'pdf' && hasLitItem && onToggleLitDrawer && (
            <button
              className={`icon-btn ${showLitDrawer ? 'active' : ''}`}
              onClick={onToggleLitDrawer}
              title="文献笔记"
            >
              <BookMarked size={14} />
            </button>
          )}

          {onToggleQaHub && (
            <button
              className={`icon-btn ${showQaHub ? 'active' : ''}`}
              onClick={onToggleQaHub}
              title="问答记录"
            >
              <Sparkles size={14} style={{ color: showQaHub ? undefined : '#6366f1' }} />
              {qaCount > 0 && <span className="badge-count qa">{qaCount}</span>}
            </button>
          )}

          <button
            className={`icon-btn ${showAnnotations ? 'active' : ''}`}
            onClick={onToggleAnnotations}
            title="批注"
          >
            <MessageSquareText size={14} />
            {annotationCount > 0 && <span className="badge-count">{annotationCount}</span>}
          </button>

          {onToggleSettings && (
            <button
              className={`icon-btn ${showSettings ? 'active' : ''}`}
              onClick={onToggleSettings}
              title="设置"
            >
              <Settings size={14} />
            </button>
          )}
        </div>
      )}

      {!hasDoc && (
        <div className="toolbar-group">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontWeight: 600 }}>
            <BookOpen size={15} /> PDF Reader
          </span>
          {onToggleQaHub && caps.canCallServerTools && (
            <button
              className={`mini-btn ${showQaHub ? 'accent' : ''}`}
              style={{ marginLeft: 8 }}
              onClick={onToggleQaHub}
              title="问答记录"
            >
              <Sparkles size={12} /> 问答库
            </button>
          )}
          {onToggleSettings && (
            <button
              className={`icon-btn ${showSettings ? 'active' : ''}`}
              onClick={onToggleSettings}
              title="设置"
            >
              <Settings size={14} />
            </button>
          )}
        </div>
      )}
    </div>
  );
};

export { Send };
