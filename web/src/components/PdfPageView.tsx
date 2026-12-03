import React, { useEffect, useRef, useState } from 'react';
import { MessageSquare, RotateCw, Sparkles } from 'lucide-react';
import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import type {
  NormalizedRect,
  PdfAnnotation,
  QaThreadSummary,
} from '../../../src/types.js';
import {
  computeCappedCanvasMetrics,
  getTextItemViewportRect,
  isSafeExternalUrl,
  pdfjsLib,
  type PdfTextItemLike,
} from '../pdfEngine.js';
import { buildContextSnippet } from '../contextAnchor.js';
import { getRotatedPageSize, rotateNormalizedRect, unrotateNormalizedRect } from '../layoutMath.js';
import { mergeLineRects } from '../rectUtils.js';
import type { InteractionMode } from './Toolbar.js';

export interface SearchHighlightRect {
  matchIndex: number;
  rect: NormalizedRect;
}

interface LinkHitbox {
  id: string;
  rect: NormalizedRect;
  externalUrl?: string;
  dest?: string | unknown[] | null;
  action?: string;
  tooltip: string;
}

export interface SelectionDraft {
  page: number;
  rects: NormalizedRect[];
  quote: string;
  context?: string;
  section?: string;
  anchorX: number;
  anchorY: number;
  suggestedStyle: 'highlight' | 'area' | 'note';
  snapshotBase64?: string;
}

interface PdfPageViewProps {
  pdfDoc: PDFDocumentProxy;
  pageNumber: number;
  scale: number;
  baseWidth: number;
  baseHeight: number;
  extraRotation?: 0 | 90 | 180 | 270;
  maxCanvasPixels?: number;
  mode: InteractionMode;
  darkPaper: boolean;
  isVisible: boolean;
  containerReady: boolean;
  allowRender?: boolean;
  previewDataUrl?: string;
  annotations: PdfAnnotation[];
  qaSummaries?: Record<string, QaThreadSummary>;
  selectedAnnotationId: string | null;
  searchHighlights: SearchHighlightRect[];
  activeSearchMatchIndex: number;
  flashTopFraction: number | null;
  registerPageElement: (pageNumber: number, el: HTMLDivElement | null) => void;
  onPageDimensions?: (pageNumber: number, width: number, height: number) => void;
  onPageRendered?: (pageNumber: number) => void;
  onRenderError?: (pageNumber: number, message: string) => void;
  onTextOrAreaSelected: (draft: SelectionDraft) => void;
  onOpenAnnotationFloat: (
    ann: PdfAnnotation,
    target: 'comment' | 'qa' | 'both',
    anchor: { x: number; y: number },
  ) => void;
  onOpenAnnotationSidebar: (ann: PdfAnnotation) => void;
  onOpenExternalUrl: (url: string) => void;
  onInternalJump: (dest: string | unknown[] | null | undefined, action?: string) => void;
}

export const PdfPageView: React.FC<PdfPageViewProps> = ({
  pdfDoc,
  pageNumber,
  scale,
  baseWidth,
  baseHeight,
  extraRotation = 0,
  maxCanvasPixels = 4_000_000,
  mode,
  darkPaper,
  isVisible,
  containerReady,
  allowRender = true,
  previewDataUrl,
  annotations,
  qaSummaries,
  selectedAnnotationId,
  searchHighlights,
  activeSearchMatchIndex,
  flashTopFraction,
  registerPageElement,
  onPageDimensions,
  onPageRendered,
  onRenderError,
  onTextOrAreaSelected,
  onOpenAnnotationFloat,
  onOpenAnnotationSidebar,
  onOpenExternalUrl,
  onInternalJump,
}) => {
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const textLayerRef = useRef<HTMLDivElement | null>(null);
  const pageProxyRef = useRef<PDFPageProxy | null>(null);
  const renderedRef = useRef(false);

  const [rendered, setRendered] = useState(false);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const [links, setLinks] = useState<LinkHitbox[]>([]);
  const [dragBox, setDragBox] = useState<NormalizedRect | null>(null);
  const dragStartRef = useRef<{ x: number; y: number; button: number } | null>(null);
  const dragBoxRef = useRef<NormalizedRect | null>(null);
  const rightDraggedRef = useRef(false);
  const suppressContextUntilRef = useRef(0);
  const linkDownRef = useRef<{ x: number; y: number } | null>(null);
  const annDownRef = useRef<{ x: number; y: number } | null>(null);
  const clickTimerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (clickTimerRef.current) window.clearTimeout(clickTimerRef.current);
    },
    [],
  );

  const scheduleSingleOrDoubleClick = (
    e: React.MouseEvent,
    ann: PdfAnnotation,
    target: 'comment' | 'qa' | 'both',
  ) => {
    e.stopPropagation();
    const clickX = e.clientX;
    const clickY = e.clientY;
    if (clickTimerRef.current) {
      window.clearTimeout(clickTimerRef.current);
      clickTimerRef.current = null;
    }
    clickTimerRef.current = window.setTimeout(() => {
      clickTimerRef.current = null;
      const sel = window.getSelection()?.toString().trim();
      if (sel) return;
      onOpenAnnotationFloat(ann, target, { x: clickX, y: clickY });
    }, 210);
  };

  const triggerDoubleClickSidebar = (e: React.MouseEvent, ann: PdfAnnotation) => {
    e.stopPropagation();
    if (clickTimerRef.current) {
      window.clearTimeout(clickTimerRef.current);
      clickTimerRef.current = null;
    }
    onOpenAnnotationSidebar(ann);
  };

  const onPageDimensionsRef = useRef(onPageDimensions);
  onPageDimensionsRef.current = onPageDimensions;
  const onPageRenderedRef = useRef(onPageRendered);
  onPageRenderedRef.current = onPageRendered;
  const onRenderErrorRef = useRef(onRenderError);
  onRenderErrorRef.current = onRenderError;

  const rotatedDims = getRotatedPageSize(baseWidth, baseHeight, extraRotation);
  const cssWidth = Math.max(120, Math.round(rotatedDims.width * scale));
  const cssHeight = Math.max(120, Math.round(rotatedDims.height * scale));

  // Register DOM ref for scroll tracking & shared IntersectionObserver
  useEffect(() => {
    const el = wrapperRef.current;
    registerPageElement(pageNumber, el);
    return () => {
      registerPageElement(pageNumber, null);
      if (canvasRef.current) {
        canvasRef.current.width = 0;
        canvasRef.current.height = 0;
      }
      try {
        pageProxyRef.current?.cleanup();
      } catch {
        // Ignore cleanup failure
      }
      pageProxyRef.current = null;
    };
  }, [pageNumber, registerPageElement]);

  // Render canvas, TextLayer, and Hyperlink hitboxes when visible and container has non-zero layout
  useEffect(() => {
    if (!isVisible) {
      renderedRef.current = false;
      if (canvasRef.current) {
        canvasRef.current.dataset.rendered = '0';
        // Immediately release GPU/Skia backing surface for scrolled-away pages
        canvasRef.current.width = 0;
        canvasRef.current.height = 0;
      }
      try {
        pageProxyRef.current?.cleanup();
      } catch {
        // Ignore cleanup failure
      }
      pageProxyRef.current = null;
      setRendered(false);
      setRenderError(null);
      setLinks([]);
      if (textLayerRef.current) {
        textLayerRef.current.innerHTML = '';
      }
      return;
    }
    if (!containerReady || !allowRender) {
      return;
    }

    let cancelled = false;
    let renderTask: { cancel: () => void; promise: Promise<void> } | null = null;
    let textLayerInstance: { cancel: () => void; render: () => Promise<void> } | null = null;
    let tempBufferCanvas: HTMLCanvasElement | null = null;

    const renderPage = async () => {
      try {
        setRenderError(null);
        const page = await pdfDoc.getPage(pageNumber);
        if (cancelled) return;
        pageProxyRef.current = page;

        // Correct odd/landscape page dimensions on demand (including pages 31..1000+)
        const unscaled = page.getViewport({ scale: 1 });
        onPageDimensionsRef.current?.(pageNumber, unscaled.width, unscaled.height);

        const effectiveRot = (((page.rotate || 0) + extraRotation) % 360 + 360) % 360;
        const viewport = page.getViewport({ scale, rotation: effectiveRot });
        const canvas = canvasRef.current;
        if (!canvas) return;

        const { dpr, width: targetW, height: targetH } = computeCappedCanvasMetrics(
          viewport.width,
          viewport.height,
          window.devicePixelRatio || 1,
          maxCanvasPixels,
        );

        // Double-buffer already rendered pages (e.g. during in-place hot reload or zoom) for zero white flash!
        const useDoubleBuffer = renderedRef.current && canvas.width > 0 && canvas.height > 0;
        const drawCanvas = useDoubleBuffer ? document.createElement('canvas') : canvas;
        if (useDoubleBuffer) tempBufferCanvas = drawCanvas;
        drawCanvas.width = targetW;
        drawCanvas.height = targetH;

        const drawCtx = drawCanvas.getContext('2d', { alpha: false });
        if (!drawCtx) return;

        renderTask = page.render({
          canvas: drawCanvas,
          canvasContext: drawCtx,
          viewport,
          transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
        } as never) as unknown as { cancel: () => void; promise: Promise<void> };

        await renderTask.promise;
        if (cancelled) return;

        if (useDoubleBuffer) {
          canvas.width = targetW;
          canvas.height = targetH;
          const mainCtx = canvas.getContext('2d', { alpha: false });
          mainCtx?.drawImage(drawCanvas, 0, 0);
          drawCanvas.width = 0;
          drawCanvas.height = 0;
          tempBufferCanvas = null;
        }
        // Let `.pdf-page-canvas { width: 100%; height: 100% }` keep canvas 100% locked to
        // `.pdf-page-wrapper` & percentage annotation overlays even mid-resize!
        canvas.style.width = '';
        canvas.style.height = '';
        renderedRef.current = true;
        canvas.dataset.rendered = '1';
        setRendered(true);
        onPageRenderedRef.current?.(pageNumber);

        // Yield one animation frame so crisp canvas pixels paint to screen immediately
        // before building the TextLayer DOM and scanning hyperlink annotations!
        await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
        if (cancelled) return;

        // Render selectable TextLayer ONLY when container has non-zero dimensions so PDF.js v5
        // TextLayer.#ensureMinFontSizeComputed() never caches 0 in a hidden 0x0 tab!
        const textContainer = textLayerRef.current;
        const wrapperW = wrapperRef.current?.clientWidth ?? 0;
        if (textContainer && containerReady && wrapperW > 0) {
          textContainer.innerHTML = '';
          textContainer.style.setProperty('--total-scale-factor', String(viewport.scale));
          const textContent = await page.getTextContent();
          if (cancelled) return;

          textLayerInstance = new pdfjsLib.TextLayer({
            textContentSource: textContent,
            container: textContainer,
            viewport,
          }) as unknown as { cancel: () => void; render: () => Promise<void> };
          await textLayerInstance.render();
        }

        // Extract PDF Hyperlinks (external URLs + internal GoTo destinations)
        const rawAnnots = await page.getAnnotations({ intent: 'display' });
        if (cancelled) return;

        const extractedLinks: LinkHitbox[] = [];
        let idx = 0;
        for (const raw of rawAnnots as Array<Record<string, unknown>>) {
          if (raw.subtype !== 'Link' || !Array.isArray(raw.rect) || raw.rect.length < 4) continue;
          const vr = viewport.convertToViewportRectangle(raw.rect as [number, number, number, number]);
          const minX = Math.min(vr[0], vr[2]) / viewport.width;
          const minY = Math.min(vr[1], vr[3]) / viewport.height;
          const width = Math.abs(vr[2] - vr[0]) / viewport.width;
          const height = Math.abs(vr[3] - vr[1]) / viewport.height;
          if (width <= 0.001 || height <= 0.001) continue;

          const urlCandidate =
            (typeof raw.url === 'string' && raw.url) ||
            (typeof raw.unsafeUrl === 'string' && raw.unsafeUrl) ||
            '';
          const dest = raw.dest as string | unknown[] | null | undefined;
          const action = typeof raw.action === 'string' ? raw.action : undefined;

          if (isSafeExternalUrl(urlCandidate)) {
            extractedLinks.push({
              id: `link_${pageNumber}_${idx++}`,
              rect: {
                x: Math.max(0, Math.min(1, minX)),
                y: Math.max(0, Math.min(1, minY)),
                w: Math.max(0, Math.min(1, width)),
                h: Math.max(0, Math.min(1, height)),
              },
              externalUrl: urlCandidate,
              tooltip: `外部链接：${urlCandidate}`,
            });
          } else if (dest || action) {
            extractedLinks.push({
              id: `link_${pageNumber}_${idx++}`,
              rect: {
                x: Math.max(0, Math.min(1, minX)),
                y: Math.max(0, Math.min(1, minY)),
                w: Math.max(0, Math.min(1, width)),
                h: Math.max(0, Math.min(1, height)),
              },
              dest,
              action,
              tooltip: action ? `文档导航 (${action})` : '文档内部跳转链接',
            });
          }
        }
        setLinks(extractedLinks);
      } catch (err) {
        const name = (err as { name?: string })?.name;
        if (!cancelled && name !== 'RenderingCancelledException' && name !== 'AbortException') {
          const msg = err instanceof Error ? err.message : String(err);
          console.warn(`[PDF Reader] Render error on page ${pageNumber}:`, err);
          setRenderError(msg);
          onRenderErrorRef.current?.(pageNumber, msg);
        }
      }
    };

    renderPage();

    return () => {
      cancelled = true;
      if (tempBufferCanvas) {
        tempBufferCanvas.width = 0;
        tempBufferCanvas.height = 0;
        tempBufferCanvas = null;
      }
      try {
        renderTask?.cancel();
      } catch {
        // Ignore
      }
      try {
        textLayerInstance?.cancel();
      } catch {
        // Ignore
      }
    };
  }, [pdfDoc, pageNumber, scale, extraRotation, maxCanvasPixels, isVisible, containerReady, allowRender, retryNonce]);

  // Extract exact line-aware surrounding text & nearest heading around a DOM text selection Range.
  // Disambiguates duplicate occurrences of short terms (e.g. "当量") on the same page with 100% precision.
  const extractDomSelectionContext = (
    textLayer: HTMLDivElement,
    range: Range,
    quote: string,
  ): { context?: string; section?: string } => {
    try {
      const spans = Array.from(textLayer.querySelectorAll('span')).filter((s) => s.childElementCount === 0);
      if (spans.length > 0) {
        const beforeParts: string[] = [];
        const afterParts: string[] = [];
        let prevBeforeTop: number | null = null;
        let prevAfterTop: number | null = null;

        const appendWithLineBreak = (
          parts: string[],
          text: string,
          top: number,
          prevTop: number | null,
        ): number => {
          if (!text) return prevTop ?? top;
          if (prevTop !== null && Math.abs(top - prevTop) > 4) {
            parts.push('\n');
          } else if (parts.length > 0 && !parts[parts.length - 1].endsWith('\n') && !parts[parts.length - 1].endsWith(' ')) {
            parts.push(' ');
          }
          parts.push(text);
          return top;
        };

        for (const span of spans) {
          const txt = span.textContent ?? '';
          if (!txt) continue;
          const top = span.getBoundingClientRect().top;

          if (!range.intersectsNode(span)) {
            const cmp = range.comparePoint(span, 0);
            if (cmp < 0) {
              prevBeforeTop = appendWithLineBreak(beforeParts, txt, top, prevBeforeTop);
            } else {
              prevAfterTop = appendWithLineBreak(afterParts, txt, top, prevAfterTop);
            }
          } else {
            if (span.contains(range.startContainer)) {
              try {
                const pre = document.createRange();
                pre.selectNodeContents(span);
                pre.setEnd(range.startContainer, range.startOffset);
                const preText = pre.toString();
                if (preText) {
                  prevBeforeTop = appendWithLineBreak(beforeParts, preText, top, prevBeforeTop);
                }
              } catch {
                // Ignore partial start slice
              }
            }
            if (span.contains(range.endContainer)) {
              try {
                const post = document.createRange();
                post.selectNodeContents(span);
                post.setStart(range.endContainer, range.endOffset);
                const postText = post.toString();
                if (postText) {
                  prevAfterTop = appendWithLineBreak(afterParts, postText, top, prevAfterTop);
                }
              } catch {
                // Ignore partial end slice
              }
            }
          }
        }

        return buildContextSnippet({
          beforeRaw: beforeParts.join(''),
          quote,
          afterRaw: afterParts.join(''),
        });
      }
    } catch {
      // Fallback below
    }

    try {
      const pre = document.createRange();
      pre.selectNodeContents(textLayer);
      pre.setEnd(range.startContainer, range.startOffset);
      const post = document.createRange();
      post.selectNodeContents(textLayer);
      post.setStart(range.endContainer, range.endOffset);
      return buildContextSnippet({
        beforeRaw: pre.toString(),
        quote,
        afterRaw: post.toString(),
      });
    } catch {
      return {};
    }
  };

  // Text selection capture in default mode
  const handleTextMouseUp = () => {
    if (mode !== 'select') return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;

    const text = sel.toString().replace(/\s+\n/g, '\n').trim();
    if (!text) return;

    const wrapper = wrapperRef.current;
    const textLayer = textLayerRef.current;
    if (!wrapper || !textLayer) return;

    const range = sel.getRangeAt(0);
    if (!textLayer.contains(range.commonAncestorContainer)) return;

    const pageBox = wrapper.getBoundingClientRect();
    if (pageBox.width <= 0 || pageBox.height <= 0) return;

    const lineSpanBoxes: Array<{ top: number; bottom: number; left: number; right: number; height: number; cy: number }> = [];
    for (const sp of textLayer.querySelectorAll('span')) {
      if (!sp.textContent || !sp.textContent.trim()) continue;
      const b = sp.getBoundingClientRect();
      if (b.width < 1 || b.height < 2) continue;
      lineSpanBoxes.push({
        top: b.top,
        bottom: b.bottom,
        left: b.left,
        right: b.right,
        height: b.height,
        cy: (b.top + b.bottom) / 2,
      });
    }

    const rawRects: NormalizedRect[] = [];
    const clientRects = Array.from(range.getClientRects());
    for (const r of clientRects) {
      if (r.width < 1.5 || r.height < 1.5) continue;
      // Unify tight pure-CJK span boxes to match the full vertical line envelope of peer spans on the same baseline
      let envTop = r.top;
      let envBottom = r.bottom;
      const rCy = (r.top + r.bottom) / 2;
      for (const sb of lineSpanBoxes) {
        if (sb.height > r.height * 1.65) continue;
        if (Math.abs(sb.cy - rCy) > Math.max(r.height, sb.height) * 0.45) continue;
        if (sb.right < r.left - r.height * 4 || sb.left > r.right + r.height * 4) continue;
        envTop = Math.min(envTop, sb.top);
        envBottom = Math.max(envBottom, sb.bottom);
      }
      if (envBottom - envTop > r.height * 1.45) {
        const extra = (r.height * 1.45 - r.height) / 2;
        envTop = Math.max(envTop, r.top - extra);
        envBottom = Math.min(envBottom, r.bottom + extra);
      }

      const x = (r.left - pageBox.left) / pageBox.width;
      const y = (envTop - pageBox.top) / pageBox.height;
      const w = r.width / pageBox.width;
      const h = (envBottom - envTop) / pageBox.height;
      if (x + w < 0 || x > 1 || y + h < 0 || y > 1) continue;
      rawRects.push({
        x: Math.max(0, Math.min(1, x)),
        y: Math.max(0, Math.min(1, y)),
        w: Math.max(0.002, Math.min(1 - Math.max(0, x), w)),
        h: Math.max(0.002, Math.min(1 - Math.max(0, y), h)),
      });
    }
    if (rawRects.length === 0) return;

    const merged = mergeLineRects(rawRects);
    const firstClient = range.getBoundingClientRect();
    const { context, section } = extractDomSelectionContext(textLayer, range, text);
    onTextOrAreaSelected({
      page: pageNumber,
      rects: merged.map((r) => unrotateNormalizedRect(r, extraRotation)),
      quote: text,
      context,
      section,
      anchorX: firstClient.left + firstClient.width / 2,
      anchorY: firstClient.top,
      suggestedStyle: 'highlight',
    });
  };

  // Area box drag & Note pin handlers
  const getNormalizedPoint = (clientX: number, clientY: number): { x: number; y: number } | null => {
    const wrapper = wrapperRef.current;
    if (!wrapper) return null;
    const box = wrapper.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0) return null;
    return {
      x: Math.max(0, Math.min(1, (clientX - box.left) / box.width)),
      y: Math.max(0, Math.min(1, (clientY - box.top) / box.height)),
    };
  };

  const cropCanvasRegion = (rect: NormalizedRect): string | undefined => {
    const canvas = canvasRef.current;
    if (!canvas || canvas.width === 0 || canvas.height === 0) return undefined;
    try {
      const sx = Math.floor(rect.x * canvas.width);
      const sy = Math.floor(rect.y * canvas.height);
      const sw = Math.max(4, Math.floor(rect.w * canvas.width));
      const sh = Math.max(4, Math.floor(rect.h * canvas.height));

      const maxDim = 960;
      const ratio = Math.min(1, maxDim / Math.max(sw, sh));
      const out = document.createElement('canvas');
      out.width = Math.max(1, Math.round(sw * ratio));
      out.height = Math.max(1, Math.round(sh * ratio));
      const ctx = out.getContext('2d');
      if (!ctx) return undefined;
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, out.width, out.height);
      ctx.drawImage(canvas, sx, sy, sw, sh, 0, 0, out.width, out.height);
      return out.toDataURL('image/png');
    } catch {
      return undefined;
    }
  };

  const extractSpatialTextAndContext = async (
    rect: NormalizedRect,
    isNote = false,
  ): Promise<{ quote: string; context?: string; section?: string }> => {
    const page = pageProxyRef.current;
    if (!page) return { quote: '' };
    try {
      const effectiveRot = (((page.rotate || 0) + extraRotation) % 360 + 360) % 360;
      const vp = page.getViewport({ scale: 1, rotation: effectiveRot });
      const tc = await page.getTextContent();
      const positioned: Array<{ str: string; hasEOL: boolean; rect: NormalizedRect }> = [];
      for (const item of tc.items as PdfTextItemLike[]) {
        if (!item.str || !item.transform) continue;
        const r = getTextItemViewportRect(vp, item);
        if (!r) continue;
        positioned.push({ str: item.str, hasEOL: Boolean(item.hasEOL), rect: r });
      }
      if (positioned.length === 0) return { quote: '' };

      const matchedIndices: number[] = [];
      if (!isNote) {
        for (let i = 0; i < positioned.length; i++) {
          const r = positioned[i].rect;
          const cx = r.x + r.w / 2;
          const cy = r.y + r.h / 2;
          if (
            cx >= rect.x - 0.01 &&
            cx <= rect.x + rect.w + 0.01 &&
            cy >= rect.y - 0.01 &&
            cy <= rect.y + rect.h + 0.01
          ) {
            matchedIndices.push(i);
          }
        }
      }

      let firstIdx: number;
      let lastIdx: number;
      if (matchedIndices.length > 0) {
        firstIdx = matchedIndices[0];
        lastIdx = matchedIndices[matchedIndices.length - 1];
      } else {
        // Note pin or image-only area: find spatially nearest text item as anchor
        const targetX = rect.x + rect.w / 2;
        const targetY = rect.y + rect.h / 2;
        let bestIdx = 0;
        let bestDist = Infinity;
        for (let i = 0; i < positioned.length; i++) {
          const r = positioned[i].rect;
          const dist = Math.hypot(r.x + r.w / 2 - targetX, (r.y + r.h / 2 - targetY) * 1.4);
          if (dist < bestDist) {
            bestDist = dist;
            bestIdx = i;
          }
        }
        firstIdx = bestIdx;
        lastIdx = bestIdx;
      }

      const joinSlice = (start: number, end: number): string => {
        const parts: string[] = [];
        for (let i = start; i < end; i++) {
          const cur = positioned[i];
          if (i > start) {
            const prev = positioned[i - 1];
            if (prev.hasEOL || Math.abs(cur.rect.y - prev.rect.y) > 0.012) {
              parts.push('\n');
            } else {
              parts.push(' ');
            }
          }
          parts.push(cur.str);
        }
        return parts.join('');
      };

      const quote = isNote
        ? ''
        : matchedIndices
            .map((i) => positioned[i].str)
            .join(' ')
            .replace(/\s+/g, ' ')
            .trim();
      const beforeRaw = joinSlice(0, isNote ? firstIdx + 1 : firstIdx);
      const afterRaw = joinSlice(lastIdx + 1, positioned.length);
      const { context, section } = buildContextSnippet({ beforeRaw, quote, afterRaw, isNote });
      return { quote, context, section };
    } catch {
      return { quote: '' };
    }
  };

  const finishAreaDrag = async (clientX: number, clientY: number) => {
    const finalBox = dragBoxRef.current;
    dragStartRef.current = null;
    dragBoxRef.current = null;
    setDragBox(null);
    if (finalBox && finalBox.w >= 0.015 && finalBox.h >= 0.015) {
      const snapshotBase64 = cropCanvasRegion(finalBox);
      const { quote, context, section } = await extractSpatialTextAndContext(finalBox, false);
      onTextOrAreaSelected({
        page: pageNumber,
        rects: [unrotateNormalizedRect(finalBox, extraRotation)],
        quote,
        context,
        section,
        anchorX: clientX,
        anchorY: clientY,
        suggestedStyle: 'area',
        snapshotBase64,
      });
    }
  };

  // Attach window-level mousemove/mouseup while dragging area box (left-click in area mode OR right-click anytime)
  const handleMouseDown = (e: React.MouseEvent) => {
    const isRightButton = e.button === 2;
    const isLeftButton = e.button === 0;
    if (!isRightButton && !isLeftButton) return;
    if (isRightButton && (e.target as HTMLElement)?.closest('button, input, textarea, a, .ann-pin, .ann-comment-dot')) {
      return;
    }

    if ((isLeftButton && mode === 'area') || isRightButton) {
      const pt = getNormalizedPoint(e.clientX, e.clientY);
      if (!pt) return;
      if (isLeftButton) {
        e.preventDefault();
      } else {
        rightDraggedRef.current = false;
      }
      dragStartRef.current = { x: pt.x, y: pt.y, button: e.button };
      const initial = { x: pt.x, y: pt.y, w: 0, h: 0 };
      dragBoxRef.current = isLeftButton ? initial : null;
      if (isLeftButton) {
        setDragBox(initial);
      }

      const onWinMove = (ev: MouseEvent) => {
        if (!dragStartRef.current) return;
        const nextPt = getNormalizedPoint(ev.clientX, ev.clientY);
        if (!nextPt) return;
        const start = dragStartRef.current;
        const dw = Math.abs(nextPt.x - start.x);
        const dh = Math.abs(nextPt.y - start.y);
        if (start.button === 2) {
          if (dw < 0.008 && dh < 0.008 && !rightDraggedRef.current) {
            return;
          }
          rightDraggedRef.current = true;
          suppressContextUntilRef.current = Date.now() + 600;
        }
        const nextBox: NormalizedRect = {
          x: Math.min(start.x, nextPt.x),
          y: Math.min(start.y, nextPt.y),
          w: dw,
          h: dh,
        };
        dragBoxRef.current = nextBox;
        setDragBox(nextBox);
      };

      const onWinUp = (ev: MouseEvent) => {
        window.removeEventListener('mousemove', onWinMove);
        window.removeEventListener('mouseup', onWinUp);
        if (dragStartRef.current) {
          if (dragStartRef.current.button === 2 && rightDraggedRef.current) {
            suppressContextUntilRef.current = Date.now() + 600;
          }
          void finishAreaDrag(ev.clientX, ev.clientY);
        }
      };

      window.addEventListener('mousemove', onWinMove);
      window.addEventListener('mouseup', onWinUp);
    } else if (isLeftButton && mode === 'note') {
      const pt = getNormalizedPoint(e.clientX, e.clientY);
      if (!pt) return;
      e.preventDefault();
      const noteRect: NormalizedRect = { x: pt.x, y: pt.y, w: 0.03, h: 0.03 };
      const anchorX = e.clientX;
      const anchorY = e.clientY;
      void extractSpatialTextAndContext(noteRect, true).then(({ context, section }) => {
        onTextOrAreaSelected({
          page: pageNumber,
          rects: [unrotateNormalizedRect(noteRect, extraRotation)],
          quote: '',
          context,
          section,
          anchorX,
          anchorY,
          suggestedStyle: 'note',
        });
      });
    }
  };

  const handleMouseUp = () => {
    if (mode === 'select') {
      handleTextMouseUp();
    }
  };

  return (
    <div
      ref={wrapperRef}
      data-page-number={pageNumber}
      className={`pdf-page-wrapper mode-${mode} ${darkPaper ? 'dark-paper-mode' : ''}`}
      style={{ width: cssWidth, height: cssHeight }}
      onMouseDown={handleMouseDown}
      onMouseUp={handleMouseUp}
      onContextMenu={(e) => {
        if (rightDraggedRef.current || Date.now() < suppressContextUntilRef.current) {
          e.preventDefault();
          rightDraggedRef.current = false;
        }
      }}
    >
      {isVisible ? (
        <canvas ref={canvasRef} className={`pdf-page-canvas ${darkPaper ? 'dark-paper' : ''}`} />
      ) : (
        <div className="pdf-page-placeholder">第 {pageNumber} 页</div>
      )}

      {!rendered && !renderError && isVisible && (
        previewDataUrl ? (
          <img
            src={previewDataUrl}
            alt={`第 ${pageNumber} 页缓存预览`}
            className={`pdf-page-canvas ${darkPaper ? 'dark-paper' : ''}`}
            style={{
              position: 'absolute',
              inset: 0,
              width: '100%',
              height: '100%',
              objectFit: 'contain',
              pointerEvents: 'none',
            }}
          />
        ) : (
          <div className="pdf-page-placeholder" style={{ position: 'absolute', inset: 0 }}>
            正在渲染第 {pageNumber} 页...
          </div>
        )
      )}

      {renderError && isVisible && (
        <div className="pdf-page-error">
          <div>第 {pageNumber} 页渲染失败：{renderError}</div>
          <button
            type="button"
            className="mini-btn accent"
            onClick={(e) => {
              e.stopPropagation();
              setRenderError(null);
              setRetryNonce((n) => n + 1);
            }}
          >
            <RotateCw size={12} /> 重试渲染
          </button>
        </div>
      )}

      {/* Search highlights */}
      {searchHighlights.length > 0 && (
        <div className="search-match-layer">
          {searchHighlights.map((m, idx) => {
            const rr = rotateNormalizedRect(m.rect, extraRotation);
            return (
              <div
                key={`${m.matchIndex}_${idx}`}
                className={`search-match-box ${m.matchIndex === activeSearchMatchIndex ? 'active' : ''}`}
                style={{
                  left: `${rr.x * 100}%`,
                  top: `${rr.y * 100}%`,
                  width: `${rr.w * 100}%`,
                  height: `${rr.h * 100}%`,
                }}
              />
            );
          })}
        </div>
      )}

      {/* Selectable PDF.js TextLayer */}
      <div ref={textLayerRef} className="textLayer" />

      {/* User & Agent Annotations Overlay */}
      <div className="annotation-overlay-layer">
        {annotations.map((ann) => {
          const isActive = ann.id === selectedAnnotationId;
          const qaSummary = qaSummaries?.[ann.id];
          const hasQaBadge = Boolean(qaSummary && qaSummary.messageCount > 0);
          const qaCountText = qaSummary
            ? qaSummary.pendingCount > 0
              ? `${qaSummary.messageCount}…`
              : `${qaSummary.messageCount}`
            : '';

          if (ann.style === 'note') {
            const pt = rotateNormalizedRect(ann.rects[0] ?? { x: 0.9, y: 0.1, w: 0.03, h: 0.03 }, extraRotation);
            return (
              <React.Fragment key={ann.id}>
                <div
                  className={`ann-pin c-${ann.color} ${isActive ? 'active' : ''}`}
                  style={{ left: `${pt.x * 100}%`, top: `${pt.y * 100}%` }}
                  title={`${ann.comment ? `批注：${ann.comment}\n` : ''}单击打开浮窗 · 双击打开右侧总览`}
                  onMouseDown={(e) => {
                    e.stopPropagation();
                    annDownRef.current = { x: e.clientX, y: e.clientY };
                  }}
                  onClick={(e) => {
                    const down = annDownRef.current;
                    annDownRef.current = null;
                    if (down && Math.hypot(e.clientX - down.x, e.clientY - down.y) > 4) return;
                    scheduleSingleOrDoubleClick(e, ann, 'comment');
                  }}
                  onDoubleClick={(e) => triggerDoubleClickSidebar(e, ann)}
                >
                  <MessageSquare size={12} />
                </div>
                {hasQaBadge && (
                  <span
                    className={`ann-qa-dot ${qaSummary?.pendingCount ? 'pending' : ''}`}
                    style={{
                      left: `clamp(2px, calc(${pt.x * 100}% + 12px), calc(100% - 46px))`,
                      top: `clamp(2px, calc(${pt.y * 100}% - 12px), calc(100% - 20px))`,
                    }}
                    title={`AI 问答（${qaSummary?.messageCount} 条消息）· 单击打开问答浮窗 · 双击打开总览`}
                    onClick={(e) => scheduleSingleOrDoubleClick(e, ann, 'qa')}
                    onDoubleClick={(e) => triggerDoubleClickSidebar(e, ann)}
                  >
                    <Sparkles size={10} strokeWidth={2.2} />
                    <span>{qaCountText}</span>
                  </span>
                )}
              </React.Fragment>
            );
          }

          const rotatedAnnRects = ann.rects.map((r) => rotateNormalizedRect(r, extraRotation));
          const displayRects =
            ann.style === 'highlight' || ann.style === 'underline' || ann.style === 'strike'
              ? mergeLineRects(rotatedAnnRects)
              : rotatedAnnRects;
          const firstRect = displayRects[0];
          const hasCommentBadge = Boolean(firstRect && (ann.comment.trim() || ann.replies.length > 0));
          return (
            <React.Fragment key={ann.id}>
              {displayRects.map((r, idx) => {
                const padTop = ann.style === 'highlight' ? r.h * 0.05 : 0;
                const padBottom =
                  ann.style === 'highlight' ? r.h * 0.14 : ann.style === 'underline' ? r.h * 0.12 : 0;
                const padX = ann.style === 'highlight' ? Math.min(0.002, r.h * 0.1) : 0;
                const drawX = Math.max(0, r.x - padX);
                const drawY = Math.max(0, r.y - padTop);
                const drawW = Math.min(1 - drawX, r.w + padX * 2);
                const drawH = Math.min(1 - drawY, r.h + padTop + padBottom);
                return (
                <div
                  key={`${ann.id}_${idx}`}
                  className={`ann-rect style-${ann.style} c-${ann.color} ${isActive ? 'active' : ''}`}
                  style={{
                    left: `${drawX * 100}%`,
                    top: `${drawY * 100}%`,
                    width: `${drawW * 100}%`,
                    height: `${drawH * 100}%`,
                  }}
                  title={
                    ann.comment
                      ? `批注：${ann.comment}\n单击打开评论 · 双击打开右侧总览`
                      : '单击打开评论 · 双击打开右侧总览'
                  }
                  onMouseDown={(e) => {
                    if (e.button === 0) {
                      annDownRef.current = { x: e.clientX, y: e.clientY };
                    }
                  }}
                  onClick={(e) => {
                    const down = annDownRef.current;
                    annDownRef.current = null;
                    if (down && Math.hypot(e.clientX - down.x, e.clientY - down.y) > 4) return;
                    scheduleSingleOrDoubleClick(e, ann, 'comment');
                  }}
                  onDoubleClick={(e) => triggerDoubleClickSidebar(e, ann)}
                >
                  {ann.style === 'area' && (
                    <>
                      <span className="area-bracket b-tl" />
                      <span className="area-bracket b-tr" />
                      <span className="area-bracket b-bl" />
                      <span className="area-bracket b-br" />
                    </>
                  )}
                </div>
                );
              })}
              {(hasCommentBadge || hasQaBadge) && firstRect && (
                <div
                  className="ann-badges-row"
                  style={{
                    left: `clamp(2px, calc(${(firstRect.x + firstRect.w) * 100}% - 4px), calc(100% - ${
                      hasCommentBadge && hasQaBadge ? 72 : 44
                    }px))`,
                    top: `clamp(2px, calc(${firstRect.y * 100}% - 10px), calc(100% - 20px))`,
                  }}
                >
                  {hasCommentBadge && (
                    <span
                      className={`ann-comment-dot c-${ann.color}`}
                      title={`批注：${ann.comment || '查看批注'}\n单击打开批注浮窗 · 双击打开总览`}
                      onClick={(e) => scheduleSingleOrDoubleClick(e, ann, 'comment')}
                      onDoubleClick={(e) => triggerDoubleClickSidebar(e, ann)}
                    >
                      <MessageSquare size={10} strokeWidth={2.2} />
                      {ann.replies.length > 0 && <span>{ann.replies.length + 1}</span>}
                    </span>
                  )}
                  {hasQaBadge && (
                    <span
                      className={`ann-qa-dot ${qaSummary?.pendingCount ? 'pending' : ''}`}
                      title={`AI 问答（${qaSummary?.messageCount} 条记录）\n单击打开 AI 问答浮窗 · 双击打开总览`}
                      onClick={(e) => scheduleSingleOrDoubleClick(e, ann, 'qa')}
                      onDoubleClick={(e) => triggerDoubleClickSidebar(e, ann)}
                    >
                      <Sparkles size={10} strokeWidth={2.2} />
                      <span>{qaCountText}</span>
                    </span>
                  )}
                </div>
              )}
            </React.Fragment>
          );
        })}
      </div>

      {/* Hyperlinks Overlay */}
      <div className="link-overlay-layer">
        {links.map((link) => (
          <div
            key={link.id}
            className={`pdf-link-hitbox ${link.externalUrl ? 'external' : 'internal'}`}
            style={{
              left: `${link.rect.x * 100}%`,
              top: `${link.rect.y * 100}%`,
              width: `${link.rect.w * 100}%`,
              height: `${link.rect.h * 100}%`,
            }}
            title={link.tooltip}
            onMouseDown={(e) => {
              if (e.button === 0) {
                linkDownRef.current = { x: e.clientX, y: e.clientY };
              }
            }}
            onClick={(e) => {
              // Distinguish click (<= 4px movement) from text-selection drag across a link,
              // so stale selections elsewhere never block clicking a hyperlink!
              const down = linkDownRef.current;
              linkDownRef.current = null;
              if (down) {
                const dist = Math.hypot(e.clientX - down.x, e.clientY - down.y);
                if (dist > 4) return;
              }
              e.stopPropagation();
              window.getSelection()?.removeAllRanges();
              if (link.externalUrl) {
                onOpenExternalUrl(link.externalUrl);
              } else {
                onInternalJump(link.dest, link.action);
              }
            }}
          />
        ))}
      </div>

      {/* Area drag preview */}
      {dragBox && (
        <div
          className="area-drag-preview"
          style={{
            left: `${dragBox.x * 100}%`,
            top: `${dragBox.y * 100}%`,
            width: `${dragBox.w * 100}%`,
            height: `${dragBox.h * 100}%`,
          }}
        >
          <span className="area-bracket b-tl" />
          <span className="area-bracket b-tr" />
          <span className="area-bracket b-bl" />
          <span className="area-bracket b-br" />
        </div>
      )}

      {/* Jump arrival pulse indicator */}
      {flashTopFraction !== null && (
        <div
          className="jump-flash-band"
          style={{ top: `${Math.max(0, Math.min(92, flashTopFraction * 100))}%` }}
        />
      )}

      <span className="pdf-page-num-badge">{pageNumber}</span>
    </div>
  );
};
