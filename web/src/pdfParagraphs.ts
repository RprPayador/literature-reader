import type { PDFPageProxy } from 'pdfjs-dist';
import type { NormalizedRect } from '../../src/types.js';

export interface ExtractedParagraph {
  segmentId: string;
  index: number;
  text: string;
  rect?: NormalizedRect;
  kind?: 'heading' | 'body';
  centered?: boolean;
}

export interface TextSpanBox {
  str: string;
  x: number;
  y: number;
  w: number;
  h: number;
  hasEOL?: boolean;
}

interface LineBox {
  text: string;
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  h: number;
}

function joinSmartText(prev: string, next: string): string {
  const a = prev.trimEnd();
  const b = next.trimStart();
  if (!a) return b;
  if (!b) return a;
  // De-hyphenate wrapped English words like "visualiza-\ntion" -> "visualization"
  if (/[A-Za-z]-$/.test(a) && /^[a-z]/.test(b)) {
    return `${a.slice(0, -1)}${b}`;
  }
  const lastChar = a[a.length - 1];
  const firstChar = b[0];
  if (/[\u4e00-\u9fff]/.test(lastChar) && /[\u4e00-\u9fff]/.test(firstChar)) {
    return `${a}${b}`;
  }
  return `${a} ${b}`;
}

/**
 * Estimate a two-column vertical gutter X in [0.42, 0.58] if the page contains
 * substantial parallel left/right blocks separated by an empty vertical band.
 */
function detectColumnGutterX(spans: TextSpanBox[]): number | null {
  if (spans.length < 16) return null;
  const bodySpans = spans.filter((s) => s.y > 0.14 && s.y < 0.92 && s.str.trim().length > 0 && s.w < 0.46);
  if (bodySpans.length < 12) return null;

  let bestX: number | null = null;
  let bestScore = -1;

  for (let probe = 0.44; probe <= 0.56; probe += 0.01) {
    let crossing = 0;
    let leftCount = 0;
    let rightCount = 0;
    for (const s of bodySpans) {
      const sEnd = s.x + s.w;
      if (s.x < probe - 0.004 && sEnd > probe + 0.004) {
        crossing++;
      } else if (sEnd <= probe + 0.006) {
        leftCount++;
      } else if (s.x >= probe - 0.006) {
        rightCount++;
      }
    }
    if (leftCount >= 6 && rightCount >= 6) {
      const crossRatio = crossing / bodySpans.length;
      if (crossRatio <= 0.18) {
        const balance = Math.min(leftCount, rightCount) - crossing * 4;
        if (balance > bestScore) {
          bestScore = balance;
          bestX = probe;
        }
      }
    }
  }

  return bestX;
}

function buildLinesFromSpans(spans: TextSpanBox[], gutterX: number | null): LineBox[] {
  if (spans.length === 0) return [];
  const sorted = [...spans].sort((a, b) => (Math.abs(a.y - b.y) < Math.min(a.h, b.h) * 0.45 ? a.x - b.x : a.y - b.y));
  const groups: TextSpanBox[][] = [];

  for (const span of sorted) {
    const midY = span.y + span.h * 0.5;
    let matched: TextSpanBox[] | null = null;
    for (let i = groups.length - 1; i >= Math.max(0, groups.length - 4); i--) {
      const g = groups[i];
      const ref = g[0];
      const refMidY = ref.y + ref.h * 0.5;
      const tol = Math.max(ref.h, span.h, 0.008) * 0.55;
      if (Math.abs(midY - refMidY) <= tol) {
        matched = g;
        break;
      }
    }
    if (matched) {
      matched.push(span);
    } else {
      groups.push([span]);
    }
  }

  const lines: LineBox[] = [];
  for (const g of groups) {
    g.sort((a, b) => a.x - b.x);
    const splitByColumnGap: TextSpanBox[][] = [];
    let currentCol: TextSpanBox[] = [];

    for (const item of g) {
      if (currentCol.length === 0) {
        currentCol.push(item);
        continue;
      }
      const prev = currentCol[currentCol.length - 1];
      const prevEnd = prev.x + prev.w;
      const gap = item.x - prevEnd;
      const minH = Math.max(0.006, Math.min(prev.h, item.h));
      const crossesGutter =
        gutterX !== null &&
        prevEnd <= gutterX + 0.012 &&
        item.x >= gutterX - 0.012 &&
        gap > minH * 0.75;
      const wideHorizontalGap = gap > Math.max(0.018, minH * 1.45);

      if (crossesGutter || wideHorizontalGap) {
        splitByColumnGap.push(currentCol);
        currentCol = [item];
      } else {
        currentCol.push(item);
      }
    }
    if (currentCol.length > 0) splitByColumnGap.push(currentCol);

    for (const seg of splitByColumnGap) {
      let text = '';
      let x0 = 1;
      let y0 = 1;
      let x1 = 0;
      let y1 = 0;
      let maxH = 0;
      for (const s of seg) {
        const piece = s.str;
        if (!piece.trim() && !text) continue;
        if (text && !text.endsWith(' ') && !piece.startsWith(' ')) {
          const gap = s.x - x1;
          text += gap > s.h * 0.12 ? ' ' : '';
        }
        text += piece;
        x0 = Math.min(x0, s.x);
        y0 = Math.min(y0, s.y);
        x1 = Math.max(x1, s.x + s.w);
        y1 = Math.max(y1, s.y + s.h);
        maxH = Math.max(maxH, s.h);
      }
      const clean = text.replace(/\s+/g, ' ').trim();
      if (clean) {
        lines.push({ text: clean, x0, x1, y0, y1, h: maxH });
      }
    }
  }

  return lines;
}

function orderLinesReadingOrder(lines: LineBox[], detectedGutterX: number | null): LineBox[] {
  if (lines.length <= 2) return lines;
  const splitX = detectedGutterX ?? 0.5;
  const leftLines: LineBox[] = [];
  const rightLines: LineBox[] = [];
  const fullLines: LineBox[] = [];

  for (const line of lines) {
    if (line.x1 <= splitX + 0.015) leftLines.push(line);
    else if (line.x0 >= splitX - 0.015) rightLines.push(line);
    else fullLines.push(line);
  }

  const isTwoColumn = detectedGutterX !== null || (leftLines.length >= 4 && rightLines.length >= 4);
  if (!isTwoColumn) {
    return [...lines].sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
  }

  const ordered: LineBox[] = [];
  const spanBands = [...fullLines].sort((a, b) => a.y0 - b.y0);
  let bandTop = 0;

  const flushRange = (minY: number, maxY: number) => {
    const l = leftLines.filter((x) => x.y0 >= minY && x.y0 < maxY).sort((a, b) => a.y0 - b.y0);
    const r = rightLines.filter((x) => x.y0 >= minY && x.y0 < maxY).sort((a, b) => a.y0 - b.y0);
    ordered.push(...l, ...r);
  };

  for (const span of spanBands) {
    flushRange(bandTop, span.y0);
    ordered.push(span);
    bandTop = span.y0 + 0.0001;
  }
  flushRange(bandTop, 1.1);
  return ordered;
}

function isBoundaryHeadingOrCaption(text: string): boolean {
  if (/^(?:Abstract|Index Terms|Keywords|Introduction|Related Work|Conclusion|Conclusions|Acknowledgements|References)[:.\s]*$/i.test(text)) {
    return true;
  }
  if (/^(?:[IVX]+\.\s+[A-Z]|\d+(?:\.\d+)*\.?\s+[A-Z])/.test(text) && text.length <= 90) {
    return true;
  }
  if (/^(?:Figure|Fig\.|Table|Algorithm)\s+\d+[.:]/i.test(text)) {
    return true;
  }
  return false;
}

function isAuthorOrTinyMarginFragment(params: {
  text: string;
  x0: number;
  x1: number;
  y0: number;
  kind: 'heading' | 'body';
  lineCount: number;
}): boolean {
  const { text, x0, x1, y0, kind, lineCount } = params;
  const w = x1 - x0;
  // Never replace tiny cramped author/affiliation cells (e.g., "INRIA ∗", "Tokyo Tech †") in top author band:
  // replacing a 5%-wide cell with a 16-char translated institution name turns it into a tall vertical strip covering figures.
  if (y0 < 0.27 && kind === 'body' && lineCount <= 2 && w < 0.24 && !isBoundaryHeadingOrCaption(text)) {
    return true;
  }
  // Skip standalone figure sub-panel labels that sit directly beneath tiny photos (very narrow or bracketed "(a) ... (b) ..." ok if wide)
  if (lineCount === 1 && w < 0.08 && !isBoundaryHeadingOrCaption(text) && kind === 'body') {
    return true;
  }
  return false;
}

export function extractParagraphsFromSpanBoxes(
  spans: TextSpanBox[],
  pageNumber: number,
): ExtractedParagraph[] {
  const gutterX = detectColumnGutterX(spans);
  const lines = orderLinesReadingOrder(buildLinesFromSpans(spans, gutterX), gutterX);
  if (lines.length === 0) return [];

  const heights = lines.map((l) => l.h).sort((a, b) => a - b);
  const medianH = heights[Math.floor(heights.length / 2)] || 0.014;

  const rawParagraphs: Array<{ lines: LineBox[]; kind: 'heading' | 'body' }> = [];
  let current: LineBox[] = [];

  const flushParagraph = () => {
    if (current.length === 0) return;
    const avgH = current.reduce((s, l) => s + l.h, 0) / current.length;
    const combinedText = current.map((l) => l.text).join(' ').trim();
    const kind: 'heading' | 'body' =
      (current.length <= 2 && avgH >= medianH * 1.15) ||
      (current.length === 1 && isBoundaryHeadingOrCaption(combinedText) && !/^(?:Figure|Fig\.|Table|Algorithm)/i.test(combinedText))
        ? 'heading'
        : 'body';
    rawParagraphs.push({ lines: current, kind });
    current = [];
  };

  for (const line of lines) {
    // Skip isolated page numbers and arXiv stamps
    if (/^\d{1,4}$/.test(line.text) && (line.y0 < 0.06 || line.y0 > 0.92)) {
      continue;
    }
    if (/^arXiv:\d{4}\.\d+/i.test(line.text)) {
      continue;
    }
    if (current.length === 0) {
      current.push(line);
      if (isBoundaryHeadingOrCaption(line.text) && !/^(?:Figure|Fig\.|Table|Algorithm)/i.test(line.text)) {
        flushParagraph();
      }
      continue;
    }
    const prev = current[current.length - 1];
    const sameColumn = Math.abs(line.x0 - prev.x0) < 0.14 && line.y0 >= prev.y0 - medianH * 0.5;
    const vGap = line.y0 - prev.y1;
    const isHeadingBreak = Math.abs(line.h - prev.h) > medianH * 0.22;
    const isLargeGap = vGap > Math.max(prev.h, medianH) * 0.8;
    const isPrevSentenceEnd = /[.!?。！？:：]$/.test(prev.text);
    const isNewParagraphIndent = line.x0 - prev.x0 > medianH * 0.85 && isPrevSentenceEnd;
    const isExplicitBoundary = isBoundaryHeadingOrCaption(line.text);

    if (!sameColumn || isHeadingBreak || isLargeGap || isNewParagraphIndent || isExplicitBoundary) {
      flushParagraph();
    }
    current.push(line);
    if (isExplicitBoundary && !/^(?:Figure|Fig\.|Table|Algorithm)/i.test(line.text)) {
      flushParagraph();
    }
  }
  flushParagraph();

  const formatted: ExtractedParagraph[] = [];
  for (let i = 0; i < rawParagraphs.length; i++) {
    const p = rawParagraphs[i];
    let text = '';
    let x0 = 1;
    let y0 = 1;
    let x1 = 0;
    let y1 = 0;
    for (const l of p.lines) {
      text = joinSmartText(text, l.text);
      x0 = Math.min(x0, l.x0);
      y0 = Math.min(y0, l.y0);
      x1 = Math.max(x1, l.x1);
      y1 = Math.max(y1, l.y1);
    }
    const cleanText = text.trim();
    if (!cleanText) continue;
    if (cleanText.length <= 2 && p.kind === 'body') continue;
    if (isAuthorOrTinyMarginFragment({ text: cleanText, x0, x1, y0, kind: p.kind, lineCount: p.lines.length })) {
      continue;
    }

    const boxCenter = (x0 + x1) / 2;
    const isCenteredInLeftCol = gutterX !== null && x1 <= gutterX && Math.abs(boxCenter - gutterX * 0.54) < 0.06 && x1 - x0 < 0.16;
    const isCenteredFull = Math.abs(boxCenter - 0.5) < 0.06 && x1 - x0 < 0.85;
    const centered = p.kind === 'heading' && (isCenteredInLeftCol || isCenteredFull);

    // Give centered short headings (e.g., "Abstract" -> "摘要") comfortable minimum width so they don't wrap vertically
    let finalX0 = Math.max(0, x0);
    let finalW = Math.max(0.02, Math.min(1 - finalX0, x1 - finalX0));
    if (centered && finalW < 0.16) {
      const expand = 0.16;
      finalX0 = Math.max(0, boxCenter - expand / 2);
      finalW = expand;
    }

    formatted.push({
      segmentId: `p${pageNumber}_s${formatted.length + 1}`,
      index: formatted.length,
      text: cleanText,
      kind: p.kind,
      centered,
      rect: {
        x: finalX0,
        y: Math.max(0, y0),
        w: finalW,
        h: Math.max(0.01, Math.min(1 - y0, y1 - y0)),
      },
    });
  }

  return formatted.slice(0, 40);
}

export async function extractPdfPageParagraphs(
  page: PDFPageProxy,
  pageNumber: number,
): Promise<ExtractedParagraph[]> {
  const viewport = page.getViewport({ scale: 1 });
  const textContent = await page.getTextContent();
  const spans: TextSpanBox[] = [];
  const vw = viewport.width || 1;
  const vh = viewport.height || 1;

  for (const rawItem of textContent.items) {
    if (!('str' in rawItem) || !rawItem.str) continue;
    // Skip vertically rotated side-margin watermarks (e.g., 90-deg rotated arXiv timestamp along page edge)
    const [a, b, c, d, tx, ty] = rawItem.transform;
    const isRotatedVertical = Math.abs(b) > Math.abs(a) * 0.5 || Math.abs(c) > Math.abs(d) * 0.5;
    if (isRotatedVertical) continue;

    const fontH = Math.hypot(c, d) || rawItem.height || 10;
    const width = Math.max(0, rawItem.width || 0);
    const [vx, vy] = viewport.convertToViewportPoint(tx, ty);
    const normW = Math.min(1, width / vw);
    const normH = Math.min(0.12, Math.max(0.006, fontH / vh));
    const normX = Math.max(0, Math.min(1, vx / vw));
    const normY = Math.max(0, Math.min(1, vy / vh - normH * 0.85));

    spans.push({
      str: rawItem.str,
      x: normX,
      y: normY,
      w: normW,
      h: normH,
      hasEOL: rawItem.hasEOL,
    });
  }

  return extractParagraphsFromSpanBoxes(spans, pageNumber);
}

export function extractMarkdownParagraphs(content: string): ExtractedParagraph[] {
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  const blocks: ExtractedParagraph[] = [];
  let buffer: string[] = [];
  let inCode = false;

  const flush = () => {
    const text = buffer.join('\n').trim();
    buffer = [];
    if (!text) return;
    const isHeading = /^#{1,6}\s+/.test(text);
    const clean = text.replace(/^#{1,6}\s+/, '').trim();
    if (!clean) return;
    blocks.push({
      segmentId: `md_s${blocks.length + 1}`,
      index: blocks.length,
      text: clean,
      kind: isHeading ? 'heading' : 'body',
    });
  };

  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      flush();
      inCode = !inCode;
      continue;
    }
    if (inCode) continue;
    if (!line.trim()) {
      flush();
      continue;
    }
    if (/^\s*#{1,6}\s+/.test(line)) {
      flush();
      buffer.push(line.trim());
      flush();
      continue;
    }
    buffer.push(line.trim());
  }
  flush();

  return blocks.slice(0, 40);
}
