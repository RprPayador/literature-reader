import type { AnnotationStyle, NormalizedRect, PdfAnnotation, StagedChatItem } from '../../src/types.js';
import { formatPositionBadge } from './contextAnchor.js';

const STYLE_LABELS: Record<AnnotationStyle, string> = {
  highlight: '高亮批注',
  underline: '下划线批注',
  strike: '删除线批注',
  area: '区域框选',
  note: '页内便签',
};

function truncateLabel(text: string, max = 26): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length <= max ? clean : `${clean.slice(0, max)}…`;
}

function buildLocationSuffix(rects?: NormalizedRect[], section?: string): string {
  const parts: string[] = [];
  const pos = formatPositionBadge(rects);
  if (pos) parts.push(pos);
  if (section?.trim()) parts.push(section.trim());
  return parts.length > 0 ? `（${parts.join(' · ')}）` : '';
}

function formatQuoteLine(quote: string): string {
  const trimmed = quote.trim();
  if (!trimmed.includes('\n') && trimmed.length <= 80) {
    return `选中内容：「${trimmed}」`;
  }
  return `选中内容：\n${trimmed
    .split(/\r?\n/)
    .map((line) => `  ${line}`)
    .join('\n')}`;
}

export function createSelectionChatItem(params: {
  docId: string;
  docName: string;
  docPath?: string;
  page: number;
  rects?: NormalizedRect[];
  quote: string;
  context?: string;
  section?: string;
  comment?: string;
}): StagedChatItem {
  const isMd = params.docId.startsWith('md_') || /\.(?:md|markdown|txt)$/i.test(params.docName);
  const loc = buildLocationSuffix(isMd ? undefined : params.rects, params.section);
  const unit = isMd ? `第 ${params.page} 段` : `第 ${params.page} 页`;
  const lines = [
    `${isMd ? '📝 [Markdown 引用]' : '📄 [PDF 引用]'} ${params.docName} · ${unit}${loc}`,
    params.docPath ? `路径：${params.docPath}` : `文档ID：${params.docId}`,
    formatQuoteLine(params.quote),
  ];
  if (params.context?.trim()) {
    lines.push(`所在上下文：${params.context.trim()}`);
  }
  if (params.comment?.trim()) {
    lines.push(`我的批注：${params.comment.trim()}`);
  }
  return {
    id: `sel_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    kind: 'selection',
    docId: params.docId,
    docName: params.docName,
    docPath: params.docPath,
    page: params.page,
    quote: params.quote,
    comment: params.comment,
    label: `${isMd ? '§' : 'P.'}${params.page} ${truncateLabel(params.comment || params.quote, 20)}`,
    markdown: lines.join('\n'),
  };
}

export function createAnnotationChatItem(params: {
  docName: string;
  docPath?: string;
  annotation: PdfAnnotation;
}): StagedChatItem {
  const { annotation } = params;
  const isMd = annotation.docId.startsWith('md_') || /\.(?:md|markdown|txt)$/i.test(params.docName);
  const styleLabel = STYLE_LABELS[annotation.style] || annotation.style;
  const loc = buildLocationSuffix(isMd ? undefined : annotation.rects, annotation.section);
  const unit = isMd ? `第 ${annotation.page} 段` : `第 ${annotation.page} 页`;
  const lines = [
    `📌 [${isMd ? 'Markdown' : 'PDF'} ${styleLabel}] ${params.docName} · ${unit}${loc}`,
    params.docPath
      ? `路径：${params.docPath}（批注ID：${annotation.id}）`
      : `文档ID：${annotation.docId}（批注ID：${annotation.id}）`,
  ];
  if (annotation.quote?.trim()) {
    lines.push(formatQuoteLine(annotation.quote));
  }
  if (annotation.context?.trim()) {
    lines.push(`所在上下文：${annotation.context.trim()}`);
  }
  if (annotation.comment?.trim()) {
    lines.push(`我的批注：${annotation.comment.trim()}`);
  }
  if (annotation.replies && annotation.replies.length > 0) {
    lines.push('讨论回复：');
    for (const r of annotation.replies) {
      lines.push(`  - ${r.author === 'agent' ? 'AI' : '用户'}：${r.text}`);
    }
  }
  if (annotation.hasSnapshot) {
    lines.push('（已附带该框选区域的页面截图资源）');
  }

  return {
    id: `ann_item_${annotation.id}`,
    kind: 'annotation',
    docId: annotation.docId,
    docName: params.docName,
    docPath: params.docPath,
    page: annotation.page,
    quote: annotation.quote,
    comment: annotation.comment,
    annotationId: annotation.id,
    hasSnapshot: annotation.hasSnapshot,
    label: `${isMd ? '§' : 'P.'}${annotation.page} ${truncateLabel(annotation.comment || annotation.quote || styleLabel, 20)}`,
    markdown: lines.join('\n'),
  };
}

export function createPageExcerptChatItem(params: {
  docId: string;
  docName: string;
  docPath?: string;
  page: number;
  pageText: string;
}): StagedChatItem {
  const trimmed = params.pageText.trim();
  const capped = trimmed.length > 4000 ? `${trimmed.slice(0, 4000)}\n...(已截断)` : trimmed;
  const lines = [
    `📖 [PDF 页面内容] ${params.docName} · 第 ${params.page} 页`,
    params.docPath ? `路径：${params.docPath}` : `文档ID：${params.docId}`,
    '',
    capped || '（本页无可选中文本，可能为扫描页，建议使用「框选区域」进行批注）',
  ];
  return {
    id: `page_${params.docId}_${params.page}`,
    kind: 'page',
    docId: params.docId,
    docName: params.docName,
    docPath: params.docPath,
    page: params.page,
    label: `第 ${params.page} 页全文`,
    markdown: lines.join('\n'),
  };
}

export function createAllAnnotationsChatItem(params: {
  docId: string;
  docName: string;
  docPath?: string;
  annotations: PdfAnnotation[];
}): StagedChatItem {
  const sections = params.annotations.map((ann, idx) => {
    const styleLabel = STYLE_LABELS[ann.style] || ann.style;
    const loc = buildLocationSuffix(ann.rects, ann.section);
    const parts = [`${idx + 1}. [第 ${ann.page} 页 · ${styleLabel}]${loc} (${ann.id})`];
    if (ann.quote) parts.push(`   ${formatQuoteLine(ann.quote)}`);
    if (ann.context) parts.push(`   所在上下文：${ann.context}`);
    if (ann.comment) parts.push(`   批注：${ann.comment}`);
    if (ann.replies?.length) {
      for (const r of ann.replies) {
        parts.push(`   - ${r.author === 'agent' ? 'AI' : '用户'}：${r.text}`);
      }
    }
    return parts.join('\n');
  });

  const markdown = [
    `📚 [PDF 全部批注汇总] ${params.docName}（共 ${params.annotations.length} 条）`,
    params.docPath ? `路径：${params.docPath}` : `文档ID：${params.docId}`,
    '',
    ...sections,
  ].join('\n');

  return {
    id: `all_${params.docId}`,
    kind: 'all_annotations',
    docId: params.docId,
    docName: params.docName,
    docPath: params.docPath,
    label: `全部批注 (${params.annotations.length}条)`,
    markdown,
  };
}

export function createPdfDocumentChatItem(params: {
  docId: string;
  docName: string;
  docPath?: string;
  numPages?: number;
  currentPage?: number;
}): StagedChatItem {
  const isMd = params.docId.startsWith('md_') || /\.(?:md|markdown|txt)$/i.test(params.docName);
  const metaParts: string[] = [];
  if (!isMd && params.numPages) metaParts.push(`共 ${params.numPages} 页`);
  if (!isMd && params.currentPage) metaParts.push(`当前第 ${params.currentPage} 页`);
  const metaStr = metaParts.length > 0 ? ` (${metaParts.join(' · ')})` : '';
  const lines = [
    `${isMd ? '📝 [Markdown 文档]' : '📄 [PDF 文档]'} ${params.docName}${metaStr}`,
    params.docPath ? `路径：${params.docPath}` : `文档ID：${params.docId}`,
  ];
  return {
    id: `doc_${params.docId}`,
    kind: 'document',
    docId: params.docId,
    docName: params.docName,
    docPath: params.docPath,
    page: params.currentPage,
    ...(isMd ? {} : { resourceUri: `pdf-reader://file/${params.docId}` }),
    label: `${isMd ? 'MD' : 'PDF'}: ${params.docName}`,
    markdown: lines.join('\n'),
  };
}

export function buildModelContextBlocks(
  items: StagedChatItem[],
  includeResourceLinks: boolean,
): Array<
  | { type: 'text'; text: string }
  | { type: 'resource_link'; uri: string; name: string; mimeType?: string; description?: string }
> {
  if (items.length === 0) return [];
  const header = `以下是用户从侧边栏 PDF Reader 插入的 ${items.length} 项参考上下文：\n\n`;
  const body = items.map((item) => item.markdown).join('\n\n---\n\n');
  const blocks: Array<
    | { type: 'text'; text: string }
    | { type: 'resource_link'; uri: string; name: string; mimeType?: string; description?: string }
  > = [{ type: 'text', text: header + body }];

  if (includeResourceLinks) {
    const seenUris = new Set<string>();
    for (const item of items) {
      if (item.resourceUri && !seenUris.has(item.resourceUri)) {
        seenUris.add(item.resourceUri);
        blocks.push({
          type: 'resource_link',
          uri: item.resourceUri,
          name: item.docName,
          mimeType: item.kind === 'document' || item.resourceUri.startsWith('pdf-reader://file/')
            ? 'application/pdf'
            : 'text/markdown',
          description: item.docPath ? `PDF 文档参考 (${item.docPath})` : 'PDF 文档参考信息',
        });
      }
      if (item.hasSnapshot && item.annotationId) {
        const uri = `pdf-reader://snip/${item.docId}/${item.annotationId}.png`;
        if (!seenUris.has(uri)) {
          seenUris.add(uri);
          blocks.push({
            type: 'resource_link',
            uri,
            name: `${item.docName} 第${item.page ?? ''}页区域截图.png`,
            mimeType: 'image/png',
            description: item.comment || 'PDF 框选区域高清截图',
          });
        }
      }
    }
  }

  return blocks;
}
