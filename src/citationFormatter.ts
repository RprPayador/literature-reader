import type { CitationFormat, LitCreator, LitItem, LitItemType } from './types.js';

const STOP_WORDS = new Set([
  'a', 'an', 'the', 'of', 'in', 'on', 'at', 'to', 'for', 'with', 'by', 'from', 'and', 'or', 'via', 'based', 'using', 'towards',
]);

export function sanitizeSlugPart(raw: string): string {
  return raw
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9]/g, '')
    .toLowerCase();
}

export function generateBaseCitationKey(item: {
  creators?: LitCreator[];
  year?: string;
  date?: string;
  title?: string;
}): string {
  const firstAuthor = item.creators?.find((c) => c.creatorType === 'author') ?? item.creators?.[0];
  let authorPart = '';
  if (firstAuthor) {
    authorPart = sanitizeSlugPart(firstAuthor.lastName || firstAuthor.firstName || '');
  }
  if (!authorPart) authorPart = 'ref';

  const yearMatch = (item.year || item.date || '').match(/\d{4}/);
  const yearPart = yearMatch ? yearMatch[0] : 'nd';

  const words = (item.title || '')
    .split(/[\s\-_:;/\\,.!?()[\]{}"']+/)
    .map((w) => sanitizeSlugPart(w))
    .filter((w) => w.length > 1 && !STOP_WORDS.has(w));
  const titleWord = words[0] || 'paper';

  return `${authorPart}${yearPart}${titleWord}`.slice(0, 48);
}

export function formatCreatorShort(creators: LitCreator[]): string {
  const authors = creators.filter((c) => c.creatorType === 'author');
  const list = authors.length > 0 ? authors : creators;
  if (list.length === 0) return 'Unknown';
  const nameOf = (c: LitCreator) => {
    const last = c.lastName?.trim() ?? '';
    const first = c.firstName?.trim() ?? '';
    if (!first) return last || 'Unknown';
    if (!last) return first;
    // If CJK characters, avoid comma/space inversion
    if (/[\u4e00-\u9fff]/.test(last + first)) {
      return `${last}${first}`;
    }
    return last;
  };
  if (list.length === 1) return nameOf(list[0]);
  if (list.length === 2) return `${nameOf(list[0])} & ${nameOf(list[1])}`;
  return `${nameOf(list[0])} et al.`;
}

function formatAuthorBibtex(c: LitCreator): string {
  const last = c.lastName?.trim() ?? '';
  const first = c.firstName?.trim() ?? '';
  if (last && first) return `${last}, ${first}`;
  return last || first || 'Unknown';
}

function formatAuthorFull(c: LitCreator): string {
  const last = c.lastName?.trim() ?? '';
  const first = c.firstName?.trim() ?? '';
  if (!first) return last;
  if (!last) return first;
  if (/[\u4e00-\u9fff]/.test(last + first)) return `${last}${first}`;
  return `${first} ${last}`;
}

function formatAuthorInitialsLastFirst(c: LitCreator): string {
  const last = c.lastName?.trim() ?? '';
  const first = c.firstName?.trim() ?? '';
  if (!first) return last;
  if (!last) return first;
  if (/[\u4e00-\u9fff]/.test(last + first)) return `${last}${first}`;
  const initials = first
    .split(/[\s-]+/)
    .filter(Boolean)
    .map((p) => `${p[0].toUpperCase()}.`)
    .join(' ');
  return `${last}, ${initials}`;
}

function formatAuthorIeee(c: LitCreator): string {
  const last = c.lastName?.trim() ?? '';
  const first = c.firstName?.trim() ?? '';
  if (!first) return last;
  if (!last) return first;
  if (/[\u4e00-\u9fff]/.test(last + first)) return `${last}${first}`;
  const initials = first
    .split(/[\s-]+/)
    .filter(Boolean)
    .map((p) => `${p[0].toUpperCase()}.`)
    .join(' ');
  return `${initials} ${last}`;
}

function escapeBibtexValue(val: string): string {
  return val.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function toBibtexType(itemType: LitItemType): string {
  switch (itemType) {
    case 'journalArticle':
      return 'article';
    case 'conferencePaper':
      return 'inproceedings';
    case 'bookSection':
      return 'incollection';
    case 'book':
      return 'book';
    case 'thesis':
      return 'phdthesis';
    case 'report':
      return 'techreport';
    default:
      return 'misc';
  }
}

export function formatBibtex(item: LitItem): string {
  const bType = toBibtexType(item.itemType);
  const key = item.citationKey || generateBaseCitationKey(item);
  const fields: string[] = [];

  if (item.title) fields.push(`  title = {${escapeBibtexValue(item.title)}}`);
  const authors = item.creators.filter((c) => c.creatorType === 'author');
  if (authors.length > 0) {
    fields.push(`  author = {${authors.map(formatAuthorBibtex).join(' and ')}}`);
  }
  const editors = item.creators.filter((c) => c.creatorType === 'editor');
  if (editors.length > 0) {
    fields.push(`  editor = {${editors.map(formatAuthorBibtex).join(' and ')}}`);
  }
  if (item.publicationTitle) {
    const venueField =
      item.itemType === 'conferencePaper' || item.itemType === 'bookSection'
        ? 'booktitle'
        : 'journal';
    fields.push(`  ${venueField} = {${escapeBibtexValue(item.publicationTitle)}}`);
  }
  const year = item.year || item.date?.match(/\d{4}/)?.[0] || '';
  if (year) fields.push(`  year = {${year}}`);
  if (item.volume) fields.push(`  volume = {${escapeBibtexValue(item.volume)}}`);
  if (item.issue) fields.push(`  number = {${escapeBibtexValue(item.issue)}}`);
  if (item.pages) fields.push(`  pages = {${escapeBibtexValue(item.pages)}}`);
  if (item.publisher) fields.push(`  publisher = {${escapeBibtexValue(item.publisher)}}`);
  if (item.doi) fields.push(`  doi = {${escapeBibtexValue(item.doi)}}`);
  if (item.arxivId) {
    fields.push(`  eprint = {${escapeBibtexValue(item.arxivId)}}`);
    fields.push('  archiveprefix = {arXiv}');
  }
  if (item.url) fields.push(`  url = {${escapeBibtexValue(item.url)}}`);
  if (item.abstractNote) fields.push(`  abstract = {${escapeBibtexValue(item.abstractNote)}}`);

  return `@${bType}{${key},\n${fields.join(',\n')}\n}`;
}

export function formatRis(item: LitItem): string {
  const tyMap: Record<LitItemType, string> = {
    journalArticle: 'JOUR',
    conferencePaper: 'CONF',
    bookSection: 'CHAP',
    book: 'BOOK',
    thesis: 'THES',
    preprint: 'UNPB',
    report: 'RPRT',
    webpage: 'ELEC',
    misc: 'GEN',
  };
  const lines: string[] = [`TY  - ${tyMap[item.itemType] ?? 'GEN'}`];
  if (item.title) lines.push(`TI  - ${item.title}`);
  for (const c of item.creators) {
    const tag = c.creatorType === 'editor' ? 'ED' : 'AU';
    lines.push(`${tag}  - ${formatAuthorBibtex(c)}`);
  }
  if (item.publicationTitle) lines.push(`JO  - ${item.publicationTitle}`);
  const year = item.year || item.date?.match(/\d{4}/)?.[0] || '';
  if (year) lines.push(`PY  - ${year}`);
  if (item.volume) lines.push(`VL  - ${item.volume}`);
  if (item.issue) lines.push(`IS  - ${item.issue}`);
  if (item.pages) {
    const [sp, ep] = item.pages.split(/[-–—]+/);
    if (sp) lines.push(`SP  - ${sp.trim()}`);
    if (ep) lines.push(`EP  - ${ep.trim()}`);
  }
  if (item.publisher) lines.push(`PB  - ${item.publisher}`);
  if (item.doi) lines.push(`DO  - ${item.doi}`);
  if (item.url) lines.push(`UR  - ${item.url}`);
  if (item.abstractNote) lines.push(`AB  - ${item.abstractNote.replace(/\s+/g, ' ').trim()}`);
  for (const tag of item.tags) lines.push(`KW  - ${tag}`);
  lines.push('ER  - ');
  return lines.join('\n');
}

export function formatGbt7714(item: LitItem): string {
  const authors = item.creators.filter((c) => c.creatorType === 'author');
  const list = authors.length > 0 ? authors : item.creators;
  const authorStr =
    list.length === 0
      ? '佚名'
      : list.length <= 3
        ? list.map(formatAuthorFull).join(', ')
        : `${list.slice(0, 3).map(formatAuthorFull).join(', ')}, 等`;

  const typeMark =
    item.itemType === 'journalArticle'
      ? '[J]'
      : item.itemType === 'conferencePaper'
        ? '[C]'
        : item.itemType === 'book' || item.itemType === 'bookSection'
          ? '[M]'
          : item.itemType === 'thesis'
            ? '[D]'
            : item.itemType === 'report'
              ? '[R]'
              : item.itemType === 'preprint'
                ? '[EB/OL]'
                : '[Z]';

  const year = item.year || item.date?.match(/\d{4}/)?.[0] || 'n.d.';
  const venue = item.publicationTitle ? `${item.publicationTitle}, ` : '';
  const volIssue = item.volume
    ? item.issue
      ? `${item.volume}(${item.issue})`
      : item.volume
    : item.issue
      ? `(${item.issue})`
      : '';
  const pages = item.pages ? `: ${item.pages}` : '';
  const doiSuffix = item.doi ? ` DOI: ${item.doi}.` : '';
  return `${authorStr}. ${item.title}${typeMark}. ${venue}${year}${volIssue ? `, ${volIssue}` : ''}${pages}.${doiSuffix}`;
}

export function formatIeee(item: LitItem): string {
  const authors = item.creators.filter((c) => c.creatorType === 'author');
  const list = authors.length > 0 ? authors : item.creators;
  const authorStr =
    list.length === 0
      ? 'Anonymous'
      : list.length <= 6
        ? list.map(formatAuthorIeee).join(', ')
        : `${formatAuthorIeee(list[0])} et al.`;
  const venue = item.publicationTitle ? `*${item.publicationTitle}*, ` : '';
  const vol = item.volume ? `vol. ${item.volume}, ` : '';
  const issue = item.issue ? `no. ${item.issue}, ` : '';
  const pages = item.pages ? `pp. ${item.pages}, ` : '';
  const year = item.year || item.date?.match(/\d{4}/)?.[0] || 'n.d.';
  const doi = item.doi ? `, doi: ${item.doi}` : '';
  return `${authorStr}, "${item.title}," ${venue}${vol}${issue}${pages}${year}${doi}.`;
}

export function formatApa(item: LitItem): string {
  const authors = item.creators.filter((c) => c.creatorType === 'author');
  const list = authors.length > 0 ? authors : item.creators;
  const authorStr =
    list.length === 0
      ? 'Unknown.'
      : list.length === 1
        ? formatAuthorInitialsLastFirst(list[0])
        : list.length <= 20
          ? `${list.slice(0, -1).map(formatAuthorInitialsLastFirst).join(', ')}, & ${formatAuthorInitialsLastFirst(list[list.length - 1])}`
          : `${list.slice(0, 19).map(formatAuthorInitialsLastFirst).join(', ')}, ... ${formatAuthorInitialsLastFirst(list[list.length - 1])}`;
  const year = item.year || item.date?.match(/\d{4}/)?.[0] || 'n.d.';
  const venue = item.publicationTitle ? ` *${item.publicationTitle}*` : '';
  const volIssue = item.volume ? `, ${item.volume}${item.issue ? `(${item.issue})` : ''}` : '';
  const pages = item.pages ? `, ${item.pages}` : '';
  const doi = item.doi ? ` https://doi.org/${item.doi}` : item.url ? ` ${item.url}` : '';
  return `${authorStr} (${year}). ${item.title}.${venue}${volIssue}${pages}.${doi}`;
}

export function formatMarkdownCitation(item: LitItem): string {
  const shortAuthor = formatCreatorShort(item.creators);
  const year = item.year || item.date?.match(/\d{4}/)?.[0] || 'n.d.';
  const parts = [
    `**${item.title}**`,
    `- Citation Key: \`${item.citationKey}\``,
    `- 作者/年份: ${shortAuthor} (${year})`,
  ];
  if (item.publicationTitle) parts.push(`- 期刊/会议: ${item.publicationTitle}`);
  if (item.doi) parts.push(`- DOI: \`${item.doi}\``);
  if (item.arxivId) parts.push(`- arXiv: \`${item.arxivId}\``);
  if (item.pdfPath) parts.push(`- PDF: \`${item.pdfPath}\``);
  if (item.tags.length > 0) parts.push(`- 标签: ${item.tags.map((t) => `#${t}`).join(' ')}`);
  return parts.join('\n');
}

function toCslType(itemType: LitItemType): string {
  switch (itemType) {
    case 'journalArticle':
      return 'article-journal';
    case 'conferencePaper':
      return 'paper-conference';
    case 'bookSection':
      return 'chapter';
    case 'book':
      return 'book';
    case 'thesis':
      return 'thesis';
    case 'report':
      return 'report';
    case 'webpage':
      return 'webpage';
    default:
      return 'article';
  }
}

export function itemToCslObject(item: LitItem): Record<string, unknown> {
  const yearNum = parseInt((item.year || item.date || '').match(/\d{4}/)?.[0] || '', 10);
  const authors = item.creators
    .filter((c) => c.creatorType === 'author')
    .map((c) => ({ family: c.lastName || c.firstName, given: c.lastName ? c.firstName : '' }));
  const editors = item.creators
    .filter((c) => c.creatorType === 'editor')
    .map((c) => ({ family: c.lastName || c.firstName, given: c.lastName ? c.firstName : '' }));

  const out: Record<string, unknown> = {
    id: item.citationKey || item.id,
    type: toCslType(item.itemType),
    title: item.title,
  };
  if (authors.length) out.author = authors;
  if (editors.length) out.editor = editors;
  if (!Number.isNaN(yearNum)) out.issued = { 'date-parts': [[yearNum]] };
  if (item.publicationTitle) out['container-title'] = item.publicationTitle;
  if (item.volume) out.volume = item.volume;
  if (item.issue) out.issue = item.issue;
  if (item.pages) out.page = item.pages;
  if (item.publisher) out.publisher = item.publisher;
  if (item.doi) out.DOI = item.doi;
  if (item.url) out.URL = item.url;
  if (item.isbn) out.ISBN = item.isbn;
  if (item.issn) out.ISSN = item.issn;
  if (item.language) out.language = item.language;
  if (item.abstractNote) out.abstract = item.abstractNote;
  return out;
}

export function formatCslJson(items: LitItem[]): string {
  return JSON.stringify(items.map(itemToCslObject), null, 2);
}

function escapeCsvCell(val: string): string {
  const str = String(val ?? '');
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function formatCsv(items: LitItem[]): string {
  const header = [
    'CitationKey',
    'Type',
    'Title',
    'Authors',
    'Year',
    'Publication',
    'Volume',
    'Issue',
    'Pages',
    'Publisher',
    'DOI',
    'arXiv',
    'URL',
    'ReadStatus',
    'Rating',
    'Starred',
    'Tags',
    'PDFPath',
  ];
  const rows = items.map((item) => {
    const authors = item.creators.map(formatAuthorFull).join('; ');
    return [
      item.citationKey,
      item.itemType,
      item.title,
      authors,
      item.year,
      item.publicationTitle,
      item.volume,
      item.issue,
      item.pages,
      item.publisher,
      item.doi,
      item.arxivId,
      item.url,
      item.readStatus,
      String(item.rating ?? 0),
      item.starred ? 'true' : 'false',
      item.tags.join('; '),
      item.pdfPath ?? '',
    ]
      .map(escapeCsvCell)
      .join(',');
  });
  return [header.join(','), ...rows].join('\n');
}

export function formatCitation(item: LitItem, format: CitationFormat): string {
  switch (format) {
    case 'bibtex':
      return formatBibtex(item);
    case 'ris':
      return formatRis(item);
    case 'gbt7714':
      return formatGbt7714(item);
    case 'ieee':
      return formatIeee(item);
    case 'apa':
      return formatApa(item);
    case 'markdown':
      return formatMarkdownCitation(item);
    case 'csljson':
      return formatCslJson([item]);
    case 'csv':
      return formatCsv([item]);
  }
}

export function formatCitationList(items: LitItem[], format: CitationFormat): string {
  if (format === 'csljson') return formatCslJson(items);
  if (format === 'csv') return formatCsv(items);
  const separator = format === 'bibtex' || format === 'ris' || format === 'markdown' ? '\n\n' : '\n';
  return items.map((it) => formatCitation(it, format)).join(separator);
}

export function buildAllCitations(item: LitItem) {
  return {
    bibtex: formatBibtex(item),
    gbt7714: formatGbt7714(item),
    ieee: formatIeee(item),
    apa: formatApa(item),
    markdown: formatMarkdownCitation(item),
  };
}

// ============================================================================
// BibTeX & RIS Parsers (for seamless import)
// ============================================================================

export interface ParsedImportEntry {
  itemType: LitItemType;
  title: string;
  creators: LitCreator[];
  year: string;
  date: string;
  publicationTitle: string;
  volume: string;
  issue: string;
  pages: string;
  publisher: string;
  doi: string;
  arxivId: string;
  url: string;
  abstractNote: string;
  citationKey?: string;
  tags?: string[];
}

function mapBibtexType(rawType: string): LitItemType {
  const t = rawType.trim().toLowerCase();
  if (t === 'article') return 'journalArticle';
  if (t === 'inproceedings' || t === 'conference' || t === 'proceedings') return 'conferencePaper';
  if (t === 'incollection' || t === 'inbook') return 'bookSection';
  if (t === 'book') return 'book';
  if (t === 'phdthesis' || t === 'mastersthesis') return 'thesis';
  if (t === 'techreport') return 'report';
  if (t === 'online' || t === 'electronic') return 'webpage';
  return 'misc';
}

export function parseBibtexAuthorString(raw: string): LitCreator[] {
  if (!raw.trim()) return [];
  return raw
    .split(/\s+and\s+/i)
    .map((part) => part.replace(/[{}]/g, '').trim())
    .filter(Boolean)
    .map((name): LitCreator => {
      if (name.includes(',')) {
        const [last, ...rest] = name.split(',');
        return {
          lastName: last.trim(),
          firstName: rest.join(',').trim(),
          creatorType: 'author',
        };
      }
      const tokens = name.split(/\s+/);
      if (tokens.length === 1) {
        return { lastName: tokens[0], firstName: '', creatorType: 'author' };
      }
      return {
        firstName: tokens.slice(0, -1).join(' '),
        lastName: tokens[tokens.length - 1],
        creatorType: 'author',
      };
    });
}

function stripOuterBracesOrQuotes(val: string): string {
  let s = val.trim();
  if ((s.startsWith('{') && s.endsWith('}')) || (s.startsWith('"') && s.endsWith('"'))) {
    s = s.slice(1, -1);
  }
  return s.replace(/[{}]/g, '').replace(/\s+/g, ' ').trim();
}

export function parseBibtexEntries(input: string): ParsedImportEntry[] {
  const entries: ParsedImportEntry[] = [];
  let i = 0;
  const len = input.length;

  while (i < len) {
    const atIdx = input.indexOf('@', i);
    if (atIdx === -1) break;
    let cursor = atIdx + 1;
    while (cursor < len && /\s/.test(input[cursor])) cursor++;
    const typeStart = cursor;
    while (cursor < len && /[a-zA-Z]/.test(input[cursor])) cursor++;
    const rawType = input.slice(typeStart, cursor).toLowerCase();
    while (cursor < len && /\s/.test(input[cursor])) cursor++;
    if (cursor >= len || (input[cursor] !== '{' && input[cursor] !== '(')) {
      i = cursor + 1;
      continue;
    }
    const openChar = input[cursor];
    const closeChar = openChar === '{' ? '}' : ')';
    let depth = 1;
    cursor++;
    const bodyStart = cursor;
    let inQuotes = false;
    while (cursor < len && depth > 0) {
      const ch = input[cursor];
      if (ch === '"' && input[cursor - 1] !== '\\') {
        inQuotes = !inQuotes;
      } else if (!inQuotes) {
        if (ch === openChar) depth++;
        else if (ch === closeChar) depth--;
      }
      cursor++;
    }
    const body = input.slice(bodyStart, cursor - 1);
    i = cursor;

    if (rawType === 'comment' || rawType === 'preamble' || rawType === 'string') continue;

    // Extract key before first top-level comma
    const firstComma = body.indexOf(',');
    if (firstComma === -1) continue;
    const citationKey = body.slice(0, firstComma).trim();
    const rest = body.slice(firstComma + 1);

    const fields: Record<string, string> = {};
    let p = 0;
    while (p < rest.length) {
      while (p < rest.length && /[\s,]/.test(rest[p])) p++;
      if (p >= rest.length) break;
      const nameStart = p;
      while (p < rest.length && /[a-zA-Z0-9_-]/.test(rest[p])) p++;
      const fieldName = rest.slice(nameStart, p).toLowerCase();
      while (p < rest.length && /\s/.test(rest[p])) p++;
      if (rest[p] !== '=') {
        while (p < rest.length && rest[p] !== ',') p++;
        continue;
      }
      p++; // skip '='
      while (p < rest.length && /\s/.test(rest[p])) p++;

      let val = '';
      if (rest[p] === '{') {
        let d = 1;
        const vStart = p + 1;
        p++;
        while (p < rest.length && d > 0) {
          if (rest[p] === '{' && rest[p - 1] !== '\\') d++;
          else if (rest[p] === '}' && rest[p - 1] !== '\\') d--;
          p++;
        }
        val = rest.slice(vStart, p - 1);
      } else if (rest[p] === '"') {
        const vStart = p + 1;
        p++;
        while (p < rest.length && !(rest[p] === '"' && rest[p - 1] !== '\\')) p++;
        val = rest.slice(vStart, p);
        p++;
      } else {
        const vStart = p;
        while (p < rest.length && rest[p] !== ',') p++;
        val = rest.slice(vStart, p);
      }
      if (fieldName) {
        fields[fieldName] = stripOuterBracesOrQuotes(val);
      }
    }

    const title = fields.title || citationKey || 'Untitled';
    const year = (fields.year || fields.date || '').match(/\d{4}/)?.[0] || '';
    const creators = [
      ...parseBibtexAuthorString(fields.author || ''),
      ...parseBibtexAuthorString(fields.editor || '').map((c) => ({ ...c, creatorType: 'editor' as const })),
    ];
    const tags = (fields.keywords || '')
      .split(/[,;]+/)
      .map((s) => s.trim())
      .filter(Boolean);

    entries.push({
      itemType: mapBibtexType(rawType),
      title,
      creators,
      year,
      date: fields.date || year,
      publicationTitle: fields.journal || fields.booktitle || fields.series || '',
      volume: fields.volume || '',
      issue: fields.number || '',
      pages: fields.pages || '',
      publisher: fields.publisher || fields.organization || '',
      doi: fields.doi || '',
      arxivId: fields.archiveprefix?.toLowerCase() === 'arxiv' ? (fields.eprint || '') : '',
      url: fields.url || '',
      abstractNote: fields.abstract || '',
      citationKey: citationKey || undefined,
      tags,
    });
  }

  return entries;
}

export function parseRisEntries(input: string): ParsedImportEntry[] {
  const entries: ParsedImportEntry[] = [];
  const blocks = input.split(/\r?\nER\s*-\s*(?:\r?\n|$)/);
  for (const block of blocks) {
    const lines = block.split(/\r?\n/).filter((l) => l.trim());
    if (lines.length === 0) continue;
    let itemType: LitItemType = 'misc';
    let title = '';
    const creators: LitCreator[] = [];
    let year = '';
    let date = '';
    let publicationTitle = '';
    let volume = '';
    let issue = '';
    let sp = '';
    let ep = '';
    let publisher = '';
    let doi = '';
    let url = '';
    let abstractNote = '';
    const tags: string[] = [];

    for (const line of lines) {
      const m = line.match(/^([A-Z0-9]{2})\s{1,2}-\s*(.*)$/);
      if (!m) continue;
      const [, tag, val] = m;
      const v = val.trim();
      if (tag === 'TY') {
        if (v === 'JOUR') itemType = 'journalArticle';
        else if (v === 'CONF' || v === 'CPAPER') itemType = 'conferencePaper';
        else if (v === 'CHAP') itemType = 'bookSection';
        else if (v === 'BOOK') itemType = 'book';
        else if (v === 'THES') itemType = 'thesis';
        else if (v === 'RPRT') itemType = 'report';
        else if (v === 'ELEC') itemType = 'webpage';
      } else if (tag === 'TI' || tag === 'T1') {
        if (!title) title = v;
      } else if (tag === 'AU' || tag === 'A1') {
        creators.push(...parseBibtexAuthorString(v));
      } else if (tag === 'ED') {
        creators.push(...parseBibtexAuthorString(v).map((c) => ({ ...c, creatorType: 'editor' as const })));
      } else if (tag === 'JO' || tag === 'JF' || tag === 'T2' || tag === 'BT') {
        if (!publicationTitle) publicationTitle = v;
      } else if (tag === 'PY' || tag === 'Y1') {
        if (!date) date = v;
        const ym = v.match(/\d{4}/);
        if (ym && !year) year = ym[0];
      } else if (tag === 'VL') volume = v;
      else if (tag === 'IS') issue = v;
      else if (tag === 'SP') sp = v;
      else if (tag === 'EP') ep = v;
      else if (tag === 'PB') publisher = v;
      else if (tag === 'DO') doi = v;
      else if (tag === 'UR') {
        if (!url) url = v;
      } else if (tag === 'AB' || tag === 'N2') {
        abstractNote = abstractNote ? `${abstractNote}\n${v}` : v;
      } else if (tag === 'KW') {
        if (v) tags.push(v);
      }
    }

    if (title || doi) {
      entries.push({
        itemType,
        title: title || doi,
        creators,
        year,
        date,
        publicationTitle,
        volume,
        issue,
        pages: sp && ep ? `${sp}-${ep}` : sp || ep,
        publisher,
        doi,
        arxivId: '',
        url,
        abstractNote,
        tags,
      });
    }
  }
  return entries;
}
