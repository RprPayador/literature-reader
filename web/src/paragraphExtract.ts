export interface SpanGeomBox {
  text: string;
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface ExtractedParagraph {
  text: string;
  rect: { left: number; top: number; right: number; bottom: number };
}

interface VisualLine {
  spans: SpanGeomBox[];
  left: number;
  top: number;
  right: number;
  bottom: number;
  cy: number;
  height: number;
  text: string;
  containsTarget: boolean;
}

function joinLineSpans(spans: SpanGeomBox[]): string {
  const ordered = [...spans].sort((a, b) => a.left - b.left);
  let out = '';
  for (let i = 0; i < ordered.length; i++) {
    const cur = ordered[i];
    const t = cur.text.trim();
    if (!t) continue;
    if (out.length > 0) {
      const prev = ordered[i - 1];
      const gap = cur.left - prev.right;
      const charH = Math.max(8, cur.bottom - cur.top);
      if (gap > charH * 0.16 && !out.endsWith(' ')) {
        out += ' ';
      }
    }
    out += cur.text;
  }
  return out.replace(/\s+/g, ' ').trim();
}

/**
 * Pure two-column-aware paragraph grouping from geometric text boxes.
 * Exported directly so unit tests can verify single-column, multi-column gutter isolation,
 * heading/gap stops, and end-of-line hyphenation removal without needing a live DOM.
 */
export function groupSpansToParagraph(
  spans: SpanGeomBox[],
  pageWidth: number,
  targetIdx: number,
): ExtractedParagraph | null {
  if (targetIdx < 0 || targetIdx >= spans.length) return null;
  const colGapThreshold = Math.min(Math.max(18, pageWidth * 0.045), 34);

  // Build ordered indices sorted top-to-bottom, left-to-right
  const indexed = spans
    .map((s, origIdx) => ({ s, origIdx, cy: (s.top + s.bottom) / 2, h: Math.max(4, s.bottom - s.top) }))
    .filter((item) => item.s.text.trim().length > 0)
    .sort((a, b) => a.cy - b.cy || a.s.left - b.s.left);

  if (indexed.length === 0) return null;

  // Group into Y bands first, then split separate columns on large X gaps
  const yBands: Array<typeof indexed> = [];
  for (const item of indexed) {
    const prevBand = yBands[yBands.length - 1];
    if (!prevBand) {
      yBands.push([item]);
      continue;
    }
    const bandCy = prevBand.reduce((acc, x) => acc + x.cy, 0) / prevBand.length;
    const bandH = prevBand.reduce((acc, x) => acc + x.h, 0) / prevBand.length;
    if (Math.abs(item.cy - bandCy) <= Math.max(bandH, item.h) * 0.55) {
      prevBand.push(item);
    } else {
      yBands.push([item]);
    }
  }

  const lines: VisualLine[] = [];
  for (const band of yBands) {
    band.sort((a, b) => a.s.left - b.s.left);
    const segments: Array<typeof indexed> = [];
    for (const item of band) {
      const seg = segments[segments.length - 1];
      if (!seg) {
        segments.push([item]);
        continue;
      }
      const prevRight = Math.max(...seg.map((x) => x.s.right));
      if (item.s.left - prevRight > colGapThreshold) {
        segments.push([item]);
      } else {
        seg.push(item);
      }
    }
    for (const seg of segments) {
      const boxLeft = Math.min(...seg.map((x) => x.s.left));
      const boxTop = Math.min(...seg.map((x) => x.s.top));
      const boxRight = Math.max(...seg.map((x) => x.s.right));
      const boxBottom = Math.max(...seg.map((x) => x.s.bottom));
      const containsTarget = seg.some((x) => x.origIdx === targetIdx);
      lines.push({
        spans: seg.map((x) => x.s),
        left: boxLeft,
        top: boxTop,
        right: boxRight,
        bottom: boxBottom,
        cy: (boxTop + boxBottom) / 2,
        height: Math.max(4, boxBottom - boxTop),
        text: joinLineSpans(seg.map((x) => x.s)),
        containsTarget,
      });
    }
  }

  const anchorLineIdx = lines.findIndex((l) => l.containsTarget);
  if (anchorLineIdx === -1) return null;
  const anchorLine = lines[anchorLineIdx];

  // Partition lines belonging to the same column / horizontal footprint as anchorLine
  const colLines: Array<{ idx: number; line: VisualLine }> = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const overlapW = Math.min(l.right, anchorLine.right) - Math.max(l.left, anchorLine.left);
    const minW = Math.max(12, Math.min(l.right - l.left, anchorLine.right - anchorLine.left));
    const alignedLeft = Math.abs(l.left - anchorLine.left) <= Math.max(44, (anchorLine.right - anchorLine.left) * 0.28);
    // Reject if clearly on the opposite side of a two-column split
    const anchorCenter = (anchorLine.left + anchorLine.right) / 2;
    const lineCenter = (l.left + l.right) / 2;
    const widthBothNarrow =
      anchorLine.right - anchorLine.left < pageWidth * 0.52 && l.right - l.left < pageWidth * 0.52;
    if (widthBothNarrow && Math.abs(anchorCenter - lineCenter) > pageWidth * 0.35 && overlapW <= 0) {
      continue;
    }
    if (overlapW > minW * 0.25 || alignedLeft) {
      colLines.push({ idx: i, line: l });
    }
  }

  colLines.sort((a, b) => a.line.top - b.line.top);
  const colPos = colLines.findIndex((c) => c.idx === anchorLineIdx);
  if (colPos === -1) return null;

  const anchorH = anchorLine.height;
  const maxVertGap = Math.max(anchorH * 0.95, 10);

  const sameParagraphPair = (upper: VisualLine, lower: VisualLine): boolean => {
    const vGap = lower.top - upper.bottom;
    if (vGap > maxVertGap) return false;
    const hRatio = lower.height / Math.max(1, upper.height);
    if (hRatio < 0.78 || hRatio > 1.28) return false;
    return true;
  };

  let start = colPos;
  while (start > 0 && sameParagraphPair(colLines[start - 1].line, colLines[start].line)) {
    start--;
  }
  let end = colPos;
  while (end + 1 < colLines.length && sameParagraphPair(colLines[end].line, colLines[end + 1].line)) {
    end++;
  }

  const chosen = colLines.slice(start, end + 1).map((c) => c.line);
  const rawJoined = chosen.map((l) => l.text).filter(Boolean).join('\n');
  const dehyphenated = rawJoined
    .replace(/([A-Za-z])-\n([A-Za-z])/g, '$1$2')
    .replace(/\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!dehyphenated) return null;

  return {
    text: dehyphenated,
    rect: {
      left: Math.min(...chosen.map((l) => l.left)),
      top: Math.min(...chosen.map((l) => l.top)),
      right: Math.max(...chosen.map((l) => l.right)),
      bottom: Math.max(...chosen.map((l) => l.bottom)),
    },
  };
}

/**
 * Extract the contiguous paragraph under `(clientX, clientY)` inside a PDF.js `.textLayer`.
 * Returned `rect` is in client viewport coordinates so callers can anchor a floating card.
 */
export function extractHoveredParagraph(
  textLayer: HTMLElement,
  pageEl: HTMLElement,
  clientX: number,
  clientY: number,
): ExtractedParagraph | null {
  const leafSpans = Array.from(textLayer.querySelectorAll('span')).filter(
    (s) => s.childElementCount === 0 && (s.textContent || '').trim().length > 0,
  );
  if (leafSpans.length === 0) return null;

  const boxes: SpanGeomBox[] = [];
  let hitIdx = -1;
  let nearestIdx = -1;
  let nearestDist = Infinity;

  for (let i = 0; i < leafSpans.length; i++) {
    const r = leafSpans[i].getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) continue;
    const idx = boxes.length;
    boxes.push({
      text: leafSpans[i].textContent || '',
      left: r.left,
      top: r.top,
      right: r.right,
      bottom: r.bottom,
    });
    if (clientX >= r.left - 3 && clientX <= r.right + 3 && clientY >= r.top - 3 && clientY <= r.bottom + 3) {
      hitIdx = idx;
    }
    const dx = clientX < r.left ? r.left - clientX : clientX > r.right ? clientX - r.right : 0;
    const dy = clientY < r.top ? r.top - clientY : clientY > r.bottom ? clientY - r.bottom : 0;
    if (dy <= 22 && dx <= 36) {
      const dist = Math.hypot(dx, dy * 1.4);
      if (dist < nearestDist) {
        nearestDist = dist;
        nearestIdx = idx;
      }
    }
  }

  const targetIdx = hitIdx !== -1 ? hitIdx : nearestIdx;
  if (targetIdx === -1) return null;

  const pageRect = pageEl.getBoundingClientRect();
  return groupSpansToParagraph(boxes, pageRect.width || 612, targetIdx);
}
