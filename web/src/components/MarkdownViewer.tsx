import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import katex from 'katex';
import 'katex/dist/katex.min.css';
import {
  AlertTriangle,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FileWarning,
  HelpCircle,
  ImageOff,
  Info,
  Lightbulb,
  MessageSquare,
  Sparkles,
  X,
} from 'lucide-react';
import type {
  BilingualTranslationEntry,
  NormalizedRect,
  PdfAnnotation,
  QaSettings,
  TranslateEngineMode,
  TranslateTargetLang,
} from '../../../src/types.js';
import type { McpBridge, WorkspaceTextFileResult } from '../mcpBridge.js';
import { buildContextSnippet } from '../contextAnchor.js';
import {
  findMarkdownSearchMatches,
  firstMarkdownSearchHit,
  inlinePlainText,
  memoizeMarkdownText,
  parseMarkdownDocument,
  resolveMarkdownAnnotations,
  sliceInlineTextWithMarks,
  tokenizeCodeLine,
  tokenizeInlineMarkdown,
  type MdBlock,
  type MdCalloutType,
  type MdHeading,
  type MdInlineToken,
  type MdListItem,
  type MdResolvedMark,
  type MdSearchMatch,
} from '../markdownEngine.js';
import { extractMarkdownParagraphs, type ExtractedParagraph } from '../pdfParagraphs.js';
import { BilingualPane, type BilingualLayoutMode } from './BilingualPane.js';

export interface MarkdownTextSelectionPayload {
  page: number;
  rects: NormalizedRect[];
  quote: string;
  context?: string;
  section?: string;
  anchorX: number;
  anchorY: number;
  suggestedStyle: 'highlight';
}

export interface HoveredMdBlockInfo {
  blockIdx: number;
  text: string;
  rect: { left: number; top: number; right: number; bottom: number; width: number; height: number };
}

interface MarkdownViewerProps {
  file: WorkspaceTextFileResult;
  docId: string;
  bridge: McpBridge;
  qaSettings: QaSettings | null;
  scale: number;
  darkPaper: boolean;
  wideMode: boolean;
  showRaw: boolean;
  showToc: boolean;
  showBilingual: boolean;
  annotations: PdfAnnotation[];
  selectedAnnotationId: string | null;
  searchQuery: string;
  activeMatchIndex: number;
  jumpFlashAnnId: string | null;
  canCallServerTools: boolean;
  canInsertChat: boolean;
  canSendMessage: boolean;
  scrollContainerRef?: React.RefObject<HTMLDivElement | null>;
  onHeadingsParsed?: (headings: MdHeading[]) => void;
  onProgressChange?: (pct: number, ratio: number) => void;
  onSearchMatchesChange?: (matches: MdSearchMatch[]) => void;
  onTextSelected: (payload: MarkdownTextSelectionPayload) => void;
  onOpenAnnotationFloat: (ann: PdfAnnotation, anchor: { x: number; y: number }) => void;
  readHoverRef: React.RefObject<(() => HoveredMdBlockInfo | null) | null>;
  onOpenExternalUrl: (url: string) => void;
  onOpenRelativeDoc: (path: string, kind: 'pdf' | 'md') => void;
  onNavigateJump?: (fromScrollTop: number) => void;
  onCloseToc: () => void;
  onCloseBilingual: () => void;
  onInsertToChat: (markdown: string, label: string) => void;
  onCopyContent: (text: string, toastMsg?: string) => void;
  onOpenModelSettings: () => void;
  showToast: (msg: string) => void;
}

const CALLOUT_ICONS: Record<MdCalloutType, React.ReactNode> = {
  note: <Info size={14} />,
  tip: <Lightbulb size={14} />,
  important: <Sparkles size={14} />,
  warning: <AlertTriangle size={14} />,
  caution: <FileWarning size={14} />,
  abstract: <BookOpen size={14} />,
  example: <Sparkles size={14} />,
  question: <HelpCircle size={14} />,
};

function typeset(tex: string, displayMode: boolean): string | null {
  try {
    return katex.renderToString(tex, {
      displayMode,
      throwOnError: false,
      strict: 'ignore',
      trust: false,
    });
  } catch {
    return null;
  }
}

const inlineMath = memoizeMarkdownText((tex) => typeset(tex, false), 256, 1024);
const displayMath = memoizeMarkdownText((tex) => typeset(tex, true), 128, 1024);

const assetCache = new Map<string, string>();

const MdImageFigure: React.FC<{
  basePath: string;
  src: string;
  alt: string;
  width?: number;
  canCallServerTools: boolean;
  bridge: McpBridge;
  onZoom: (dataUrl: string, alt: string) => void;
}> = ({ basePath, src, alt, width, canCallServerTools, bridge, onZoom }) => {
  const cacheKey = `${basePath}::${src}`;
  const [dataUrl, setDataUrl] = useState<string | null>(() => {
    if (/^data:image\//i.test(src)) return src;
    return assetCache.get(cacheKey) ?? null;
  });
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (/^data:image\//i.test(src)) {
      setDataUrl(src);
      setError(null);
      return;
    }
    if (/^https?:\/\//i.test(src)) {
      setDataUrl(null);
      setError('安全策略不加载外部网络图片');
      return;
    }
    const cached = assetCache.get(cacheKey);
    if (cached) {
      setDataUrl(cached);
      setError(null);
      return;
    }
    if (!canCallServerTools) {
      setError('当前预览模式暂不支持读取本地图片');
      return;
    }
    let cancelled = false;
    bridge
      .readLocalAsset(basePath, src)
      .then((res) => {
        if (cancelled) return;
        assetCache.set(cacheKey, res.dataUrl);
        setDataUrl(res.dataUrl);
        setError(null);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : '图片加载失败');
      });
    return () => {
      cancelled = true;
    };
  }, [basePath, bridge, cacheKey, canCallServerTools, src]);

  if (error || !dataUrl) {
    return (
      <figure className="md-figure md-figure-placeholder">
        <div className="md-img-missing">
          <ImageOff size={16} />
          <span>{alt || src}</span>
          {error && <small>{error}</small>}
        </div>
      </figure>
    );
  }

  return (
    <figure className="md-figure">
      <img
        src={dataUrl}
        alt={alt}
        className="md-img"
        style={width ? { maxWidth: `min(100%, ${width}px)` } : undefined}
        onClick={() => onZoom(dataUrl, alt)}
        title="点击放大查看图片"
      />
      {alt && alt !== src && <figcaption className="md-figcaption">{alt}</figcaption>}
    </figure>
  );
};

interface InlineRendererProps {
  raw: string;
  baseCharOffset?: number;
  basePath: string;
  canCallServerTools: boolean;
  bridge: McpBridge;
  annMarks: MdResolvedMark[];
  searchMarks: MdSearchMatch[];
  activeMatchIndex: number;
  selectedAnnotationId: string | null;
  jumpFlashAnnId: string | null;
  onOpenAnnotationFloat: (ann: PdfAnnotation, anchor: { x: number; y: number }) => void;
  onOpenLink: (href: string, isWiki: boolean) => void;
  onZoomImage: (dataUrl: string, alt: string) => void;
}

type MarkProps = Pick<InlineRendererProps, 'annMarks' | 'searchMarks' | 'activeMatchIndex' |
  'selectedAnnotationId' | 'jumpFlashAnnId' | 'onOpenAnnotationFloat'>;

// Math glyphs and image captions are single visual targets for their underlying source range.
function atomicSearchProps(start: number, end: number, { searchMarks, activeMatchIndex }: MarkProps) {
  if (!searchMarks.length) return {};
  const first = searchMarks[firstMarkdownSearchHit(searchMarks, start)];
  if (!first || first.start >= end) return {};
  const active = searchMarks[activeMatchIndex - searchMarks[0].matchIndex];
  return { 'data-search-match': active && active.start < end && active.end > start ? 'active' : 'hit' };
}

function markedText(text: string, absStart: number, keyPrefix: string, {
  annMarks, searchMarks, activeMatchIndex, selectedAnnotationId, jumpFlashAnnId, onOpenAnnotationFloat,
}: MarkProps) {
  const slices = sliceInlineTextWithMarks(text, absStart, annMarks, searchMarks, activeMatchIndex);
  return slices.map((sl, sIdx) => {
    const hasAnn = Boolean(sl.ann);
    const isSelected = sl.ann && selectedAnnotationId === sl.ann.id;
    const isFlash = sl.ann && jumpFlashAnnId === sl.ann.id;
    const clsParts: string[] = [];
    if (sl.ann) {
      clsParts.push('md-ann-mark', `style-${sl.ann.style}`, `c-${sl.ann.color}`);
      if (sl.isFirstChunkOfAnn) clsParts.push('ann-edge-start');
      if (sl.isLastChunkOfAnn) clsParts.push('ann-edge-end');
      if (isSelected) clsParts.push('active');
      if (isFlash) clsParts.push('md-jump-flash');
    }
    if (sl.isSearchHit) {
      clsParts.push('md-search-hit');
      if (sl.isActiveSearchHit) clsParts.push('active');
    }

    const spanNode = (
      <span
        key={`${keyPrefix}_t_${sIdx}`}
        data-md-s={sl.start}
        data-md-e={sl.end}
        data-ann-id={sl.ann?.id}
        data-search-match={sl.isActiveSearchHit ? 'active' : sl.isSearchHit ? 'hit' : undefined}
        className={clsParts.length > 0 ? clsParts.join(' ') : undefined}
        title={sl.ann ? (sl.ann.comment ? `批注：${sl.ann.comment}` : '点击查看/编辑批注') : undefined}
        onClick={
          hasAnn && sl.ann
            ? (e) => {
                const sel = window.getSelection()?.toString().trim();
                if (sel) return;
                e.stopPropagation();
                const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
                onOpenAnnotationFloat(sl.ann!, { x: r.left + r.width / 2, y: r.bottom });
              }
            : undefined
        }
      >
        {sl.text}
      </span>
    );

    if (sl.ann && sl.isLastChunkOfAnn && (sl.ann.comment.trim() || sl.ann.replies.length > 0)) {
      return (
        <React.Fragment key={`${keyPrefix}_f_${sIdx}`}>
          {spanNode}
          <span
            className={`md-ann-comment-dot c-${sl.ann.color}`}
            data-md-nonprose="1"
            title={`批注：${sl.ann.comment || '查看批注'}`}
            onClick={(e) => {
              e.stopPropagation();
              const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
              onOpenAnnotationFloat(sl.ann!, { x: r.left + r.width / 2, y: r.bottom });
            }}
          >
            <MessageSquare size={9} strokeWidth={2.4} />
            {sl.ann.replies.length > 0 && <span>{sl.ann.replies.length + 1}</span>}
          </span>
        </React.Fragment>
      );
    }
    return spanNode;
  });
}

const InlineMarkdownRuns: React.FC<InlineRendererProps> = ({
  raw,
  baseCharOffset = 0,
  basePath,
  canCallServerTools,
  bridge,
  onOpenLink,
  onZoomImage,
  ...marks
}) => {
  const tokens = useMemo(() => tokenizeInlineMarkdown(raw), [raw]);

  const renderMarkedText = (text: string, start: number, key: string) =>
    markedText(text, baseCharOffset + start, key, marks);

  return (
    <>
      {tokens.map((tok: MdInlineToken, idx: number) => {
        const k = `tok_${idx}`;
        switch (tok.kind) {
          case 'text':
            return <React.Fragment key={k}>{renderMarkedText(tok.text, tok.start, k)}</React.Fragment>;
          case 'code': {
            const absStart = baseCharOffset + tok.start;
            const absEnd = baseCharOffset + tok.end;
            const coveringAnn = marks.annMarks.find((m) => m.start <= absStart && m.end >= absEnd);
            if (!coveringAnn) {
              return (
                <code key={k} className="md-inline-code">
                  {renderMarkedText(tok.text, tok.start, k)}
                </code>
              );
            }
            const ann = coveringAnn.annotation;
            const cls = [
              'md-ann-mark',
              `style-${ann.style}`,
              `c-${ann.color}`,
              absStart === coveringAnn.start ? 'ann-edge-start' : '',
              absEnd === coveringAnn.end ? 'ann-edge-end' : '',
              marks.selectedAnnotationId === ann.id ? 'active' : '',
              marks.jumpFlashAnnId === ann.id ? 'md-jump-flash' : '',
            ]
              .filter(Boolean)
              .join(' ');
            const hasCommentDot = absEnd === coveringAnn.end && (ann.comment.trim() || ann.replies.length > 0);
            const codeSpan = (
              <span
                key={hasCommentDot ? `${k}_wrap` : k}
                data-ann-id={ann.id}
                className={cls}
                title={ann.comment ? `批注：${ann.comment}` : '点击查看/编辑批注'}
                onClick={(e) => {
                  const sel = window.getSelection()?.toString().trim();
                  if (sel) return;
                  e.stopPropagation();
                  const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
                  marks.onOpenAnnotationFloat(ann, { x: r.left + r.width / 2, y: r.bottom });
                }}
              >
                <code className="md-inline-code md-inline-code-in-mark">
                  {markedText(tok.text, absStart, k, { ...marks, annMarks: [] })}
                </code>
              </span>
            );
            if (!hasCommentDot) return codeSpan;
            return (
              <React.Fragment key={k}>
                {codeSpan}
                <span
                  className={`md-ann-comment-dot c-${ann.color}`}
                  data-md-nonprose="1"
                  title={`批注：${ann.comment || '查看批注'}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
                    marks.onOpenAnnotationFloat(ann, { x: r.left + r.width / 2, y: r.bottom });
                  }}
                >
                  <MessageSquare size={9} strokeWidth={2.4} />
                  {ann.replies.length > 0 && <span>{ann.replies.length + 1}</span>}
                </span>
              </React.Fragment>
            );
          }
          case 'math': {
            const absStart = baseCharOffset + tok.start;
            const absEnd = baseCharOffset + tok.end;
            const html = inlineMath(tok.tex);
            const search = atomicSearchProps(absStart, absEnd, marks);
            const mathAnn = marks.annMarks.find((m) => m.start < absEnd && m.end > absStart);
            const annCls = mathAnn
              ? [
                  'md-ann-mark',
                  `style-${mathAnn.annotation.style}`,
                  `c-${mathAnn.annotation.color}`,
                  absStart <= mathAnn.start ? 'ann-edge-start' : '',
                  absEnd >= mathAnn.end ? 'ann-edge-end' : '',
                  marks.selectedAnnotationId === mathAnn.annotation.id ? 'active' : '',
                  marks.jumpFlashAnnId === mathAnn.annotation.id ? 'md-jump-flash' : '',
                ]
                  .filter(Boolean)
                  .join(' ')
              : '';
            const hasMathDot = Boolean(
              mathAnn && absEnd >= mathAnn.end && (mathAnn.annotation.comment.trim() || mathAnn.annotation.replies.length > 0),
            );
            const mathAnnProps = mathAnn
              ? {
                  'data-ann-id': mathAnn.annotation.id,
                  onClick: (e: React.MouseEvent<HTMLElement>) => {
                    const sel = window.getSelection()?.toString().trim();
                    if (sel) return;
                    e.stopPropagation();
                    const r = e.currentTarget.getBoundingClientRect();
                    marks.onOpenAnnotationFloat(mathAnn.annotation, { x: r.left + r.width / 2, y: r.bottom });
                  },
                }
              : {};
            const mathNode = html ? (
              <span
                key={hasMathDot ? `${k}_m` : k}
                className={annCls ? `md-math-inline ${annCls}` : 'md-math-inline'}
                {...search}
                {...mathAnnProps}
                data-md-s={absStart}
                data-md-e={absEnd}
                data-md-nonprose="1"
                title={mathAnn?.annotation.comment ? `批注：${mathAnn.annotation.comment}` : tok.tex}
                dangerouslySetInnerHTML={{ __html: html }}
              />
            ) : (
              <code
                key={hasMathDot ? `${k}_m` : k}
                className={annCls ? `md-inline-code ${annCls}` : 'md-inline-code'}
                {...search}
                {...mathAnnProps}
                data-md-s={absStart}
                data-md-e={absEnd}
              >
                ${tok.tex}$
              </code>
            );
            if (!hasMathDot || !mathAnn) return mathNode;
            return (
              <React.Fragment key={k}>
                {mathNode}
                <span
                  className={`md-ann-comment-dot c-${mathAnn.annotation.color}`}
                  data-md-nonprose="1"
                  title={`批注：${mathAnn.annotation.comment || '查看批注'}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
                    marks.onOpenAnnotationFloat(mathAnn.annotation, { x: r.left + r.width / 2, y: r.bottom });
                  }}
                >
                  <MessageSquare size={9} strokeWidth={2.4} />
                  {mathAnn.annotation.replies.length > 0 && <span>{mathAnn.annotation.replies.length + 1}</span>}
                </span>
              </React.Fragment>
            );
          }
          case 'bold':
            return <strong key={k}>{renderMarkedText(tok.text, tok.start, k)}</strong>;
          case 'italic':
            return <em key={k}>{renderMarkedText(tok.text, tok.start, k)}</em>;
          case 'bolditalic':
            return (
              <strong key={k}>
                <em>{renderMarkedText(tok.text, tok.start, k)}</em>
              </strong>
            );
          case 'strike':
            return <del key={k}>{renderMarkedText(tok.text, tok.start, k)}</del>;
          case 'highlight':
            return (
              <mark key={k} className="md-inline-hl">
                {renderMarkedText(tok.text, tok.start, k)}
              </mark>
            );
          case 'link':
            return (
              <a
                key={k}
                href="#md-link"
                className="md-link"
                title={tok.href}
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  onOpenLink(tok.href, false);
                }}
              >
                {renderMarkedText(tok.text, tok.start, k)}
              </a>
            );
          case 'wikilink':
            return (
              <a
                key={k}
                href="#md-wikilink"
                className="md-wikilink"
                title={`打开笔记：${tok.target}`}
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  onOpenLink(tok.target, true);
                }}
              >
                {renderMarkedText(tok.text, tok.start, k)}
              </a>
            );
          case 'image':
            return (
              <MdImageFigure
                key={k}
                basePath={basePath}
                src={tok.src}
                alt={tok.alt}
                width={tok.width}
                canCallServerTools={canCallServerTools}
                bridge={bridge}
                onZoom={onZoomImage}
              />
            );
        }
      })}
    </>
  );
};

function resolveDomPointToCharOffset(blockEl: HTMLElement, container: Node, nodeOffset: number, preferEnd: boolean): number | null {
  const el = container.nodeType === Node.ELEMENT_NODE ? (container as HTMLElement) : container.parentElement;
  const nonProse = el?.closest('[data-md-nonprose="1"]') as HTMLElement | null;
  if (nonProse && blockEl.contains(nonProse)) {
    const attr = preferEnd ? nonProse.getAttribute('data-md-e') : nonProse.getAttribute('data-md-s');
    return attr !== null ? Number(attr) : null;
  }
  const seg = el?.closest('[data-md-s]') as HTMLElement | null;
  if (seg && blockEl.contains(seg)) {
    const base = Number(seg.getAttribute('data-md-s') || '0');
    if (container.nodeType === Node.TEXT_NODE) {
      let acc = 0;
      const walker = document.createTreeWalker(seg, NodeFilter.SHOW_TEXT);
      let cur = walker.nextNode();
      while (cur) {
        if (cur === container) {
          return base + acc + nodeOffset;
        }
        acc += (cur.textContent ?? '').length;
        cur = walker.nextNode();
      }
      return base + nodeOffset;
    }
    return Number(seg.getAttribute(preferEnd ? 'data-md-e' : 'data-md-s') || base);
  }
  return null;
}

// Revealing distant content replaces intrinsic size estimates with measured heights.
// Align again after that layout pass so the requested span lands in the viewport.
export function scrollToMarkdownTarget(target: Element, block: ScrollLogicalPosition) {
  if (!target.closest('.md-large')) {
    target.scrollIntoView({ block, behavior: 'smooth' });
    return;
  }
  const align = () => {
    if (target.isConnected) target.scrollIntoView({ block, behavior: 'instant' });
  };
  align();
  requestAnimationFrame(() => requestAnimationFrame(align));
}

const EMPTY_ANNOTATIONS: MdResolvedMark[] = [];
const EMPTY_MATCHES: MdSearchMatch[] = [];

const RawMarkdown = React.memo(function RawMarkdown({ source }: { source: string }) {
  const [limit, setLimit] = useState(128 * 1024);
  return <>
    <pre className="md-raw-pre">{source.slice(0, limit)}</pre>
    {source.length > limit && <button type="button" className="md-fm-toggle" onClick={() => setLimit(n => n + 128 * 1024)}>显示更多源码</button>}
  </>;
});

type BlockProps = Omit<InlineRendererProps, 'raw' | 'baseCharOffset'> & {
  blk: MdBlock;
  headingElsRef: React.RefObject<Map<string, HTMLElement>>;
  onCopyContent: MarkdownViewerProps['onCopyContent'];
};

const BlockRenderer = React.memo(function BlockRenderer({ blk, headingElsRef, onCopyContent, ...inlineProps }: BlockProps) {
  const [copied, setCopied] = useState(false);
  const { basePath, canCallServerTools, bridge, onZoomImage } = inlineProps;
  const commonProps = { 'data-md-block-idx': blk.blockIdx };
  let offset = blk.kind === 'callout' ? blk.title.length + 1 : 0;
  // Use the same separators as the parser's block.plainText, including empty table cells.
  const renderPart = (raw: string, separator = 1, tableCell = false) => {
    const start = offset;
    const length = inlinePlainText(raw).length;
    if (length || tableCell) offset += length + separator;
    return <InlineMarkdownRuns raw={raw} baseCharOffset={start} {...inlineProps} />;
  };

  const renderListItems = (
    items: MdListItem[],
    ordered: boolean,
  ): React.ReactNode => {
    const Tag = ordered ? 'ol' : 'ul';
    return (
      <Tag className="md-list">
        {items.map((item, idx) => (
          <li key={idx} className={item.checked !== undefined ? 'md-task-item' : undefined}>
            {item.checked !== undefined && (
              <span className={`md-task-box ${item.checked ? 'checked' : ''}`} aria-hidden="true">
                {item.checked && <Check size={10} strokeWidth={3} />}
              </span>
            )}
            <span className={item.checked !== undefined ? 'md-task-body' : 'md-li-body'}>
              {renderPart(item.raw)}
            </span>
            {item.children && renderListItems(item.children.items, item.children.ordered)}
          </li>
        ))}
      </Tag>
    );
  };

  switch (blk.kind) {
    case 'heading': {
      const Tag = (`h${blk.level}`) as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6';
      return (
        <Tag
          id={blk.id}
          ref={(el) => {
            if (el) headingElsRef.current.set(blk.id, el);
            else headingElsRef.current.delete(blk.id);
          }}
          className={`md-h${blk.level}`}
          {...commonProps}
        >
          <InlineMarkdownRuns raw={blk.raw} {...inlineProps} />
        </Tag>
      );
    }
    case 'paragraph':
      return (
        <p className="md-p" {...commonProps}>
          <InlineMarkdownRuns raw={blk.raw} {...inlineProps} />
        </p>
      );
    case 'math': {
      const html = displayMath(blk.tex);
      return (
        <div className="md-math-display" {...commonProps} {...atomicSearchProps(0, blk.plainText.length, inlineProps)}>
          {html ? (
            <div dangerouslySetInnerHTML={{ __html: html }} />
          ) : (
            <pre className="md-raw-pre">$$\n{blk.tex}\n$$</pre>
          )}
        </div>
      );
    }
    case 'code': {
      const lines = blk.code.split('\n');
      return (
        <div className="md-code-card" {...commonProps}>
          <div className="md-code-head">
            <span className="md-code-lang">{blk.lang || 'text'}</span>
            <button
              type="button"
              className="md-code-copy"
              onClick={() => {
                onCopyContent(blk.code, '已复制代码块');
                setCopied(true);
                window.setTimeout(() => setCopied(false), 1500);
              }}
              title="复制代码"
            >
              {copied ? <Check size={12} /> : <Copy size={12} />}
              <span>{copied ? '已复制' : '复制'}</span>
            </button>
          </div>
          <pre className="md-code-pre">
            <code>
              {lines.map((line, lIdx) => {
                const tokens = tokenizeCodeLine(line, blk.lang).map((tok, tIdx) => {
                  const start = offset;
                  offset += tok.text.length;
                  const cls = tok.type !== 'plain' ? `tok-${tok.type}` : undefined;
                  if (!inlineProps.annMarks.length && !inlineProps.searchMarks.length) {
                    return <span key={tIdx} className={cls} data-md-s={start} data-md-e={offset}>{tok.text}</span>;
                  }
                  return <span key={tIdx} className={cls}>{markedText(tok.text, start, String(tIdx), inlineProps)}</span>;
                });
                offset++; // newline between code lines
                return <div key={lIdx} className="md-code-line">{tokens}{line === '' ? '\n' : null}</div>;
              })}
            </code>
          </pre>
        </div>
      );
    }
    case 'callout':
      return (
        <div className={`md-callout callout-${blk.calloutType}`} {...commonProps}>
          <div className="md-callout-title">
            {CALLOUT_ICONS[blk.calloutType]}
            <span>{markedText(blk.title, 0, 'title', inlineProps)}</span>
          </div>
          {blk.lines.length > 0 && (
            <div className="md-callout-body">
              {blk.lines.map((ql, idx) => (
                <p key={idx}>
                  {renderPart(ql)}
                </p>
              ))}
            </div>
          )}
        </div>
      );
    case 'blockquote':
      return (
        <blockquote className="md-blockquote" {...commonProps}>
          {blk.lines.map((ql, idx) => (
            <p key={idx}>
              {renderPart(ql)}
            </p>
          ))}
        </blockquote>
      );
    case 'list':
      return (
        <div {...commonProps}>
          {renderListItems(blk.items, blk.ordered)}
        </div>
      );
    case 'table':
      return (
        <div className="md-table-wrap" {...commonProps}>
          <table className="md-table">
            <thead>
              <tr>
                {blk.headers.map((h, idx) => (
                  <th key={idx} style={{ textAlign: blk.alignments[idx] || 'left' }}>
                    {renderPart(h, idx === blk.headers.length - 1 ? 1 : 3, true)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {blk.rows.map((r, rIdx) => (
                <tr key={rIdx}>
                  {r.map((cell, cIdx) => (
                    <td key={cIdx} style={{ textAlign: blk.alignments[cIdx] || 'left' }}>
                      {renderPart(cell, cIdx === r.length - 1 ? 1 : 3, true)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case 'image':
      return (
        <div {...commonProps} {...atomicSearchProps(0, blk.plainText.length, inlineProps)}>
          <MdImageFigure
            basePath={basePath}
            src={blk.src}
            alt={blk.alt}
            width={blk.width}
            canCallServerTools={canCallServerTools}
            bridge={bridge}
            onZoom={onZoomImage}
          />
        </div>
      );
    case 'hr':
      return <hr className="md-hr" {...commonProps} />;
  }
});

// Search navigation updates at most two groups, even when a note has thousands of blocks.
const GROUP_SIZE = 64;
const BlockGroup = React.memo(function BlockGroup({
  blocks, annotations, matches, activeBlock, selectedBlock, flashBlock, activeMatchIndex,
  selectedAnnotationId, jumpFlashAnnId, ...common
}: Omit<BlockProps, 'blk' | 'annMarks' | 'searchMarks'> & {
  blocks: MdBlock[];
  annotations: Map<number, MdResolvedMark[]>;
  matches: Map<number, MdSearchMatch[]>;
  activeBlock?: number;
  selectedBlock?: number;
  flashBlock?: number;
}) {
  return blocks.map(blk => <BlockRenderer key={blk.blockIdx} blk={blk} {...common}
    annMarks={annotations.get(blk.blockIdx) ?? EMPTY_ANNOTATIONS}
    searchMarks={matches.get(blk.blockIdx) ?? EMPTY_MATCHES}
    activeMatchIndex={blk.blockIdx === activeBlock ? activeMatchIndex : -1}
    selectedAnnotationId={blk.blockIdx === selectedBlock ? selectedAnnotationId : null}
    jumpFlashAnnId={blk.blockIdx === flashBlock ? jumpFlashAnnId : null} />);
});

// Keep a block's props identical when another block's marks change.
function useStableMarkGroups<T>(groups: Map<number, T[]>, equal: (a: T, b: T) => boolean) {
  const previous = useRef<Map<number, T[]>>(new Map());
  const stable = useMemo(() => {
    const next = new Map(groups);
    for (const [block, marks] of groups) {
      const old = previous.current.get(block);
      if (old?.length === marks.length && marks.every((mark, i) => equal(mark, old[i]))) next.set(block, old);
    }
    return next;
  }, [groups, equal]);
  useLayoutEffect(() => { previous.current = stable; }, [stable]);
  return stable;
}

const sameMatch = (a: MdSearchMatch, b: MdSearchMatch) =>
  a.start === b.start && a.end === b.end && a.matchIndex === b.matchIndex;

export const MarkdownViewer = React.memo(function MarkdownViewer({
  file,
  docId,
  bridge,
  qaSettings,
  scale,
  darkPaper,
  wideMode,
  showRaw,
  showToc,
  showBilingual,
  annotations,
  selectedAnnotationId,
  searchQuery,
  activeMatchIndex,
  jumpFlashAnnId,
  canCallServerTools,
  canInsertChat,
  canSendMessage,
  scrollContainerRef: externalScrollRef,
  onHeadingsParsed,
  onProgressChange,
  onSearchMatchesChange,
  onTextSelected,
  onOpenAnnotationFloat,
  readHoverRef,
  onOpenExternalUrl,
  onOpenRelativeDoc,
  onNavigateJump,
  onCloseToc,
  onCloseBilingual,
  onInsertToChat,
  onCopyContent,
  onOpenModelSettings,
  showToast,
}: MarkdownViewerProps) {
  const internalScrollRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = externalScrollRef ?? internalScrollRef;
  const headingElsRef = useRef<Map<string, HTMLElement>>(new Map());

  const [fmExpanded, setFmExpanded] = useState(false);
  const tocRef = useRef<HTMLDivElement>(null);
  const [lightbox, setLightbox] = useState<{ dataUrl: string; alt: string } | null>(null);

  // Bilingual state
  const [targetLang, setTargetLang] = useState<TranslateTargetLang>('zh-CN');
  const [engine, setEngine] = useState<TranslateEngineMode>('auto');
  const [layoutMode, setLayoutMode] = useState<BilingualLayoutMode>('stacked');
  const [translating, setTranslating] = useState(false);
  const [translatingSegId, setTranslatingSegId] = useState<string | null>(null);
  const [entriesMap, setEntriesMap] = useState<Map<string, BilingualTranslationEntry>>(() => new Map());

  const parsed = useMemo(() => parseMarkdownDocument(file.content), [file.content]);
  const paragraphs = useMemo(() => showBilingual ? extractMarkdownParagraphs(file.content) : [], [file.content, showBilingual]);

  useEffect(() => {
    onHeadingsParsed?.(parsed.headings);
  }, [onHeadingsParsed, parsed.headings]);

  const resolvedAnns = useStableMarkGroups(useMemo(
    () => resolveMarkdownAnnotations(parsed.blocks, annotations),
    [annotations, parsed.blocks],
  ), Object.is);

  const searchMatches = useMemo(
    () => findMarkdownSearchMatches(parsed.blocks, searchQuery),
    [parsed.blocks, searchQuery],
  );

  useEffect(() => {
    onSearchMatchesChange?.(searchMatches);
  }, [onSearchMatchesChange, searchMatches]);

  const searchMatchesByBlock = useStableMarkGroups(useMemo(() => {
    const map = new Map<number, MdSearchMatch[]>();
    for (const m of searchMatches) {
      const list = map.get(m.blockIdx);
      if (list) list.push(m);
      else map.set(m.blockIdx, [m]);
    }
    return map;
  }, [searchMatches]), sameMatch);

  // Scroll to active search hit smoothly
  useEffect(() => {
    const hit = searchMatches[activeMatchIndex];
    if (!hit) return;
    const container = bodyRef.current;
    if (!container) return;
    const block = container.querySelector(`[data-md-block-idx="${hit.blockIdx}"]`);
    const activeEl = block?.querySelector('[data-search-match="active"]') ?? block;
    if (activeEl) {
      scrollToMarkdownTarget(activeEl, 'center');
    }
  }, [activeMatchIndex, bodyRef, searchMatches, showRaw]);

  // A Shift tap reads the live hovered element and its current geometry, even after scrolling.
  useLayoutEffect(() => {
    readHoverRef.current = () => {
      if (showRaw) return null;
      const el = bodyRef.current?.querySelector<HTMLElement>('[data-md-block-idx]:hover');
      if (!el) return null;
      const block = parsed.blocks[Number(el.dataset.mdBlockIdx)];
      return block?.plainText ? { blockIdx: block.blockIdx, text: block.plainText, rect: el.getBoundingClientRect() } : null;
    };
    return () => { readHoverRef.current = null; };
  }, [bodyRef, readHoverRef, parsed.blocks, showRaw]);

  const scrollFrame = useRef<number | null>(null);
  const activeTocItem = useRef<HTMLElement | null>(null);
  const handleBodyScroll = useCallback(() => {
    if (scrollFrame.current !== null) return;
    scrollFrame.current = requestAnimationFrame(() => {
      scrollFrame.current = null;
      const el = bodyRef.current;
      if (!el) return;
      const extent = el.scrollHeight - el.clientHeight;
      const ratio = extent > 0 ? Math.min(1, Math.max(0, el.scrollTop / extent)) : 0;
      onProgressChange?.(extent <= 2 ? 100 : Math.round(ratio * 100), ratio);
      if (!showToc || showRaw || !parsed.headings.length) return;
      // Near the end, a short final section can be visible but unable to reach the top.
      const viewport = el.getBoundingClientRect();
      const finalHeading = headingElsRef.current.get(parsed.headings[parsed.headings.length - 1].id);
      const finalSectionVisible = el.scrollTop > 0 && extent - el.scrollTop < el.clientHeight &&
        finalHeading && finalHeading.getBoundingClientRect().top < viewport.bottom;
      const threshold = finalSectionVisible ? Infinity : viewport.top + 72;
      let lo = 0, hi = parsed.headings.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        const heading = headingElsRef.current.get(parsed.headings[mid].id);
        if (heading && heading.getBoundingClientRect().top <= threshold) lo = mid + 1;
        else hi = mid;
      }
      const item = tocRef.current?.children.item(Math.max(0, lo - 1)) as HTMLElement | null;
      if (activeTocItem.current !== item) {
        activeTocItem.current?.classList.remove('active');
        activeTocItem.current = item;
        item?.classList.add('active');
      }
    });
  }, [bodyRef, onProgressChange, parsed.headings, showToc, showRaw]);

  useLayoutEffect(() => {
    handleBodyScroll();
    const observer = new ResizeObserver(handleBodyScroll);
    const body = bodyRef.current;
    if (body) observer.observe(body);
    if (body?.firstElementChild) observer.observe(body.firstElementChild);
    return () => {
      observer.disconnect();
      activeTocItem.current?.classList.remove('active');
      activeTocItem.current = null;
      if (scrollFrame.current !== null) cancelAnimationFrame(scrollFrame.current);
      scrollFrame.current = null;
    };
  }, [handleBodyScroll, bodyRef]);

  useEffect(() => {
    if (!lightbox) return;
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') setLightbox(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [lightbox]);

  // Bilingual cache load
  useEffect(() => {
    if (!showBilingual || !canCallServerTools) return;
    let cancelled = false;
    bridge
      .getPageTranslations(docId, 1, targetLang)
      .then((list) => {
        if (cancelled) return;
        const next = new Map<string, BilingualTranslationEntry>();
        for (const item of list) next.set(item.segmentId, item);
        setEntriesMap(next);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [bridge, canCallServerTools, docId, showBilingual, targetLang]);

  const handleTranslateAll = useCallback(
    async (forceRefresh = false) => {
      if (!canCallServerTools || paragraphs.length === 0) return;
      setTranslating(true);
      try {
        const res = await bridge.translateSegments({
          docId,
          page: 1,
          segments: paragraphs.map((p) => ({ segmentId: p.segmentId, text: p.text })),
          targetLang,
          engine,
          forceRefresh,
        });
        setEntriesMap((prev) => {
          const next = new Map(prev);
          for (const item of res.entries) next.set(item.segmentId, item);
          return next;
        });
        showToast(
          res.newlyTranslated > 0
            ? `已翻译 ${res.newlyTranslated} 段（命中缓存 ${res.cachedHits} 段）`
            : `全部 ${res.entries.length} 段已由缓存加载`,
        );
      } catch (err) {
        showToast(`翻译失败：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setTranslating(false);
      }
    },
    [bridge, canCallServerTools, docId, engine, paragraphs, showToast, targetLang],
  );

  const handleTranslateSingle = useCallback(
    async (p: ExtractedParagraph) => {
      if (!canCallServerTools) return;
      setTranslatingSegId(p.segmentId);
      try {
        const res = await bridge.translateSegments({
          docId,
          page: 1,
          segments: [{ segmentId: p.segmentId, text: p.text }],
          targetLang,
          engine,
          forceRefresh: true,
        });
        setEntriesMap((prev) => {
          const next = new Map(prev);
          for (const item of res.entries) next.set(item.segmentId, item);
          return next;
        });
      } catch (err) {
        showToast(`翻译失败：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setTranslatingSegId(null);
      }
    },
    [bridge, canCallServerTools, docId, engine, showToast, targetLang],
  );

  const handleClearCache = useCallback(async () => {
    if (!canCallServerTools) return;
    await bridge.clearPageTranslations(docId, 1, targetLang);
    setEntriesMap(new Map());
    showToast('已清空本文档翻译缓存');
  }, [bridge, canCallServerTools, docId, showToast, targetLang]);

  const jumpToHeadingId = useCallback(
    (headingId: string) => {
      const container = bodyRef.current;
      const target = headingElsRef.current.get(headingId);
      if (!container || !target) return;
      onNavigateJump?.(container.scrollTop);
      scrollToMarkdownTarget(target, 'start');

    },
    [bodyRef, onNavigateJump],
  );

  const handleOpenLink = useCallback(
    async (href: string, isWiki: boolean) => {
      const trimmed = href.trim();
      if (!trimmed) return;
      if (!isWiki && /^https?:\/\//i.test(trimmed)) {
        onOpenExternalUrl(trimmed);
        return;
      }
      if (!isWiki && trimmed.startsWith('#')) {
        const slug = trimmed.slice(1).toLowerCase();
        const found = parsed.headings.find((h) => h.slug === slug || h.id === slug);
        if (found) jumpToHeadingId(found.id);
        return;
      }
      const [filePart, anchorPart] = trimmed.split('#');
      if (!filePart && anchorPart) {
        const found = parsed.headings.find(
          (h) => h.slug === anchorPart.toLowerCase() || h.text.toLowerCase() === anchorPart.toLowerCase(),
        );
        if (found) jumpToHeadingId(found.id);
        return;
      }
      if (!canCallServerTools) {
        showToast(`无法在当前模式下打开链接：${trimmed}`);
        return;
      }
      try {
        const resolved = await bridge.resolveRelativePath(file.path, filePart);
        if (resolved.exists && resolved.resolvedPath && resolved.kind) {
          onOpenRelativeDoc(resolved.resolvedPath, resolved.kind);
        } else {
          showToast(`未找到关联文档：${filePart}`);
        }
      } catch (err) {
        showToast(`打开链接失败：${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [bridge, canCallServerTools, file.path, jumpToHeadingId, onOpenExternalUrl, onOpenRelativeDoc, parsed.headings, showToast],
  );

  const findPrecedingSection = useCallback(
    (blockIdx: number): string | undefined => {
      let nearest: string | undefined;
      for (const h of parsed.headings) {
        if (h.blockIdx <= blockIdx) nearest = h.text;
        else break;
      }
      return nearest;
    },
    [parsed.headings],
  );

  const handlePaperMouseUp = () => {
    if (showRaw) return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
    const range = sel.getRangeAt(0);
    const quote = sel.toString().replace(/\s+\n/g, '\n').trim();
    if (!quote) return;

    const startEl = (
      range.startContainer.nodeType === Node.ELEMENT_NODE
        ? (range.startContainer as HTMLElement)
        : range.startContainer.parentElement
    )?.closest('[data-md-block-idx]') as HTMLElement | null;
    if (!startEl) return;

    const blockIdx = Number(startEl.getAttribute('data-md-block-idx') || '-1');
    const block = parsed.blocks[blockIdx];
    if (!block) return;

    let charStart = resolveDomPointToCharOffset(startEl, range.startContainer, range.startOffset, false);
    if (charStart === null) {
      const idx = block.plainText.indexOf(quote);
      charStart = idx !== -1 ? idx : 0;
    }
    const ratio = block.plainText.length > 0 ? Math.max(0, Math.min(0.99, charStart / block.plainText.length)) : 0;
    const { context } = buildContextSnippet({
      beforeRaw: block.plainText.slice(0, charStart),
      quote,
      afterRaw: block.plainText.slice(charStart + quote.length),
    });

    const box = range.getBoundingClientRect();
    onTextSelected({
      page: blockIdx + 1,
      rects: [{ x: ratio, y: 0, w: 1, h: 0.05 }],
      quote,
      context,
      section: findPrecedingSection(blockIdx),
      anchorX: box.left + box.width / 2,
      anchorY: box.top,
      suggestedStyle: 'highlight',
    });
  };

  const onZoomImage = useCallback((dataUrl: string, alt: string) => setLightbox({ dataUrl, alt }), []);
  const blockGroups = useMemo(() => {
    const groups: MdBlock[][] = [];
    for (let i = 0; i < parsed.blocks.length; i += GROUP_SIZE) groups.push(parsed.blocks.slice(i, i + GROUP_SIZE));
    return groups;
  }, [parsed.blocks]);
  const annotationBlocks = useMemo(() => {
    const map = new Map<string, number>();
    for (const [idx, marks] of resolvedAnns) for (const mark of marks) map.set(mark.annotation.id, idx);
    return map;
  }, [resolvedAnns]);
  const activeBlock = searchMatches[activeMatchIndex]?.blockIdx;
  const selectedBlock = selectedAnnotationId ? annotationBlocks.get(selectedAnnotationId) : undefined;
  const flashBlock = jumpFlashAnnId ? annotationBlocks.get(jumpFlashAnnId) : undefined;

  return (
    <div className="md-viewer-stage">
      {showToc && (
        <aside className="side-drawer">
          <div className="drawer-header">
            <span>目录大纲 ({parsed.headings.length})</span>
            <button type="button" className="icon-btn" onClick={onCloseToc} title="关闭目录">
              <X size={14} />
            </button>
          </div>
          <div className="drawer-scroll" ref={tocRef}>
            {parsed.headings.length === 0 ? (
              <div className="empty-state">当前文档暂无标题大纲</div>
            ) : (
              parsed.headings.map((h) => (
                <div
                  key={h.id}
                  className="toc-item md-toc-item"
                  style={{ paddingLeft: 10 + (h.level - 1) * 14 }}
                  onClick={() => jumpToHeadingId(h.id)}
                  title={h.text}
                >
                  <span className="toc-title">{h.text}</span>
                </div>
              ))
            )}
          </div>
        </aside>
      )}

      <div
        ref={bodyRef}
        className="md-viewer-body"
        onScroll={handleBodyScroll}
        onMouseUp={handlePaperMouseUp}
      >
        <article
          className={`md-paper-sheet ${parsed.blocks.length >= 300 || file.content.length >= 262144 ? 'md-large' : ''} ${wideMode ? 'wide' : ''} ${darkPaper ? 'dark-paper' : ''}`}
          style={{ '--md-zoom': String(scale) } as React.CSSProperties}
        >
          {showRaw ? (
            <RawMarkdown key={file.path} source={file.content} />
          ) : (
            <>
              {parsed.frontmatter.length > 0 && (
                <div className="md-frontmatter">
                  <button
                    type="button"
                    className="md-fm-toggle"
                    onClick={() => setFmExpanded((v) => !v)}
                  >
                    {fmExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                    <span>文档属性 ({parsed.frontmatter.length})</span>
                  </button>
                  {fmExpanded ? (
                    <div className="md-fm-grid">
                      {parsed.frontmatter.map((entry, idx) => (
                        <div key={idx} className="md-fm-row">
                          <span className="md-fm-key">{entry.key}</span>
                          <span className="md-fm-val">{entry.value}</span>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="md-fm-preview">
                      {parsed.frontmatter.slice(0, 3).map((entry, idx) => (
                        <span key={idx} className="md-fm-chip">
                          <b>{entry.key}</b>: {entry.value}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {blockGroups.map((blocks, group) => {
                const contains = (idx?: number) => idx !== undefined && Math.floor(idx / GROUP_SIZE) === group;
                return <BlockGroup key={group} blocks={blocks} annotations={resolvedAnns} matches={searchMatchesByBlock}
                  activeBlock={contains(activeBlock) ? activeBlock : undefined}
                  activeMatchIndex={contains(activeBlock) ? activeMatchIndex : -1}
                  selectedBlock={contains(selectedBlock) ? selectedBlock : undefined}
                  selectedAnnotationId={contains(selectedBlock) ? selectedAnnotationId : null}
                  flashBlock={contains(flashBlock) ? flashBlock : undefined}
                  jumpFlashAnnId={contains(flashBlock) ? jumpFlashAnnId : null}
                  basePath={file.path} bridge={bridge} canCallServerTools={canCallServerTools}
                  headingElsRef={headingElsRef} onCopyContent={onCopyContent} onOpenAnnotationFloat={onOpenAnnotationFloat}
                  onOpenLink={handleOpenLink} onZoomImage={onZoomImage} />;
              })}
            </>
          )}
        </article>
      </div>

      {showBilingual && (
        <BilingualPane
          title={`双语对照 · ${file.name}`}
          pageNumber={1}
          paragraphs={paragraphs}
          extracting={false}
          translating={translating}
          translatingSegmentId={translatingSegId}
          translationsBySegment={entriesMap}
          targetLang={targetLang}
          engine={engine}
          layoutMode={layoutMode}
          qaSettings={qaSettings ?? { askMode: 'auto', profiles: [] }}
          canSendMessage={canSendMessage}
          canInsertChat={canInsertChat}
          onChangeTargetLang={setTargetLang}
          onChangeEngine={setEngine}
          onChangeLayoutMode={setLayoutMode}
          onTranslatePage={(force) => void handleTranslateAll(force)}
          onTranslateSingle={(p) => void handleTranslateSingle(p)}
          onClearPageCache={() => void handleClearCache()}
          onCopyText={(txt, msg) => onCopyContent(txt, msg)}
          onInsertToChat={onInsertToChat}
          onOpenModelSettings={onOpenModelSettings}
          onClose={onCloseBilingual}
        />
      )}

      {lightbox && (
        <div
          className="md-lightbox-backdrop"
          onClick={() => setLightbox(null)}
          title="点击空白处或按 Esc 关闭大图"
        >
          <img src={lightbox.dataUrl} alt={lightbox.alt} className="md-lightbox-img" onClick={(e) => e.stopPropagation()} />
          {lightbox.alt && <div className="md-lightbox-caption">{lightbox.alt}</div>}
        </div>
      )}
    </div>
  );
});
