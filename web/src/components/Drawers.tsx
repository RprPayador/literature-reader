import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import {
  ArrowUp,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  FileText,
  Folder,
  FolderOpen,
  MessageSquarePlus,
  Paperclip,
  Pencil,
  RotateCcw,
  Send,
  Settings,
  Sparkles,
  Star,
  StickyNote,
  Trash2,
  Upload,
  User,
  X,
} from 'lucide-react';
import { attachPdfDragData } from '../tabState.js';
import type {
  AnnotationColor,
  AnnotationStatus,
  AnnotationStyle,
  LitItemDetail,
  LitReadStatus,
  PdfAnnotation,
  PdfDocumentRecord,
  WorkspacePdfEntry,
} from '../../../src/types.js';
import type { BrowseDirectoryResult, HostCapabilitiesSummary, McpBridge } from '../mcpBridge.js';
import { LiteratureView } from './LiteratureView.js';
import { WorkspaceTree } from './WorkspaceTree.js';

export const COLOR_HEX: Record<AnnotationColor, string> = {
  yellow: '#F2B830',
  green: '#34B88A',
  blue: '#4F8EF7',
  pink: '#EF627E',
  purple: '#8C6FF7',
};

const STYLE_LABELS: Record<AnnotationStyle, string> = {
  highlight: '高亮',
  underline: '下划线',
  strike: '删除线',
  area: '框选',
  note: '便签',
};

function formatBytes(bytes: number): string {
  if (!bytes) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

// ============================================================================
// 1. Outline / TOC Drawer
// ============================================================================

export interface OutlineNode {
  title: string;
  dest: string | unknown[] | null;
  url: string | null;
  items: OutlineNode[];
}

interface TocDrawerProps {
  outline: OutlineNode[];
  pdfDoc?: PDFDocumentProxy | null;
  numPages?: number;
  currentPage?: number;
  onClose: () => void;
  onJumpDest: (dest: string | unknown[] | null, url: string | null) => void;
  onJumpPage?: (page: number) => void;
}

const TocTreeItem: React.FC<{
  node: OutlineNode;
  depth: number;
  onJumpDest: (dest: string | unknown[] | null, url: string | null) => void;
}> = ({ node, depth, onJumpDest }) => {
  const [expanded, setExpanded] = useState(depth < 1);
  const hasChildren = node.items && node.items.length > 0;

  return (
    <div>
      <div
        className="toc-item"
        style={{ paddingLeft: 6 + depth * 14 }}
        onClick={() => onJumpDest(node.dest, node.url)}
        title={node.title}
      >
        {hasChildren ? (
          <span
            onClick={(e) => {
              e.stopPropagation();
              setExpanded((v) => !v);
            }}
            style={{ display: 'inline-flex', color: 'var(--text-tertiary)' }}
          >
            {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          </span>
        ) : (
          <span style={{ width: 13, display: 'inline-block' }} />
        )}
        <span className="toc-label">{node.title || '（无标题）'}</span>
      </div>
      {hasChildren &&
        expanded &&
        node.items.map((child, idx) => (
          <TocTreeItem key={`${depth}-${idx}-${child.title}`} node={child} depth={depth + 1} onJumpDest={onJumpDest} />
        ))}
    </div>
  );
};

const LazyThumbnailItem: React.FC<{
  pdfDoc: PDFDocumentProxy;
  pageNumber: number;
  isCurrent: boolean;
  isVisible: boolean;
  registerEl: (page: number, el: HTMLButtonElement | null) => void;
  onSelect: (page: number) => void;
}> = ({ pdfDoc, pageNumber, isCurrent, isVisible, registerEl, onSelect }) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [rendered, setRendered] = useState(false);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    if (!isVisible) {
      if (canvas.width > 0) {
        canvas.width = 0;
        canvas.height = 0;
      }
      setRendered(false);
      return;
    }

    let cancelled = false;
    let renderTask: { cancel: () => void; promise: Promise<void> } | null = null;

    const run = async () => {
      try {
        const page = await pdfDoc.getPage(pageNumber);
        if (cancelled) return;
        const baseVp = page.getViewport({ scale: 1 });
        const thumbScale = 112 / (baseVp.width || 612);
        const vp = page.getViewport({ scale: thumbScale });
        canvas.width = Math.max(1, Math.round(vp.width));
        canvas.height = Math.max(1, Math.round(vp.height));
        const ctx = canvas.getContext('2d', { alpha: false });
        if (!ctx) return;
        renderTask = page.render({ canvas, canvasContext: ctx, viewport: vp } as never) as unknown as {
          cancel: () => void;
          promise: Promise<void>;
        };
        await renderTask.promise;
        if (!cancelled) setRendered(true);
      } catch {
        // Ignore cancelled thumbnail render
      }
    };

    void run();
    return () => {
      cancelled = true;
      try {
        renderTask?.cancel();
      } catch {
        // ignore
      }
    };
  }, [pdfDoc, pageNumber, isVisible]);

  return (
    <button
      ref={(el) => registerEl(pageNumber, el)}
      type="button"
      data-thumb-page={pageNumber}
      className={`thumb-card ${isCurrent ? 'active' : ''}`}
      onClick={() => onSelect(pageNumber)}
    >
      <div className="thumb-canvas-box">
        <canvas ref={canvasRef} className={`thumb-canvas ${rendered ? 'ready' : ''}`} />
      </div>
      <span className="thumb-page-num">{pageNumber}</span>
    </button>
  );
};

export const TocDrawer: React.FC<TocDrawerProps> = ({
  outline,
  pdfDoc,
  numPages = 0,
  currentPage = 1,
  onClose,
  onJumpDest,
  onJumpPage,
}) => {
  const [subTab, setSubTab] = useState<'outline' | 'thumbs'>(outline.length > 0 ? 'outline' : 'thumbs');
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const elMapRef = useRef<Map<number, HTMLButtonElement>>(new Map());
  const [visibleThumbs, setVisibleThumbs] = useState<Set<number>>(() => new Set([1, 2, 3, 4]));

  const registerThumbEl = React.useCallback((page: number, el: HTMLButtonElement | null) => {
    if (el) elMapRef.current.set(page, el);
    else elMapRef.current.delete(page);
  }, []);

  useEffect(() => {
    if (subTab !== 'thumbs' || !scrollRef.current || !pdfDoc || numPages <= 0) return;
    const root = scrollRef.current;
    const vis = new Set<number>([Math.max(1, currentPage)]);
    const observer = new IntersectionObserver(
      (entries) => {
        let changed = false;
        for (const ent of entries) {
          const p = Number((ent.target as HTMLElement).dataset.thumbPage || 0);
          if (!p) continue;
          if (ent.isIntersecting) {
            if (!vis.has(p)) {
              vis.add(p);
              changed = true;
            }
          } else if (vis.delete(p)) {
            changed = true;
          }
        }
        if (changed) {
          // Bound active thumbnail bitmaps strictly <= 10
          const bounded = new Set(Array.from(vis).slice(0, 10));
          setVisibleThumbs(bounded);
        }
      },
      { root, rootMargin: '120px 0px 120px 0px' },
    );
    elMapRef.current.forEach((el) => observer.observe(el));
    return () => observer.disconnect();
  }, [subTab, pdfDoc, numPages, currentPage]);

  return (
    <aside className="side-drawer">
      <div className="drawer-header">
        <div className="drawer-mini-tabs">
          <button
            type="button"
            className={`drawer-mini-tab ${subTab === 'outline' ? 'active' : ''}`}
            onClick={() => setSubTab('outline')}
          >
            大纲
          </button>
          {pdfDoc && numPages > 0 && (
            <button
              type="button"
              className={`drawer-mini-tab ${subTab === 'thumbs' ? 'active' : ''}`}
              onClick={() => setSubTab('thumbs')}
            >
              缩略图
            </button>
          )}
        </div>
        <button className="icon-btn" onClick={onClose} title="关闭">
          <X size={14} />
        </button>
      </div>
      <div ref={scrollRef} className="drawer-scroll">
        {subTab === 'outline' ? (
          outline.length === 0 ? (
            <div className="empty-state">无内置目录</div>
          ) : (
            outline.map((item, idx) => <TocTreeItem key={idx} node={item} depth={0} onJumpDest={onJumpDest} />)
          )
        ) : pdfDoc && numPages > 0 ? (
          <div className="thumb-grid">
            {Array.from({ length: numPages }, (_, i) => i + 1).map((p) => (
              <LazyThumbnailItem
                key={p}
                pdfDoc={pdfDoc}
                pageNumber={p}
                isCurrent={p === currentPage}
                isVisible={visibleThumbs.has(p)}
                registerEl={registerThumbEl}
                onSelect={(page) => onJumpPage?.(page)}
              />
            ))}
          </div>
        ) : (
          <div className="empty-state">暂无缩略图</div>
        )}
      </div>
    </aside>
  );
};

// ============================================================================
// 2. Annotations & Comments Drawer
// ============================================================================

interface AnnotationsDrawerProps {
  annotations: PdfAnnotation[];
  selectedAnnotationId: string | null;
  caps: HostCapabilitiesSummary;
  canSaveBesidePdf: boolean;
  onClose: () => void;
  onSelectAnnotation: (ann: PdfAnnotation) => void;
  onUpdateAnnotation: (
    annotationId: string,
    patch: { comment?: string; color?: AnnotationColor; status?: AnnotationStatus },
  ) => Promise<void>;
  onAddReply: (annotationId: string, text: string) => Promise<void>;
  onDeleteAnnotation: (annotationId: string) => Promise<void>;
  onClearAnnotations: (mode: 'resolved_and_outdated' | 'all') => Promise<void>;
  onInsertAnnotation: (ann: PdfAnnotation) => void;
  onCopyAnnotation: (ann: PdfAnnotation) => void;
  onSendAnnotation: (ann: PdfAnnotation) => void;
  onInsertAll: () => void;
  onExportMarkdown: (saveBesidePdf: boolean) => void;
  onOpenQaFloat?: (ann: PdfAnnotation) => void;
}

export const AnnotationsDrawer: React.FC<AnnotationsDrawerProps> = ({
  annotations,
  selectedAnnotationId,
  caps,
  canSaveBesidePdf,
  onClose,
  onSelectAnnotation,
  onUpdateAnnotation,
  onAddReply,
  onDeleteAnnotation,
  onClearAnnotations,
  onInsertAnnotation,
  onCopyAnnotation,
  onSendAnnotation,
  onInsertAll,
  onExportMarkdown,
  onOpenQaFloat,
}) => {
  const [statusTab, setStatusTab] = useState<'open' | 'archived'>('open');
  const [filterText, setFilterText] = useState('');
  const [filterColor, setFilterColor] = useState<AnnotationColor | 'all'>('all');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState('');
  const [replyOpenId, setReplyOpenId] = useState<string | null>(null);
  const [replyDraft, setReplyDraft] = useState('');
  const [confirmClearAll, setConfirmClearAll] = useState(false);

  const openCount = useMemo(
    () => annotations.filter((a) => (a.status ?? 'open') === 'open').length,
    [annotations],
  );
  const archivedCount = annotations.length - openCount;

  useEffect(() => {
    if (!confirmClearAll) return;
    const t = window.setTimeout(() => setConfirmClearAll(false), 3200);
    return () => window.clearTimeout(t);
  }, [confirmClearAll]);

  const filtered = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    return annotations.filter((ann) => {
      const st = ann.status ?? 'open';
      if (statusTab === 'open' && st !== 'open') return false;
      if (statusTab === 'archived' && st === 'open') return false;
      if (filterColor !== 'all' && ann.color !== filterColor) return false;
      if (!q) return true;
      return (
        (ann.quote?.toLowerCase().includes(q) ?? false) ||
        ann.comment.toLowerCase().includes(q) ||
        ann.replies.some((r) => r.text.toLowerCase().includes(q)) ||
        `p.${ann.page}`.includes(q)
      );
    });
  }, [annotations, statusTab, filterText, filterColor]);

  const startEdit = (ann: PdfAnnotation) => {
    setEditingId(ann.id);
    setEditDraft(ann.comment);
  };

  const commitEdit = async (annId: string) => {
    await onUpdateAnnotation(annId, { comment: editDraft });
    setEditingId(null);
  };

  const commitReply = async (annId: string) => {
    const text = replyDraft.trim();
    if (!text) return;
    await onAddReply(annId, text);
    setReplyDraft('');
    setReplyOpenId(null);
  };

  return (
    <aside className="side-drawer right">
      <div className="drawer-header">
        <span>批注 ({openCount}{archivedCount > 0 ? ` / ${annotations.length}` : ''})</span>
        <button className="icon-btn" onClick={onClose} title="关闭批注栏">
          <X size={14} />
        </button>
      </div>

      <div className="drawer-status-tabs">
        <button
          type="button"
          className={`drawer-status-tab ${statusTab === 'open' ? 'active' : ''}`}
          onClick={() => setStatusTab('open')}
        >
          待处理 ({openCount})
        </button>
        <button
          type="button"
          className={`drawer-status-tab ${statusTab === 'archived' ? 'active' : ''}`}
          onClick={() => setStatusTab('archived')}
        >
          已归档/变动 ({archivedCount})
        </button>
      </div>

      <div className="drawer-subbar">
        <div className="search-input-wrap" style={{ height: 26, width: '100%' }}>
          <input
            placeholder="筛选批注..."
            value={filterText}
            onChange={(e) => setFilterText(e.target.value)}
          />
          {filterText && (
            <button className="tray-chip-x" onClick={() => setFilterText('')}>
              <X size={12} />
            </button>
          )}
        </div>

        <div className="drawer-filter-row">
          <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
            <button
              className={`mini-btn ${filterColor === 'all' ? 'accent' : ''}`}
              onClick={() => setFilterColor('all')}
            >
              全部
            </button>
            {(Object.keys(COLOR_HEX) as AnnotationColor[]).map((c) => (
              <button
                key={c}
                className={`color-swatch ${filterColor === c ? 'selected' : ''}`}
                style={{ width: 15, height: 15, background: COLOR_HEX[c] }}
                onClick={() => setFilterColor(filterColor === c ? 'all' : c)}
                title={`按颜色筛选: ${c}`}
              />
            ))}
          </div>
          <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', alignItems: 'center' }}>
            {openCount > 0 && statusTab === 'open' && (
              <button
                className="mini-btn accent"
                onClick={onInsertAll}
                title={caps.canUpdateModelContext ? '将全部待处理批注一键插入对话框' : '复制全部待处理批注'}
              >
                <MessageSquarePlus size={12} />
                {caps.canUpdateModelContext ? '全插入' : '全复制'}
              </button>
            )}
            {archivedCount > 0 && statusTab === 'archived' && (
              <button
                className="mini-btn"
                style={{ color: 'var(--text-danger)' }}
                onClick={() => void onClearAnnotations('resolved_and_outdated')}
                title="一键删除所有已解决与原文已变动的历史批注"
              >
                <Trash2 size={11} /> 清理历史
              </button>
            )}
            {annotations.length > 0 && (
              <button
                className="mini-btn"
                onClick={() => onExportMarkdown(canSaveBesidePdf)}
                title={canSaveBesidePdf ? '导出为 .annotations.md 并复制' : '复制 Markdown 笔记'}
              >
                {canSaveBesidePdf ? <Download size={12} /> : <Copy size={12} />}
              </button>
            )}
            {annotations.length > 0 && (
              <button
                className="mini-btn"
                style={{ color: 'var(--text-danger)' }}
                onClick={() => {
                  if (confirmClearAll) {
                    setConfirmClearAll(false);
                    void onClearAnnotations('all');
                  } else {
                    setConfirmClearAll(true);
                  }
                }}
                title="清空当前 PDF 的全部批注（开启新一轮审阅）"
              >
                {confirmClearAll ? '确认清空?' : '清空'}
              </button>
            )}
          </div>
        </div>
      </div>

      <div className="drawer-scroll">
        {filtered.length === 0 ? (
          <div className="empty-state">
            {statusTab === 'archived'
              ? '暂无已解决或原文已变动的历史批注。改完 PDF 重新编译后，被删除或改写的旧批注会自动归档到这里。'
              : annotations.length === 0
                ? '在 PDF 中划词或「框选区域」即可添加批注或向 AI 提问。'
                : openCount === 0
                  ? '所有批注均已解决或归档，可切换到「已解决 / 原文已变动」查看或清理。'
                  : '没有符合筛选条件的批注。'}
          </div>
        ) : (
          filtered.map((ann) => {
            const isSelected = ann.id === selectedAnnotationId;
            const isEditing = editingId === ann.id;
            const isReplying = replyOpenId === ann.id;
            const st = ann.status ?? 'open';

            return (
              <div
                key={ann.id}
                ref={
                  isSelected
                    ? (el) => {
                        el?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
                      }
                    : undefined
                }
                className={`ann-card ${isSelected ? 'selected' : ''} ${st !== 'open' ? 'archived' : ''}`}
                onClick={() => onSelectAnnotation(ann)}
              >
                <div className="ann-card-header">
                  <span className="ann-meta-tag" title="点击跳转到所在页">
                    <span className="color-dot" style={{ background: COLOR_HEX[ann.color] }} />
                    第 {ann.page} 页 · {STYLE_LABELS[ann.style]}
                    {st === 'resolved' && <span className="ann-status-pill resolved">✓ 已解决</span>}
                    {st === 'outdated' && <span className="ann-status-pill outdated">原文已变动</span>}
                    {ann.author === 'agent' && <Bot size={12} style={{ color: 'var(--text-info)' }} />}
                  </span>

                  <div style={{ display: 'flex', gap: 2 }} onClick={(e) => e.stopPropagation()}>
                    {(Object.keys(COLOR_HEX) as AnnotationColor[]).map((c) => (
                      <button
                        key={c}
                        className="color-swatch"
                        style={{
                          width: 11,
                          height: 11,
                          background: COLOR_HEX[c],
                          opacity: ann.color === c ? 1 : 0.35,
                        }}
                        onClick={() => onUpdateAnnotation(ann.id, { color: c })}
                        title={`改色: ${c}`}
                      />
                    ))}
                  </div>
                </div>

                {ann.hasSnapshot && (
                  <div style={{ fontSize: 11, color: 'var(--text-info)' }}>
                    🖼️ 已保存区域截图
                  </div>
                )}

                {isEditing ? (
                  <div onClick={(e) => e.stopPropagation()} style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                    <textarea
                      className="popover-textarea"
                      value={editDraft}
                      onChange={(e) => setEditDraft(e.target.value)}
                      placeholder="输入批注..."
                      autoFocus
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                          commitEdit(ann.id);
                        } else if (e.key === 'Escape') {
                          setEditingId(null);
                        }
                      }}
                    />
                    <div style={{ display: 'flex', gap: 5, justifyContent: 'flex-end' }}>
                      <button className="mini-btn" onClick={() => setEditingId(null)}>
                        取消
                      </button>
                      <button className="mini-btn accent" onClick={() => commitEdit(ann.id)}>
                        <Check size={12} /> 保存
                      </button>
                    </div>
                  </div>
                ) : ann.comment ? (
                  <div className="ann-comment-body">{ann.comment}</div>
                ) : (
                  <div
                    style={{ fontSize: 11.5, color: 'var(--text-tertiary)', cursor: 'pointer' }}
                    onClick={(e) => {
                      e.stopPropagation();
                      startEdit(ann);
                    }}
                  >
                    + 点击添加批注...
                  </div>
                )}

                {ann.replies && ann.replies.length > 0 && (
                  <div className="ann-replies">
                    {ann.replies.map((rep) => (
                      <div key={rep.id} className="ann-reply-item">
                        <div className="ann-reply-author" style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                          {rep.author === 'agent' ? <Bot size={11} /> : <User size={11} />}
                          {rep.author === 'agent' ? 'AI 回复' : '回复'}
                        </div>
                        <div style={{ whiteSpace: 'pre-wrap' }}>{rep.text}</div>
                      </div>
                    ))}
                  </div>
                )}

                {isReplying && (
                  <div onClick={(e) => e.stopPropagation()} style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                    <textarea
                      className="popover-textarea"
                      style={{ minHeight: 46 }}
                      value={replyDraft}
                      onChange={(e) => setReplyDraft(e.target.value)}
                      placeholder="回复批注..."
                      autoFocus
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                          commitReply(ann.id);
                        } else if (e.key === 'Escape') {
                          setReplyOpenId(null);
                        }
                      }}
                    />
                    <div style={{ display: 'flex', gap: 5, justifyContent: 'flex-end' }}>
                      <button className="mini-btn" onClick={() => setReplyOpenId(null)}>
                        取消
                      </button>
                      <button className="mini-btn accent" onClick={() => commitReply(ann.id)}>
                        发送回复
                      </button>
                    </div>
                  </div>
                )}

                <div className="ann-card-actions" onClick={(e) => e.stopPropagation()}>
                  <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                    <button
                      className="mini-btn accent"
                      onClick={() => onInsertAnnotation(ann)}
                      title={
                        caps.canUpdateModelContext
                          ? '一键插入到 Antigravity 对话框上方上下文'
                          : '复制此批注为 Markdown'
                      }
                    >
                      <MessageSquarePlus size={12} />
                      {caps.canUpdateModelContext ? '插入对话框' : '复制引用'}
                    </button>

                    {onOpenQaFloat && (
                      <button
                        className="mini-btn"
                        style={{ color: '#6366f1' }}
                        onClick={() => onOpenQaFloat(ann)}
                        title="在原位置展开 AI 多轮问答悬浮窗"
                      >
                        <Sparkles size={11} /> 问 AI
                      </button>
                    )}

                    {caps.canSendMessage && (
                      <button
                        className="mini-btn"
                        onClick={() => onSendAnnotation(ann)}
                        title="直接把这条批注发给所属对话的 AI 讨论"
                      >
                        <Send size={11} /> 发送
                      </button>
                    )}

                    <button
                      className="mini-btn"
                      onClick={() => onCopyAnnotation(ann)}
                      title="复制此批注（含精准上下文定位），可手动粘贴到任意主对话"
                    >
                      <Copy size={11} />
                    </button>
                  </div>

                  <div style={{ display: 'flex', gap: 3 }}>
                    <button
                      className="mini-btn"
                      onClick={() => void onUpdateAnnotation(ann.id, { status: st === 'open' ? 'resolved' : 'open' })}
                      title={st === 'open' ? '标记为已解决（从 PDF 画布隐藏并归档）' : '重新打开此批注'}
                    >
                      {st === 'open' ? <CheckCircle2 size={11} /> : <RotateCcw size={11} />}
                    </button>
                    <button className="mini-btn" onClick={() => startEdit(ann)} title="编辑批注">
                      <Pencil size={11} />
                    </button>
                    <button
                      className="mini-btn"
                      onClick={() => {
                        setReplyOpenId(isReplying ? null : ann.id);
                        setReplyDraft('');
                      }}
                      title="回复批注"
                    >
                      回复
                    </button>
                    <button
                      className="mini-btn"
                      style={{ color: 'var(--text-danger)' }}
                      onClick={() => onDeleteAnnotation(ann.id)}
                      title="删除批注"
                    >
                      <Trash2 size={11} />
                    </button>
                  </div>
                </div>
              </div>
            );
          })
        )}
      </div>
    </aside>
  );
};

// ============================================================================
// 3. PDF Library / Quick Open Browser View
// ============================================================================

interface LibraryViewProps {
  bridge: McpBridge;
  recentDocs: PdfDocumentRecord[];
  workspacePdfs: WorkspacePdfEntry[];
  workspaceRoot: string;
  availableWorkspaceRoots: string[];
  workspaceScanning: boolean;
  workspaceScanned: boolean;
  workspaceSyncing: boolean;
  browseResult: BrowseDirectoryResult | null;
  caps: HostCapabilitiesSummary;
  hasActiveDoc: boolean;
  onBackToDoc: () => void;
  onOpenLocalPath: (filePath: string) => void;
  onOpenInNewHostTab?: (filePath: string) => void;
  onOpenWorkspaceEntry: (entry: WorkspacePdfEntry) => void;
  onScanWorkspace: (rootDir?: string) => void;
  onSyncSessionWorkspace: () => void;
  onOpenRecentDoc: (doc: PdfDocumentRecord) => void;
  onOpenLocalFile: (file: File) => void;
  onBrowseDir: (dir?: string) => void;
  onOpenSettings?: () => void;
  onAttachPdfToChat?: (file: { path: string; name: string; docId?: string }) => void;
  onInsertTextToChat: (markdown: string, label: string) => Promise<void>;
  onCopyText: (text: string, toastMsg: string) => Promise<boolean | void>;
  showToast: (msg: string) => void;
}

export const LibraryView: React.FC<LibraryViewProps> = ({
  bridge,
  recentDocs,
  workspacePdfs,
  workspaceRoot,
  availableWorkspaceRoots,
  workspaceScanning,
  workspaceScanned,
  workspaceSyncing,
  browseResult,
  caps,
  hasActiveDoc,
  onBackToDoc,
  onOpenLocalPath,
  onOpenInNewHostTab,
  onOpenWorkspaceEntry,
  onScanWorkspace,
  onSyncSessionWorkspace,
  onOpenRecentDoc,
  onOpenLocalFile,
  onBrowseDir,
  onOpenSettings,
  onAttachPdfToChat,
  onInsertTextToChat,
  onCopyText,
  showToast,
}) => {
  const [pathInput, setPathInput] = useState('');
  const userSelectedTabRef = useRef(false);
  const [tab, setTab] = useState<'literature' | 'recent' | 'workspace' | 'browse'>(
    caps.canCallServerTools ? 'literature' : recentDocs.length > 0 ? 'recent' : 'workspace',
  );
  const [dragging, setDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // When initial data arrives asynchronously after mount, automatically select the best tab
  // unless the user has manually clicked a tab already.
  useEffect(() => {
    if (userSelectedTabRef.current) return;
    if (caps.canCallServerTools) {
      setTab('literature');
    } else if (recentDocs.length > 0) {
      setTab('recent');
    } else if (workspacePdfs.length > 0) {
      setTab('workspace');
    }
  }, [recentDocs.length, workspacePdfs.length, caps.canCallServerTools]);

  // Automatically populate the local folder browser whenever the browse tab stays active.
  // Brief 180ms delay prevents a wasted disk-scan RPC during the initial 5ms before a `file`/`document` tool payload arrives.
  useEffect(() => {
    if (tab !== 'browse' || browseResult || !caps.canCallServerTools) return;
    const timer = window.setTimeout(() => {
      onBrowseDir();
    }, 180);
    return () => window.clearTimeout(timer);
  }, [tab, browseResult, caps.canCallServerTools, onBrowseDir]);

  // Scan workspace documents (.pdf + .md) on demand when user enters the workspace tab and it hasn't been scanned yet
  useEffect(() => {
    if (tab !== 'workspace' || workspaceScanned || workspaceScanning || !caps.canCallServerTools) return;
    const timer = window.setTimeout(() => {
      onScanWorkspace();
    }, 120);
    return () => window.clearTimeout(timer);
  }, [tab, workspaceScanned, workspaceScanning, caps.canCallServerTools, onScanWorkspace]);

  const selectTab = (next: 'literature' | 'recent' | 'workspace' | 'browse') => {
    userSelectedTabRef.current = true;
    setTab(next);
  };

  const submitPath = () => {
    const cleaned = pathInput.trim().replace(/^["']|["']$/g, '');
    if (cleaned) {
      onOpenLocalPath(cleaned);
    }
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setDragging(false);
    const file = e.dataTransfer.files?.[0];
    if (file && file.name.toLowerCase().endsWith('.pdf')) {
      onOpenLocalFile(file);
    }
  };

  return (
    <div className={`browser-container ${tab === 'literature' ? 'browser-container-lit' : ''}`}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <div style={{ fontWeight: 700, fontSize: 15 }}>
          {tab === 'literature' ? '文献库' : '打开 PDF'}
        </div>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          {onOpenSettings && tab !== 'literature' && (
            <button type="button" className="icon-btn" onClick={onOpenSettings} title="设置">
              <Settings size={14} />
            </button>
          )}
          {hasActiveDoc && (
            <button type="button" className="mini-btn" onClick={onBackToDoc}>
              返回阅读
            </button>
          )}
        </div>
      </div>

      {tab !== 'literature' && (
      <div className="browser-hero">
        {caps.canCallServerTools && (
          <div className="path-open-form">
            <input
              placeholder="输入本地 PDF 路径，回车打开..."
              value={pathInput}
              onChange={(e) => setPathInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  submitPath();
                }
              }}
            />
            <button type="button" className="icon-btn primary" onClick={submitPath}>
              打开
            </button>
          </div>
        )}

        <div
          className={`dropzone ${dragging ? 'dragging' : ''}`}
          onClick={() => fileInputRef.current?.click()}
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={handleDrop}
        >
          <input
            ref={fileInputRef}
            type="file"
            accept=".pdf,application/pdf"
            style={{ display: 'none' }}
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) onOpenLocalFile(file);
              e.target.value = '';
            }}
          />
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontWeight: 500 }}>
            <Upload size={15} /> 选择或拖拽本地 PDF 到此
          </div>
        </div>
      </div>
      )}

      <div className="tab-strip">
        {caps.canCallServerTools && (
          <button
            type="button"
            className={`tab-btn ${tab === 'literature' ? 'active' : ''}`}
            onClick={() => selectTab('literature')}
          >
            文献库
          </button>
        )}
        <button type="button" className={`tab-btn ${tab === 'recent' ? 'active' : ''}`} onClick={() => selectTab('recent')}>
          最近 ({recentDocs.length})
        </button>
        <button
          type="button"
          className={`tab-btn ${tab === 'workspace' ? 'active' : ''}`}
          onClick={() => {
            selectTab('workspace');
            if (!workspaceScanning && caps.canCallServerTools) {
              onScanWorkspace();
            }
          }}
        >
          工作区 ({workspacePdfs.length})
        </button>
        {caps.canCallServerTools && (
          <button
            type="button"
            className={`tab-btn ${tab === 'browse' ? 'active' : ''}`}
            onClick={() => {
              selectTab('browse');
              if (!browseResult) onBrowseDir();
            }}
          >
            文件夹
          </button>
        )}
      </div>

      {tab === 'literature' && (
        <LiteratureView
          bridge={bridge}
          caps={caps}
          onOpenPdfPath={onOpenLocalPath}
          onOpenInNewHostTab={onOpenInNewHostTab}
          onOpenSettings={onOpenSettings}
          onAttachPdfToChat={onAttachPdfToChat}
          onInsertTextToChat={onInsertTextToChat}
          onCopyText={onCopyText}
          showToast={showToast}
        />
      )}

      {tab === 'recent' && (
        <div className="file-list">
          {recentDocs.length === 0 ? (
            <div className="empty-state">暂无记录</div>
          ) : (
            recentDocs.map((doc) => (
              <div
                key={doc.docId}
                draggable={Boolean(doc.path)}
                onDragStart={(e) => {
                  if (doc.path) {
                    attachPdfDragData(e.dataTransfer, { path: doc.path, name: doc.name, docId: doc.docId });
                  }
                }}
                className="file-row"
                onClick={(e) => {
                  if ((e.ctrlKey || e.metaKey) && doc.path && onOpenInNewHostTab) {
                    onOpenInNewHostTab(doc.path);
                    return;
                  }
                  onOpenRecentDoc(doc);
                }}
                title={doc.path ? `${doc.path}（可拖入对话）` : doc.name}
              >
                <FileText size={16} style={{ color: '#e11d48', flexShrink: 0 }} />
                <div className="file-row-main">
                  <div className="file-row-name">{doc.name}</div>
                  <div className="file-row-sub">
                    {doc.path || '自动定位'} · {formatBytes(doc.size)} · p.{doc.lastPage ?? 1} · {doc.annotationCount} 批注
                  </div>
                </div>
                {doc.path && onAttachPdfToChat && (
                  <button
                    type="button"
                    className="file-row-popout"
                    title="附加到对话"
                    onClick={(e) => {
                      e.stopPropagation();
                      onAttachPdfToChat({ path: doc.path!, name: doc.name, docId: doc.docId });
                    }}
                  >
                    <Paperclip size={11} />
                  </button>
                )}
                {doc.path && onOpenInNewHostTab && (
                  <button
                    type="button"
                    className="file-row-popout"
                    title="独立标签"
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpenInNewHostTab(doc.path!);
                    }}
                  >
                    <ExternalLink size={12} />
                  </button>
                )}
              </div>
            ))
          )}
        </div>
      )}

      {tab === 'workspace' && (
        <WorkspaceTree
          entries={workspacePdfs}
          workspaceRoot={workspaceRoot}
          availableRoots={availableWorkspaceRoots}
          scanning={workspaceScanning}
          canSyncSession={caps.canSendMessage}
          syncingSession={workspaceSyncing}
          onScanWorkspace={onScanWorkspace}
          onSyncSessionWorkspace={onSyncSessionWorkspace}
          onOpenEntry={onOpenWorkspaceEntry}
          onOpenInNewHostTab={onOpenInNewHostTab}
          onAttachPdfToChat={onAttachPdfToChat}
        />
      )}

      {tab === 'browse' && caps.canCallServerTools && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {!browseResult && <div className="empty-state">正在读取本地目录...</div>}
          {browseResult && (
            <>
              <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                {browseResult.quickRoots.map((root) => (
                  <button key={root.path} className="mini-btn" onClick={() => onBrowseDir(root.path)}>
                    <FolderOpen size={11} /> {root.name}
                  </button>
                ))}
              </div>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  padding: '5px 8px',
                  borderRadius: 6,
                  background: 'var(--bg-secondary)',
                  fontSize: 11.5,
                  fontFamily: 'var(--font-code)',
                }}
              >
                {browseResult.parentDir && (
                  <button className="mini-btn" onClick={() => onBrowseDir(browseResult.parentDir!)}>
                    <ArrowUp size={12} /> 上一级
                  </button>
                )}
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {browseResult.currentDir}
                </span>
              </div>
              <div className="file-list">
                {browseResult.pdfs.map((entry) => (
                  <div
                    key={entry.path}
                    draggable
                    onDragStart={(e) => {
                      attachPdfDragData(e.dataTransfer, { path: entry.path, name: entry.name });
                    }}
                    className="file-row"
                    onClick={(e) => {
                      if ((e.ctrlKey || e.metaKey) && onOpenInNewHostTab) {
                        onOpenInNewHostTab(entry.path);
                        return;
                      }
                      onOpenLocalPath(entry.path);
                    }}
                    title={`${entry.path}（可拖入对话）`}
                  >
                    <FileText size={15} style={{ color: '#e11d48', flexShrink: 0 }} />
                    <div className="file-row-main">
                      <div className="file-row-name">{entry.name}</div>
                      <div className="file-row-sub">{formatBytes(entry.size)}</div>
                    </div>
                    {onAttachPdfToChat && (
                      <button
                        type="button"
                        className="file-row-popout"
                        title="附加到对话"
                        onClick={(e) => {
                          e.stopPropagation();
                          onAttachPdfToChat({ path: entry.path, name: entry.name });
                        }}
                      >
                        <Paperclip size={11} />
                      </button>
                    )}
                    {onOpenInNewHostTab && (
                      <button
                        type="button"
                        className="file-row-popout"
                        title="独立标签"
                        onClick={(e) => {
                          e.stopPropagation();
                          onOpenInNewHostTab(entry.path);
                        }}
                      >
                        <ExternalLink size={12} />
                      </button>
                    )}
                  </div>
                ))}
                {browseResult.directories.map((d) => (
                  <div key={d.path} className="file-row" onClick={() => onBrowseDir(d.path)}>
                    <Folder size={15} style={{ color: 'var(--text-info)', flexShrink: 0 }} />
                    <div className="file-row-main">
                      <div className="file-row-name">{d.name}</div>
                    </div>
                  </div>
                ))}
                {browseResult.pdfs.length === 0 && browseResult.directories.length === 0 && (
                  <div className="empty-state">该目录下没有 PDF 文件或子文件夹。</div>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
};

// ============================================================================
// 4. Reader Linked Literature Drawer (Metadata, Rating, Notes, Citation Sync)
// ============================================================================

interface ReaderLitDrawerProps {
  item: LitItemDetail;
  annotationCount: number;
  onClose: () => void;
  onUpdateStatus: (status: LitReadStatus) => Promise<void>;
  onUpdateRating: (rating: number) => Promise<void>;
  onToggleStar: () => Promise<void>;
  onSaveNote: (title: string, content: string, noteId?: string) => Promise<void>;
  onDeleteNote: (noteId: string) => Promise<void>;
  onSynthesizeAnnotationsNote: () => Promise<void>;
  onCopyText: (text: string, toastMsg: string) => Promise<boolean | void>;
  onInsertTextToChat: (markdown: string, label: string) => Promise<void>;
}

const READER_STATUS_LABELS: Record<LitReadStatus, string> = {
  unread: '未读',
  reading: '精读中',
  read: '已读',
};

export const ReaderLitDrawer: React.FC<ReaderLitDrawerProps> = ({
  item,
  annotationCount,
  onClose,
  onUpdateStatus,
  onUpdateRating,
  onToggleStar,
  onSaveNote,
  onDeleteNote,
  onSynthesizeAnnotationsNote,
  onCopyText,
  onInsertTextToChat,
}) => {
  const [noteTitle, setNoteTitle] = useState('');
  const [noteContent, setNoteContent] = useState('');
  const [editingNoteId, setEditingNoteId] = useState<string | undefined>(undefined);

  const cycleStatus = () => {
    const next: LitReadStatus =
      item.readStatus === 'unread' ? 'reading' : item.readStatus === 'reading' ? 'read' : 'unread';
    void onUpdateStatus(next);
  };

  return (
    <aside className="side-drawer right">
      <div className="drawer-header">
        <span>文献信息与笔记</span>
        <button type="button" className="icon-btn" onClick={onClose} title="关闭文献面板">
          <X size={14} />
        </button>
      </div>
      <div className="drawer-scroll" style={{ padding: 10, display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div style={{ fontWeight: 700, fontSize: 13, lineHeight: 1.4 }}>{item.title}</div>
        <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
          <code>@{item.citationKey}</code> · {item.year || 'n.d.'}{' '}
          {item.publicationTitle ? `· ${item.publicationTitle}` : ''}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <button type="button" className={`lit-status-chip status-${item.readStatus}`} onClick={cycleStatus}>
            {READER_STATUS_LABELS[item.readStatus]}
          </button>
          <button
            type="button"
            className={`icon-btn ${item.starred ? 'lit-star-on' : ''}`}
            style={{ height: 22, minWidth: 22 }}
            onClick={() => void onToggleStar()}
            title="星标"
          >
            <Star size={12} fill={item.starred ? 'currentColor' : 'none'} />
          </button>
          <div style={{ display: 'inline-flex', gap: 1 }}>
            {[1, 2, 3, 4, 5].map((s) => (
              <button
                key={s}
                type="button"
                className={`icon-btn ${item.rating >= s ? 'lit-star-on' : ''}`}
                style={{ height: 20, minWidth: 20, padding: 0 }}
                onClick={() => void onUpdateRating(item.rating === s ? 0 : s)}
              >
                <Star size={11} fill={item.rating >= s ? 'currentColor' : 'none'} />
              </button>
            ))}
          </div>
        </div>

        <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
          <button
            type="button"
            className="mini-btn"
            onClick={() => void onCopyText(item.citations.bibtex, '已复制 BibTeX')}
          >
            <Copy size={11} /> BibTeX
          </button>
          <button
            type="button"
            className="mini-btn"
            onClick={() => void onCopyText(item.citations.gbt7714, '已复制 GB/T 7714')}
          >
            <Copy size={11} /> GB/T 7714
          </button>
          <button
            type="button"
            className="mini-btn accent"
            onClick={() =>
              void onInsertTextToChat(
                `[文献信息 @${item.citationKey}]\n${item.citations.markdown}\n\n\`\`\`bibtex\n${item.citations.bibtex}\n\`\`\``,
                `@${item.citationKey}`,
              )
            }
          >
            <MessageSquarePlus size={11} /> 插入引文
          </button>
        </div>

        {annotationCount > 0 && (
          <button type="button" className="mini-btn accent" onClick={() => void onSynthesizeAnnotationsNote()}>
            <StickyNote size={12} /> 将当前 {annotationCount} 条 PDF 批注汇总为文献笔记
          </button>
        )}

        <div className="lit-note-editor">
          <input
            className="lit-input"
            placeholder="笔记标题（选填）"
            value={noteTitle}
            onChange={(e) => setNoteTitle(e.target.value)}
          />
          <textarea
            className="lit-textarea"
            rows={3}
            placeholder="写下阅读笔记..."
            value={noteContent}
            onChange={(e) => setNoteContent(e.target.value)}
          />
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 5 }}>
            {editingNoteId && (
              <button
                type="button"
                className="mini-btn"
                onClick={() => {
                  setEditingNoteId(undefined);
                  setNoteTitle('');
                  setNoteContent('');
                }}
              >
                取消
              </button>
            )}
            <button
              type="button"
              className="mini-btn accent"
              onClick={() => {
                if (!noteContent.trim()) return;
                void onSaveNote(noteTitle, noteContent, editingNoteId).then(() => {
                  setEditingNoteId(undefined);
                  setNoteTitle('');
                  setNoteContent('');
                });
              }}
            >
              <Check size={11} /> {editingNoteId ? '更新笔记' : '保存笔记'}
            </button>
          </div>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {item.notes.map((n) => (
            <div key={n.id} className="lit-note-card">
              <div className="lit-note-card-head">
                <strong>{n.title || '文献笔记'}</strong>
                <div style={{ display: 'flex', gap: 3 }}>
                  <button
                    type="button"
                    className="icon-btn"
                    onClick={() => {
                      setEditingNoteId(n.id);
                      setNoteTitle(n.title);
                      setNoteContent(n.content);
                    }}
                  >
                    <Pencil size={11} />
                  </button>
                  <button type="button" className="icon-btn" onClick={() => void onDeleteNote(n.id)}>
                    <Trash2 size={11} />
                  </button>
                </div>
              </div>
              <div className="lit-note-content">{n.content}</div>
            </div>
          ))}
        </div>
      </div>
    </aside>
  );
};
