export interface ScrollAnchor {
  page: number;
  /** Vertical fraction within the anchor page at the focal reading line */
  fraction: number;
  /** Distance in pixels from viewport top to the focal reading line */
  focalOffset: number;
}

export interface PageBoxMetric {
  page: number;
  offsetTop: number;
  height: number;
}

/**
 * Capture the exact page & fractional reading line currently visible near the top of the viewport,
 * so drawer toggles, full-screen maximize/restore, or zoom changes never jump to another page.
 */
export function captureAnchorFromMetrics(
  scrollTop: number,
  viewportHeight: number,
  pages: PageBoxMetric[],
): ScrollAnchor | null {
  if (pages.length === 0) return null;
  const focalOffset = Math.min(48, Math.max(0, Math.round(viewportHeight * 0.12)));
  const focalY = scrollTop + focalOffset;

  let best: PageBoxMetric | null = null;
  let bestDist = Infinity;

  for (const p of pages) {
    if (p.height <= 0) continue;
    if (focalY >= p.offsetTop && focalY <= p.offsetTop + p.height) {
      best = p;
      bestDist = 0;
      break;
    }
    const dist = focalY < p.offsetTop ? p.offsetTop - focalY : focalY - (p.offsetTop + p.height);
    if (dist < bestDist) {
      bestDist = dist;
      best = p;
    }
  }

  if (!best) return null;
  const rawFraction = (focalY - best.offsetTop) / Math.max(1, best.height);
  const fraction = Math.max(-0.08, Math.min(1.08, rawFraction));
  return {
    page: best.page,
    fraction,
    focalOffset,
  };
}

/**
 * Compute the exact new scrollTop that keeps the anchored reading line pinned at the same visual Y
 * after page heights change due to zoom, drawer toggle, or full-screen resize.
 */
export function computeRestoredScrollTop(
  anchor: ScrollAnchor,
  pageMetric: { offsetTop: number; height: number },
  maxScrollTop: number,
): number {
  const raw = pageMetric.offsetTop + anchor.fraction * pageMetric.height - anchor.focalOffset;
  return Math.max(0, Math.min(Math.max(0, maxScrollTop), Math.round(raw)));
}
