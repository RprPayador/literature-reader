import fs from 'node:fs';
import path from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { PdfStore } from '../src/store.js';
import { AnnotationColorEnum, AnnotationStyleEnum, NormalizedRectSchema } from './schemas.js';

export interface AnnotationToolDeps {
  server: McpServer;
  store: PdfStore;
}

/**
 * Model-facing PDF annotation tools. These are the SAME primitives the AGY plugin's
 * model-facing tools wrap; the Claude side reuses them verbatim so annotations
 * written from either host land in the same annotations/<docId>.json files.
 *
 * Deliberately NOT ported: `open_pdf` / `view_pdf_file` (they only make sense as
 * Antigravity MCP App entrypoints that open the side panel). Claude Code can't
 * host an MCP App UI, so the reader itself stays in Antigravity.
 */
export function registerAnnotationTools(deps: AnnotationToolDeps): void {
  const { server, store } = deps;

  // --------------------------------------------------------------------------
  // Read annotations
  // --------------------------------------------------------------------------

  server.registerTool(
    'list_pdf_annotations',
    {
      title: 'List PDF Annotations',
      description:
        "Retrieve saved highlights, underlines, area boxes, sticky notes, and comment threads " +
        "for a PDF document in the shared store (specify path or docId, or omit both to inspect " +
        "the most recently opened PDF). Defaults to status='open'; pass status='all' to also see " +
        "resolved/outdated history. Annotations made in the Antigravity PDF Reader are visible here " +
        "immediately because both hosts share one annotations directory.",
      inputSchema: {
        path: z.string().optional().describe('Local PDF file path.'),
        docId: z.string().optional().describe('PDF document ID (24-char SHA-256 prefix).'),
        page: z.number().int().min(1).optional(),
        status: z.enum(['open', 'resolved', 'outdated', 'all']).optional().default('open'),
      },
    },
    async (args) => {
      const { docId, record } = await store.resolveDocId({ path: args.path, docId: args.docId });
      const allAnnotations = store.getAnnotations(docId);
      let annotations = allAnnotations;
      if (args.status !== 'all') {
        annotations = annotations.filter((a) => (a.status ?? 'open') === args.status);
      }
      if (args.page !== undefined) {
        annotations = annotations.filter((a) => a.page === args.page);
      }
      let markdown = store.formatAnnotationsMarkdown(docId, annotations);
      const archivedCount = allAnnotations.filter((a) => (a.status ?? 'open') !== 'open').length;
      if (args.status === 'open' && archivedCount > 0) {
        markdown += `\n\n_（另有 ${archivedCount} 条已解决/原文已变动的历史批注已自动折叠，传 \`status: "all"\` 可查看。）_`;
      }
      return {
        content: [{ type: 'text', text: markdown }],
        structuredContent: {
          docId,
          name: record?.name ?? docId,
          path: record?.path,
          annotations,
          totalCount: allAnnotations.length,
          archivedCount,
        },
      };
    },
  );

  // --------------------------------------------------------------------------
  // Write annotations
  // --------------------------------------------------------------------------

  server.registerTool(
    'add_pdf_annotation',
    {
      title: 'Add PDF Annotation',
      description:
        'Add a persistent highlight/underline/strike/area/note annotation to a PDF page. ' +
        'Visible immediately in the Antigravity PDF Reader side panel (shared store).',
      inputSchema: {
        path: z.string().optional().describe('Local PDF file path.'),
        docId: z.string().optional().describe('PDF document ID.'),
        page: z.number().int().min(1).describe('1-based page number.'),
        comment: z.string().describe('Comment text for this annotation.'),
        quote: z.string().optional().describe('Quoted text the annotation refers to.'),
        context: z.string().optional().describe('Surrounding context for re-anchoring.'),
        section: z.string().optional().describe('Section heading the annotation is under.'),
        style: AnnotationStyleEnum.optional().default('highlight'),
        color: AnnotationColorEnum.optional().default('yellow'),
        rects: z.array(NormalizedRectSchema).optional().describe('Normalized (0-1) page rectangles.'),
      },
    },
    async (args) => {
      const { docId } = await store.resolveDocId({ path: args.path, docId: args.docId });
      const annotation = store.addAnnotation({
        docId,
        page: args.page,
        style: args.style,
        color: args.color,
        rects: args.rects ?? [],
        quote: args.quote,
        context: args.context,
        section: args.section,
        comment: args.comment,
        author: 'agent',
      });
      return {
        content: [{ type: 'text', text: `已在第 ${annotation.page} 页添加批注 (${annotation.id})。` }],
        structuredContent: { annotation },
      };
    },
  );

  server.registerTool(
    'reply_pdf_annotation',
    {
      title: 'Reply to PDF Annotation',
      description: 'Reply to an annotation thread; set resolve=true to mark it resolved.',
      inputSchema: {
        path: z.string().optional(),
        docId: z.string().optional(),
        annotationId: z.string(),
        text: z.string(),
        resolve: z.boolean().optional().default(false),
      },
    },
    async (args) => {
      const { docId } = await store.resolveDocId({ path: args.path, docId: args.docId });
      const updated = store.addReply({
        docId,
        annotationId: args.annotationId,
        text: args.text,
        author: 'agent',
        resolve: args.resolve,
      });
      return {
        content: [{ type: 'text', text: `已回复批注 ${updated.id}。` }],
        structuredContent: { annotation: updated },
      };
    },
  );

  server.registerTool(
    'resolve_pdf_annotation',
    {
      title: 'Resolve or Reopen PDF Annotation',
      description:
        'Mark a saved PDF annotation as resolved (or reopen it) after revising the source document and recompiling the PDF. ' +
        'Optionally attaches a brief AI reply explaining what was changed.',
      inputSchema: {
        path: z.string().optional(),
        docId: z.string().optional(),
        annotationId: z.string(),
        status: z.enum(['resolved', 'open', 'outdated']).optional().default('resolved'),
        reply: z.string().optional(),
      },
    },
    async (args) => {
      const { docId } = await store.resolveDocId({ path: args.path, docId: args.docId });
      let updated = store.updateAnnotation({
        docId,
        annotationId: args.annotationId,
        status: args.status,
      });
      if (args.reply?.trim()) {
        updated = store.addReply({
          docId,
          annotationId: args.annotationId,
          text: args.reply.trim(),
          author: 'agent',
          resolve: args.status === 'resolved',
        });
      }
      return {
        content: [{ type: 'text', text: `已将批注 ${updated.id} 状态更新为 ${updated.status}。` }],
        structuredContent: { annotation: updated },
      };
    },
  );

  server.registerTool(
    'delete_pdf_annotation',
    {
      title: 'Delete PDF Annotation',
      description: 'Remove a saved annotation by ID.',
      inputSchema: {
        docId: z.string(),
        annotationId: z.string(),
      },
    },
    async (args) => {
      const ok = store.deleteAnnotation(args.docId, args.annotationId);
      return {
        content: [{ type: 'text', text: ok ? '已删除批注。' : '未找到该批注。' }],
        structuredContent: { deleted: ok },
      };
    },
  );

  // --------------------------------------------------------------------------
  // Export & recent docs
  // --------------------------------------------------------------------------

  server.registerTool(
    'export_annotations_markdown',
    {
      title: 'Export Annotations as Markdown',
      description:
        'Export all annotations of a PDF as Markdown; optionally save the .md beside the PDF or to a given path.',
      inputSchema: {
        path: z.string().optional(),
        docId: z.string().optional(),
        saveBesidePdf: z.boolean().optional().default(false),
        saveToPath: z.string().optional(),
      },
    },
    async (args) => {
      const { docId, record } = await store.resolveDocId({ path: args.path, docId: args.docId });
      const markdown = store.formatAnnotationsMarkdown(docId);
      let savedPath: string | undefined;
      const target = args.saveToPath?.trim()
        ? args.saveToPath.trim()
        : args.saveBesidePdf && record?.path
          ? record.path.replace(/\.pdf$/i, '') + '.annotations.md'
          : undefined;
      if (target) {
        const resolved = path.resolve(target);
        fs.mkdirSync(path.dirname(resolved), { recursive: true });
        fs.writeFileSync(resolved, markdown, 'utf-8');
        savedPath = resolved;
      }
      return {
        content: [{ type: 'text', text: savedPath ? `已保存到 ${savedPath}` : markdown }],
        structuredContent: { docId, markdown, savedPath },
      };
    },
  );

  server.registerTool(
    'list_recent_pdfs',
    {
      title: 'List Recently Opened PDFs',
      description: 'List PDFs recently opened in the Antigravity PDF Reader (from the shared index.json).',
      inputSchema: {
        limit: z.number().int().min(1).max(100).optional().default(20),
      },
    },
    async (args) => {
      const docs = store.getRecentDocs(args.limit);
      const lines = docs.map((d, idx) => `${idx + 1}. ${d.name} — \`${d.path ?? ''}\` (docId \`${d.docId}\`, 第 ${d.lastPage} 页, 批注 ${d.annotationCount})`);
      return {
        content: [{ type: 'text', text: lines.length ? lines.join('\n') : '暂无最近打开记录。' }],
        structuredContent: { docs },
      };
    },
  );
}
