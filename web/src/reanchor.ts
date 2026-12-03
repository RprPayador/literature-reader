import type { PDFDocumentProxy, PageViewport } from 'pdfjs-dist';
import type { AnnotationStatus, NormalizedRect, PdfAnnotation } from '../../src/types.js';
import { getTextItemViewportRect, normalizeQueryForSearch, type PdfTextItemLike } from './pdfEngine.js';
import { mergeLineRects } from './rectUtils.js';

const CJK_CHAR_RE = /[\u3400-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]/;

interface PageTextIndex {
  vp: PageViewport;
  items: PdfTextItemLike[];
  fullText: string;
  compactMeta: Array<{ itemIdx: number; charIdx: number }>;
}

/**
 * Normalize Unicode math/dash variants (e.g. U+2212 minus vs ASCII '-', soft hyphens)
 * so DOM-selected quotes match PDF.js textContent reliably across XeLaTeX recompiles.
 */
function normalizeAnchorText(raw: string): string {
  const unified = raw
    .replace(/\u00ad/g, '')
    .replace(/[\u2212\u2013\u2014]/g, '-')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"');
  return normalizeQueryForSearch(unified);
}

/**
 * Build a searchable CJK-normalized character index for a PDF page once,
 * reusing it across all annotations being re-anchored against a recompiled PDF.
 */
function buildPageTextIndex(vp: PageViewport, items: PdfTextItemLike[]): PageTextIndex {
  const rawStream: Array<{ ch: string; itemIdx: number; charIdx: number }> = [];
  for (let i = 0; i < items.length; i++) {
    const str = items[i].str ?? '';
    if (!str) {
      if (items[i].hasEOL && rawStream.length > 0 && rawStream[rawStream.length - 1].ch !== ' ') {
        rawStream.push({ ch: ' ', itemIdx: i, charIdx: -1 });
      }
      continue;
    }
    for (let c = 0; c < str.length; c++) {
      const rawCh = str[c];
      if (rawCh === '\u00ad') continue;
      let ch: string;
      if (/\s/.test(rawCh)) ch = ' ';
      else if (rawCh === '\u2212' || rawCh === '\u2013' || rawCh === '\u2014') ch = '-';
      else if (rawCh === '\u2018' || rawCh === '\u2019') ch = "'";
      else if (rawCh === '\u201c' || rawCh === '\u201d') ch = '"';
      else ch = rawCh.toLowerCase();

      if (ch === ' ' && rawStream.length > 0 && rawStream[rawStream.length - 1].ch === ' ') {
        continue;
      }
      rawStream.push({ ch, itemIdx: i, charIdx: c });
    }
    if (items[i].hasEOL && rawStream.length > 0 && rawStream[rawStream.length - 1].ch !== ' ') {
      rawStream.push({ ch: ' ', itemIdx: i, charIdx: -1 });
    }
  }

  const compactChars: string[] = [];
  const compactMeta: Array<{ itemIdx: number; charIdx: number }> = [];
  for (let i = 0; i < rawStream.length; i++) {
    const cur = rawStream[i];
    if (cur.ch === ' ') {
      const prevCh = compactChars.length > 0 ? compactChars[compactChars.length - 1] : '';
      const nextCh = i + 1 < rawStream.length ? rawStream[i + 1].ch : '';
      if (!prevCh || !nextCh || CJK_CHAR_RE.test(prevCh) || CJK_CHAR_RE.test(nextCh)) {
        continue;
      }
    }
    compactChars.push(cur.ch);
    compactMeta.push({ itemIdx: cur.itemIdx, charIdx: cur.charIdx });
  }

  return {
    vp,
    items,
    fullText: compactChars.join(''),
    compactMeta,
  };
}

function spanToRects(index: PageTextIndex, startPos: number, endPos: number): NormalizedRect[] {
  const perItem = new Map<number, { minChar: number; maxChar: number }>();
  for (let k = startPos; k < endPos; k++) {
    const meta = index.compactMeta[k];
    if (!meta || meta.charIdx < 0) continue;
    const prev = perItem.get(meta.itemIdx);
    if (!prev) {
      perItem.set(meta.itemIdx, { minChar: meta.charIdx, maxChar: meta.charIdx + 1 });
    } else {
      prev.minChar = Math.min(prev.minChar, meta.charIdx);
      prev.maxChar = Math.max(prev.maxChar, meta.charIdx + 1);
    }
  }

  const rawRects: NormalizedRect[] = [];
  for (const [itemIdx, span] of perItem.entries()) {
    const item = index.items[itemIdx];
    const len = Math.max(1, (item.str ?? '').length);
    const r = getTextItemViewportRect(index.vp, item, span.minChar / len, span.maxChar / len);
    if (r) rawRects.push(r);
  }
  return mergeLineRects(rawRects);
}

interface TextHit {
  rects: NormalizedRect[];
  beforeAround: string;
  afterAround: string;
  startPos: number;
  endPos: number;
}

/**
 * Find ALL multi-line occurrence matches of `rawQuery` on a page, returning each match's
 * merged per-line bounding rectangles plus left/right context for strict disambiguation.
 */
function findMatchesOnPage(index: PageTextIndex, rawQuery: string): TextHit[] {
  const normQuery = normalizeAnchorText(rawQuery);
  if (!normQuery) return [];

  const matches: TextHit[] = [];
  let pos = index.fullText.indexOf(normQuery);
  while (pos !== -1) {
    const end = pos + normQuery.length;
    const rects = spanToRects(index, pos, end);
    if (rects.length > 0) {
      matches.push({
        rects,
        beforeAround: index.fullText.slice(Math.max(0, pos - 45), pos),
        afterAround: index.fullText.slice(end, Math.min(index.fullText.length, end + 45)),
        startPos: pos,
        endPos: end,
      });
    }
    pos = index.fullText.indexOf(normQuery, pos + Math.max(1, normQuery.length));
  }
  return matches;
}

/**
 * For long paragraphs (>= 40 chars) where an auto-renumbered equation "(2-12) -> (2-11)"
 * occurred inside an otherwise untouched paragraph: match head anchor + tail anchor in order.
 */
function findLongParagraphBracketedMatch(index: PageTextIndex, normQuery: string): TextHit | null {
  if (normQuery.length < 40) return null;
  const anchorLen = Math.min(20, Math.floor(normQuery.length / 3));
  const head = normQuery.slice(0, anchorLen);
  const tail = normQuery.slice(normQuery.length - anchorLen);

  let hPos = index.fullText.indexOf(head);
  while (hPos !== -1) {
    const minEnd = hPos + Math.floor(normQuery.length * 0.65);
    const maxEnd = Math.min(index.fullText.length, hPos + Math.ceil(normQuery.length * 1.4));
    const searchSlice = index.fullText.slice(hPos + anchorLen, maxEnd);
    const relTail = searchSlice.indexOf(tail);
    if (relTail !== -1) {
      const endPos = hPos + anchorLen + relTail + tail.length;
      if (endPos >= minEnd) {
        const rects = spanToRects(index, hPos, endPos);
        if (rects.length > 0) {
          return {
            rects,
            beforeAround: index.fullText.slice(Math.max(0, hPos - 45), hPos),
            afterAround: index.fullText.slice(endPos, Math.min(index.fullText.length, endPos + 45)),
            startPos: hPos,
            endPos,
          };
        }
      }
    }
    hPos = index.fullText.indexOf(head, hPos + 1);
  }
  return null;
}

function spiralPageOrder(startPage: number, numPages: number): number[] {
  const clamped = Math.max(1, Math.min(numPages, startPage));
  const order: number[] = [clamped];
  for (let delta = 1; delta < numPages; delta++) {
    if (clamped - delta >= 1) order.push(clamped - delta);
    if (clamped + delta <= numPages) order.push(clamped + delta);
  }
  return order;
}

/**
 * Extract pure surrounding text (excluding the quoted phrase itself) from saved `ann.context`,
 * so short-word disambiguation scores ONLY the true neighborhood and never gets fooled by the quote itself!
 */
function extractSavedSurrounding(context: string | undefined): { savedBefore: string; savedAfter: string } {
  if (!context) return { savedBefore: '', savedAfter: '' };
  const bracketIdx = context.indexOf('【');
  const closeIdx = context.indexOf('】', bracketIdx + 1);
  if (bracketIdx !== -1 && closeIdx !== -1) {
    return {
      savedBefore: normalizeAnchorText(context.slice(0, bracketIdx).replace(/…/g, ' ')),
      savedAfter: normalizeAnchorText(context.slice(closeIdx + 1).replace(/…/g, ' ')),
    };
  }
  // Long-quote format: "前接「...」 ｜ 后接「...」"
  const preMatch = context.match(/前接「([^」]+)」/);
  const postMatch = context.match(/后接「([^」]+)」/);
  return {
    savedBefore: preMatch ? normalizeAnchorText(preMatch[1].replace(/…/g, ' ')) : '',
    savedAfter: postMatch ? normalizeAnchorText(postMatch[1].replace(/…/g, ' ')) : '',
  };
}

function extractAnchorTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  if (!text) return tokens;
  // Whole ASCII/alphanumeric words (>= 3 chars) so random suffixes like "tion" never false-match!
  const asciiMatches = text.match(/[a-z0-9_]{3,}/g);
  if (asciiMatches) {
    for (const w of asciiMatches) tokens.add(w);
  }
  // CJK 2-grams for Chinese/Japanese/Korean surrounding context
  const cjkRuns = text.match(/[\u3400-\u9fff]{2,}/g);
  if (cjkRuns) {
    for (const run of cjkRuns) {
      for (let i = 0; i < run.length - 1; i++) {
        tokens.add(run.slice(i, i + 2));
      }
    }
  }
  return tokens;
}

function getBoundaryAtom(text: string, side: 'tail' | 'head'): string {
  const trimmed = text.trim();
  if (!trimmed) return '';
  if (side === 'tail') {
    const cjk = trimmed.match(/[\u3400-\u9fff]{2,}$/);
    if (cjk) return cjk[0].slice(-2);
    const word = trimmed.match(/[a-z0-9_]{2,}$/);
    if (word) return word[0];
    return trimmed.slice(-3);
  } else {
    const cjk = trimmed.match(/^[\u3400-\u9fff]{2,}/);
    if (cjk) return cjk[0].slice(0, 2);
    const word = trimmed.match(/^[a-z0-9_]{2,}/);
    if (word) return word[0];
    return trimmed.slice(0, 3);
  }
}

function scoreSurroundingContext(
  savedBefore: string,
  savedAfter: string,
  hitBefore: string,
  hitAfter: string,
): number {
  let score = 0;

  // Strong immediate boundary match right before/after the selected phrase
  const bAtom = getBoundaryAtom(savedBefore, 'tail');
  if (bAtom.length >= 2 && hitBefore.trimEnd().endsWith(bAtom)) {
    score += 4;
  }
  const aAtom = getBoundaryAtom(savedAfter, 'head');
  if (aAtom.length >= 2 && hitAfter.trimStart().startsWith(aAtom)) {
    score += 4;
  }

  // Whole-word (ASCII) + 2-gram (CJK) overlap on left and right neighborhoods
  const sbTokens = extractAnchorTokens(savedBefore);
  const hbTokens = extractAnchorTokens(hitBefore);
  for (const t of sbTokens) {
    if (hbTokens.has(t)) score += 2;
  }

  const saTokens = extractAnchorTokens(savedAfter);
  const haTokens = extractAnchorTokens(hitAfter);
  for (const t of saTokens) {
    if (haTokens.has(t)) score += 2;
  }

  return score;
}

export interface ReanchorUpdate {
  annotationId: string;
  page?: number;
  rects?: NormalizedRect[];
  status: AnnotationStatus;
  anchoredDocId: string;
}

export interface ReanchorSummary {
  updates: ReanchorUpdate[];
  reanchoredCount: number;
  outdatedCount: number;
}

/**
 * Automatically re-anchor open annotations against a newly recompiled PDF:
 * - Short quotes (<= 12 chars) require neighborhood context verification when saved context exists,
 *   preventing a deleted word like "当量" from wrongly snapping to an unrelated occurrence on another page!
 * - Long paragraphs handle page-break splits and minor auto-renumbered equation references cleanly.
 * - Area boxes follow shifted captions/titles across pages AND vertically adjust Y when shifted.
 * - Truly deleted/rewritten content is marked `outdated` so stale highlights never clutter the revised PDF.
 */
export async function reanchorAnnotationsForPdf(
  pdfDoc: PDFDocumentProxy,
  newDocId: string,
  annotations: PdfAnnotation[],
  forceAllOpen = false,
): Promise<ReanchorSummary> {
  const candidates = annotations.filter((ann) => {
    const st = ann.status ?? 'open';
    if (st !== 'open') return false;
    if (forceAllOpen) return true;
    return Boolean(ann.anchoredDocId && ann.anchoredDocId !== newDocId);
  });

  if (candidates.length === 0) {
    return { updates: [], reanchoredCount: 0, outdatedCount: 0 };
  }

  const pageCache = new Map<number, PageTextIndex>();
  const getPageIndex = async (pageNum: number): Promise<PageTextIndex> => {
    const cached = pageCache.get(pageNum);
    if (cached) return cached;
    const page = await pdfDoc.getPage(pageNum);
    const vp = page.getViewport({ scale: 1 });
    const tc = await page.getTextContent();
    const idx = buildPageTextIndex(vp, tc.items as PdfTextItemLike[]);
    pageCache.set(pageNum, idx);
    return idx;
  };

  const updates: ReanchorUpdate[] = [];
  let reanchoredCount = 0;
  let outdatedCount = 0;

  for (const ann of candidates) {
    const numPages = pdfDoc.numPages;
    const origY = ann.rects?.[0]?.y ?? 0.5;
    const { savedBefore, savedAfter } = extractSavedSurrounding(ann.context);
    const hasSavedContext = savedBefore.length >= 6 || savedAfter.length >= 6;

    // 1. Text highlights / underlines / strikes with quote -> exact + context-verified re-anchoring!
    if ((ann.style === 'highlight' || ann.style === 'underline' || ann.style === 'strike') && ann.quote?.trim()) {
      const normQuery = normalizeAnchorText(ann.quote);
      const isShortQuery = normQuery.length <= 12;
      const order = spiralPageOrder(ann.page, numPages);
      let best: { page: number; rects: NormalizedRect[]; score: number; ctxScore: number } | null = null;

      for (const p of order) {
        const idx = await getPageIndex(p);
        const hits = findMatchesOnPage(idx, ann.quote);
        if (hits.length === 0) continue;

        for (const hit of hits) {
          const hitY = hit.rects[0]?.y ?? 0.5;
          const ctxScore = scoreSurroundingContext(savedBefore, savedAfter, hit.beforeAround, hit.afterAround);

          // Critical anti-hijack guard: for short ambiguous phrases (e.g. "当量" / "scale") when we DO have
          // saved surrounding context, require genuine boundary or >= 2 whole-token/CJK-2gram matches!
          if (isShortQuery && hasSavedContext && ctxScore < 4) {
            continue;
          }

          const pagePenalty = Math.abs(p - ann.page) * 0.4;
          const yPenalty = Math.abs(hitY - origY) * 1.5;
          const totalScore = ctxScore * 3 - pagePenalty - yPenalty;
          if (!best || totalScore > best.score) {
            best = { page: p, rects: hit.rects, score: totalScore, ctxScore };
          }
        }

        // Only early-break when we have a genuinely high-confidence match (never on weak short-word hits!)
        const highConfidence =
          best &&
          ((hasSavedContext && best.ctxScore >= 8) ||
            (!isShortQuery && normQuery.length >= 24 && Math.abs(p - ann.page) <= 3));
        if (highConfidence) {
          break;
        }
      }

      // Fallback for long untouched paragraphs (>= 40 chars):
      // (a) single-page bracketed match (survives auto-renumbered equations like (2-12) -> (2-11)),
      // (b) cross-page split match (head at bottom of page p, tail at top of page p + 1)!
      if (!best && normQuery.length >= 40) {
        for (const p of order) {
          const idx = await getPageIndex(p);
          const bracketHit = findLongParagraphBracketedMatch(idx, normQuery);
          if (bracketHit) {
            best = { page: p, rects: bracketHit.rects, score: 10, ctxScore: 5 };
            break;
          }
        }

        if (!best && numPages >= 2) {
          const anchorLen = Math.min(20, Math.floor(normQuery.length / 3));
          const head = normQuery.slice(0, anchorLen);
          const tail = normQuery.slice(normQuery.length - anchorLen);
          for (const p of order) {
            if (p >= numPages) continue;
            const idx1 = await getPageIndex(p);
            const hPos = idx1.fullText.indexOf(head);
            if (hPos === -1) continue;
            const headRects = spanToRects(idx1, hPos, idx1.fullText.length);
            const headY = headRects[0]?.y ?? 0;
            if (headY < 0.45) continue; // Cross-page paragraph must start in lower half of page p

            const idx2 = await getPageIndex(p + 1);
            const tPos = idx2.fullText.indexOf(tail);
            if (tPos !== -1) {
              const tailRects = spanToRects(idx2, 0, tPos + tail.length);
              const tailY = tailRects[tailRects.length - 1]?.y ?? 1;
              if (tailY <= 0.55 && headRects.length > 0) {
                best = { page: p, rects: headRects, score: 8, ctxScore: 4 };
                break;
              }
            }
          }
        }
      }

      if (best) {
        const moved =
          best.page !== ann.page ||
          Math.abs((best.rects[0]?.y ?? 0) - origY) > 0.012 ||
          best.rects.length !== ann.rects.length;
        updates.push({
          annotationId: ann.id,
          page: best.page,
          rects: best.rects,
          status: 'open',
          anchoredDocId: newDocId,
        });
        if (moved) reanchoredCount++;
      } else {
        updates.push({
          annotationId: ann.id,
          status: 'outdated',
          anchoredDocId: newDocId,
        });
        outdatedCount++;
      }
      continue;
    }

    // 2. Area crop or sticky note -> anchor via caption/quote/section probe & follow both page + vertical shift
    const probeText =
      (ann.quote && normalizeAnchorText(ann.quote).length >= 6 ? ann.quote.trim().slice(0, 36) : '') ||
      (ann.section && /^(?:图|表|Figure|Table)\s*[\dA-Za-z.-]+/i.test(ann.section)
        ? ann.section.trim().slice(0, 28)
        : '');

    if (probeText) {
      const order = spiralPageOrder(ann.page, numPages);
      let foundPage: number | null = null;
      let foundHitRect: NormalizedRect | null = null;
      for (const p of order) {
        const idx = await getPageIndex(p);
        const hits = findMatchesOnPage(idx, probeText);
        if (hits.length > 0) {
          foundPage = p;
          foundHitRect = hits[0].rects[0] ?? null;
          break;
        }
      }
      if (foundPage !== null) {
        let nextRects: NormalizedRect[] | undefined;
        let verticalShifted = false;
        const origRect = ann.rects?.[0];
        if (origRect && foundHitRect && ann.style === 'area') {
          const hitY = foundHitRect.y;
          const origBottom = origRect.y + origRect.h;
          // If the matched figure caption / inner text moved completely outside the old box's vertical band,
          // shift the area box smoothly so it stays aligned around/above the caption!
          if (hitY < origRect.y - 0.05 || hitY > origBottom + 0.08) {
            const alignedY = Math.max(0.01, Math.min(0.99 - origRect.h, hitY - origRect.h * 0.85));
            nextRects = [{ ...origRect, y: alignedY }];
            verticalShifted = Math.abs(alignedY - origRect.y) > 0.02;
          }
        }
        updates.push({
          annotationId: ann.id,
          page: foundPage,
          ...(nextRects ? { rects: nextRects } : {}),
          status: 'open',
          anchoredDocId: newDocId,
        });
        if (foundPage !== ann.page || verticalShifted) reanchoredCount++;
      } else {
        updates.push({
          annotationId: ann.id,
          status: 'outdated',
          anchoredDocId: newDocId,
        });
        outdatedCount++;
      }
      continue;
    }

    // 3. Pure image area / unanchored note -> mark outdated if page no longer exists, else re-stamp docId
    if (ann.page > numPages) {
      updates.push({
        annotationId: ann.id,
        status: 'outdated',
        anchoredDocId: newDocId,
      });
      outdatedCount++;
    } else {
      updates.push({
        annotationId: ann.id,
        status: 'open',
        anchoredDocId: newDocId,
      });
    }
  }

  return { updates, reanchoredCount, outdatedCount };
}
