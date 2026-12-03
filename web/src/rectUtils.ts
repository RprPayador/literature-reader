import type { NormalizedRect } from '../../src/types.js';

interface LineBand {
  /** Weighted baseline band derived from core (non-outlier) text spans */
  y: number;
  y2: number;
  coreWeight: number;
  rects: NormalizedRect[];
}

function verticalOverlap(y1: number, y2: number, b1: number, b2: number): number {
  return Math.max(0, Math.min(y2, b2) - Math.max(y1, b1));
}

function horizontalCoveredRatio(band: LineBand, r: NormalizedRect): number {
  if (r.w <= 0) return 1;
  const r1 = r.x;
  const r2 = r.x + r.w;
  const intervals: Array<[number, number]> = [];
  for (const existing of band.rects) {
    const o1 = Math.max(r1, existing.x);
    const o2 = Math.min(r2, existing.x + existing.w);
    if (o2 > o1) intervals.push([o1, o2]);
  }
  if (intervals.length === 0) return 0;
  intervals.sort((a, b) => a[0] - b[0]);
  let covered = 0;
  let curStart = intervals[0][0];
  let curEnd = intervals[0][1];
  for (let i = 1; i < intervals.length; i++) {
    if (intervals[i][0] <= curEnd) {
      curEnd = Math.max(curEnd, intervals[i][1]);
    } else {
      covered += curEnd - curStart;
      curStart = intervals[i][0];
      curEnd = intervals[i][1];
    }
  }
  covered += curEnd - curStart;
  return covered / r.w;
}

/**
 * Cleanly cluster and merge raw browser/PDF.js selection rectangles into uniform,
 * gap-free per-line highlight strips.
 *
 * Handles LaTeX/math PDFs where superscripts (`°`, `^2`), subscripts, and radical
 * symbols (`√`) have vertically shifted or duplicated glyph boxes that otherwise
 * break a single line into overlapping boxes with white gaps.
 */
export function mergeLineRects(raw: NormalizedRect[]): NormalizedRect[] {
  const valid = raw.filter(
    (r) =>
      Number.isFinite(r.x) &&
      Number.isFinite(r.y) &&
      Number.isFinite(r.w) &&
      Number.isFinite(r.h) &&
      r.w > 0.0005 &&
      r.h > 0.0005,
  );
  if (valid.length <= 1) return valid.map((r) => ({ ...r }));

  // Compute median line height to recognize vertically shifted tiny math glyphs
  const heights = valid.map((r) => r.h).sort((a, b) => a - b);
  const medianH = heights[Math.floor(heights.length / 2)] || 0.018;

  // Seed line bands widest-first so real text lines define accurate typographic baselines
  // BEFORE small superscripts / `√` glyphs get assigned!
  const byWidthDesc = [...valid].sort((a, b) => b.w - a.w || a.y - b.y || a.x - b.x);
  const bands: LineBand[] = [];

  for (const r of byWidthDesc) {
    const rY1 = r.y;
    const rY2 = r.y + r.h;
    const rCy = r.y + r.h / 2;
    const isSmallGlyph = r.w < 0.045;

    let bestBand: LineBand | null = null;
    let bestScore = -Infinity;

    for (const band of bands) {
      const bandH = Math.max(0.006, band.y2 - band.y);
      const bandCy = (band.y + band.y2) / 2;
      const vOv = verticalOverlap(rY1, rY2, band.y, band.y2);
      const vRatio = vOv / Math.min(r.h, bandH);
      const cyDist = Math.abs(rCy - bandCy);

      const sameCoreLine = vRatio >= 0.48 || cyDist <= Math.max(bandH, r.h) * 0.42;
      const mathGlyphMatch =
        isSmallGlyph &&
        ((vOv > 0 && vRatio >= 0.12) || cyDist <= Math.max(bandH, medianH) * 0.78);

      if (!sameCoreLine && !mathGlyphMatch) continue;

      const coveredX = horizontalCoveredRatio(band, r);
      // Strongly prefer a band where this rect fills an UNCOVERED horizontal gap (e.g. `√` in `0.1 °/√h`)
      // rather than an adjacent line that already covers the same X range!
      const gapBonus = isSmallGlyph ? (1 - coveredX) * 2.2 : (1 - coveredX) * 0.5;
      const score = vRatio * 1.4 - (cyDist / Math.max(bandH, medianH)) * 0.6 + gapBonus;

      if (score > bestScore) {
        bestScore = score;
        bestBand = band;
      }
    }

    if (bestBand) {
      bestBand.rects.push(r);
      // Only let substantial core spans (not tiny vertically shifted math symbols) widen the band's vertical bounds
      const bandH = bestBand.y2 - bestBand.y;
      const rInCoreBand =
        !isSmallGlyph &&
        verticalOverlap(rY1, rY2, bestBand.y, bestBand.y2) / Math.min(r.h, bandH) >= 0.55;
      if (rInCoreBand) {
        const wTotal = bestBand.coreWeight + r.w;
        // Gently expand within reasonable bounds (never taller than 1.45x medianH)
        const nextY = Math.min(bestBand.y, rY1);
        const nextY2 = Math.max(bestBand.y2, rY2);
        if (nextY2 - nextY <= Math.max(bandH, medianH) * 1.45) {
          bestBand.y = nextY;
          bestBand.y2 = nextY2;
        }
        bestBand.coreWeight = wTotal;
      }
    } else {
      bands.push({
        y: rY1,
        y2: rY2,
        coreWeight: r.w,
        rects: [r],
      });
    }
  }

  // Sort bands top-to-bottom and merge horizontal segments within each band
  bands.sort((a, b) => a.y - b.y);
  const result: NormalizedRect[] = [];

  for (const band of bands) {
    const segs = [...band.rects].sort((a, b) => a.x - b.x);
    const bandY = band.y;
    const bandH = Math.max(0.004, band.y2 - band.y);

    let curX1 = segs[0].x;
    let curX2 = segs[0].x + segs[0].w;

    for (let i = 1; i < segs.length; i++) {
      const s = segs[i];
      const sX1 = s.x;
      const sX2 = s.x + s.w;
      // Bridge inline math symbols (`√`, `°`, thin spaces) up to 3.8% page width,
      // while keeping 2-column gaps (>= 5-8% page width) separate.
      if (sX1 <= curX2 + 0.038) {
        curX2 = Math.max(curX2, sX2);
      } else {
        result.push({ x: curX1, y: bandY, w: curX2 - curX1, h: bandH });
        curX1 = sX1;
        curX2 = sX2;
      }
    }
    result.push({ x: curX1, y: bandY, w: curX2 - curX1, h: bandH });
  }

  return result;
}
