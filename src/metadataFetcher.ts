import fs from 'node:fs';
import path from 'node:path';
import type { ParsedImportEntry } from './citationFormatter.js';
import type { LitCreator, LitItemType } from './types.js';

export interface FetchedMetadata extends ParsedImportEntry {
  pdfDownloadUrl?: string;
  source: 'crossref' | 'openalex' | 'arxiv' | 'webpage';
}

const REQUEST_TIMEOUT_MS = 12000;
const USER_AGENT = 'Antigravity-PDF-Reader/2.0 (mailto:local@antigravity.dev)';

export function extractDoiFromText(input: string): string | null {
  const cleaned = input.trim();
  const urlMatch = cleaned.match(/(?:https?:\/\/)?(?:dx\.)?doi\.org\/(10\.\d{4,9}\/[^\s"'<>)\]]+)/i);
  if (urlMatch) {
    return urlMatch[1].replace(/[.,;]+$/, '');
  }
  const directMatch = cleaned.match(/\b(10\.\d{4,9}\/[^\s"'<>)\]]+)/);
  if (directMatch) {
    return directMatch[1].replace(/[.,;]+$/, '');
  }
  return null;
}

export function extractArxivIdFromText(input: string): string | null {
  const cleaned = input.trim();
  const urlMatch = cleaned.match(/arxiv\.org\/(?:abs|pdf|html)\/([a-z\-]+\/\d{7}|\d{4}\.\d{4,5})(?:v\d+)?(?:\.pdf)?/i);
  if (urlMatch) return urlMatch[1];
  const prefixMatch = cleaned.match(/(?:arxiv:\s*)(\d{4}\.\d{4,5}|[a-z\-]+\/\d{7})(?:v\d+)?/i);
  if (prefixMatch) return prefixMatch[1];
  if (/^\d{4}\.\d{4,5}(?:v\d+)?$/.test(cleaned)) {
    return cleaned.replace(/v\d+$/, '');
  }
  return null;
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

async function fetchJsonWithTimeout(url: string): Promise<unknown> {
  const res = await fetch(url, {
    headers: {
      'User-Agent': USER_AGENT,
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} for ${url}`);
  }
  return res.json();
}

async function fetchTextWithTimeout(url: string): Promise<{ text: string; finalUrl: string }> {
  const res = await fetch(url, {
    headers: {
      'User-Agent': USER_AGENT,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} for ${url}`);
  }
  return { text: await res.text(), finalUrl: res.url };
}

function mapCrossrefType(raw: string): LitItemType {
  switch (raw) {
    case 'journal-article':
      return 'journalArticle';
    case 'proceedings-article':
      return 'conferencePaper';
    case 'book-chapter':
    case 'book-section':
      return 'bookSection';
    case 'book':
    case 'monograph':
      return 'book';
    case 'dissertation':
      return 'thesis';
    case 'posted-content':
      return 'preprint';
    case 'report':
      return 'report';
    default:
      return 'misc';
  }
}

export async function fetchMetadataByDoi(doiRaw: string): Promise<FetchedMetadata> {
  const doi = extractDoiFromText(doiRaw) ?? doiRaw.trim();
  if (!doi) throw new Error('无效的 DOI');

  let crossrefMeta: FetchedMetadata | null = null;
  try {
    const json = (await fetchJsonWithTimeout(`https://api.crossref.org/works/${encodeURIComponent(doi)}`)) as {
      message?: Record<string, unknown>;
    };
    const msg = json.message;
    if (msg) {
      const titles = Array.isArray(msg.title) ? msg.title : [];
      const title = typeof titles[0] === 'string' ? decodeHtmlEntities(titles[0]) : doi;
      const authorsRaw = Array.isArray(msg.author) ? msg.author : [];
      const creators: LitCreator[] = authorsRaw
        .map((a) => {
          const obj = a as Record<string, unknown>;
          return {
            firstName: typeof obj.given === 'string' ? obj.given.trim() : '',
            lastName: typeof obj.family === 'string' ? obj.family.trim() : typeof obj.name === 'string' ? obj.name.trim() : '',
            creatorType: 'author' as const,
          };
        })
        .filter((c) => c.lastName || c.firstName);

      const issued = msg.issued as { 'date-parts'?: number[][] } | undefined;
      const parts = issued?.['date-parts']?.[0] ?? [];
      const year = parts[0] ? String(parts[0]) : '';
      const date = parts.length > 0 ? parts.map((n) => String(n).padStart(2, '0')).join('-').replace(/^(\d{2})/, parts[0] ? String(parts[0]) : '') : '';
      const formattedDate = parts.length === 1
        ? String(parts[0])
        : parts.length === 2
          ? `${parts[0]}-${String(parts[1]).padStart(2, '0')}`
          : parts.length >= 3
            ? `${parts[0]}-${String(parts[1]).padStart(2, '0')}-${String(parts[2]).padStart(2, '0')}`
            : '';

      const containerTitles = Array.isArray(msg['container-title']) ? msg['container-title'] : [];
      const publicationTitle = typeof containerTitles[0] === 'string' ? decodeHtmlEntities(containerTitles[0]) : '';

      const links = Array.isArray(msg.link) ? msg.link : [];
      const pdfLink = links.find((l) => {
        const obj = l as Record<string, unknown>;
        return typeof obj['content-type'] === 'string' && obj['content-type'].includes('pdf') && typeof obj.URL === 'string';
      }) as Record<string, unknown> | undefined;

      crossrefMeta = {
        source: 'crossref',
        itemType: mapCrossrefType(String(msg.type || '')),
        title,
        creators,
        year,
        date: formattedDate || date,
        publicationTitle,
        volume: typeof msg.volume === 'string' ? msg.volume : '',
        issue: typeof msg.issue === 'string' ? msg.issue : '',
        pages: typeof msg.page === 'string' ? msg.page : '',
        publisher: typeof msg.publisher === 'string' ? msg.publisher : '',
        doi,
        arxivId: '',
        url: typeof msg.URL === 'string' ? msg.URL : `https://doi.org/${doi}`,
        abstractNote: typeof msg.abstract === 'string' ? decodeHtmlEntities(msg.abstract) : '',
        pdfDownloadUrl: typeof pdfLink?.URL === 'string' ? pdfLink.URL : undefined,
      };
    }
  } catch {
    // Fallback / enrich with OpenAlex below
  }

  // Enrich with OpenAlex (often provides abstract & open-access PDF URL when Crossref lacks them)
  try {
    const oa = (await fetchJsonWithTimeout(
      `https://api.openalex.org/works/https://doi.org/${encodeURIComponent(doi)}`,
    )) as Record<string, unknown>;
    const oaTitle = typeof oa.title === 'string' ? decodeHtmlEntities(oa.title) : '';
    const oaYear = typeof oa.publication_year === 'number' ? String(oa.publication_year) : '';
    const bestOa = oa.best_oa_location as Record<string, unknown> | undefined;
    const oaPdfUrl = typeof bestOa?.pdf_url === 'string' ? bestOa.pdf_url : undefined;

    let oaAbstract = '';
    if (oa.abstract_inverted_index && typeof oa.abstract_inverted_index === 'object') {
      const inv = oa.abstract_inverted_index as Record<string, number[]>;
      const tokens: string[] = [];
      for (const [word, positions] of Object.entries(inv)) {
        if (Array.isArray(positions)) {
          for (const pos of positions) {
            tokens[pos] = word;
          }
        }
      }
      oaAbstract = tokens.filter(Boolean).join(' ').trim();
    }

    if (crossrefMeta) {
      if (!crossrefMeta.abstractNote && oaAbstract) crossrefMeta.abstractNote = oaAbstract;
      if (!crossrefMeta.pdfDownloadUrl && oaPdfUrl) crossrefMeta.pdfDownloadUrl = oaPdfUrl;
      return crossrefMeta;
    }

    const authorships = Array.isArray(oa.authorships) ? oa.authorships : [];
    const creators: LitCreator[] = authorships
      .map((a): LitCreator | null => {
        const display = ((a as Record<string, unknown>).author as Record<string, unknown> | undefined)?.display_name;
        if (typeof display !== 'string' || !display.trim()) return null;
        const parts = display.trim().split(/\s+/);
        return {
          firstName: parts.slice(0, -1).join(' '),
          lastName: parts[parts.length - 1] || '',
          creatorType: 'author',
        };
      })
      .filter((c): c is LitCreator => Boolean(c));

    const primaryLoc = oa.primary_location as Record<string, unknown> | undefined;
    const src = primaryLoc?.source as Record<string, unknown> | undefined;

    return {
      source: 'openalex',
      itemType: oa.type === 'proceedings-article' ? 'conferencePaper' : 'journalArticle',
      title: oaTitle || doi,
      creators,
      year: oaYear,
      date: typeof oa.publication_date === 'string' ? oa.publication_date : oaYear,
      publicationTitle: typeof src?.display_name === 'string' ? src.display_name : '',
      volume: '',
      issue: '',
      pages: '',
      publisher: '',
      doi,
      arxivId: '',
      url: `https://doi.org/${doi}`,
      abstractNote: oaAbstract,
      pdfDownloadUrl: oaPdfUrl,
    };
  } catch (err) {
    if (crossrefMeta) return crossrefMeta;
    throw new Error(`无法获取 DOI (${doi}) 的元数据: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export async function fetchMetadataByArxiv(arxivRaw: string): Promise<FetchedMetadata> {
  const arxivId = extractArxivIdFromText(arxivRaw) ?? arxivRaw.trim();
  if (!arxivId) throw new Error('无效的 arXiv ID');

  const { text: xml } = await fetchTextWithTimeout(
    `https://export.arxiv.org/api/query?id_list=${encodeURIComponent(arxivId)}`,
  );
  const entryMatch = xml.match(/<entry>([\s\S]*?)<\/entry>/i);
  if (!entryMatch) {
    throw new Error(`arXiv 未找到条目: ${arxivId}`);
  }
  const entry = entryMatch[1];

  const pickTag = (tag: string) => {
    const m = entry.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i'));
    return m ? decodeHtmlEntities(m[1]) : '';
  };

  const title = pickTag('title');
  if (!title) {
    throw new Error(`arXiv 返回内容无效: ${arxivId}`);
  }
  const abstractNote = pickTag('summary');
  const published = pickTag('published');
  const year = published.match(/\d{4}/)?.[0] || '';
  const date = published.slice(0, 10);
  const doi = pickTag('arxiv:doi');
  const journalRef = pickTag('arxiv:journal_ref');

  const creators: LitCreator[] = [];
  const authorMatches = entry.matchAll(/<author>[\s\S]*?<name>([\s\S]*?)<\/name>[\s\S]*?<\/author>/gi);
  for (const m of authorMatches) {
    const full = decodeHtmlEntities(m[1]);
    if (!full) continue;
    const parts = full.split(/\s+/);
    creators.push({
      firstName: parts.slice(0, -1).join(' '),
      lastName: parts[parts.length - 1] || '',
      creatorType: 'author',
    });
  }

  return {
    source: 'arxiv',
    itemType: journalRef ? 'journalArticle' : 'preprint',
    title,
    creators,
    year,
    date,
    publicationTitle: journalRef || 'arXiv preprint',
    volume: '',
    issue: '',
    pages: '',
    publisher: 'arXiv',
    doi,
    arxivId,
    url: `https://arxiv.org/abs/${arxivId}`,
    abstractNote,
    pdfDownloadUrl: `https://arxiv.org/pdf/${arxivId}.pdf`,
  };
}

export async function fetchMetadataByUrl(rawUrl: string): Promise<FetchedMetadata> {
  const url = rawUrl.trim();
  const doi = extractDoiFromText(url);
  if (doi) return fetchMetadataByDoi(doi);

  const arxivId = extractArxivIdFromText(url);
  if (arxivId) return fetchMetadataByArxiv(arxivId);

  const { text: html, finalUrl } = await fetchTextWithTimeout(url);

  // Extract <meta name="citation_*" content="..."> (Highwire Press standard used by IEEE/Springer/Elsevier/ACL)
  const metaMap = new Map<string, string[]>();
  const metaTags = html.matchAll(/<meta\s+([^>]*?)>/gi);
  for (const m of metaTags) {
    const attrs = m[1];
    const nameMatch = attrs.match(/(?:name|property)\s*=\s*["']([^"']+)["']/i);
    const contentMatch = attrs.match(/content\s*=\s*["']([^"']*)["']/i);
    if (nameMatch && contentMatch) {
      const key = nameMatch[1].toLowerCase();
      const arr = metaMap.get(key) ?? [];
      arr.push(decodeHtmlEntities(contentMatch[1]));
      metaMap.set(key, arr);
    }
  }

  const first = (key: string) => metaMap.get(key)?.[0] || '';
  const metaDoi = extractDoiFromText(first('citation_doi') || first('dc.identifier'));
  if (metaDoi) {
    try {
      return await fetchMetadataByDoi(metaDoi);
    } catch {
      // Fall through to HTML meta extraction
    }
  }

  const htmlTitleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title =
    first('citation_title') ||
    first('dc.title') ||
    first('og:title') ||
    (htmlTitleMatch ? decodeHtmlEntities(htmlTitleMatch[1]) : finalUrl);

  const rawAuthors = metaMap.get('citation_author') ?? metaMap.get('dc.creator') ?? [];
  const creators: LitCreator[] = rawAuthors
    .map((name) => {
      if (name.includes(',')) {
        const [last, ...rest] = name.split(',');
        return { lastName: last.trim(), firstName: rest.join(',').trim(), creatorType: 'author' as const };
      }
      const parts = name.split(/\s+/);
      return {
        firstName: parts.slice(0, -1).join(' '),
        lastName: parts[parts.length - 1] || '',
        creatorType: 'author' as const,
      };
    })
    .filter((c) => c.lastName || c.firstName);

  const date = first('citation_publication_date') || first('citation_date') || first('dc.date') || '';
  const year = date.match(/\d{4}/)?.[0] || '';
  const journal = first('citation_journal_title');
  const conf = first('citation_conference_title');

  return {
    source: 'webpage',
    itemType: conf ? 'conferencePaper' : journal ? 'journalArticle' : 'webpage',
    title,
    creators,
    year,
    date,
    publicationTitle: journal || conf || '',
    volume: first('citation_volume'),
    issue: first('citation_issue'),
    pages:
      first('citation_firstpage') && first('citation_lastpage')
        ? `${first('citation_firstpage')}-${first('citation_lastpage')}`
        : first('citation_firstpage'),
    publisher: first('citation_publisher'),
    doi: metaDoi || '',
    arxivId: '',
    url: finalUrl,
    abstractNote: first('description') || first('og:description') || first('dc.description') || '',
    pdfDownloadUrl: first('citation_pdf_url') || undefined,
  };
}

export async function fetchMetadataByIdentifier(identifier: string): Promise<FetchedMetadata> {
  const trimmed = identifier.trim();
  if (!trimmed) throw new Error('请输入 DOI、arXiv ID 或论文网址');

  if (/^https?:\/\//i.test(trimmed)) {
    return fetchMetadataByUrl(trimmed);
  }
  const arxivId = extractArxivIdFromText(trimmed);
  if (arxivId) {
    return fetchMetadataByArxiv(arxivId);
  }
  const doi = extractDoiFromText(trimmed);
  if (doi) {
    return fetchMetadataByDoi(doi);
  }
  throw new Error(`无法识别的文献标识符：「${trimmed}」。请提供 DOI（如 10.xxxx/...）、arXiv ID（如 2401.12345）或论文 URL。`);
}

export async function downloadPdfFile(url: string, destPath: string): Promise<{ size: number }> {
  const res = await fetch(url, {
    headers: {
      'User-Agent': USER_AGENT,
      Accept: 'application/pdf,*/*',
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) {
    throw new Error(`下载 PDF 失败 (HTTP ${res.status}): ${url}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.byteLength < 100 || !buf.subarray(0, 8).toString('latin1').includes('%PDF-')) {
    throw new Error(`目标链接返回的不是有效的 PDF 文件（可能触发了付费墙或人机校验）: ${url}`);
  }
  if (buf.byteLength > 150 * 1024 * 1024) {
    throw new Error('PDF 文件超过 150 MiB 限制');
  }
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  fs.writeFileSync(destPath, buf);
  return { size: buf.byteLength };
}
