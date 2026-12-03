import type { PdfAnnotation } from '../../src/types.js';

export interface MdFrontmatterEntry {
  key: string;
  value: string;
}

export interface MdHeading {
  id: string;
  level: 1 | 2 | 3 | 4 | 5 | 6;
  text: string;
  blockIdx: number;
  slug: string;
}

export type MdCalloutType =
  | 'note'
  | 'tip'
  | 'important'
  | 'warning'
  | 'caution'
  | 'abstract'
  | 'example'
  | 'question';

export interface MdListItem {
  raw: string;
  checked?: boolean;
  children?: {
    ordered: boolean;
    items: MdListItem[];
  };
}

export type MdBlock =
  | { kind: 'heading'; blockIdx: number; level: 1 | 2 | 3 | 4 | 5 | 6; id: string; slug: string; raw: string; plainText: string }
  | { kind: 'paragraph'; blockIdx: number; raw: string; plainText: string }
  | { kind: 'math'; blockIdx: number; tex: string; plainText: string }
  | { kind: 'code'; blockIdx: number; lang: string; code: string; plainText: string }
  | { kind: 'callout'; blockIdx: number; calloutType: MdCalloutType; title: string; lines: string[]; plainText: string }
  | { kind: 'blockquote'; blockIdx: number; lines: string[]; plainText: string }
  | { kind: 'list'; blockIdx: number; ordered: boolean; items: MdListItem[]; plainText: string }
  | { kind: 'table'; blockIdx: number; headers: string[]; alignments: Array<'left' | 'center' | 'right'>; rows: string[][]; plainText: string }
  | { kind: 'image'; blockIdx: number; alt: string; src: string; width?: number; plainText: string }
  | { kind: 'hr'; blockIdx: number; plainText: string };

export interface ParsedMarkdownDocument {
  frontmatter: MdFrontmatterEntry[];
  blocks: MdBlock[];
  headings: MdHeading[];
}

export type MdInlineToken =
  | { kind: 'text'; text: string; start: number; end: number }
  | { kind: 'code'; text: string; start: number; end: number }
  | { kind: 'math'; tex: string; start: number; end: number }
  | { kind: 'bold'; text: string; start: number; end: number }
  | { kind: 'italic'; text: string; start: number; end: number }
  | { kind: 'bolditalic'; text: string; start: number; end: number }
  | { kind: 'strike'; text: string; start: number; end: number }
  | { kind: 'highlight'; text: string; start: number; end: number }
  | { kind: 'link'; text: string; href: string; start: number; end: number }
  | { kind: 'wikilink'; text: string; target: string; start: number; end: number }
  | { kind: 'image'; alt: string; src: string; width?: number; start: number; end: number };

export interface MdResolvedMark {
  start: number;
  end: number;
  annotation: PdfAnnotation;
}

export interface MdSearchMatch {
  matchIndex: number;
  blockIdx: number;
  start: number;
  end: number;
}

export interface MdMarkedTextSlice {
  text: string;
  start: number;
  end: number;
  ann?: PdfAnnotation;
  isFirstChunkOfAnn?: boolean;
  isLastChunkOfAnn?: boolean;
  isSearchHit?: boolean;
  isActiveSearchHit?: boolean;
}

export interface CodeSyntaxToken {
  type: 'plain' | 'kw' | 'str' | 'comment' | 'num' | 'fn';
  text: string;
}

// Bounds both the number of retained entries and the size of any one input.
export function memoizeMarkdownText<T>(compute: (text: string) => T, capacity: number, maxLength: number) {
  const cache = new Map<string, T>();
  return (text: string): T => {
    if (text.length > maxLength) return compute(text);
    const cached = cache.get(text);
    if (cached !== undefined) {
      cache.delete(text);
      cache.set(text, cached);
      return cached;
    }
    const value = compute(text);
    if (cache.size >= capacity) cache.delete(cache.keys().next().value!);
    cache.set(text, value);
    return value;
  };
}

const CALLOUT_ALIAS: Record<string, MdCalloutType> = {
  note: 'note',
  info: 'note',
  todo: 'note',
  tip: 'tip',
  hint: 'tip',
  important: 'important',
  warning: 'warning',
  attention: 'warning',
  caution: 'caution',
  danger: 'caution',
  error: 'caution',
  bug: 'caution',
  abstract: 'abstract',
  summary: 'abstract',
  tldr: 'abstract',
  example: 'example',
  question: 'question',
  faq: 'question',
  help: 'question',
};

const DEFAULT_CALLOUT_TITLES: Record<MdCalloutType, string> = {
  note: 'Note',
  tip: 'Tip',
  important: 'Important',
  warning: 'Warning',
  caution: 'Caution',
  abstract: 'Abstract',
  example: 'Example',
  question: 'Question',
};

export function slugifyHeading(text: string): string {
  return text
    .toLowerCase()
    .trim()
    .replace(/[`*_~[\]()]/g, '')
    .replace(/\s+/g, '-')
    .replace(/[^\p{L}\p{N}\-_]/gu, '')
    .replace(/-+/g, '-');
}

function parseFrontmatter(lines: string[]): { entries: MdFrontmatterEntry[]; startLine: number } {
  if (lines.length < 3 || lines[0].trim() !== '---') {
    return { entries: [], startLine: 0 };
  }
  let closeIdx = -1;
  for (let i = 1; i < Math.min(lines.length, 80); i++) {
    const t = lines[i].trim();
    if (t === '---' || t === '...') {
      closeIdx = i;
      break;
    }
  }
  if (closeIdx === -1) {
    return { entries: [], startLine: 0 };
  }

  const entries: MdFrontmatterEntry[] = [];
  for (let i = 1; i < closeIdx; i++) {
    const raw = lines[i];
    if (!raw.trim() || raw.trim().startsWith('#')) continue;
    const kv = raw.match(/^([A-Za-z0-9_\-.]+)\s*:\s*(.*)$/);
    if (kv) {
      const key = kv[1].trim();
      let val = kv[2].trim();
      if (!val) {
        const subItems: string[] = [];
        while (i + 1 < closeIdx && /^\s*-\s+/.test(lines[i + 1])) {
          i++;
          subItems.push(lines[i].replace(/^\s*-\s+/, '').replace(/^['"]|['"]$/g, '').trim());
        }
        val = subItems.join(', ');
      } else {
        if (val.startsWith('[') && val.endsWith(']')) {
          val = val
            .slice(1, -1)
            .split(',')
            .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
            .filter(Boolean)
            .join(', ');
        } else {
          val = val.replace(/^['"]|['"]$/g, '');
        }
      }
      if (val) entries.push({ key, value: val });
    }
  }
  return { entries, startLine: closeIdx + 1 };
}

/**
 * Find matching closing `$` for inline math while guarding currency tokens like `$100` or `$5`.
 */
function findInlineDollarClose(text: string, openIdx: number): number {
  const after = text[openIdx + 1];
  if (!after || after === '$' || /\s/.test(after)) return -1;
  // Opening `$` immediately preceded by word/digit is usually not a TeX delimiter
  if (openIdx > 0 && /[A-Za-z0-9]/.test(text[openIdx - 1])) return -1;
  // Guard prose currency tokens such as "$100 to $250", "$100,", "$50." without hijacking a later "$a+b$"
  const openTail = text.slice(openIdx + 1);
  if (/^\d[\d,]*(?:\.\d+)?(?:\s+(?![+\-*/=<>|\\])|[.,;:!?)\]]|$)/.test(openTail)) {
    return -1;
  }
  for (let i = openIdx + 1; i < text.length; i++) {
    if (text[i] === '\\') {
      i++;
      continue;
    }
    if (text[i] === '$') {
      const prev = text[i - 1];
      if (!prev || /\s/.test(prev)) continue;
      if (text[i + 1] === '$') continue;
      return i;
    }
  }
  return -1;
}

export const tokenizeInlineMarkdown = memoizeMarkdownText(scanInlineMarkdown, 1024, 4096);

function scanInlineMarkdown(raw: string): MdInlineToken[] {
  const prose = /[^\\`$!\[*_~=]+/y;
  const tokens: MdInlineToken[] = [];
  let cursor = 0;
  let plainOffset = 0;

  const pushText = (txt: string) => {
    if (!txt) return;
    const prev = tokens[tokens.length - 1];
    if (prev && prev.kind === 'text') {
      prev.text += txt;
      prev.end += txt.length;
    } else {
      tokens.push({ kind: 'text', text: txt, start: plainOffset, end: plainOffset + txt.length });
    }
    plainOffset += txt.length;
  };

  while (cursor < raw.length) {
    const ch = raw[cursor];

    prose.lastIndex = cursor;
    const run = prose.exec(raw);
    if (run) {
      pushText(run[0]);
      cursor = prose.lastIndex;
      continue;
    }

    // Escaped punctuation
    if (ch === '\\' && cursor + 1 < raw.length) {
      const next = raw[cursor + 1];
      if (next === '(') {
        const endIdx = raw.indexOf('\\)', cursor + 2);
        if (endIdx !== -1) {
          const tex = raw.slice(cursor + 2, endIdx).trim();
          const len = tex.length + 2;
          tokens.push({ kind: 'math', tex, start: plainOffset, end: plainOffset + len });
          plainOffset += len;
          cursor = endIdx + 2;
          continue;
        }
      }
      if ('\\`*_{}[]()#+-.!$|~'.includes(next)) {
        pushText(next);
        cursor += 2;
        continue;
      }
    }

    // Inline code span `` `...` ``
    if (ch === '`') {
      const endTick = raw.indexOf('`', cursor + 1);
      if (endTick > cursor + 1) {
        const codeTxt = raw.slice(cursor + 1, endTick);
        tokens.push({ kind: 'code', text: codeTxt, start: plainOffset, end: plainOffset + codeTxt.length });
        plainOffset += codeTxt.length;
        cursor = endTick + 1;
        continue;
      }
    }

    // Inline math `$...$`
    if (ch === '$') {
      const closeDollar = findInlineDollarClose(raw, cursor);
      if (closeDollar > cursor + 1) {
        const tex = raw.slice(cursor + 1, closeDollar).trim();
        if (tex && !/^\d[\d,.\s]+$/.test(tex)) {
          const len = tex.length + 2;
          tokens.push({ kind: 'math', tex, start: plainOffset, end: plainOffset + len });
          plainOffset += len;
          cursor = closeDollar + 1;
          continue;
        }
      }
    }

    // Inline Obsidian embed image ![[file|width]]
    if (ch === '!' && raw.startsWith('![[', cursor)) {
      const close = raw.indexOf(']]', cursor + 3);
      if (close !== -1) {
        const inner = raw.slice(cursor + 3, close);
        const [srcPart, widthPart] = inner.split('|').map((s) => s.trim());
        const width = widthPart && /^\d+$/.test(widthPart) ? Number(widthPart) : undefined;
        tokens.push({
          kind: 'image',
          alt: widthPart && !width ? widthPart : srcPart,
          src: srcPart,
          width,
          start: plainOffset,
          end: plainOffset,
        });
        cursor = close + 2;
        continue;
      }
    }

    // Inline Markdown image ![alt](src)
    if (ch === '!' && raw.startsWith('![', cursor)) {
      const m = raw.slice(cursor).match(/^!\[([^\]]*)\]\(([^)]+)\)/);
      if (m) {
        const alt = m[1];
        const src = m[2].trim().replace(/^<|>$/g, '');
        tokens.push({ kind: 'image', alt, src, start: plainOffset, end: plainOffset });
        cursor += m[0].length;
        continue;
      }
    }

    // Wikilink [[target|alias]] or [[target]]
    if (ch === '[' && raw.startsWith('[[', cursor)) {
      const close = raw.indexOf(']]', cursor + 2);
      if (close !== -1) {
        const inner = raw.slice(cursor + 2, close);
        const [targetPart, aliasPart] = inner.split('|').map((s) => s.trim());
        const label = aliasPart || targetPart;
        tokens.push({
          kind: 'wikilink',
          text: label,
          target: targetPart,
          start: plainOffset,
          end: plainOffset + label.length,
        });
        plainOffset += label.length;
        cursor = close + 2;
        continue;
      }
    }

    // Standard Markdown link [label](href)
    if (ch === '[') {
      const m = raw.slice(cursor).match(/^\[([^\]]+)\]\(([^)\s]+)\)/);
      if (m) {
        const label = m[1];
        const href = m[2];
        tokens.push({
          kind: 'link',
          text: label,
          href,
          start: plainOffset,
          end: plainOffset + label.length,
        });
        plainOffset += label.length;
        cursor += m[0].length;
        continue;
      }
    }

    // Bold + Italic ***text***
    if (raw.startsWith('***', cursor)) {
      const end = raw.indexOf('***', cursor + 3);
      if (end > cursor + 3) {
        const txt = raw.slice(cursor + 3, end);
        tokens.push({ kind: 'bolditalic', text: txt, start: plainOffset, end: plainOffset + txt.length });
        plainOffset += txt.length;
        cursor = end + 3;
        continue;
      }
    }

    // Bold **text** or __text__
    if (raw.startsWith('**', cursor) || raw.startsWith('__', cursor)) {
      const delim = raw.slice(cursor, cursor + 2);
      const end = raw.indexOf(delim, cursor + 2);
      if (end > cursor + 2) {
        const txt = raw.slice(cursor + 2, end);
        tokens.push({ kind: 'bold', text: txt, start: plainOffset, end: plainOffset + txt.length });
        plainOffset += txt.length;
        cursor = end + 2;
        continue;
      }
    }

    // Strikethrough ~~text~~
    if (raw.startsWith('~~', cursor)) {
      const end = raw.indexOf('~~', cursor + 2);
      if (end > cursor + 2) {
        const txt = raw.slice(cursor + 2, end);
        tokens.push({ kind: 'strike', text: txt, start: plainOffset, end: plainOffset + txt.length });
        plainOffset += txt.length;
        cursor = end + 2;
        continue;
      }
    }

    // Obsidian Highlight ==text==
    if (raw.startsWith('==', cursor)) {
      const end = raw.indexOf('==', cursor + 2);
      if (end > cursor + 2) {
        const txt = raw.slice(cursor + 2, end);
        tokens.push({ kind: 'highlight', text: txt, start: plainOffset, end: plainOffset + txt.length });
        plainOffset += txt.length;
        cursor = end + 2;
        continue;
      }
    }

    // Italic *text* or _text_
    if ((ch === '*' || ch === '_') && !/\s/.test(raw[cursor + 1] ?? '')) {
      const delim = ch;
      const end = raw.indexOf(delim, cursor + 1);
      if (end > cursor + 1 && !/\s/.test(raw[end - 1] ?? '')) {
        // Avoid breaking snake_case identifiers on underscore
        const prevCh = cursor > 0 ? raw[cursor - 1] : ' ';
        const nextCh = end + 1 < raw.length ? raw[end + 1] : ' ';
        if (delim === '*' || (!/[A-Za-z0-9]/.test(prevCh) && !/[A-Za-z0-9]/.test(nextCh))) {
          const txt = raw.slice(cursor + 1, end);
          tokens.push({ kind: 'italic', text: txt, start: plainOffset, end: plainOffset + txt.length });
          plainOffset += txt.length;
          cursor = end + 1;
          continue;
        }
      }
    }

    pushText(ch);
    cursor++;
  }

  return tokens;
}

export function inlinePlainText(raw: string): string {
  if (!/[\\`$!\[*_~=]/.test(raw)) return raw;
  const toks = tokenizeInlineMarkdown(raw);
  let out = '';
  for (const t of toks) {
    if (t.kind === 'math') out += `$${t.tex}$`;
    else if (t.kind !== 'image') out += t.text;
  }
  return out;
}

function parseTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((cell) => cell.trim());
}

function isTableSeparator(line: string): boolean {
  return /^\s*\|?(\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?\s*$/.test(line);
}

function parseTableAlignments(sepLine: string, count: number): Array<'left' | 'center' | 'right'> {
  const cells = parseTableRow(sepLine);
  const out: Array<'left' | 'center' | 'right'> = [];
  for (let i = 0; i < count; i++) {
    const c = (cells[i] || '').trim();
    if (c.startsWith(':') && c.endsWith(':')) out.push('center');
    else if (c.endsWith(':')) out.push('right');
    else out.push('left');
  }
  return out;
}

function parseListTree(
  rawLines: Array<{ indent: number; ordered: boolean; raw: string; checked?: boolean }>,
): { ordered: boolean; items: MdListItem[] } {
  const buildLevel = (start: number, minIndent: number): { ordered: boolean; items: MdListItem[]; nextIdx: number } => {
    const items: MdListItem[] = [];
    const ordered = rawLines[start]?.ordered ?? false;
    let i = start;
    const baseIndent = rawLines[start]?.indent ?? minIndent;

    while (i < rawLines.length) {
      const cur = rawLines[i];
      if (cur.indent < baseIndent) break;
      if (cur.indent > baseIndent && items.length > 0) {
        const sub = buildLevel(i, cur.indent);
        items[items.length - 1].children = { ordered: sub.ordered, items: sub.items };
        i = sub.nextIdx;
        continue;
      }
      items.push({ raw: cur.raw, checked: cur.checked });
      i++;
    }
    return { ordered, items, nextIdx: i };
  };

  const root = buildLevel(0, 0);
  return { ordered: root.ordered, items: root.items };
}

function flattenListPlainText(list: { items: MdListItem[] }): string {
  const out: string[] = [];
  for (const item of list.items) {
    out.push(inlinePlainText(item.raw));
    if (item.children) {
      out.push(flattenListPlainText(item.children));
    }
  }
  return out.filter(Boolean).join('\n');
}

export function parseMarkdownDocument(source: string): ParsedMarkdownDocument {
  const lines = source.split(/\r?\n/);
  const { entries: frontmatter, startLine } = parseFrontmatter(lines);
  const blocks: MdBlock[] = [];
  const headings: MdHeading[] = [];
  let i = startLine;

  const listPattern = /^(\s*)(?:[-*+]|\d+\.)\s+(.*)$/;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) {
      i++;
      continue;
    }

    // Fenced code block ``` or ~~~
    const fenceMatch = line.match(/^\s*(```|~~~)\s*([\w.+-]*)\s*$/);
    if (fenceMatch) {
      const fence = fenceMatch[1];
      const lang = fenceMatch[2] || '';
      const codeLines: string[] = [];
      i++;
      const closeRe = new RegExp(`^\\s*${fence}\\s*$`);
      while (i < lines.length && !closeRe.test(lines[i])) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      const code = codeLines.join('\n');
      blocks.push({ kind: 'code', blockIdx: blocks.length, lang, code, plainText: code });
      continue;
    }

    // Display Math $$...$$ (single line or multi line)
    if (trimmed.startsWith('$$')) {
      if (trimmed.length > 4 && trimmed.endsWith('$$')) {
        const tex = trimmed.slice(2, -2).trim();
        blocks.push({ kind: 'math', blockIdx: blocks.length, tex, plainText: `$$${tex}$$` });
        i++;
        continue;
      }
      const mathLines: string[] = [];
      const firstRest = trimmed.slice(2).trim();
      if (firstRest) mathLines.push(firstRest);
      i++;
      while (i < lines.length && !lines[i].trim().endsWith('$$')) {
        mathLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) {
        const lastRest = lines[i].trim().slice(0, -2).trim();
        if (lastRest) mathLines.push(lastRest);
        i++;
      }
      const tex = mathLines.join('\n').trim();
      blocks.push({ kind: 'math', blockIdx: blocks.length, tex, plainText: `$$${tex}$$` });
      continue;
    }

    // Display Math \[...\]
    if (trimmed.startsWith('\\[')) {
      if (trimmed.endsWith('\\]') && trimmed.length > 4) {
        const tex = trimmed.slice(2, -2).trim();
        blocks.push({ kind: 'math', blockIdx: blocks.length, tex, plainText: `$$${tex}$$` });
        i++;
        continue;
      }
      const mathLines: string[] = [];
      const firstRest = trimmed.slice(2).trim();
      if (firstRest) mathLines.push(firstRest);
      i++;
      while (i < lines.length && !lines[i].trim().endsWith('\\]')) {
        mathLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) {
        const lastRest = lines[i].trim().slice(0, -2).trim();
        if (lastRest) mathLines.push(lastRest);
        i++;
      }
      const tex = mathLines.join('\n').trim();
      blocks.push({ kind: 'math', blockIdx: blocks.length, tex, plainText: `$$${tex}$$` });
      continue;
    }

    // Horizontal rule
    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
      blocks.push({ kind: 'hr', blockIdx: blocks.length, plainText: '' });
      i++;
      continue;
    }

    // Heading #..######
    const headingMatch = line.match(/^\s*(#{1,6})\s+(.+?)\s*#*$/);
    if (headingMatch) {
      const level = headingMatch[1].length as 1 | 2 | 3 | 4 | 5 | 6;
      const raw = headingMatch[2];
      const plainText = inlinePlainText(raw);
      const blockIdx = blocks.length;
      const id = `md-h-${blockIdx}`;
      const slug = slugifyHeading(plainText) || id;
      headings.push({ id, level, text: plainText, blockIdx, slug });
      blocks.push({ kind: 'heading', blockIdx, level, id, slug, raw, plainText });
      i++;
      continue;
    }

    // Standalone image block: ![alt](src) or ![[file|width]]
    const mdImgMatch = trimmed.match(/^!\[([^\]]*)\]\(([^)]+)\)$/);
    if (mdImgMatch) {
      const alt = mdImgMatch[1].trim();
      const src = mdImgMatch[2].trim().replace(/^<|>$/g, '');
      blocks.push({ kind: 'image', blockIdx: blocks.length, alt, src, plainText: alt });
      i++;
      continue;
    }
    const wikiImgMatch = trimmed.match(/^!\[\[([^\]]+)\]\]$/);
    if (wikiImgMatch) {
      const parts = wikiImgMatch[1].split('|').map((s) => s.trim());
      const src = parts[0] || '';
      const width = parts[1] && /^\d+$/.test(parts[1]) ? Number(parts[1]) : undefined;
      const alt = parts[1] && !width ? parts[1] : src;
      blocks.push({ kind: 'image', blockIdx: blocks.length, alt, src, width, plainText: alt });
      i++;
      continue;
    }

    // Pipe table
    if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = parseTableRow(line);
      const alignments = parseTableAlignments(lines[i + 1], headers.length);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim() !== '') {
        rows.push(parseTableRow(lines[i]));
        i++;
      }
      const plainText = [headers, ...rows].map((r) => r.map(inlinePlainText).join(' | ')).join('\n');
      blocks.push({ kind: 'table', blockIdx: blocks.length, headers, alignments, rows, plainText });
      continue;
    }

    // Blockquote or Obsidian/GitHub Callout
    if (/^\s*>/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ''));
        i++;
      }
      const calloutHeader = quoteLines[0]?.match(/^\[!([A-Za-z]+)\]\s*(.*)$/);
      if (calloutHeader) {
        const rawType = calloutHeader[1].toLowerCase();
        const calloutType = CALLOUT_ALIAS[rawType] ?? 'note';
        const title = calloutHeader[2].trim() || DEFAULT_CALLOUT_TITLES[calloutType];
        const bodyLines = quoteLines.slice(1).filter((l, idx, arr) => !(idx === 0 && !l.trim() && arr.length > 1));
        const plainText = [title, ...bodyLines.map(inlinePlainText)].filter(Boolean).join('\n');
        blocks.push({
          kind: 'callout',
          blockIdx: blocks.length,
          calloutType,
          title,
          lines: bodyLines,
          plainText,
        });
      } else {
        const plainText = quoteLines.map(inlinePlainText).filter(Boolean).join('\n');
        blocks.push({
          kind: 'blockquote',
          blockIdx: blocks.length,
          lines: quoteLines,
          plainText,
        });
      }
      continue;
    }

    // List (nested & task list aware)
    const firstList = line.match(listPattern);
    if (firstList) {
      const collected: Array<{ indent: number; ordered: boolean; raw: string; checked?: boolean }> = [];
      while (i < lines.length) {
        const m = lines[i].match(listPattern);
        if (!m) break;
        const indent = m[1].replace(/\t/g, '  ').length;
        const ordered = /^\s*\d+\./.test(lines[i]);
        let itemRaw = m[2];
        let checked: boolean | undefined;
        const taskMatch = itemRaw.match(/^\[([ xX])\]\s+(.*)$/);
        if (taskMatch) {
          checked = taskMatch[1].toLowerCase() === 'x';
          itemRaw = taskMatch[2];
        }
        collected.push({ indent, ordered, raw: itemRaw, checked });
        i++;
      }
      const tree = parseListTree(collected);
      const plainText = flattenListPlainText(tree);
      blocks.push({
        kind: 'list',
        blockIdx: blocks.length,
        ordered: tree.ordered,
        items: tree.items,
        plainText,
      });
      continue;
    }

    // Earlier branches already declined this line (including malformed block openers).
    const paraLines = [trimmed];
    i++;
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !/^\s*(?:```|~~~|\$\$|\\\[|#{1,6}\s|>|(?:[-*+]|\d+\.)\s|(?:---+|\*\*\*+|___+)\s*$|!\[[^\]]*\]\([^)]+\)\s*$|!\[\[[^\]]+\]\]\s*$)/.test(
        lines[i],
      ) &&
      !(lines[i].includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
    ) {
      paraLines.push(lines[i].trim());
      i++;
    }
    const raw = paraLines.join(' ');
    blocks.push({
      kind: 'paragraph',
      blockIdx: blocks.length,
      raw,
      plainText: inlinePlainText(raw),
    });
  }

  return { frontmatter, blocks, headings };
}

type LocatedAnnotation = MdResolvedMark & { blockIdx: number };
// Parsed blocks and persisted annotations are immutable snapshots. Reloading either invalidates its entry.
const annotationLocations = new WeakMap<MdBlock[], WeakMap<PdfAnnotation, LocatedAnnotation | null>>();

function locateAnnotation(blocks: MdBlock[], annotation: PdfAnnotation): LocatedAnnotation | null {
  const quote = annotation.quote?.trim();
  if (!quote || !blocks.length) return null;
  const preferred = blocks[Math.max(0, Math.min(blocks.length - 1, (annotation.page || 1) - 1))];
  let block = preferred;
  let first = block.plainText.indexOf(quote);
  if (first < 0) {
    const probe = annotation.context?.replace(/…/g, '').replace(/【|】/g, '').trim();
    const prefix = probe && probe.length >= 6 ? probe.slice(0, 12) : '';
    for (const candidate of blocks) {
      if (candidate === preferred) continue;
      const index = candidate.plainText.indexOf(quote);
      if (index < 0) continue;
      const contextMatches = prefix && candidate.plainText.includes(prefix) && candidate.plainText.includes(annotation.quote!);
      if (first < 0 || contextMatches) {
        block = candidate;
        first = index;
      }
      if (!prefix || contextMatches) break;
    }
  }
  if (first < 0) return null;
  const target = Math.round((annotation.rects[0]?.x ?? 0) * block.plainText.length);
  let start = first;
  for (let i = first; i < target;) {
    i = block.plainText.indexOf(quote, i + quote.length);
    if (i < 0 || i - target >= target - start) break;
    start = i;
  }
  return { blockIdx: block.blockIdx, start, end: start + quote.length, annotation };
}

/**
 * Resolve persisted PdfAnnotation entries against parsed Markdown blocks.
 * `annotation.page` stores 1-based blockIdx; if the file was edited, falls back to quote/context lookup.
 */
export function resolveMarkdownAnnotations(
  blocks: MdBlock[],
  annotations: PdfAnnotation[],
): Map<number, MdResolvedMark[]> {
  let locations = annotationLocations.get(blocks);
  if (!locations) {
    locations = new WeakMap();
    annotationLocations.set(blocks, locations);
  }
  const byBlock = new Map<number, MdResolvedMark[]>();
  for (const ann of annotations) {
    let location = locations.get(ann);
    if (location === undefined) {
      location = locateAnnotation(blocks, ann);
      locations.set(ann, location);
    }
    if (!location) continue;
    const list = byBlock.get(location.blockIdx);
    if (list) list.push(location);
    else byBlock.set(location.blockIdx, [location]);
  }
  for (const list of byBlock.values()) {
    list.sort((a, b) => a.start - b.start);
  }
  return byBlock;
}

// Only Unicode folds which change UTF-16 length need an offset map back to the selection spans.
interface SearchableBlock { lower: string; offsets?: Uint32Array }
const searchTextCache = new WeakMap<MdBlock[], SearchableBlock[]>();
function searchableText(block: MdBlock) {
  const text = block.plainText;
  const lower = text.toLowerCase();
  let offsets: Uint32Array | undefined;
  if (lower.length !== text.length) {
    offsets = new Uint32Array(lower.length + 1);
    let source = 0;
    let folded = 0;
    for (const ch of text) {
      const length = ch.toLowerCase().length;
      for (let i = 0; i < length; i++) offsets[folded++] = source + Math.min(i, ch.length - 1);
      source += ch.length;
    }
    offsets[folded] = source;
  }
  return { lower, offsets };
}

export function findMarkdownSearchMatches(blocks: MdBlock[], query: string): MdSearchMatch[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const matches: MdSearchMatch[] = [];
  let index = searchTextCache.get(blocks);
  if (!index) {
    index = blocks.map(searchableText);
    searchTextCache.set(blocks, index);
  }
  for (let i = 0; i < index.length; i++) {
    const { lower, offsets } = index[i];
    let from = 0;
    while (from < lower.length) {
      const idx = lower.indexOf(q, from);
      if (idx === -1) break;
      matches.push({
        matchIndex: matches.length,
        blockIdx: blocks[i].blockIdx,
        start: offsets?.[idx] ?? idx,
        end: offsets ? offsets[idx + q.length - 1] + 1 : idx + q.length,
      });
      from = idx + q.length;
    }
  }
  return matches;
}

export function firstMarkdownSearchHit(searchMarks: MdSearchMatch[], charStart: number): number {
  // Search hits arrive in document order and do not overlap.
  let lo = 0, hi = searchMarks.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (searchMarks[mid].end <= charStart) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Split a rendered inline text segment `[charStart, charStart + text.length)` against
 * annotation marks and search highlights so React can emit declarative `<mark>` spans.
 */
export function sliceInlineTextWithMarks(
  text: string,
  charStart: number,
  annMarks: MdResolvedMark[],
  searchMarks: MdSearchMatch[],
  activeMatchIndex: number,
): MdMarkedTextSlice[] {
  const charEnd = charStart + text.length;
  if (!text) return [];
  if (!annMarks.length && !searchMarks.length) return [{ text, start: charStart, end: charEnd }];
  const relAnns = annMarks.filter((m) => m.end > charStart && m.start < charEnd);
  const lo = firstMarkdownSearchHit(searchMarks, charStart);
  let stop = lo;
  while (stop < searchMarks.length && searchMarks[stop].start < charEnd) stop++;
  const relSearch = searchMarks.slice(lo, stop);
  if (relAnns.length === 0 && relSearch.length === 0) {
    return [{ text, start: charStart, end: charEnd }];
  }

  const cuts = new Set<number>([charStart, charEnd]);
  for (const m of relAnns) {
    cuts.add(Math.max(charStart, m.start));
    cuts.add(Math.min(charEnd, m.end));
  }
  for (const m of relSearch) {
    cuts.add(Math.max(charStart, m.start));
    cuts.add(Math.min(charEnd, m.end));
  }
  const points = Array.from(cuts).sort((a, b) => a - b);
  const slices: MdMarkedTextSlice[] = [];

  let searchIndex = 0;
  for (let i = 0; i < points.length - 1; i++) {
    const s = points[i];
    const e = points[i + 1];
    if (e <= s) continue;
    const annMatch = relAnns.find((m) => m.start <= s && m.end >= e);
    while (searchIndex < relSearch.length && relSearch[searchIndex].end <= s) searchIndex++;
    const next = relSearch[searchIndex];
    const searchMatch = next && next.start <= s ? next : undefined;
    slices.push({
      text: text.slice(s - charStart, e - charStart),
      start: s,
      end: e,
      ann: annMatch?.annotation,
      isFirstChunkOfAnn: Boolean(annMatch && s === annMatch.start),
      isLastChunkOfAnn: Boolean(annMatch && e === annMatch.end),
      isSearchHit: Boolean(searchMatch),
      isActiveSearchHit: Boolean(searchMatch && searchMatch.matchIndex === activeMatchIndex),
    });
  }
  return slices;
}

const CODE_KEYWORDS = new Set([
  'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'def', 'default',
  'delete', 'do', 'elif', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'fn', 'for',
  'from', 'function', 'if', 'impl', 'import', 'in', 'interface', 'let', 'match', 'new', 'none',
  'None', 'null', 'pub', 'raise', 'return', 'select', 'SELECT', 'FROM', 'WHERE', 'static',
  'struct', 'switch', 'throw', 'true', 'True', 'False', 'try', 'type', 'typeof', 'undefined',
  'use', 'using', 'var', 'void', 'while', 'with', 'yield',
]);

const cachedCodeLine = memoizeMarkdownText(scanCodeLine, 1024, 4096);

export function tokenizeCodeLine(line: string, _lang?: string): CodeSyntaxToken[] {
  return cachedCodeLine(line);
}

function scanCodeLine(line: string): CodeSyntaxToken[] {
  if (!line) return [{ type: 'plain', text: '' }];
  const tokens: CodeSyntaxToken[] = [];
  let i = 0;

  const push = (type: CodeSyntaxToken['type'], text: string) => {
    if (!text) return;
    const prev = tokens[tokens.length - 1];
    if (prev && prev.type === type) prev.text += text;
    else tokens.push({ type, text });
  };

  while (i < line.length) {
    // Line comments (#, //, --)
    if (
      line.startsWith('//', i) ||
      line.startsWith('--', i) ||
      (line[i] === '#' && (i === 0 || /\s/.test(line[i - 1])))
    ) {
      push('comment', line.slice(i));
      break;
    }

    // Quoted strings
    if (line[i] === '"' || line[i] === '\'' || line[i] === '`') {
      const q = line[i];
      let j = i + 1;
      while (j < line.length) {
        if (line[j] === '\\') {
          j += 2;
          continue;
        }
        if (line[j] === q) {
          j++;
          break;
        }
        j++;
      }
      push('str', line.slice(i, j));
      i = j;
      continue;
    }

    // Numbers
    if (/[0-9]/.test(line[i]) && (i === 0 || !/[A-Za-z_]/.test(line[i - 1]))) {
      const m = line.slice(i).match(/^(?:0x[0-9a-fA-F]+|\d+(?:\.\d+)?)/);
      if (m) {
        push('num', m[0]);
        i += m[0].length;
        continue;
      }
    }

    // Identifiers / keywords / function calls
    if (/[A-Za-z_$]/.test(line[i])) {
      const m = line.slice(i).match(/^[A-Za-z_$][A-Za-z0-9_$]*/);
      if (m) {
        const word = m[0];
        if (CODE_KEYWORDS.has(word)) {
          push('kw', word);
        } else if (line[i + word.length] === '(') {
          push('fn', word);
        } else {
          push('plain', word);
        }
        i += word.length;
        continue;
      }
    }

    push('plain', line[i]);
    i++;
  }
  return tokens;
}
