import type {
  NormalizedRect,
  PageLayoutMode,
  PdfFitMode,
} from '../../src/types.js';

export function buildPageSpreads(numPages: number, layout: PageLayoutMode): number[][] {
  const total = Math.max(0, Math.floor(numPages));
  if (total === 0) return [];
  if (layout === 'single') {
    const out: number[][] = [];
    for (let p = 1; p <= total; p++) out.push([p]);
    return out;
  }
  const spreads: number[][] = [];
  let p = 1;
  if (layout === 'double-cover') {
    spreads.push([1]);
    p = 2;
  }
  while (p <= total) {
    if (p + 1 <= total) {
      spreads.push([p, p + 1]);
    } else {
      spreads.push([p]);
    }
    p += 2;
  }
  return spreads;
}

export function normalizeRotationDeg(deg: number): 0 | 90 | 180 | 270 {
  const mod = ((Math.round(deg / 90) * 90) % 360 + 360) % 360;
  if (mod === 90) return 90;
  if (mod === 180) return 180;
  if (mod === 270) return 270;
  return 0;
}

export function getRotatedPageSize(
  baseWidth: number,
  baseHeight: number,
  extraRotation: 0 | 90 | 180 | 270,
): { width: number; height: number } {
  if (extraRotation === 90 || extraRotation === 270) {
    return { width: baseHeight || 792, height: baseWidth || 612 };
  }
  return { width: baseWidth || 612, height: baseHeight || 792 };
}

export function computeSpreadFitScale(
  viewportWidth: number,
  viewportHeight: number,
  pageWidth: number,
  pageHeight: number,
  layout: PageLayoutMode,
  fitMode: PdfFitMode,
  extraRotation: 0 | 90 | 180 | 270 = 0,
): number {
  const { width: w, height: h } = getRotatedPageSize(pageWidth, pageHeight, extraRotation);
  const cols = layout === 'single' ? 1 : 2;
  const gutter = 0;
  const horizontalPad = layout === 'single' ? 28 : 12;
  const usableW = Math.max(220, viewportWidth - horizontalPad - gutter);
  const fitW = usableW / (w * cols);
  if (fitMode === 'page') {
    const usableH = Math.max(220, viewportHeight - 28);
    const fitH = usableH / h;
    return Math.max(0.35, Math.min(2.4, Math.min(fitW, fitH)));
  }
  return Math.max(0.35, Math.min(2.4, fitW));
}

export function stepPageForLayout(
  currentPage: number,
  delta: 1 | -1,
  numPages: number,
  layout: PageLayoutMode,
): number {
  if (numPages <= 0) return 1;
  const spreads = buildPageSpreads(numPages, layout);
  let idx = spreads.findIndex((pair) => pair.includes(currentPage));
  if (idx === -1) idx = 0;
  const targetIdx = Math.max(0, Math.min(spreads.length - 1, idx + delta));
  return spreads[targetIdx][0] ?? 1;
}

export function rotateNormalizedRect(
  rect: NormalizedRect,
  deg: 0 | 90 | 180 | 270,
): NormalizedRect {
  if (deg === 0) return rect;
  if (deg === 90) {
    return {
      x: 1 - (rect.y + rect.h),
      y: rect.x,
      w: rect.h,
      h: rect.w,
    };
  }
  if (deg === 180) {
    return {
      x: 1 - (rect.x + rect.w),
      y: 1 - (rect.y + rect.h),
      w: rect.w,
      h: rect.h,
    };
  }
  // 270 deg
  return {
    x: rect.y,
    y: 1 - (rect.x + rect.w),
    w: rect.h,
    h: rect.w,
  };
}

export function unrotateNormalizedRect(
  rect: NormalizedRect,
  deg: 0 | 90 | 180 | 270,
): NormalizedRect {
  const inverse = ((360 - deg) % 360) as 0 | 90 | 180 | 270;
  return rotateNormalizedRect(rect, inverse);
}

export function getPageOffsetTop(viewportEl: HTMLElement, pageEl: HTMLElement): number {
  const vpRect = viewportEl.getBoundingClientRect();
  const pageRect = pageEl.getBoundingClientRect();
  return pageRect.top - vpRect.top + viewportEl.scrollTop;
}
