import type { NormalizedRect } from '../../src/types.js';

const CJK_SINGLE_RUN_RE = /(^|[^\u3400-\u9fff])((?:[\u3400-\u9fff] )+[\u3400-\u9fff])(?=$|[^\u3400-\u9fff])/g;

function cleanSingleLine(line: string): string {
  const collapsed = line.replace(/[ \t]+/g, ' ').trim();
  if (!collapsed) return '';
  // Collapse XeLaTeX justified single-CJK kerning runs ("脉 冲 当 量" -> "脉冲当量")
  // while keeping real word/column boundaries ("陀螺仪指标 加速度计指标") intact!
  return collapsed.replace(CJK_SINGLE_RUN_RE, (_m, lead: string, run: string) => lead + run.replace(/ /g, ''));
}

/**
 * Clean PDF-extracted text by collapsing whitespace runs and removing spurious
 * single-character CJK kerning spaces (common in XeLaTeX justified paragraphs),
 * while preserving real table column boundaries and line breaks as spaces.
 */
export function cleanPdfText(raw: string): string {
  return raw
    .split(/\r?\n/)
    .map(cleanSingleLine)
    .filter(Boolean)
    .join(' ')
    .trim();
}

const CAPTION_RE = /^(?:表|图|Table|Figure|Fig\.?|Algorithm|公式)\s*[\dA-Za-z]+(?:[-.\u2013]\d+)*(?:[\s:：.\u3000].*)?$/i;
const BODY_REF_SENTENCE_RE = /[。；]|给出了|所示|见[表图]|、[表图]|[和与][表图]/;
const CN_CHAPTER_RE = /^第\s*[一二三四五六七八九十百千万\d]+\s*[章节部分篇节]/;
const CN_ENUM_HEADING_RE = /^[一二三四五六七八九十]+[、.．]\s*\S+/;
const NUM_SECTION_RE = /^\d+(?:\.\d+){0,3}\s+\S+/;

/**
 * Scan preceding visual lines bottom-up to find the nearest table/figure caption
 * or section heading above the user's selection.
 */
export function extractNearestHeading(beforeRaw: string): string | undefined {
  if (!beforeRaw) return undefined;
  const lines = beforeRaw
    .split(/\r?\n/)
    .map((line) => cleanPdfText(line))
    .filter((line) => line.length >= 2);

  // Inspect up to 60 lines above the selection, preferring the closest caption or heading
  const startIdx = Math.max(0, lines.length - 60);
  for (let i = lines.length - 1; i >= startIdx; i--) {
    const line = lines[i];
    if (line.length > 68) continue;
    if (CAPTION_RE.test(line) && !BODY_REF_SENTENCE_RE.test(line)) {
      return line.length > 42 ? `${line.slice(0, 42)}…` : line;
    }
    if (CN_CHAPTER_RE.test(line) || CN_ENUM_HEADING_RE.test(line)) {
      if (!/[。；！？]$/.test(line)) {
        return line.length > 42 ? `${line.slice(0, 42)}…` : line;
      }
    }
    if (NUM_SECTION_RE.test(line) && line.length <= 48 && !/[。；！？]$/.test(line)) {
      // Avoid matching pure numeric table data rows like "1 0.005 0.002"
      const rest = line.replace(/^\d+(?:\.\d+){0,3}\s+/, '');
      if (/[A-Za-z\u3400-\u9fff]/.test(rest)) {
        return line.length > 42 ? `${line.slice(0, 42)}…` : line;
      }
    }
  }
  return undefined;
}

function sliceTailClean(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  let cut = text.slice(text.length - maxChars);
  // Avoid starting in the middle of an ASCII word if a space is nearby
  const firstSpace = cut.indexOf(' ');
  if (firstSpace > 0 && firstSpace <= 12 && /^[A-Za-z0-9]/.test(cut)) {
    cut = cut.slice(firstSpace + 1);
  }
  return { text: cut.trimStart(), truncated: true };
}

function sliceHeadClean(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  let cut = text.slice(0, maxChars);
  const lastSpace = cut.lastIndexOf(' ');
  if (lastSpace >= maxChars - 12 && /[A-Za-z0-9]$/.test(cut)) {
    cut = cut.slice(0, lastSpace);
  }
  return { text: cut.trimEnd(), truncated: true };
}

/**
 * Build an unambiguous surrounding-context snippet around the exact selection,
 * plus nearest preceding heading/caption if present on the same page.
 */
export function buildContextSnippet(params: {
  beforeRaw: string;
  quote: string;
  afterRaw: string;
  isNote?: boolean;
}): { context?: string; section?: string } {
  const section = extractNearestHeading(params.beforeRaw);
  const before = cleanPdfText(params.beforeRaw);
  const after = cleanPdfText(params.afterRaw);
  const quoteClean = cleanPdfText(params.quote);

  if (!before && !after) {
    return { section };
  }

  if (params.isNote || !quoteClean) {
    const b = sliceTailClean(before, 55);
    const a = sliceHeadClean(after, 55);
    const prefix = b.truncated ? `…${b.text}` : b.text;
    const suffix = a.truncated ? `${a.text}…` : a.text;
    const context = `${prefix}${prefix ? ' ' : ''}【批注位置】${suffix ? ' ' : ''}${suffix}`.trim();
    return { context: context || undefined, section };
  }

  if (quoteClean.length <= 120) {
    const b = sliceTailClean(before, 70);
    const a = sliceHeadClean(after, 70);
    const prefix = b.truncated ? `…${b.text}` : b.text;
    const suffix = a.truncated ? `${a.text}…` : a.text;
    const context = `${prefix}【${quoteClean}】${suffix}`.trim();
    return { context: context || undefined, section };
  }

  // Long paragraph selection: keep compact boundary anchors without repeating the full quote
  const b = sliceTailClean(before, 36);
  const a = sliceHeadClean(after, 36);
  const parts: string[] = [];
  if (b.text) parts.push(`前接「${b.truncated ? '…' : ''}${b.text}」`);
  if (a.text) parts.push(`后接「${a.text}${a.truncated ? '…' : ''}」`);
  return {
    context: parts.length > 0 ? parts.join(' ｜ ') : undefined,
    section,
  };
}

/**
 * Human-readable vertical position on a PDF page, e.g. "上部 24%" / "中部 52%" / "下部 81%".
 */
export function formatPositionBadge(rects?: NormalizedRect[]): string | undefined {
  const r = rects?.[0];
  if (!r || !Number.isFinite(r.y)) return undefined;
  const y = Math.max(0, Math.min(1, r.y));
  const pct = Math.round(y * 100);
  const band = y < 0.33 ? '上部' : y < 0.67 ? '中部' : '下部';
  return `${band} ${pct}%`;
}
