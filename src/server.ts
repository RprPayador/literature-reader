import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  formatCitation,
  formatCreatorShort,
  parseBibtexEntries,
  parseRisEntries,
} from './citationFormatter.js';
import {
  downloadPdfFile,
  extractArxivIdFromText,
  extractDoiFromText,
  fetchMetadataByIdentifier,
} from './metadataFetcher.js';
import { normalizeInputPath } from './store.js';
import type {
  CitationFormat,
  LitCreator,
  LitItem,
  LitItemType,
  LitReadStatus,
  OpenPdfToolResult,
} from './types.js';
import { importFromZoteroSqlite } from './zoteroImporter.js';
import { createCore, resolveCoreOptions, type Core } from './coreRuntime.js';
import { proxyStdio, serveCorePipe } from './corePipe.js';
import { registerAnnotationTools } from '../claude-mcp/annotationTools.js';
import { registerLiteratureTools } from '../claude-mcp/litTools.js';

const APP_RESOURCE_URI = 'ui://pdf-reader/viewer.html';
const RESOURCE_MIME_TYPE = 'text/html;profile=mcp-app';

function createMcpServer(core: Core, pluginRoot: string) {
  const { store, libraryStore, qaStore, translationStore, texTranslationStore } = core;

  let cachedViewerHtml: { path: string; mtimeMs: number; html: string } | null = null;

  function loadViewerHtml(): string {
    const candidates = [
      process.env.PDF_READER_HTML,
      path.join(pluginRoot, 'dist', 'viewer.html'),
      path.join(__dirname, 'viewer.html'),
      path.join(pluginRoot, 'dist-ui', 'viewer.html'),
    ].filter((p): p is string => Boolean(p));

    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        const stat = fs.statSync(candidate);
        if (
          cachedViewerHtml &&
          cachedViewerHtml.path === candidate &&
          Math.abs(cachedViewerHtml.mtimeMs - stat.mtimeMs) < 0.5
        ) {
          return cachedViewerHtml.html;
        }
        const html = fs.readFileSync(candidate, 'utf-8');
        cachedViewerHtml = { path: candidate, mtimeMs: stat.mtimeMs, html };
        return html;
      }
    }
    throw new Error(`viewer.html not found. Checked: ${candidates.join(', ')}`);
  }

  const pdfjsAssetCache = new Map<string, string>();
  const MAX_SERVER_ASSET_CACHE = 64;

  function loadPdfjsAsset(kind: 'cMapUrl' | 'standardFontDataUrl', filename: string): string {
    // Strictly validate filename to prevent directory traversal
    if (!filename || filename.includes('..') || filename.includes('/') || filename.includes('\\')) {
      throw new Error(`Invalid asset filename: ${filename}`);
    }
    const subDir = kind === 'cMapUrl' ? 'cmaps' : 'standard_fonts';
    const cacheKey = `${subDir}/${filename}`;
    const cached = pdfjsAssetCache.get(cacheKey);
    if (cached !== undefined) {
      return cached;
    }
    const candidates = [
      path.join(pluginRoot, 'assets', subDir, filename),
      path.join(pluginRoot, 'node_modules', 'pdfjs-dist', subDir, filename),
    ];
    for (const filePath of candidates) {
      if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
        const base64 = fs.readFileSync(filePath).toString('base64');
        if (pdfjsAssetCache.size >= MAX_SERVER_ASSET_CACHE) {
          const oldest = pdfjsAssetCache.keys().next().value;
          if (oldest) pdfjsAssetCache.delete(oldest);
        }
        pdfjsAssetCache.set(cacheKey, base64);
        return base64;
      }
    }
    throw new Error(`PDF.js asset not found: ${subDir}/${filename}`);
  }

  const AnnotationStyleEnum = z.enum(['highlight', 'underline', 'strike', 'area', 'note']);
  const AnnotationColorEnum = z.enum(['yellow', 'green', 'blue', 'pink', 'purple']);
  const NormalizedRectSchema = z.object({
    x: z.number().min(0).max(1),
    y: z.number().min(0).max(1),
    w: z.number().min(0).max(1),
    h: z.number().min(0).max(1),
  });

  const server = new McpServer({
    name: 'pdf-reader',
    version: '1.0.0',
  });

  function extractConversationId(
    extra?: { _meta?: Record<string, unknown> },
    explicitConvId?: string,
  ): string | undefined {
    if (explicitConvId && explicitConvId.trim()) return explicitConvId.trim();
    const meta = extra?._meta;
    const raw =
      meta?.['antigravity.google/root_conversation_id'] ??
      meta?.['antigravity.google/conversation_id'];
    return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
  }

  async function getHostWorkspaceRoots(): Promise<string[]> {
    try {
      const caps = server.server.getClientCapabilities();
      if (!caps?.roots) return [];
      const res = await Promise.race([
        server.server.listRoots(),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 350)),
      ]);
      if (!res || !Array.isArray(res.roots)) return [];
      return res.roots
        .map((r) => {
          try {
            return normalizeInputPath(r.uri);
          } catch {
            return '';
          }
        })
        .filter(Boolean);
    } catch {
      return [];
    }
  }

  // ============================================================================
  // Resources: UI HTML + Area Snapshots + Markdown Annotation Exports
  // ============================================================================

  server.registerResource(
    'pdf-reader-viewer',
    APP_RESOURCE_URI,
    {
      title: 'PDF Reader',
      description: 'Interactive PDF viewer with hyperlinks, highlights, comments, and one-click chat insertion.',
      mimeType: RESOURCE_MIME_TYPE,
      _meta: {
        ui: {
          prefersBorder: false,
          permissions: {
            clipboardWrite: {},
          },
        },
      },
    },
    async () => ({
      contents: [
        {
          uri: APP_RESOURCE_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: loadViewerHtml(),
          _meta: {
            ui: {
              prefersBorder: false,
              permissions: {
                clipboardWrite: {},
              },
            },
          },
        },
      ],
    }),
  );

  server.registerResource(
    'pdf-annotation-snapshot',
    new ResourceTemplate('pdf-reader://snip/{docId}/{annotationId}.png', { list: undefined }),
    {
      title: 'PDF Area Annotation Snapshot',
      description: 'Cropped PNG image of an area annotation (equation, chart, or figure) from a PDF page.',
      mimeType: 'image/png',
    },
    async (uri, variables) => {
      const docId = String(variables.docId ?? '');
      const annotationId = String(variables.annotationId ?? '');
      const base64 = store.readSnapshotBase64(docId, annotationId);
      if (!base64) {
        throw new Error(`Snapshot not found for ${docId}/${annotationId}`);
      }
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'image/png',
            blob: base64,
          },
        ],
      };
    },
  );

  server.registerResource(
    'pdf-annotations-markdown',
    new ResourceTemplate('pdf-reader://annotations/{docId}.md', { list: undefined }),
    {
      title: 'PDF Annotations Markdown',
      description: 'Markdown export of all saved highlights, quotes, and comment threads for a PDF document.',
      mimeType: 'text/markdown',
    },
    async (uri, variables) => {
      const docId = String(variables.docId ?? '');
      const markdown = store.formatAnnotationsMarkdown(docId);
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'text/markdown',
            text: markdown,
          },
        ],
      };
    },
  );

  server.registerResource(
    'pdf-document-info',
    new ResourceTemplate('pdf-reader://file/{docId}', { list: undefined }),
    {
      title: 'PDF Document Reference',
      description: 'Metadata, local path, file URI, and linked bibliographic details for a PDF in PDF Reader.',
      mimeType: 'text/markdown',
    },
    async (uri, variables) => {
      const rawId = String(variables.docId ?? '');
      const resolvedId = store.resolveLatestDocId(rawId);
      const rec = store.getDocById(resolvedId);
      const links = texTranslationStore.getTexLinksForDoc(resolvedId);
      const lit =
        libraryStore.getItemByDocId(resolvedId) ??
        (links.originalDocId ? libraryStore.getItemByDocId(links.originalDocId) : null) ??
        (links.originalPdfPath ? libraryStore.findItemByPdfPath(links.originalPdfPath) : null);

      const fileName = rec?.name || lit?.title || `PDF (${resolvedId})`;
      const absPath = rec?.path || lit?.pdfPath;
      const fileUri = absPath ? pathToFileURL(absPath).href : undefined;
      const annCount = rec ? store.getAnnotations(rec.docId).length : 0;

      const lines: string[] = [
        `# ${fileName}`,
        `- **Doc ID**: \`${resolvedId}\``,
      ];
      if (absPath) lines.push(`- **本地路径**: \`${absPath}\``);
      if (fileUri) lines.push(`- **文件链接**: [${fileName}](${fileUri})`);
      if (rec?.size) lines.push(`- **大小**: ${(rec.size / (1024 * 1024)).toFixed(2)} MB`);
      if (annCount > 0) lines.push(`- **批注数量**: ${annCount}`);
      if (links.isTranslatedDoc && links.originalPdfPath) {
        lines.push(`- **原版 PDF**: \`${links.originalPdfPath}\``);
      }
      if (lit) {
        lines.push(`- **文献标题**: ${lit.title}`);
        if (lit.creators?.length) {
          lines.push(`- **作者**: ${lit.creators.map((c) => `${c.firstName} ${c.lastName}`.trim()).join(', ')}`);
        }
        if (lit.year || lit.publicationTitle) {
          lines.push(`- **发表信息**: ${[lit.publicationTitle, lit.year].filter(Boolean).join(', ')}`);
        }
        if (lit.doi) lines.push(`- **DOI**: ${lit.doi}`);
        if (lit.arxivId) lines.push(`- **arXiv**: ${lit.arxivId}`);
        if (lit.abstractNote) {
          lines.push('', '## 摘要', lit.abstractNote.slice(0, 2000));
        }
      }

      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'text/markdown',
            text: lines.join('\n').slice(0, 65_536),
          },
        ],
      };
    },
  );

  // ============================================================================
  // UI Entrypoint Tool 1: Side Panel (aux_pane) + Full Page (global)
  // ============================================================================

  server.registerTool(
    'open_pdf',
    {
      title: 'PDF Reader',
      description:
        'Open the interactive PDF Reader & Literature Manager in the Antigravity side panel (or full page). ' +
        'Provide path OR itemId/citationKey from the literature library to open a PDF directly (with optional page or search term), ' +
        'or pass directory (the active workspace root) / omit arguments to show the Literature Library & Workspace Documents browser.',
      inputSchema: {
        path: z.string().optional().describe('Absolute or workspace-relative path to a local PDF file.'),
        itemId: z.string().optional().describe('Optional literature library item ID or BibTeX citationKey to open its attached PDF.'),
        page: z.number().int().min(1).optional().describe('1-based page number to jump to upon opening.'),
        search: z.string().optional().describe('Optional keyword to search and highlight upon opening.'),
        directory: z.string().optional().describe('Active workspace root directory to scan for .pdf and .md files when opening browser mode.'),
      },
      _meta: {
        ui: {
          resourceUri: APP_RESOURCE_URI,
        },
        'ui/resourceUri': APP_RESOURCE_URI,
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: 'PDF Reader' },
            { type: 'global', title: 'PDF Reader' },
          ],
        },
      },
    },
    async (args, extra) => {
      const conversationId = extractConversationId(extra);
      const recentDocs = store.getRecentDocs(30);
      let targetPath = args.path?.trim();
      let linkedLitItem: LitItem | null = null;

      if (!targetPath && args.itemId?.trim()) {
        linkedLitItem = libraryStore.getItem(args.itemId.trim());
        if (!linkedLitItem) {
          return {
            isError: true,
            content: [{ type: 'text', text: `文献库中未找到条目: ${args.itemId}` }],
          };
        }
        if (!linkedLitItem.pdfPath) {
          return {
            isError: true,
            content: [{ type: 'text', text: `文献「${linkedLitItem.title}」(${linkedLitItem.citationKey}) 尚未关联 PDF 附件。` }],
          };
        }
        targetPath = linkedLitItem.pdfPath;
      }

      if (targetPath) {
        const absPath = normalizeInputPath(targetPath);
        if (!fs.existsSync(absPath)) {
          const mcpRoots = await getHostWorkspaceRoots();
          const { rootDir, availableRoots, source } = store.resolveWorkspaceRootCandidates({
            targetDir: args.directory,
            mcpRoots,
            conversationId,
          });
          const result: OpenPdfToolResult = {
            mode: 'browser',
            recentDocs,
            workspacePdfs: rootDir ? store.scanDirectoryForDocs(rootDir, { extensions: ['pdf', 'md'] }) : [],
            workspaceRoot: rootDir,
            availableWorkspaceRoots: availableRoots,
            workspaceRootSource: source,
            conversationId,
            defaultDir: rootDir || store.getSafeDefaultBrowseDir(args.directory),
          };
          return {
            isError: true,
            content: [{ type: 'text', text: `找不到 PDF 文件: ${absPath}` }],
            structuredContent: result as unknown as Record<string, unknown>,
          };
        }

        const record = await store.registerLocalFile(absPath);
        const annotations = store.getAnnotations(record.docId);
        const initialPage = args.page ?? record.lastPage ?? 1;
        if (!linkedLitItem) {
          linkedLitItem = libraryStore.findItemByIdentifier(undefined, undefined, record.docId);
        }

        // Keep CallToolResult comfortably under Antigravity's 1 MiB trajectory cap:
        // omit full annotations array here (the app fetches them via app_open_local_path / app_get_annotations).
        const updatedRecentDocs = store.getRecentDocs(30);
        const persistedTabs = store.getOpenTabs();
        const result: OpenPdfToolResult = {
          mode: 'document',
          docId: record.docId,
          name: record.name,
          path: record.path,
          size: record.size,
          mtimeMs: record.mtimeMs,
          initialPage,
          lastScrollRatio: record.lastScrollRatio,
          lastScale: record.lastScale,
          fitWidth: record.fitWidth,
          darkPaper: record.darkPaper,
          initialQuery: args.search,
          annotationCount: annotations.length,
          recentDocs: updatedRecentDocs,
          openTabs: persistedTabs.tabs,
          activeTabId: persistedTabs.activeTabId,
          litItemId: linkedLitItem?.id,
          readerSettings: store.getReaderSettings(),
          conversationId,
        };

        return {
          content: [
            {
              type: 'text',
              text:
                `已在侧边栏 PDF Reader 打开「${record.name}」` +
                `（路径: ${record.path}，大小: ${(record.size / 1024).toFixed(1)} KB，` +
                `定位第 ${initialPage} 页，已有 ${annotations.length} 条批注，docId: ${record.docId}` +
                `${linkedLitItem ? `，文献 Key: ${linkedLitItem.citationKey}` : ''}）。`,
            },
          ],
          structuredContent: result as unknown as Record<string, unknown>,
        };
      }

      const mcpRoots = await getHostWorkspaceRoots();
      const { rootDir, availableRoots, source } = store.resolveWorkspaceRootCandidates({
        targetDir: args.directory,
        mcpRoots,
        conversationId,
      });
      if (args.directory && source === 'explicit' && rootDir) {
        store.setActiveWorkspaceRoot(rootDir, availableRoots, 'explicit', conversationId);
      }
      const workspacePdfs = rootDir
        ? store.scanDirectoryForDocs(rootDir, { extensions: ['pdf', 'md'] })
        : [];
      const persistedTabs = store.getOpenTabs();
      const result: OpenPdfToolResult = {
        mode: 'browser',
        recentDocs,
        openTabs: persistedTabs.tabs,
        activeTabId: persistedTabs.activeTabId,
        workspacePdfs,
        workspaceRoot: rootDir,
        availableWorkspaceRoots: availableRoots,
        workspaceRootSource: source,
        conversationId,
        defaultDir: rootDir || store.getSafeDefaultBrowseDir(),
        readerSettings: store.getReaderSettings(),
      };

      return {
        content: [
          {
            type: 'text',
            text:
              `已打开 PDF Reader & 文献库面板。工作区文档 ${workspacePdfs.length} 个（PDF / Markdown` +
              `${rootDir ? `，根目录: ${rootDir}` : '，未检测到宿主工作区根目录'}），最近阅读记录 ${recentDocs.length} 条。`,
          },
        ],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );

  // ============================================================================
  // UI Entrypoint Tool 2: Native `.pdf` Custom File Viewer (host-invoked)
  // ============================================================================

  server.registerTool(
    'view_pdf_file',
    {
      title: 'PDF Reader',
      description: 'Custom Antigravity file viewer for .pdf files.',
      inputSchema: {
        file: z
          .object({
            name: z.string(),
            resourceUri: z.string(),
          })
          .optional(),
      },
      _meta: {
        ui: {
          resourceUri: APP_RESOURCE_URI,
        },
        'ui/resourceUri': APP_RESOURCE_URI,
        'com.google.antigravity/ui': {
          entrypoints: [
            {
              type: 'file',
              title: 'PDF Reader',
              extensions: ['.pdf'],
            },
          ],
        },
      },
    },
    async (args, extra) => {
      const conversationId = extractConversationId(extra);
      const result: OpenPdfToolResult = {
        mode: args.file ? 'file' : 'browser',
        file: args.file,
        recentDocs: store.getRecentDocs(30),
        readerSettings: store.getReaderSettings(),
        conversationId,
      };
      return {
        content: [
          {
            type: 'text',
            text: args.file
              ? `已用 PDF Reader 打开文件「${args.file.name}」。`
              : '已打开 PDF Reader 文件视图。',
          },
        ],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );

  // ============================================================================
  // Model-Callable Collaboration Tools (Read/Write Annotations & Workspace Bind)
  // ============================================================================

  server.registerTool(
    'set_workspace_root',
    {
      title: 'Bind Active Workspace Root',
      description:
        'Bind the current conversation workspace root directory so the PDF Reader side-panel "Workspace Documents" tree can scan .pdf and .md files without interrupting the currently open document.',
      inputSchema: {
        directory: z.string().describe('Absolute path to the current conversation workspace root directory.'),
      },
    },
    async (args, extra) => {
      const conversationId = extractConversationId(extra);
      const { rootDir, availableRoots, source } = store.resolveWorkspaceRootCandidates({
        targetDir: args.directory,
        mcpRoots: [],
        conversationId,
      });
      if (!rootDir || source !== 'explicit') {
        return {
          isError: true,
          content: [{ type: 'text', text: `工作区路径无效或不存在：${args.directory}` }],
        };
      }
      store.setActiveWorkspaceRoot(rootDir, availableRoots, 'explicit', conversationId);
      const entries = store.scanDirectoryForDocs(rootDir, { extensions: ['pdf', 'md'] });
      const pdfCount = entries.filter((e) => e.fileType !== 'md').length;
      const mdCount = entries.filter((e) => e.fileType === 'md').length;
      return {
        content: [
          {
            type: 'text',
            text: `已将 PDF Reader 工作区根目录绑定到「${rootDir}」，共扫描到 ${entries.length} 个文档（PDF ${pdfCount} 个，Markdown ${mdCount} 个）。`,
          },
        ],
        structuredContent: {
          rootDir,
          availableRoots,
          count: entries.length,
          pdfCount,
          mdCount,
        },
      };
    },
  );

  server.registerTool(
    'list_pdf_annotations',
    {
      title: 'List PDF Annotations',
      description:
        'Retrieve saved highlights, underlines, area boxes, sticky notes, and comment threads ' +
        'for a PDF document (specify path or docId, or omit both to inspect the most recently opened PDF). ' +
        'Defaults to status="open" (unresolved active comments); pass status="all" to also see resolved/outdated history.',
      inputSchema: {
        path: z.string().optional().describe('Local PDF file path.'),
        docId: z.string().optional().describe('PDF document ID (24-char SHA-256 prefix).'),
        page: z.number().int().min(1).optional().describe('Optional filter for a specific 1-based page number.'),
        status: z
          .enum(['open', 'resolved', 'outdated', 'all'])
          .optional()
          .default('open')
          .describe('Filter by review status (default: "open").'),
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

  server.registerTool(
    'add_pdf_annotation',
    {
      title: 'Add PDF Annotation',
      description:
        'Add a persistent annotation/note from the AI agent onto a PDF page so it appears in the PDF Reader side panel.',
      inputSchema: {
        path: z.string().optional().describe('Local PDF file path.'),
        docId: z.string().optional().describe('PDF document ID.'),
        page: z.number().int().min(1).describe('1-based page number.'),
        comment: z.string().min(1).describe('Annotation comment / note content.'),
        quote: z.string().optional().describe('Optional quoted text from the PDF page.'),
        context: z.string().optional().describe('Optional surrounding context snippet for unambiguous locating.'),
        section: z.string().optional().describe('Optional nearest heading or table/figure caption.'),
        style: AnnotationStyleEnum.optional().default('note'),
        color: AnnotationColorEnum.optional().default('blue'),
        rects: z.array(NormalizedRectSchema).optional(),
      },
    },
    async (args) => {
      const { docId, record } = await store.resolveDocId({ path: args.path, docId: args.docId });
      const rects =
        args.rects && args.rects.length > 0
          ? args.rects
          : [{ x: 0.9, y: 0.12, w: 0.04, h: 0.04 }];
      const created = store.addAnnotation({
        docId,
        page: args.page,
        style: args.style,
        color: args.color,
        rects,
        quote: args.quote,
        context: args.context,
        section: args.section,
        comment: args.comment,
        author: 'agent',
      });
      return {
        content: [
          {
            type: 'text',
            text: `已在「${record?.name ?? docId}」第 ${created.page} 页添加批注 (${created.id}): ${created.comment}`,
          },
        ],
        structuredContent: { annotation: created },
      };
    },
  );

  server.registerTool(
    'reply_pdf_annotation',
    {
      title: 'Reply to PDF Annotation',
      description:
        'Add an AI reply to an existing annotation/comment thread on a PDF. ' +
        'Set resolve=true after you have edited the document/source to address this comment so it cleanly moves to Resolved history.',
      inputSchema: {
        docId: z.string().describe('PDF document ID.'),
        annotationId: z.string().describe('Target annotation ID.'),
        text: z.string().min(1).describe('Reply content.'),
        resolve: z.boolean().optional().describe('If true, also mark this annotation as resolved.'),
      },
    },
    async (args) => {
      const updated = store.addReply({
        docId: args.docId,
        annotationId: args.annotationId,
        text: args.text,
        author: 'agent',
        resolve: args.resolve,
      });
      return {
        content: [
          {
            type: 'text',
            text: args.resolve
              ? `已回复并标记批注 ${updated.id} 为「已解决」：${args.text}`
              : `已回复批注 ${updated.id}：${args.text}`,
          },
        ],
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
        path: z.string().optional().describe('Local PDF file path.'),
        docId: z.string().optional().describe('PDF document ID.'),
        annotationId: z.string().describe('Target annotation ID.'),
        status: z.enum(['resolved', 'open', 'outdated']).optional().default('resolved'),
        reply: z.string().optional().describe('Optional brief summary of how this comment was addressed.'),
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
      description: 'Delete a saved annotation from a PDF by its annotationId.',
      inputSchema: {
        docId: z.string(),
        annotationId: z.string(),
      },
    },
    async (args) => {
      const removed = store.deleteAnnotation(args.docId, args.annotationId);
      return {
        content: [
          {
            type: 'text',
            text: removed ? `已删除批注 ${args.annotationId}。` : `未找到批注 ${args.annotationId}。`,
          },
        ],
        structuredContent: { deleted: removed },
      };
    },
  );

  server.registerTool(
    'reply_pdf_qa',
    {
      title: 'Reply to PDF Highlight Q&A Thread',
      description:
        'Record the AI assistant answer back into the PDF highlight/area floating Q&A window and unified Q&A SQLite database. ' +
        'Call this whenever answering a user question sent from a PDF highlight or area box ([PDF-QA docId=... annotationId=...]) so the floating popover syncs automatically.',
      inputSchema: {
        path: z.string().optional().describe('Optional local PDF file path.'),
        docId: z.string().optional().describe('PDF document ID from the prompt tag.'),
        annotationId: z.string().describe('Target annotationId from the prompt tag.'),
        answer: z.string().min(1).describe('Markdown answer to display in the floating Q&A window.'),
        threadTitle: z.string().optional().describe('Optional concise summary title for this Q&A thread.'),
        page: z.number().int().min(1).optional(),
      },
    },
    async (args) => {
      const { docId } = await store.resolveDocId({ path: args.path, docId: args.docId });
      const rec = store.getDocById(docId);
      const ann = store.getAnnotations(docId).find((a) => a.id === args.annotationId);
      const thread = qaStore.recordAgyAnswer({
        docId,
        docName: rec?.name,
        docPath: rec?.path,
        annotationId: args.annotationId,
        page: args.page ?? ann?.page ?? 1,
        quote: ann?.quote,
        context: ann?.context,
        section: ann?.section,
        hasSnapshot: ann?.hasSnapshot,
        answer: args.answer,
        threadTitle: args.threadTitle,
        model: 'Antigravity',
      });
      return {
        content: [
          {
            type: 'text',
            text: `已将回答同步写入 PDF 悬浮问答窗 (${thread.annotationId}，共 ${thread.messages.length} 轮消息)。`,
          },
        ],
        structuredContent: { threadId: thread.id, annotationId: thread.annotationId, messageCount: thread.messages.length },
      };
    },
  );

  server.registerTool(
    'list_pdf_qa',
    {
      title: 'List PDF Highlight AI Q&A Threads',
      description:
        'Search or read multi-turn AI Q&A threads stored in the unified PDF Q&A database (across all highlights, boxes, documents, or specific annotationId).',
      inputSchema: {
        path: z.string().optional(),
        docId: z.string().optional(),
        annotationId: z.string().optional(),
        query: z.string().optional(),
        limit: z.number().int().min(1).max(100).optional().default(30),
      },
    },
    async (args) => {
      let resolvedDocId = args.docId;
      if (!resolvedDocId && args.path) {
        resolvedDocId = (await store.resolveDocId({ path: args.path })).docId;
      }
      const threads = qaStore.listThreads({
        docId: resolvedDocId,
        annotationId: args.annotationId,
        query: args.query,
        limit: args.limit,
      });
      const text =
        threads.length === 0
          ? '统一问答库中暂无匹配记录。'
          : threads
              .map(
                (t, idx) =>
                  `${idx + 1}. **${t.title}** (${t.docName} · 第 ${t.page} 页 · ${t.messages.length} 条消息 · ${t.sessionLabel}) [docId=${t.docId}, ann=${t.annotationId}]`,
              )
              .join('\n');
      return {
        content: [{ type: 'text', text }],
        structuredContent: { threads },
      };
    },
  );

  // ============================================================================
  // Model-Callable Literature Library Tools (Zotero Replacement)
  // ============================================================================

  const LitItemTypeEnum = z.enum([
    'journalArticle',
    'conferencePaper',
    'bookSection',
    'book',
    'thesis',
    'preprint',
    'report',
    'webpage',
    'misc',
  ]);

  const LitReadStatusEnum = z.enum(['unread', 'reading', 'read']);

  const CitationFormatEnum = z.enum(['bibtex', 'gbt7714', 'ieee', 'apa', 'markdown', 'ris', 'csljson', 'csv']);

  const LitSortFieldEnum = z.enum([
    'updatedAt',
    'createdAt',
    'title',
    'author',
    'year',
    'publicationTitle',
    'rating',
    'readStatus',
  ]);

  const LitSearchCriteriaSchema = z.object({
    query: z.string().optional(),
    collectionId: z.string().optional(),
    unfiledOnly: z.boolean().optional(),
    tag: z.string().optional(),
    readStatus: LitReadStatusEnum.optional(),
    starredOnly: z.boolean().optional(),
    itemType: LitItemTypeEnum.optional(),
    yearFrom: z.string().optional(),
    yearTo: z.string().optional(),
    hasPdf: z.boolean().optional(),
    minRating: z.number().int().min(0).max(5).optional(),
    sortBy: LitSortFieldEnum.optional(),
    sortDir: z.enum(['asc', 'desc']).optional(),
  });

  const LitCreatorSchema = z.object({
    firstName: z.string().default(''),
    lastName: z.string().default(''),
    creatorType: z.enum(['author', 'editor', 'translator']).default('author'),
  });

  async function resolveCollectionIdsByInput(
    collectionIds?: string[],
    collectionName?: string,
  ): Promise<string[]> {
    const out = new Set<string>(collectionIds ?? []);
    if (collectionName?.trim()) {
      const clean = collectionName.trim();
      const cols = libraryStore.listCollections();
      const hit = cols.find((c) => c.name.toLowerCase() === clean.toLowerCase());
      if (hit) {
        out.add(hit.id);
      } else {
        const created = libraryStore.createCollection(clean);
        out.add(created.id);
      }
    }
    return Array.from(out);
  }

  async function ingestLiteratureEntries(params: {
    identifier?: string;
    bibtexOrRis?: string;
    pdfPath?: string;
    extractedText?: string;
    title?: string;
    itemType?: LitItemType;
    creators?: LitCreator[];
    year?: string;
    date?: string;
    publicationTitle?: string;
    volume?: string;
    issue?: string;
    pages?: string;
    publisher?: string;
    doi?: string;
    arxivId?: string;
    url?: string;
    abstractNote?: string;
    citationKey?: string;
    readStatus?: LitReadStatus;
    starred?: boolean;
    collectionIds?: string[];
    tags?: string[];
    note?: string;
    downloadPdf?: boolean;
    copyPdf?: boolean;
  }): Promise<{ items: LitItem[]; warnings: string[] }> {
    const warnings: string[] = [];
    const createdItems: LitItem[] = [];
    const colIds = params.collectionIds ?? [];

    // 1. BibTeX or RIS text batch import
    if (params.bibtexOrRis?.trim()) {
      const raw = params.bibtexOrRis.trim();
      const parsed = raw.includes('@') ? parseBibtexEntries(raw) : parseRisEntries(raw);
      if (parsed.length === 0) {
        throw new Error('未能从输入文本中解析出有效的 BibTeX 或 RIS 条目。');
      }
      for (const entry of parsed) {
        const existing = libraryStore.findItemByIdentifier(entry.doi, entry.arxivId);
        if (existing) {
          createdItems.push(existing);
          warnings.push(`跳过已存在文献: ${existing.title} (${existing.citationKey})`);
          continue;
        }
        const { item } = await libraryStore.addItem({
          ...entry,
          collectionIds: colIds,
          tags: Array.from(new Set([...(entry.tags ?? []), ...(params.tags ?? [])])),
          sourcePdfPath: parsed.length === 1 ? params.pdfPath : undefined,
          copyPdf: params.copyPdf ?? true,
        });
        if (params.note?.trim() && parsed.length === 1) {
          libraryStore.saveNote({ itemId: item.id, content: params.note.trim() });
        }
        createdItems.push(libraryStore.getItem(item.id)!);
      }
      return { items: createdItems, warnings };
    }

    // 2. Identifier (DOI / arXiv ID / URL) or extracted PDF page text auto-enrichment
    let resolvedMeta: Awaited<ReturnType<typeof fetchMetadataByIdentifier>> | null = null;
    let ident = params.identifier?.trim() || '';
    if (!ident && params.extractedText?.trim()) {
      const arxiv = extractArxivIdFromText(params.extractedText);
      const doi = extractDoiFromText(params.extractedText);
      ident = arxiv || doi || '';
    }

    if (ident) {
      resolvedMeta = await fetchMetadataByIdentifier(ident);
    }

    // Check duplicate by DOI / arXiv / PDF hash
    const dup = libraryStore.findItemByIdentifier(
      resolvedMeta?.doi || params.doi,
      resolvedMeta?.arxivId || params.arxivId,
    );
    if (dup && !params.pdfPath) {
      if (colIds.length > 0) {
        for (const cid of colIds) libraryStore.addItemsToCollection(cid, [dup.id]);
      }
      if (params.note?.trim()) {
        libraryStore.saveNote({ itemId: dup.id, content: params.note.trim() });
      }
      warnings.push(`文献已存在，已自动归并到目标合集: ${dup.title} (${dup.citationKey})`);
      return { items: [libraryStore.getItem(dup.id)!], warnings };
    }

    let localPdfPath = params.pdfPath?.trim() ? normalizeInputPath(params.pdfPath) : undefined;
    let tempDownloadedPdf: string | undefined;

    if (!localPdfPath && (params.downloadPdf ?? true) && resolvedMeta?.pdfDownloadUrl) {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lit-dl-'));
      tempDownloadedPdf = path.join(tmpDir, 'paper.pdf');
      try {
        await downloadPdfFile(resolvedMeta.pdfDownloadUrl, tempDownloadedPdf);
        localPdfPath = tempDownloadedPdf;
      } catch (err) {
        warnings.push(`已获取元数据，但自动下载 PDF 失败（可能受出版商限制）: ${err instanceof Error ? err.message : String(err)}`);
        fs.rmSync(tmpDir, { recursive: true, force: true });
        tempDownloadedPdf = undefined;
        localPdfPath = undefined;
      }
    }

    try {
      const title =
        params.title?.trim() ||
        resolvedMeta?.title ||
        (localPdfPath ? path.parse(localPdfPath).name : '');
      if (!title) {
        throw new Error('请提供文献标题、DOI/arXiv ID、BibTeX 或 PDF 路径。');
      }

      const { item } = await libraryStore.addItem({
        itemType: params.itemType ?? resolvedMeta?.itemType ?? 'misc',
        title,
        creators: params.creators?.length ? params.creators : resolvedMeta?.creators ?? [],
        year: params.year ?? resolvedMeta?.year ?? '',
        date: params.date ?? resolvedMeta?.date ?? '',
        publicationTitle: params.publicationTitle ?? resolvedMeta?.publicationTitle ?? '',
        volume: params.volume ?? resolvedMeta?.volume ?? '',
        issue: params.issue ?? resolvedMeta?.issue ?? '',
        pages: params.pages ?? resolvedMeta?.pages ?? '',
        publisher: params.publisher ?? resolvedMeta?.publisher ?? '',
        doi: params.doi ?? resolvedMeta?.doi ?? '',
        arxivId: params.arxivId ?? resolvedMeta?.arxivId ?? '',
        url: params.url ?? resolvedMeta?.url ?? '',
        abstractNote: params.abstractNote ?? resolvedMeta?.abstractNote ?? '',
        citationKey: params.citationKey,
        readStatus: params.readStatus ?? 'unread',
        starred: params.starred ?? false,
        collectionIds: colIds,
        tags: params.tags ?? [],
        sourcePdfPath: localPdfPath,
        copyPdf: params.copyPdf ?? true,
      });

      if (params.note?.trim()) {
        libraryStore.saveNote({ itemId: item.id, content: params.note.trim() });
      }
      createdItems.push(libraryStore.getItem(item.id)!);
      return { items: createdItems, warnings };
    } finally {
      if (tempDownloadedPdf) {
        fs.rmSync(path.dirname(tempDownloadedPdf), { recursive: true, force: true });
      }
    }
  }

  function formatLitItemsMarkdown(items: LitItem[]): string {
    if (items.length === 0) return '未检索到符合条件的文献条目。';
    return items
      .map((it, idx) => {
        const author = formatCreatorShort(it.creators);
        const venue = it.publicationTitle ? ` · *${it.publicationTitle}*` : '';
        const pdf = it.pdfPath ? ' · 📄有PDF' : ' · 无PDF';
        const star = it.starred ? ' ★' : '';
        const tags = it.tags.length > 0 ? ` · 标签: ${it.tags.map((t) => `#${t}`).join(' ')}` : '';
        return `${idx + 1}. **${it.title}**${star} (\`${it.citationKey}\` / \`${it.id}\`)\n   ${author} (${it.year || 'n.d.'})${venue} · 状态: ${it.readStatus}${pdf} · 笔记: ${it.noteCount} · 批注: ${it.annotationCount}${tags}`;
      })
      .join('\n');
  }

  server.registerTool(
    'lit_search',
    {
      title: 'Search Literature Library',
      description:
        'Search the local independent literature library (full-text across title, authors, venue, abstract, DOI, citationKey, tags, and notes). ' +
        'Replaces Zotero search.',
      inputSchema: {
        query: z.string().optional().describe('Search keywords, DOI, arXiv ID, author, citationKey, or PDF fulltext.'),
        collectionId: z.string().optional().describe('Filter by collection ID (includes nested subcollections).'),
        unfiledOnly: z.boolean().optional().describe('If true, return only items not assigned to any collection.'),
        tag: z.string().optional().describe('Filter by exact tag name.'),
        readStatus: LitReadStatusEnum.optional().describe('Filter by read status: unread, reading, or read.'),
        starredOnly: z.boolean().optional().describe('Filter starred items only.'),
        itemType: LitItemTypeEnum.optional().describe('Filter by item type.'),
        year: z.string().optional().describe('Filter by exact 4-digit year.'),
        yearFrom: z.string().optional().describe('Minimum 4-digit publication year.'),
        yearTo: z.string().optional().describe('Maximum 4-digit publication year.'),
        hasPdf: z.boolean().optional().describe('Filter items with or without attached PDF.'),
        minRating: z.number().int().min(0).max(5).optional().describe('Minimum 1-5 star rating.'),
        savedSearchId: z.string().optional().describe('Run a saved search by ID.'),
        sortBy: LitSortFieldEnum.optional().describe('Sort column.'),
        sortDir: z.enum(['asc', 'desc']).optional().describe('Sort direction.'),
        limit: z.number().int().min(1).max(200).optional().default(50),
      },
    },
    async (args) => {
      const items = libraryStore.searchItems(args);
      return {
        content: [{ type: 'text', text: formatLitItemsMarkdown(items) }],
        structuredContent: { items, count: items.length },
      };
    },
  );

  server.registerTool(
    'lit_get_item',
    {
      title: 'Get Literature Item Details',
      description:
        'Retrieve full metadata, notes, formatted citations, PDF path, and linked PDF annotations for a library item by itemId or BibTeX citationKey.',
      inputSchema: {
        itemId: z.string().describe('Literature item ID (e.g. lit_...) or BibTeX citationKey.'),
      },
    },
    async (args) => {
      const detail = libraryStore.getItemDetail(args.itemId);
      if (!detail) {
        return {
          isError: true,
          content: [{ type: 'text', text: `未找到文献条目: ${args.itemId}` }],
        };
      }
      const annotations = detail.pdfDocId ? store.getAnnotations(detail.pdfDocId) : [];
      const lines = [
        `# ${detail.title}`,
        `- **ID**: \`${detail.id}\` | **Citation Key**: \`${detail.citationKey}\``,
        `- **类型**: ${detail.itemType} | **年份**: ${detail.year || 'n.d.'} | **状态**: ${detail.readStatus}${detail.starred ? ' | ★星标' : ''}`,
        `- **作者**: ${detail.creators.map((c) => `${c.firstName} ${c.lastName}`.trim()).join(', ') || 'Unknown'}`,
        detail.publicationTitle ? `- **期刊/会议**: ${detail.publicationTitle}` : '',
        detail.doi ? `- **DOI**: ${detail.doi}` : '',
        detail.arxivId ? `- **arXiv**: ${detail.arxivId}` : '',
        detail.pdfPath ? `- **PDF 路径**: \`${detail.pdfPath}\` (docId: \`${detail.pdfDocId}\`, 批注: ${annotations.length})` : '- **PDF**: 尚未关联',
        detail.tags.length ? `- **标签**: ${detail.tags.join(', ')}` : '',
        detail.abstractNote ? `\n## 摘要\n${detail.abstractNote}` : '',
        detail.notes.length
          ? `\n## 文献笔记 (${detail.notes.length})\n` + detail.notes.map((n) => `### ${n.title} (\`${n.id}\`)\n${n.content}`).join('\n\n')
          : '',
        `\n## BibTeX\n\`\`\`bibtex\n${detail.citations.bibtex}\n\`\`\``,
      ].filter(Boolean);

      return {
        content: [{ type: 'text', text: lines.join('\n') }],
        structuredContent: { item: detail, annotations },
      };
    },
  );

  server.registerTool(
    'lit_list_collections',
    {
      title: 'List Literature Collections and Tags',
      description: 'List the hierarchical collection tree, tags, and library summary statistics.',
      inputSchema: {},
    },
    async () => {
      const overview = libraryStore.getOverview({ limit: 1 });
      const byParent = new Map<string | null, typeof overview.collections>();
      for (const c of overview.collections) {
        const arr = byParent.get(c.parentId) ?? [];
        arr.push(c);
        byParent.set(c.parentId, arr);
      }
      const lines: string[] = [
        `文献库位置: \`${overview.config.libraryRoot}\`（共 ${overview.totalItems} 篇 · 未读 ${overview.unreadCount} · 精读中 ${overview.readingCount} · 星标 ${overview.starredCount} · 未分类 ${overview.unfiledCount}）`,
        '',
        '## 合集树',
      ];
      const renderTree = (parentId: string | null, depth: number) => {
        for (const c of byParent.get(parentId) ?? []) {
          lines.push(`${'  '.repeat(depth)}- **${c.name}** (\`${c.id}\`, ${c.itemCount} 篇)`);
          renderTree(c.id, depth + 1);
        }
      };
      renderTree(null, 0);
      if (overview.collections.length === 0) lines.push('- （暂无合集）');
      if (overview.tags.length > 0) {
        lines.push('', '## 标签', overview.tags.map((t) => `\`${t.name}\` (${t.itemCount})`).join(' · '));
      }

      return {
        content: [{ type: 'text', text: lines.join('\n') }],
        structuredContent: {
          config: overview.config,
          totalItems: overview.totalItems,
          collections: overview.collections,
          tags: overview.tags,
        },
      };
    },
  );

  server.registerTool(
    'lit_add_item',
    {
      title: 'Add Literature Item',
      description:
        'Add one or more papers to the literature library via DOI, arXiv ID, paper URL, BibTeX/RIS text, local PDF path, or manual metadata. ' +
        'Automatically fetches metadata from Crossref/OpenAlex/arXiv and optionally downloads open-access PDFs into the library.',
      inputSchema: {
        identifier: z.string().optional().describe('DOI (e.g. 10.1109/...), arXiv ID (e.g. 2401.12345), or paper landing URL.'),
        bibtexOrRis: z.string().optional().describe('Raw BibTeX or RIS text (supports multiple entries).'),
        pdfPath: z.string().optional().describe('Optional local PDF file path to attach and archive into the library.'),
        title: z.string().optional().describe('Manual title (required if neither identifier, bibtexOrRis, nor pdfPath is provided).'),
        itemType: LitItemTypeEnum.optional(),
        creators: z.array(LitCreatorSchema).optional(),
        year: z.string().optional(),
        publicationTitle: z.string().optional(),
        volume: z.string().optional(),
        issue: z.string().optional(),
        pages: z.string().optional(),
        publisher: z.string().optional(),
        doi: z.string().optional(),
        arxivId: z.string().optional(),
        url: z.string().optional(),
        abstractNote: z.string().optional(),
        citationKey: z.string().optional(),
        collectionIds: z.array(z.string()).optional(),
        collectionName: z.string().optional().describe('Optional collection name; created automatically if not found.'),
        tags: z.array(z.string()).optional(),
        note: z.string().optional().describe('Optional initial Markdown reading note.'),
        readStatus: LitReadStatusEnum.optional(),
        starred: z.boolean().optional(),
        downloadPdf: z.boolean().optional().default(true).describe('Auto-download open-access PDF when available.'),
        copyPdf: z.boolean().optional().default(true).describe('Copy and rename PDF into libraryRoot/pdfs/.'),
      },
    },
    async (args) => {
      const colIds = await resolveCollectionIdsByInput(args.collectionIds, args.collectionName);
      const res = await ingestLiteratureEntries({
        ...args,
        collectionIds: colIds,
        pdfPath: args.pdfPath ? normalizeInputPath(args.pdfPath) : undefined,
      });
      const summary = formatLitItemsMarkdown(res.items);
      const warnText = res.warnings.length ? `\n\n提示：\n- ${res.warnings.join('\n- ')}` : '';
      return {
        content: [{ type: 'text', text: `已入库 ${res.items.length} 条文献：\n${summary}${warnText}` }],
        structuredContent: res,
      };
    },
  );

  server.registerTool(
    'lit_update_item',
    {
      title: 'Update Literature Item',
      description: 'Update metadata, readStatus, rating, starred flag, citationKey, collections, tags, or attach a PDF for a library item.',
      inputSchema: {
        itemId: z.string().describe('Target item ID or citationKey.'),
        title: z.string().optional(),
        itemType: LitItemTypeEnum.optional(),
        creators: z.array(LitCreatorSchema).optional(),
        year: z.string().optional(),
        date: z.string().optional(),
        publicationTitle: z.string().optional(),
        volume: z.string().optional(),
        issue: z.string().optional(),
        pages: z.string().optional(),
        publisher: z.string().optional(),
        doi: z.string().optional(),
        arxivId: z.string().optional(),
        url: z.string().optional(),
        abstractNote: z.string().optional(),
        isbn: z.string().optional(),
        issn: z.string().optional(),
        language: z.string().optional(),
        extra: z.string().optional(),
        citationKey: z.string().optional(),
        readStatus: LitReadStatusEnum.optional(),
        rating: z.number().int().min(0).max(5).optional(),
        starred: z.boolean().optional(),
        collectionIds: z.array(z.string()).optional(),
        tags: z.array(z.string()).optional(),
        attachPdfPath: z.string().optional().describe('Optional local PDF path to attach/replace on this item.'),
      },
    },
    async (args) => {
      const target = libraryStore.getItem(args.itemId);
      if (!target) {
        return { isError: true, content: [{ type: 'text', text: `未找到文献: ${args.itemId}` }] };
      }
      const { itemId: _id, attachPdfPath, ...patch } = args;
      let updated = libraryStore.updateItem(target.id, patch);
      if (attachPdfPath?.trim()) {
        const attached = await libraryStore.attachPdfToItem(target.id, normalizeInputPath(attachPdfPath), true);
        updated = attached.item;
      }
      return {
        content: [{ type: 'text', text: `已更新文献「${updated.title}」(\`${updated.citationKey}\`)。` }],
        structuredContent: { item: updated },
      };
    },
  );

  server.registerTool(
    'lit_delete_item',
    {
      title: 'Delete Literature Item',
      description: 'Move an item to Trash (default), or permanently delete it when permanent=true.',
      inputSchema: {
        itemId: z.string(),
        permanent: z.boolean().optional().default(false).describe('False (default) moves to Trash; true permanently deletes.'),
        deletePdfFile: z.boolean().optional().default(false).describe('When permanent=true, also remove unreferenced archived PDF files.'),
      },
    },
    async (args) => {
      const target = libraryStore.getItem(args.itemId, true);
      const deleted = target
        ? libraryStore.deleteItem(target.id, { permanent: args.permanent, deletePdfFile: args.deletePdfFile })
        : false;
      return {
        content: [
          {
            type: 'text',
            text: deleted
              ? args.permanent
                ? `已彻底删除文献 ${args.itemId}。`
                : `已将文献 ${args.itemId} 移入回收站。`
              : `未找到文献 ${args.itemId}。`,
          },
        ],
        structuredContent: { deleted },
      };
    },
  );

  server.registerTool(
    'lit_batch_update',
    {
      title: 'Batch Update Literature Items',
      description: 'Batch add/remove collections or tags, set readStatus/starred, or move to/restore from Trash for multiple items.',
      inputSchema: {
        itemIds: z.array(z.string()).min(1),
        addCollectionIds: z.array(z.string()).optional(),
        removeCollectionIds: z.array(z.string()).optional(),
        addTags: z.array(z.string()).optional(),
        removeTags: z.array(z.string()).optional(),
        readStatus: LitReadStatusEnum.optional(),
        starred: z.boolean().optional(),
        trash: z.boolean().optional(),
        restore: z.boolean().optional(),
      },
    },
    async (args) => {
      const { itemIds, ...patch } = args;
      const res = libraryStore.batchUpdateItems(itemIds, patch);
      return {
        content: [{ type: 'text', text: `已批量处理 ${res.updatedCount} 条文献。` }],
        structuredContent: res,
      };
    },
  );

  server.registerTool(
    'lit_trash',
    {
      title: 'Manage Literature Trash',
      description: 'List trashed items, restore items from Trash, or empty the Trash.',
      inputSchema: {
        action: z.enum(['list', 'restore', 'empty']),
        itemIds: z.array(z.string()).optional(),
        deletePdfFiles: z.boolean().optional().default(false),
      },
    },
    async (args) => {
      if (args.action === 'list') {
        const items = libraryStore.listTrash();
        return {
          content: [{ type: 'text', text: items.length ? formatLitItemsMarkdown(items) : '回收站为空。' }],
          structuredContent: { items, count: items.length },
        };
      }
      if (args.action === 'restore') {
        const res = libraryStore.batchUpdateItems(args.itemIds ?? [], { restore: true });
        return {
          content: [{ type: 'text', text: `已从回收站恢复 ${res.updatedCount} 条文献。` }],
          structuredContent: res,
        };
      }
      const removedCount = libraryStore.emptyTrash(args.deletePdfFiles);
      return {
        content: [{ type: 'text', text: `已清空回收站（彻底移除 ${removedCount} 条文献）。` }],
        structuredContent: { removedCount },
      };
    },
  );

  server.registerTool(
    'lit_find_duplicates',
    {
      title: 'Find Duplicate Literature Items',
      description: 'Detect duplicate papers by matching DOI, arXiv ID, or normalized title.',
      inputSchema: {},
    },
    async () => {
      const groups = libraryStore.findDuplicates();
      const text =
        groups.length === 0
          ? '未检测到重复文献。'
          : groups
              .map(
                (g, idx) =>
                  `${idx + 1}. [${g.reason}] ${g.matchKey} (${g.items.length} 篇): ` +
                  g.items.map((it) => `\`${it.id}\` (${it.title})`).join(' | '),
              )
              .join('\n');
      return {
        content: [{ type: 'text', text }],
        structuredContent: { groups, count: groups.length },
      };
    },
  );

  server.registerTool(
    'lit_merge_items',
    {
      title: 'Merge Duplicate Literature Items',
      description: 'Merge duplicate items into a single kept item (preserving collections, tags, notes, attachments, and relations).',
      inputSchema: {
        keepId: z.string(),
        mergeIds: z.array(z.string()).min(1),
      },
    },
    async (args) => {
      const merged = libraryStore.mergeItems(args.keepId, args.mergeIds);
      return {
        content: [{ type: 'text', text: `已将 ${args.mergeIds.length} 条重复项合并到「${merged.title}」(\`${merged.citationKey}\`)。` }],
        structuredContent: { item: merged },
      };
    },
  );

  server.registerTool(
    'lit_manage_attachments',
    {
      title: 'Manage Item Attachments',
      description: 'List, add (local PDF/file or URL link), remove, or set primary PDF attachment on a literature item.',
      inputSchema: {
        action: z.enum(['list', 'add', 'remove', 'set_primary']),
        itemId: z.string().optional(),
        attachmentId: z.string().optional(),
        kind: z.enum(['pdf', 'file', 'link']).optional(),
        path: z.string().optional(),
        url: z.string().optional(),
        title: z.string().optional(),
        setPrimary: z.boolean().optional(),
        deleteFile: z.boolean().optional().default(false),
      },
    },
    async (args) => {
      if (args.action === 'list') {
        if (!args.itemId) throw new Error('列出附件需要 itemId');
        const attachments = libraryStore.listAttachments(args.itemId);
        return {
          content: [{ type: 'text', text: `共 ${attachments.length} 个附件。` }],
          structuredContent: { attachments },
        };
      }
      if (args.action === 'add') {
        if (!args.itemId) throw new Error('添加附件需要 itemId');
        const res = await libraryStore.addAttachment({
          itemId: args.itemId,
          kind: args.kind ?? (args.url ? 'link' : 'pdf'),
          path: args.path ? normalizeInputPath(args.path) : undefined,
          url: args.url,
          title: args.title,
          copyFile: true,
          setPrimary: args.setPrimary,
        });
        return {
          content: [{ type: 'text', text: `已添加附件「${res.attachment.title}」(\`${res.attachment.id}\`)。` }],
          structuredContent: res,
        };
      }
      if (args.action === 'set_primary') {
        if (!args.itemId || !args.attachmentId) throw new Error('需要 itemId 与 attachmentId');
        const item = libraryStore.setPrimaryAttachment(args.itemId, args.attachmentId);
        return {
          content: [{ type: 'text', text: `已将附件 ${args.attachmentId} 设为主 PDF。` }],
          structuredContent: { item },
        };
      }
      if (!args.attachmentId) throw new Error('删除附件需要 attachmentId');
      const removed = libraryStore.removeAttachment(args.attachmentId, args.deleteFile);
      return {
        content: [{ type: 'text', text: removed ? '已移除附件。' : '未找到附件。' }],
        structuredContent: { removed },
      };
    },
  );

  server.registerTool(
    'lit_manage_relations',
    {
      title: 'Manage Related Literature Items',
      description: 'List, link, or unlink related papers in the library.',
      inputSchema: {
        action: z.enum(['list', 'add', 'remove']),
        itemId: z.string(),
        relatedItemId: z.string().optional(),
      },
    },
    async (args) => {
      if (args.action === 'add') {
        if (!args.relatedItemId) throw new Error('需要 relatedItemId');
        libraryStore.addRelation(args.itemId, args.relatedItemId);
      } else if (args.action === 'remove') {
        if (!args.relatedItemId) throw new Error('需要 relatedItemId');
        libraryStore.removeRelation(args.itemId, args.relatedItemId);
      }
      const relatedItems = libraryStore.getRelatedItems(args.itemId);
      return {
        content: [{ type: 'text', text: `当前共关联 ${relatedItems.length} 篇文献。` }],
        structuredContent: { relatedItems },
      };
    },
  );

  server.registerTool(
    'lit_manage_saved_search',
    {
      title: 'Manage Saved Searches',
      description: 'List, create/update, or delete saved smart searches.',
      inputSchema: {
        action: z.enum(['list', 'save', 'delete']),
        savedSearchId: z.string().optional(),
        name: z.string().optional(),
        criteria: LitSearchCriteriaSchema.optional(),
      },
    },
    async (args) => {
      if (args.action === 'list') {
        const savedSearches = libraryStore.listSavedSearches();
        return {
          content: [{ type: 'text', text: `共 ${savedSearches.length} 个保存的智能搜索。` }],
          structuredContent: { savedSearches },
        };
      }
      if (args.action === 'delete') {
        if (!args.savedSearchId) throw new Error('删除需要 savedSearchId');
        const deleted = libraryStore.deleteSavedSearch(args.savedSearchId);
        return {
          content: [{ type: 'text', text: deleted ? '已删除智能搜索。' : '未找到智能搜索。' }],
          structuredContent: { deleted },
        };
      }
      const saved = libraryStore.saveSavedSearch({
        id: args.savedSearchId,
        name: args.name || '智能搜索',
        criteria: args.criteria ?? {},
      });
      return {
        content: [{ type: 'text', text: `已保存智能搜索「${saved.name}」(\`${saved.id}\`)。` }],
        structuredContent: { savedSearch: saved },
      };
    },
  );

  server.registerTool(
    'lit_set_fulltext',
    {
      title: 'Index PDF Fulltext for Literature Item',
      description: 'Store extracted PDF body fulltext on a library item so lit_search indexes full paper text.',
      inputSchema: {
        itemId: z.string(),
        fulltext: z.string(),
      },
    },
    async (args) => {
      const item = libraryStore.setItemFulltext(args.itemId, args.fulltext);
      return {
        content: [{ type: 'text', text: `已为「${item.title}」更新 PDF 全文检索索引。` }],
        structuredContent: { item },
      };
    },
  );

  server.registerTool(
    'lit_manage_collection',
    {
      title: 'Manage Literature Collections',
      description: 'Create, rename, move, or delete collections, or add/remove items from a collection.',
      inputSchema: {
        action: z.enum(['create', 'rename', 'move', 'delete', 'add_items', 'remove_items']),
        collectionId: z.string().optional(),
        name: z.string().optional(),
        parentId: z.string().nullable().optional(),
        itemIds: z.array(z.string()).optional(),
      },
    },
    async (args) => {
      if (args.action === 'create') {
        const col = libraryStore.createCollection(args.name || '新合集', args.parentId ?? null);
        return {
          content: [{ type: 'text', text: `已创建合集「${col.name}」(\`${col.id}\`)。` }],
          structuredContent: { collection: col },
        };
      }
      if (!args.collectionId) {
        throw new Error('该操作必须提供 collectionId');
      }
      if (args.action === 'rename') {
        const col = libraryStore.renameCollection(args.collectionId, args.name || '未命名合集');
        return { content: [{ type: 'text', text: `已重命名合集为「${col.name}」。` }], structuredContent: { collection: col } };
      }
      if (args.action === 'move') {
        const col = libraryStore.moveCollection(args.collectionId, args.parentId ?? null);
        return { content: [{ type: 'text', text: `已移动合集「${col.name}」。` }], structuredContent: { collection: col } };
      }
      if (args.action === 'delete') {
        const deleted = libraryStore.deleteCollection(args.collectionId);
        return { content: [{ type: 'text', text: deleted ? '已删除合集。' : '未找到合集。' }], structuredContent: { deleted } };
      }
      if (args.action === 'add_items') {
        libraryStore.addItemsToCollection(args.collectionId, args.itemIds ?? []);
        return { content: [{ type: 'text', text: `已将 ${args.itemIds?.length ?? 0} 篇文献加入合集。` }], structuredContent: { ok: true } };
      }
      libraryStore.removeItemsFromCollection(args.collectionId, args.itemIds ?? []);
      return { content: [{ type: 'text', text: `已从合集移除 ${args.itemIds?.length ?? 0} 篇文献。` }], structuredContent: { ok: true } };
    },
  );

  server.registerTool(
    'lit_manage_note',
    {
      title: 'Manage Literature Notes',
      description: 'Create, update, or delete Markdown notes attached to a literature item.',
      inputSchema: {
        action: z.enum(['save', 'delete']),
        itemId: z.string().optional().describe('Required for save.'),
        noteId: z.string().optional().describe('Provide noteId to update an existing note, or required for delete.'),
        title: z.string().optional(),
        content: z.string().optional().describe('Markdown note content (required for save).'),
      },
    },
    async (args) => {
      if (args.action === 'delete') {
        if (!args.noteId) throw new Error('删除笔记需要 noteId');
        const deleted = libraryStore.deleteNote(args.noteId);
        return { content: [{ type: 'text', text: deleted ? '已删除笔记。' : '未找到笔记。' }], structuredContent: { deleted } };
      }
      if (!args.itemId || !args.content) {
        throw new Error('保存笔记需要提供 itemId 和 content');
      }
      const target = libraryStore.getItem(args.itemId);
      if (!target) throw new Error(`未找到文献: ${args.itemId}`);
      const note = libraryStore.saveNote({
        itemId: target.id,
        noteId: args.noteId,
        title: args.title,
        content: args.content,
      });
      return {
        content: [{ type: 'text', text: `已保存「${target.title}」的笔记「${note.title}」(\`${note.id}\`)。` }],
        structuredContent: { note },
      };
    },
  );

  server.registerTool(
    'lit_export_citations',
    {
      title: 'Export Citations / BibTeX',
      description:
        'Export citations in BibTeX, GB/T 7714, IEEE, APA, RIS, or Markdown for selected items, a collection, or the whole library. ' +
        'Optionally writes a .bib file directly to a LaTeX workspace path via saveToPath.',
      inputSchema: {
        format: CitationFormatEnum.default('bibtex'),
        itemIds: z.array(z.string()).optional(),
        collectionId: z.string().optional(),
        saveToPath: z.string().optional().describe('Optional local file path (e.g. D:\\paper\\refs.bib) to save directly.'),
      },
    },
    async (args) => {
      const res = libraryStore.exportCitations({
        itemIds: args.itemIds,
        collectionId: args.collectionId,
        format: args.format as CitationFormat,
        saveToPath: args.saveToPath ? normalizeInputPath(args.saveToPath) : undefined,
      });
      const header = res.savedPath
        ? `已导出 ${res.count} 条 ${args.format} 引文并保存到 \`${res.savedPath}\`：\n\n`
        : `已生成 ${res.count} 条 ${args.format} 引文：\n\n`;
      return {
        content: [{ type: 'text', text: `${header}${res.text}` }],
        structuredContent: res,
      };
    },
  );

  server.registerTool(
    'lit_import_zotero',
    {
      title: 'Import from Local Zotero SQLite',
      description:
        'One-time or incremental read-only migration from local Zotero (zotero.sqlite) into the independent literature library, ' +
        'importing collections, metadata, tags, notes, PDF attachments (copied & renamed cleanly), and Zotero PDF annotations.',
      inputSchema: {
        zoteroDbPath: z.string().optional().describe('Path to zotero.sqlite (defaults to ~/Zotero/zotero.sqlite).'),
        copyPdfs: z.boolean().optional().default(true).describe('Copy and rename PDFs into libraryRoot/pdfs/ (default true).'),
      },
    },
    async (args) => {
      const res = await importFromZoteroSqlite({
        zoteroDbPath: args.zoteroDbPath ? normalizeInputPath(args.zoteroDbPath) : undefined,
        libraryStore,
        pdfStore: store,
        copyPdfs: args.copyPdfs,
      });
      const msg =
        `Zotero 迁移完成（来源: \`${res.sourceDbPath}\` -> 独立库: \`${res.libraryRoot}\`）：\n` +
        `- 导入合集: ${res.collectionsImported}\n` +
        `- 新增文献: ${res.itemsImported}，更新已有: ${res.itemsUpdated}\n` +
        `- 复制归档 PDF: ${res.pdfsCopied}，缺失附件: ${res.pdfsMissing}\n` +
        `- 导入笔记: ${res.notesImported}，导入 PDF 批注: ${res.annotationsImported}` +
        (res.warnings.length ? `\n\n警告：\n- ${res.warnings.join('\n- ')}` : '');
      return {
        content: [{ type: 'text', text: msg }],
        structuredContent: res as unknown as Record<string, unknown>,
      };
    },
  );

  // ============================================================================
  // App-Only Tools (Hidden from model: visibility: ["app"])
  // ============================================================================

  const APP_ONLY_META = { ui: { visibility: ['app'] as ('app' | 'model')[] } };
  const ReaderHostEnum = z.enum(['desktop', 'orca']);

  server.registerTool(
    'app_reader_bootstrap',
    {
      description: 'Load shared reader preferences, recent documents, and this client’s tabs.',
      inputSchema: { host: ReaderHostEnum, workspace: z.string().optional() },
      _meta: APP_ONLY_META,
    },
    async ({ host, workspace }) => {
      const tabs = store.getOpenTabs(host);
      const workspacePdfs = workspace ? store.scanDirectoryForDocs(workspace, { extensions: ['pdf', 'md'] }) : [];
      return {
        content: [],
        structuredContent: {
          mode: 'browser', recentDocs: store.getRecentDocs(30), readerSettings: store.getReaderSettings(),
          openTabs: tabs.tabs, activeTabId: tabs.activeTabId, workspaceRoot: workspace || '', workspacePdfs,
        },
      };
    },
  );

  server.registerTool(
    'app_browse_directory',
    {
      title: 'Browse Local Directory for PDFs',
      description: 'App-only tool to browse folders and PDF files on disk.',
      inputSchema: {
        dir: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const listing = store.browseDirectory(args.dir);
      return {
        content: [{ type: 'text', text: `Browsed ${listing.currentDir}` }],
        structuredContent: listing as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    'app_scan_workspace',
    {
      title: 'Scan Workspace for PDF and Markdown Documents',
      description: 'App-only tool to scan workspace or chosen root directory for .pdf and .md files.',
      inputSchema: {
        rootDir: z.string().optional(),
        includeMd: z.boolean().optional(),
        conversationId: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args, extra) => {
      const conversationId = extractConversationId(extra, args.conversationId);
      const mcpRoots = await getHostWorkspaceRoots();
      const { rootDir, availableRoots, source, updatedAt } = store.resolveWorkspaceRootCandidates({
        targetDir: args.rootDir,
        mcpRoots,
        conversationId,
      });
      const entries = rootDir
        ? store.scanDirectoryForDocs(rootDir, {
            extensions: args.includeMd === false ? ['pdf'] : ['pdf', 'md'],
          })
        : [];
      return {
        content: [
          {
            type: 'text',
            text: rootDir
              ? `Scanned ${entries.length} documents under ${rootDir}`
              : 'No workspace root detected from host',
          },
        ],
        structuredContent: {
          rootDir,
          availableRoots,
          source,
          updatedAt,
          entries,
        },
      };
    },
  );

  server.registerTool(
    'app_read_text_file',
    {
      title: 'Read Local Markdown or Text File',
      description: 'App-only tool to read a local .md / .markdown / .txt file for viewer preview.',
      inputSchema: {
        path: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const file = store.readWorkspaceTextFile(args.path);
      return {
        content: [{ type: 'text', text: `Loaded ${file.name} (${file.size} bytes)` }],
        structuredContent: file as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    'app_read_local_asset',
    {
      title: 'Read Local Image Asset for Markdown Preview',
      description: 'App-only tool to safely resolve and base64-encode a local image referenced by a Markdown file.',
      inputSchema: {
        basePath: z.string(),
        src: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const asset = store.readLocalImageAsset(args.basePath, args.src);
      return {
        content: [{ type: 'text', text: `Loaded asset ${path.basename(asset.resolvedPath)}` }],
        structuredContent: asset as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    'app_resolve_relative_path',
    {
      title: 'Resolve Relative Markdown/PDF Link',
      description: 'App-only tool to resolve relative document links or Obsidian wikilinks against current file or workspace.',
      inputSchema: {
        basePath: z.string(),
        target: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const res = store.resolveRelativeDocPath(args.basePath, args.target);
      return {
        content: [{ type: 'text', text: res.exists ? `Resolved ${res.resolvedPath}` : 'Not found' }],
        structuredContent: res as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    'app_open_local_path',
    {
      title: 'Open Local PDF Path',
      description: 'App-only tool to open a local PDF file by path and return metadata, annotations, and optional bootstrap bytes.',
      inputSchema: {
        path: z.string(),
        includeBootstrap: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const record = await store.registerLocalFile(args.path);
      const annotations = store.getAnnotations(record.docId);
      const qaSummaries = qaStore.getDocSummaries(record.docId);
      const includeBootstrap = args.includeBootstrap !== false;
      const bootstrap =
        includeBootstrap && record.path
          ? store.readPdfBootstrap(record.path)
          : undefined;
      const rawPreview = includeBootstrap ? store.readPreviewDataUrl(record.docId) : undefined;
      const previewDataUrl = rawPreview && rawPreview.length <= 120_000 ? rawPreview : undefined;
      return {
        content: [{ type: 'text', text: `Opened ${record.name}` }],
        structuredContent: {
          doc: record,
          annotations,
          qaSummaries,
          recentDocs: store.getRecentDocs(30),
          ...(bootstrap ? { bootstrap } : {}),
          ...(previewDataUrl ? { previewDataUrl } : {}),
        },
      };
    },
  );

  server.registerTool(
    'app_save_open_tabs',
    {
      title: 'Save Open Document Tabs',
      description: 'App-only tool to persist open reader tabs across plugin sessions.',
      inputSchema: {
        tabs: z
          .array(
            z.object({
              id: z.string(),
              docId: z.string().optional(),
              docKind: z.enum(['pdf', 'md']).optional(),
              name: z.string(),
              path: z.string().optional(),
              lastPage: z.number().optional(),
              lastScrollRatio: z.number().optional(),
              lastScale: z.number().optional(),
              fitWidth: z.boolean().optional(),
              darkPaper: z.boolean().optional(),
            }),
          )
          .max(20),
        activeTabId: z.string().optional(),
        host: ReaderHostEnum.optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const saved = store.saveOpenTabs(args.tabs, args.activeTabId, args.host);
      return {
        content: [{ type: 'text', text: `Saved ${saved.tabs.length} open tabs` }],
        structuredContent: saved as unknown as Record<string, unknown>,
      };
    },
  );

  const backgroundPathLookups = new Set<string>();

  server.registerTool(
    'app_register_opaque_doc',
    {
      title: 'Register Opaque/Uploaded PDF',
      description: 'App-only tool to register a file opened via antigravity-file:// or local upload by its SHA-256 docId.',
      inputSchema: {
        docId: z.string(),
        name: z.string(),
        size: z.number().int().min(0),
        path: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const record = store.registerOpaqueDoc(args);
      const annotations = store.getAnnotations(record.docId);
      const qaSummaries = qaStore.getDocSummaries(record.docId);

      // Non-blocking background path enrichment: never block first paint or concurrent tools/call!
      if (!record.path && args.name && args.size > 0 && !backgroundPathLookups.has(record.docId)) {
        backgroundPathLookups.add(record.docId);
        setImmediate(() => {
          store
            .findLocalPdfMatches({
              name: args.name,
              size: args.size,
              docId: record.docId,
            })
            .catch(() => {
              // Non-blocking best-effort enrichment
            })
            .finally(() => {
              backgroundPathLookups.delete(record.docId);
            });
        });
      }

      return {
        content: [{ type: 'text', text: `Registered ${record.name}` }],
        structuredContent: {
          doc: record,
          annotations,
          qaSummaries,
          recentDocs: store.getRecentDocs(30),
        },
      };
    },
  );

  server.registerTool(
    'app_find_pdf_by_name',
    {
      title: 'Find Local PDF by Name',
      description: 'App-only tool to locate a local PDF by filename/size/docId for >10 MiB fallback or Recent reopening.',
      inputSchema: {
        name: z.string(),
        size: z.number().int().min(0).optional(),
        docId: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const matches = await store.findLocalPdfMatches(args);
      return {
        content: [{ type: 'text', text: `Found ${matches.length} local matches for ${args.name}` }],
        structuredContent: { matches },
      };
    },
  );

  server.registerTool(
    'app_log_diagnostic',
    {
      title: 'Log Viewer Diagnostic',
      description: 'App-only tool to record viewer lifecycle & error diagnostics for troubleshooting.',
      inputSchema: {
        level: z.enum(['info', 'warn', 'error']).default('info'),
        event: z.string(),
        detail: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      store.appendDiagnostic(args);
      return {
        content: [{ type: 'text', text: 'Logged' }],
        structuredContent: { ok: true },
      };
    },
  );

  server.registerTool(
    'app_read_pdf_chunk',
    {
      title: 'Read PDF Binary Chunk',
      description: 'App-only tool to stream chunks of a local PDF file in base64 (up to 640 KiB binary per chunk).',
      inputSchema: {
        path: z.string().optional(),
        docId: z.string().optional(),
        offset: z.number().int().min(0),
        length: z.number().int().min(1024).max(640 * 1024).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      let targetPath = args.path;
      if (!targetPath && args.docId) {
        targetPath = store.getDocById(args.docId)?.path;
      }
      if (!targetPath) {
        throw new Error('Missing file path for chunk read.');
      }
      const chunk = store.readPdfChunk(targetPath, args.offset, args.length);
      return {
        content: [{ type: 'text', text: `Read ${chunk.bytesRead} bytes at ${chunk.offset}` }],
        structuredContent: chunk as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    'app_get_pdfjs_asset',
    {
      title: 'Get Bundled PDF.js Asset',
      description: 'App-only tool serving offline CMap (.bcmap) and standard font files for CJK & academic PDFs.',
      inputSchema: {
        kind: z.enum(['cMapUrl', 'standardFontDataUrl']),
        filename: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const base64 = loadPdfjsAsset(args.kind, args.filename);
      return {
        content: [{ type: 'text', text: `Loaded ${args.kind}/${args.filename}` }],
        structuredContent: { base64 },
      };
    },
  );

  server.registerTool(
    'app_get_annotations',
    {
      title: 'Get PDF Annotations',
      description: 'App-only tool to fetch the latest persisted annotations for a document.',
      inputSchema: {
        docId: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const annotations = store.getAnnotations(args.docId);
      return {
        content: [{ type: 'text', text: `Loaded ${annotations.length} annotations` }],
        structuredContent: { annotations },
      };
    },
  );

  server.registerTool(
    'app_save_annotation',
    {
      title: 'Save PDF Annotation',
      description: 'App-only tool to create and persist a highlight, underline, strike, area box, or sticky note.',
      inputSchema: {
        docId: z.string(),
        page: z.number().int().min(1),
        style: AnnotationStyleEnum,
        color: AnnotationColorEnum,
        rects: z.array(NormalizedRectSchema).min(1),
        quote: z.string().optional(),
        context: z.string().optional(),
        section: z.string().optional(),
        comment: z.string().default(''),
        snapshotBase64: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const annotation = store.addAnnotation({
        docId: args.docId,
        page: args.page,
        style: args.style,
        color: args.color,
        rects: args.rects,
        quote: args.quote,
        context: args.context,
        section: args.section,
        comment: args.comment,
        author: 'user',
        snapshotBase64: args.snapshotBase64,
      });
      return {
        content: [{ type: 'text', text: `Saved annotation ${annotation.id}` }],
        structuredContent: { annotation },
      };
    },
  );

  server.registerTool(
    'app_update_annotation',
    {
      title: 'Update PDF Annotation',
      description: 'App-only tool to update an existing annotation comment, color, style, quote, position, or status.',
      inputSchema: {
        docId: z.string(),
        annotationId: z.string(),
        comment: z.string().optional(),
        color: AnnotationColorEnum.optional(),
        style: AnnotationStyleEnum.optional(),
        quote: z.string().optional(),
        page: z.number().int().min(1).optional(),
        rects: z.array(NormalizedRectSchema).min(1).optional(),
        status: z.enum(['open', 'resolved', 'outdated']).optional(),
        anchoredDocId: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const annotation = store.updateAnnotation(args);
      return {
        content: [{ type: 'text', text: `Updated annotation ${annotation.id}` }],
        structuredContent: { annotation },
      };
    },
  );

  server.registerTool(
    'app_batch_reanchor_annotations',
    {
      title: 'Batch Re-anchor PDF Annotations',
      description: 'App-only tool to atomically update re-anchored pages, rects, and outdated statuses after a PDF recompile.',
      inputSchema: {
        docId: z.string(),
        updates: z.array(
          z.object({
            annotationId: z.string(),
            page: z.number().int().min(1).optional(),
            rects: z.array(NormalizedRectSchema).min(1).optional(),
            status: z.enum(['open', 'resolved', 'outdated']).optional(),
            anchoredDocId: z.string().optional(),
          }),
        ),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const annotations = store.batchUpdateAnnotations(args.docId, args.updates);
      return {
        content: [{ type: 'text', text: `Re-anchored ${args.updates.length} annotations` }],
        structuredContent: { annotations },
      };
    },
  );

  server.registerTool(
    'app_clear_annotations',
    {
      title: 'Clear PDF Annotations',
      description: 'App-only tool to clear resolved/outdated history or all annotations for a document.',
      inputSchema: {
        docId: z.string(),
        mode: z.enum(['resolved_and_outdated', 'all']).default('resolved_and_outdated'),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const res = store.clearAnnotations(args.docId, args.mode);
      return {
        content: [{ type: 'text', text: `Cleared ${res.removedCount} annotations` }],
        structuredContent: res,
      };
    },
  );

  server.registerTool(
    'app_add_reply',
    {
      title: 'Add Annotation Reply',
      description: 'App-only tool to append a reply to an annotation comment thread.',
      inputSchema: {
        docId: z.string(),
        annotationId: z.string(),
        text: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const annotation = store.addReply({
        docId: args.docId,
        annotationId: args.annotationId,
        text: args.text,
        author: 'user',
      });
      return {
        content: [{ type: 'text', text: `Added reply to ${annotation.id}` }],
        structuredContent: { annotation },
      };
    },
  );

  server.registerTool(
    'app_delete_annotation',
    {
      title: 'Delete PDF Annotation',
      description: 'App-only tool to remove an annotation.',
      inputSchema: {
        docId: z.string(),
        annotationId: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const deleted = store.deleteAnnotation(args.docId, args.annotationId);
      return {
        content: [{ type: 'text', text: deleted ? 'Deleted' : 'Not found' }],
        structuredContent: { deleted },
      };
    },
  );

  server.registerTool(
    'app_update_last_page',
    {
      title: 'Update Last Read Page',
      description: 'App-only tool to persist reading position.',
      inputSchema: {
        docId: z.string(),
        page: z.number().int().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      store.updateLastPage(args.docId, args.page);
      return {
        content: [{ type: 'text', text: 'OK' }],
        structuredContent: { ok: true },
      };
    },
  );

  server.registerTool(
    'app_update_view_state',
    {
      title: 'Update Reading View State',
      description: 'App-only tool to persist page, scroll offset, zoom, fitWidth, darkPaper, and cached preview thumbnail.',
      inputSchema: {
        docId: z.string(),
        page: z.number().int().min(1).optional(),
        scrollRatio: z.number().min(0).max(1).optional(),
        scale: z.number().min(0.25).max(5).optional(),
        fitWidth: z.boolean().optional(),
        darkPaper: z.boolean().optional(),
        previewDataUrl: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const { docId, ...patch } = args;
      store.updateViewState(docId, patch);
      return {
        content: [{ type: 'text', text: 'OK' }],
        structuredContent: { ok: true },
      };
    },
  );

  server.registerTool(
    'app_get_doc_hint',
    {
      title: 'Get Saved Document View Hint',
      description: 'App-only tool to quickly fetch last saved page, scroll position, zoom, disk path, and instant page preview by filename.',
      inputSchema: {
        name: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const { doc, previewDataUrl, annotations } = store.getDocHintByName(args.name);
      const qaSummaries = doc ? qaStore.getDocSummaries(doc.docId) : {};
      return {
        content: [{ type: 'text', text: doc ? `Hint for ${doc.name}` : 'No hint' }],
        structuredContent: { doc: doc ?? null, previewDataUrl: previewDataUrl ?? null, annotations, qaSummaries },
      };
    },
  );

  server.registerTool(
    'app_check_file_status',
    {
      title: 'Check PDF Disk Change Status',
      description: 'App-only lightweight stat check (<1ms) to detect recompiled/updated PDF files and annotation changes.',
      inputSchema: {
        docId: z.string(),
        path: z.string().optional(),
        name: z.string().optional(),
        size: z.number().int().min(0).optional(),
        lastMtimeMs: z.number().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const status = store.checkFileStatus(args);
      const qaRevision = qaStore.getRevision();
      return {
        content: [{ type: 'text', text: status.changed ? 'Changed' : 'Unchanged' }],
        structuredContent: { ...status, qaRevision } as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    'app_export_annotations_markdown',
    {
      title: 'Export Annotations Markdown',
      description: 'App-only tool to export all annotations as Markdown, optionally saving beside the PDF.',
      inputSchema: {
        docId: z.string(),
        saveBesidePdf: z.boolean().optional().default(false),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const markdown = store.formatAnnotationsMarkdown(args.docId);
      let savedPath: string | undefined;
      let saveError: string | undefined;
      if (args.saveBesidePdf) {
        const record = store.getDocById(args.docId);
        if (record?.path) {
          const parsed = path.parse(record.path);
          const candidatePath = path.join(parsed.dir, `${parsed.name}.annotations.md`);
          try {
            fs.writeFileSync(candidatePath, markdown, 'utf-8');
            savedPath = candidatePath;
          } catch (err) {
            saveError = err instanceof Error ? err.message : String(err);
          }
        }
      }
      return {
        content: [{ type: 'text', text: savedPath ? `Saved to ${savedPath}` : 'Generated markdown' }],
        structuredContent: { markdown, savedPath, saveError },
      };
    },
  );

  // ============================================================================
  // App-Only Literature Library Tools (for React UI Workbench)
  // ============================================================================

  server.registerTool(
    'app_lit_get_overview',
    {
      title: 'Get Literature Library Overview',
      description: 'App-only tool returning collections, tags, saved searches, counts, and filtered literature items.',
      inputSchema: {
        query: z.string().optional(),
        collectionId: z.string().optional(),
        unfiledOnly: z.boolean().optional(),
        tag: z.string().optional(),
        readStatus: LitReadStatusEnum.optional(),
        starredOnly: z.boolean().optional(),
        itemType: LitItemTypeEnum.optional(),
        yearFrom: z.string().optional(),
        yearTo: z.string().optional(),
        hasPdf: z.boolean().optional(),
        minRating: z.number().int().min(0).max(5).optional(),
        savedSearchId: z.string().optional(),
        sortBy: LitSortFieldEnum.optional(),
        sortDir: z.enum(['asc', 'desc']).optional(),
        limit: z.number().int().min(1).max(500).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const overview = libraryStore.getOverview(args);
      return {
        content: [{ type: 'text', text: `Loaded ${overview.items.length} literature items` }],
        structuredContent: overview as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    'app_lit_get_item_detail',
    {
      title: 'Get Literature Item Detail',
      description: 'App-only tool returning full item metadata, notes, and formatted citations.',
      inputSchema: {
        itemId: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const detail = libraryStore.getItemDetail(args.itemId);
      if (!detail) {
        throw new Error(`Item not found: ${args.itemId}`);
      }
      return {
        content: [{ type: 'text', text: detail.title }],
        structuredContent: { item: detail },
      };
    },
  );

  server.registerTool(
    'app_lit_add_by_input',
    {
      title: 'Add Literature from UI',
      description: 'App-only tool to ingest DOI/arXiv/URL, BibTeX/RIS, local PDF (with optional text for auto-DOI), or manual entry.',
      inputSchema: {
        identifier: z.string().optional(),
        bibtexOrRis: z.string().optional(),
        pdfPath: z.string().optional(),
        extractedText: z.string().optional(),
        title: z.string().optional(),
        itemType: LitItemTypeEnum.optional(),
        creators: z.array(LitCreatorSchema).optional(),
        year: z.string().optional(),
        publicationTitle: z.string().optional(),
        doi: z.string().optional(),
        arxivId: z.string().optional(),
        url: z.string().optional(),
        abstractNote: z.string().optional(),
        collectionIds: z.array(z.string()).optional(),
        tags: z.array(z.string()).optional(),
        downloadPdf: z.boolean().optional().default(true),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const res = await ingestLiteratureEntries({
        ...args,
        pdfPath: args.pdfPath ? normalizeInputPath(args.pdfPath) : undefined,
        copyPdf: true,
      });
      return {
        content: [{ type: 'text', text: `Added ${res.items.length} item(s)` }],
        structuredContent: res,
      };
    },
  );

  server.registerTool(
    'app_lit_update_item',
    {
      title: 'Update Literature Item from UI',
      description: 'App-only tool to update metadata, status, starred, tags, or collections.',
      inputSchema: {
        itemId: z.string(),
        title: z.string().optional(),
        itemType: LitItemTypeEnum.optional(),
        creators: z.array(LitCreatorSchema).optional(),
        year: z.string().optional(),
        publicationTitle: z.string().optional(),
        volume: z.string().optional(),
        issue: z.string().optional(),
        pages: z.string().optional(),
        publisher: z.string().optional(),
        doi: z.string().optional(),
        arxivId: z.string().optional(),
        url: z.string().optional(),
        abstractNote: z.string().optional(),
        isbn: z.string().optional(),
        issn: z.string().optional(),
        language: z.string().optional(),
        extra: z.string().optional(),
        citationKey: z.string().optional(),
        readStatus: LitReadStatusEnum.optional(),
        rating: z.number().int().min(0).max(5).optional(),
        starred: z.boolean().optional(),
        collectionIds: z.array(z.string()).optional(),
        tags: z.array(z.string()).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const { itemId, ...patch } = args;
      const item = libraryStore.updateItem(itemId, patch);
      return {
        content: [{ type: 'text', text: `Updated ${item.id}` }],
        structuredContent: { item },
      };
    },
  );

  server.registerTool(
    'app_lit_attach_pdf',
    {
      title: 'Attach PDF to Literature Item',
      description: 'App-only tool to attach and archive a local PDF to an existing literature item.',
      inputSchema: {
        itemId: z.string(),
        pdfPath: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const res = await libraryStore.attachPdfToItem(args.itemId, normalizeInputPath(args.pdfPath), true);
      return {
        content: [{ type: 'text', text: `Attached PDF to ${res.item.id}` }],
        structuredContent: res,
      };
    },
  );

  server.registerTool(
    'app_lit_delete_item',
    {
      title: 'Delete Literature Item from UI',
      description: 'App-only tool to move an item to Trash or permanently delete it.',
      inputSchema: {
        itemId: z.string(),
        permanent: z.boolean().optional().default(false),
        deletePdfFile: z.boolean().optional().default(false),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const deleted = libraryStore.deleteItem(args.itemId, {
        permanent: args.permanent,
        deletePdfFile: args.deletePdfFile,
      });
      return {
        content: [{ type: 'text', text: deleted ? 'Deleted' : 'Not found' }],
        structuredContent: { deleted },
      };
    },
  );

  server.registerTool(
    'app_lit_manage_collection',
    {
      title: 'Manage Collections from UI',
      description: 'App-only tool for collection CRUD and item membership.',
      inputSchema: {
        action: z.enum(['create', 'rename', 'move', 'delete', 'add_items', 'remove_items']),
        collectionId: z.string().optional(),
        name: z.string().optional(),
        parentId: z.string().nullable().optional(),
        itemIds: z.array(z.string()).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      if (args.action === 'create') {
        const col = libraryStore.createCollection(args.name || '新合集', args.parentId ?? null);
        return { content: [{ type: 'text', text: col.id }], structuredContent: { collection: col } };
      }
      if (!args.collectionId) throw new Error('Missing collectionId');
      if (args.action === 'rename') {
        const col = libraryStore.renameCollection(args.collectionId, args.name || '未命名');
        return { content: [{ type: 'text', text: col.id }], structuredContent: { collection: col } };
      }
      if (args.action === 'move') {
        const col = libraryStore.moveCollection(args.collectionId, args.parentId ?? null);
        return { content: [{ type: 'text', text: col.id }], structuredContent: { collection: col } };
      }
      if (args.action === 'delete') {
        const deleted = libraryStore.deleteCollection(args.collectionId);
        return { content: [{ type: 'text', text: 'OK' }], structuredContent: { deleted } };
      }
      if (args.action === 'add_items') {
        libraryStore.addItemsToCollection(args.collectionId, args.itemIds ?? []);
        return { content: [{ type: 'text', text: 'OK' }], structuredContent: { ok: true } };
      }
      libraryStore.removeItemsFromCollection(args.collectionId, args.itemIds ?? []);
      return { content: [{ type: 'text', text: 'OK' }], structuredContent: { ok: true } };
    },
  );

  server.registerTool(
    'app_lit_save_note',
    {
      title: 'Save Literature Note from UI',
      description: 'App-only tool to create or update a note on an item.',
      inputSchema: {
        itemId: z.string(),
        noteId: z.string().optional(),
        title: z.string().optional(),
        content: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const note = libraryStore.saveNote(args);
      return {
        content: [{ type: 'text', text: note.id }],
        structuredContent: { note },
      };
    },
  );

  server.registerTool(
    'app_lit_delete_note',
    {
      title: 'Delete Literature Note from UI',
      description: 'App-only tool to delete a note.',
      inputSchema: {
        noteId: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const deleted = libraryStore.deleteNote(args.noteId);
      return {
        content: [{ type: 'text', text: deleted ? 'Deleted' : 'Not found' }],
        structuredContent: { deleted },
      };
    },
  );

  server.registerTool(
    'app_lit_export_citations',
    {
      title: 'Export Citations from UI',
      description: 'App-only tool to export BibTeX or formatted references.',
      inputSchema: {
        format: CitationFormatEnum.default('bibtex'),
        itemIds: z.array(z.string()).optional(),
        collectionId: z.string().optional(),
        saveToPath: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const res = libraryStore.exportCitations({
        itemIds: args.itemIds,
        collectionId: args.collectionId,
        format: args.format as CitationFormat,
        saveToPath: args.saveToPath ? normalizeInputPath(args.saveToPath) : undefined,
      });
      return {
        content: [{ type: 'text', text: `Exported ${res.count}` }],
        structuredContent: res,
      };
    },
  );

  server.registerTool(
    'app_lit_import_zotero',
    {
      title: 'Import Zotero Library from UI',
      description: 'App-only tool to import collections, items, notes, PDFs, and annotations from local Zotero SQLite.',
      inputSchema: {
        zoteroDbPath: z.string().optional(),
        copyPdfs: z.boolean().optional().default(true),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const res = await importFromZoteroSqlite({
        zoteroDbPath: args.zoteroDbPath ? normalizeInputPath(args.zoteroDbPath) : undefined,
        libraryStore,
        pdfStore: store,
        copyPdfs: args.copyPdfs,
      });
      return {
        content: [{ type: 'text', text: `Imported ${res.itemsImported} items` }],
        structuredContent: res as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    'app_lit_set_library_root',
    {
      title: 'Set Literature Library Folder',
      description: 'App-only tool to change and optionally migrate the independent literature library directory.',
      inputSchema: {
        libraryRoot: z.string(),
        migrateExisting: z.boolean().optional().default(true),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const config = libraryStore.setLibraryRoot(normalizeInputPath(args.libraryRoot), args.migrateExisting);
      return {
        content: [{ type: 'text', text: `Library root set to ${config.libraryRoot}` }],
        structuredContent: { config },
      };
    },
  );

  server.registerTool(
    'app_lit_batch_update',
    {
      title: 'Batch Update Literature Items from UI',
      description: 'App-only tool for multi-select batch updates.',
      inputSchema: {
        itemIds: z.array(z.string()).min(1),
        addCollectionIds: z.array(z.string()).optional(),
        removeCollectionIds: z.array(z.string()).optional(),
        addTags: z.array(z.string()).optional(),
        removeTags: z.array(z.string()).optional(),
        readStatus: LitReadStatusEnum.optional(),
        starred: z.boolean().optional(),
        trash: z.boolean().optional(),
        restore: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const { itemIds, ...patch } = args;
      const res = libraryStore.batchUpdateItems(itemIds, patch);
      return {
        content: [{ type: 'text', text: `Updated ${res.updatedCount}` }],
        structuredContent: res,
      };
    },
  );

  server.registerTool(
    'app_lit_trash_action',
    {
      title: 'Trash Actions from UI',
      description: 'App-only tool to list, restore, or empty trashed items.',
      inputSchema: {
        action: z.enum(['list', 'restore', 'empty']),
        itemIds: z.array(z.string()).optional(),
        deletePdfFiles: z.boolean().optional().default(false),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      if (args.action === 'list') {
        const items = libraryStore.listTrash();
        return { content: [{ type: 'text', text: `${items.length}` }], structuredContent: { items } };
      }
      if (args.action === 'restore') {
        const res = libraryStore.batchUpdateItems(args.itemIds ?? [], { restore: true });
        return { content: [{ type: 'text', text: `${res.updatedCount}` }], structuredContent: res };
      }
      const removedCount = libraryStore.emptyTrash(args.deletePdfFiles);
      return { content: [{ type: 'text', text: `${removedCount}` }], structuredContent: { removedCount } };
    },
  );

  server.registerTool(
    'app_lit_find_duplicates',
    {
      title: 'Find Duplicate Items from UI',
      description: 'App-only tool returning duplicate groups.',
      inputSchema: {},
      _meta: APP_ONLY_META,
    },
    async () => {
      const groups = libraryStore.findDuplicates();
      return { content: [{ type: 'text', text: `${groups.length}` }], structuredContent: { groups } };
    },
  );

  server.registerTool(
    'app_lit_merge_items',
    {
      title: 'Merge Duplicate Items from UI',
      description: 'App-only tool to merge duplicates into keepId.',
      inputSchema: {
        keepId: z.string(),
        mergeIds: z.array(z.string()).min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const item = libraryStore.mergeItems(args.keepId, args.mergeIds);
      return { content: [{ type: 'text', text: item.id }], structuredContent: { item } };
    },
  );

  server.registerTool(
    'app_lit_manage_attachments',
    {
      title: 'Manage Item Attachments from UI',
      description: 'App-only tool for multiple attachments per item.',
      inputSchema: {
        action: z.enum(['list', 'add', 'remove', 'set_primary']),
        itemId: z.string().optional(),
        attachmentId: z.string().optional(),
        kind: z.enum(['pdf', 'file', 'link']).optional(),
        path: z.string().optional(),
        url: z.string().optional(),
        title: z.string().optional(),
        setPrimary: z.boolean().optional(),
        deleteFile: z.boolean().optional().default(false),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      if (args.action === 'list') {
        if (!args.itemId) throw new Error('Missing itemId');
        const attachments = libraryStore.listAttachments(args.itemId);
        return { content: [{ type: 'text', text: `${attachments.length}` }], structuredContent: { attachments } };
      }
      if (args.action === 'add') {
        if (!args.itemId) throw new Error('Missing itemId');
        const res = await libraryStore.addAttachment({
          itemId: args.itemId,
          kind: args.kind ?? (args.url ? 'link' : 'pdf'),
          path: args.path ? normalizeInputPath(args.path) : undefined,
          url: args.url,
          title: args.title,
          copyFile: true,
          setPrimary: args.setPrimary,
        });
        return { content: [{ type: 'text', text: res.attachment.id }], structuredContent: res };
      }
      if (args.action === 'set_primary') {
        if (!args.itemId || !args.attachmentId) throw new Error('Missing itemId or attachmentId');
        const item = libraryStore.setPrimaryAttachment(args.itemId, args.attachmentId);
        return { content: [{ type: 'text', text: item.id }], structuredContent: { item } };
      }
      if (!args.attachmentId) throw new Error('Missing attachmentId');
      const removed = libraryStore.removeAttachment(args.attachmentId, args.deleteFile);
      return { content: [{ type: 'text', text: 'OK' }], structuredContent: { removed } };
    },
  );

  server.registerTool(
    'app_lit_manage_relations',
    {
      title: 'Manage Related Items from UI',
      description: 'App-only tool for adding/removing related papers.',
      inputSchema: {
        action: z.enum(['list', 'add', 'remove']),
        itemId: z.string(),
        relatedItemId: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      if (args.action === 'add' && args.relatedItemId) {
        libraryStore.addRelation(args.itemId, args.relatedItemId);
      } else if (args.action === 'remove' && args.relatedItemId) {
        libraryStore.removeRelation(args.itemId, args.relatedItemId);
      }
      const relatedItems = libraryStore.getRelatedItems(args.itemId);
      return { content: [{ type: 'text', text: `${relatedItems.length}` }], structuredContent: { relatedItems } };
    },
  );

  server.registerTool(
    'app_lit_manage_saved_search',
    {
      title: 'Manage Saved Searches from UI',
      description: 'App-only tool for saved smart searches.',
      inputSchema: {
        action: z.enum(['list', 'save', 'delete']),
        savedSearchId: z.string().optional(),
        name: z.string().optional(),
        criteria: LitSearchCriteriaSchema.optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      if (args.action === 'list') {
        const savedSearches = libraryStore.listSavedSearches();
        return { content: [{ type: 'text', text: `${savedSearches.length}` }], structuredContent: { savedSearches } };
      }
      if (args.action === 'delete') {
        if (!args.savedSearchId) throw new Error('Missing savedSearchId');
        const deleted = libraryStore.deleteSavedSearch(args.savedSearchId);
        return { content: [{ type: 'text', text: 'OK' }], structuredContent: { deleted } };
      }
      const savedSearch = libraryStore.saveSavedSearch({
        id: args.savedSearchId,
        name: args.name || '智能搜索',
        criteria: args.criteria ?? {},
      });
      return { content: [{ type: 'text', text: savedSearch.id }], structuredContent: { savedSearch } };
    },
  );

  server.registerTool(
    'app_lit_set_fulltext',
    {
      title: 'Set PDF Fulltext Index from UI',
      description: 'App-only tool storing extracted PDF text into FTS5 index.',
      inputSchema: {
        itemId: z.string(),
        fulltext: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const item = libraryStore.setItemFulltext(args.itemId, args.fulltext);
      return { content: [{ type: 'text', text: item.id }], structuredContent: { item } };
    },
  );

  server.registerTool(
    'app_lit_get_by_doc_id',
    {
      title: 'Get Linked Literature Item by PDF Doc ID',
      description: 'App-only tool for Reader <-> Library integration.',
      inputSchema: {
        docId: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      let item = libraryStore.getItemByDocId(args.docId);
      if (!item) {
        const links = texTranslationStore.getTexLinksForDoc(args.docId);
        if (links.originalDocId) {
          item = libraryStore.getItemByDocId(links.originalDocId);
        }
        if (!item && links.originalPdfPath) {
          item = libraryStore.findItemByPdfPath(links.originalPdfPath);
        }
      }
      return {
        content: [{ type: 'text', text: item ? item.id : 'none' }],
        structuredContent: { item: item ?? null },
      };
    },
  );

  const pendingPdfUploads = new Map<string, { tempDir: string; filePath: string; fileName: string }>();

  server.registerTool(
    'app_lit_upload_pdf_chunk',
    {
      title: 'Upload PDF Chunk for Sandboxed Drag-Drop Import',
      description: 'App-only tool receiving base64 chunks of a dropped PDF file.',
      inputSchema: {
        uploadId: z.string().optional(),
        fileName: z.string().optional(),
        dataBase64: z.string(),
        isFirst: z.boolean().optional().default(false),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      let uploadId = args.uploadId;
      if (!uploadId || args.isFirst) {
        uploadId = crypto.randomBytes(8).toString('hex');
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lit-upload-'));
        const safeName = path.basename(args.fileName || 'uploaded.pdf').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_') || 'uploaded.pdf';
        const filePath = path.join(tempDir, safeName);
        pendingPdfUploads.set(uploadId, { tempDir, filePath, fileName: safeName });
      }
      const entry = pendingPdfUploads.get(uploadId);
      if (!entry) throw new Error('Invalid uploadId');
      const chunk = Buffer.from(args.dataBase64, 'base64');
      fs.appendFileSync(entry.filePath, chunk);
      return {
        content: [{ type: 'text', text: uploadId }],
        structuredContent: { uploadId },
      };
    },
  );

  server.registerTool(
    'app_lit_finish_pdf_upload',
    {
      title: 'Finish Sandboxed PDF Upload & Ingest',
      description: 'App-only tool finalizing chunked PDF upload, extracting DOI/arXiv metadata, archiving, and indexing fulltext.',
      inputSchema: {
        uploadId: z.string(),
        extractedText: z.string().optional(),
        fulltext: z.string().optional(),
        collectionIds: z.array(z.string()).optional(),
        tags: z.array(z.string()).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const entry = pendingPdfUploads.get(args.uploadId);
      if (!entry) throw new Error('Upload session not found or already completed');
      pendingPdfUploads.delete(args.uploadId);
      try {
        const res = await ingestLiteratureEntries({
          pdfPath: entry.filePath,
          extractedText: args.extractedText,
          collectionIds: args.collectionIds,
          tags: args.tags,
          copyPdf: true,
        });
        if (args.fulltext?.trim() && res.items[0]) {
          res.items[0] = libraryStore.setItemFulltext(res.items[0].id, args.fulltext);
        }
        return {
          content: [{ type: 'text', text: `Ingested ${res.items.length} item(s)` }],
          structuredContent: res,
        };
      } finally {
        fs.rmSync(entry.tempDir, { recursive: true, force: true });
      }
    },
  );

  // ============================================================================
  // App-Only Highlight AI Q&A & Configurable Database Tools
  // ============================================================================

  const QaModelProfileSchema = z.object({
    id: z.string(),
    name: z.string().min(1),
    provider: z.enum(['openai-compatible', 'gemini', 'anthropic']),
    baseUrl: z.string().min(1),
    apiKey: z.string().default(''),
    model: z.string().min(1),
    systemPrompt: z.string().optional(),
    temperature: z.number().min(0).max(2).optional(),
  });

  server.registerTool(
    'app_get_qa_threads',
    {
      title: 'Get PDF Highlight Q&A Threads',
      description: 'App-only tool returning multi-turn Q&A threads from the configurable Q&A SQLite database.',
      inputSchema: {
        docId: z.string().optional(),
        annotationId: z.string().optional(),
        query: z.string().optional(),
        limit: z.number().int().min(1).max(300).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const cleanDocId = args.docId ? store.resolveLatestDocId(args.docId) : undefined;
      const threads = qaStore.listThreads({
        docId: cleanDocId,
        annotationId: args.annotationId,
        query: args.query,
        limit: args.limit,
      });
      const summaries = cleanDocId ? qaStore.getDocSummaries(cleanDocId) : {};
      let snapshotDataUrl: string | undefined;
      if (cleanDocId && args.annotationId) {
        const b64 = store.readSnapshotBase64(cleanDocId, args.annotationId);
        if (b64) snapshotDataUrl = `data:image/png;base64,${b64}`;
      }
      return {
        content: [{ type: 'text', text: `Loaded ${threads.length} Q&A thread(s)` }],
        structuredContent: { threads, summaries, snapshotDataUrl: snapshotDataUrl ?? null },
      };
    },
  );

  server.registerTool(
    'app_ask_qa',
    {
      title: 'Ask AI About Highlight or Area Box',
      description:
        'App-only tool to append a question to a highlight/area multi-turn Q&A thread and either record AGY chat dispatch or call a configured custom LLM API.',
      inputSchema: {
        docId: z.string(),
        docName: z.string().optional(),
        docPath: z.string().optional(),
        annotationId: z.string(),
        page: z.number().int().min(1),
        quote: z.string().optional(),
        context: z.string().optional(),
        section: z.string().optional(),
        hasSnapshot: z.boolean().optional(),
        question: z.string().min(1),
        mode: z.enum(['agy_session', 'custom_api', 'record_only']),
        profileId: z.string().optional(),
        sessionLabel: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const cleanDocId = store.resolveLatestDocId(args.docId);
      const rec = store.getDocById(cleanDocId);
      const profile = qaStore.getActiveProfile(args.profileId);

      const sessionScope =
        args.mode === 'agy_session'
          ? 'agy_session'
          : args.mode === 'custom_api'
            ? 'custom_api'
            : 'default_db';
      const sessionLabel =
        args.sessionLabel?.trim() ||
        (args.mode === 'agy_session'
          ? '当前 AGY 会话'
          : args.mode === 'custom_api'
            ? `自定义模型 (${profile?.name || 'API'})`
            : '统一默认问答库');

      const thread = qaStore.upsertThread({
        docId: cleanDocId,
        docName: args.docName || rec?.name || cleanDocId,
        docPath: args.docPath ?? rec?.path,
        annotationId: args.annotationId,
        page: args.page,
        quote: args.quote,
        context: args.context,
        section: args.section,
        hasSnapshot: args.hasSnapshot,
        sessionScope,
        sessionLabel,
        model: args.mode === 'custom_api' ? profile?.model : 'Antigravity',
      });

      const sourceMode = args.mode === 'custom_api' ? 'custom_api' : args.mode === 'agy_session' ? 'agy_chat' : 'manual';
      const userMsg = qaStore.appendMessage({
        threadId: thread.id,
        role: 'user',
        content: args.question.trim(),
        sourceMode,
        status: args.mode === 'custom_api' ? 'done' : 'pending_reply',
      });

      let assistantMsg: ReturnType<typeof qaStore.appendMessage> | undefined;
      if (args.mode === 'custom_api') {
        if (!profile) {
          assistantMsg = qaStore.appendMessage({
            threadId: thread.id,
            role: 'assistant',
            content: '尚未配置自定义模型，请点击右上角齿轮添加 API 配置。',
            sourceMode: 'custom_api',
            status: 'error',
            errorText: 'No custom model profile configured',
          });
        } else {
          try {
            const snapshotBase64 = args.hasSnapshot ? store.readSnapshotBase64(cleanDocId, args.annotationId) : null;
            const answer = await qaStore.invokeCustomModel({
              profile,
              thread,
              history: thread.messages,
              question: args.question.trim(),
              snapshotBase64,
            });
            assistantMsg = qaStore.appendMessage({
              threadId: thread.id,
              role: 'assistant',
              content: answer,
              model: `${profile.name} (${profile.model})`,
              sourceMode: 'custom_api',
              status: 'done',
            });
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            assistantMsg = qaStore.appendMessage({
              threadId: thread.id,
              role: 'assistant',
              content: `调用自定义模型失败：${errMsg}`,
              model: profile.model,
              sourceMode: 'custom_api',
              status: 'error',
              errorText: errMsg,
            });
          }
        }
      }

      const updatedThread =
        qaStore.listThreads({ docId: cleanDocId, annotationId: args.annotationId, limit: 1 })[0] ?? thread;
      const summary = qaStore.getDocSummaries(cleanDocId)[args.annotationId];
      return {
        content: [{ type: 'text', text: `Q&A updated on ${args.annotationId}` }],
        structuredContent: {
          thread: updatedThread,
          userMessage: userMsg,
          assistantMessage: assistantMsg ?? null,
          summary: summary ?? null,
        },
      };
    },
  );

  server.registerTool(
    'app_delete_qa_message',
    {
      title: 'Delete PDF Q&A Message or Clear Thread',
      description: 'App-only tool to delete a Q&A message or clear a highlight Q&A thread.',
      inputSchema: {
        docId: z.string(),
        annotationId: z.string(),
        messageId: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const cleanDocId = store.resolveLatestDocId(args.docId);
      const ok = args.messageId
        ? qaStore.deleteMessage(args.messageId)
        : qaStore.clearThread(cleanDocId, args.annotationId);
      const thread = qaStore.listThreads({ docId: cleanDocId, annotationId: args.annotationId, limit: 1 })[0] ?? null;
      const summaries = qaStore.getDocSummaries(cleanDocId);
      return {
        content: [{ type: 'text', text: ok ? 'Deleted' : 'Not found' }],
        structuredContent: { ok, thread, summaries },
      };
    },
  );

  server.registerTool(
    'app_get_qa_settings',
    {
      title: 'Get PDF Q&A Database & Model Settings',
      description: 'App-only tool returning configurable SQLite DB path and custom model profiles.',
      inputSchema: {},
      _meta: APP_ONLY_META,
    },
    async () => {
      const settings = qaStore.getSettings();
      return {
        content: [{ type: 'text', text: `Q&A DB: ${settings.resolvedDbPath}` }],
        structuredContent: { settings },
      };
    },
  );

  server.registerTool(
    'app_save_qa_settings',
    {
      title: 'Save PDF Q&A Database & Model Settings',
      description: 'App-only tool updating custom Q&A SQLite database path, ask mode, and custom model profiles.',
      inputSchema: {
        qaDbPath: z.string().optional(),
        askMode: z.enum(['auto', 'agy_session', 'custom_api']).optional(),
        activeProfileId: z.string().optional(),
        defaultSystemPrompt: z.string().optional(),
        profiles: z.array(QaModelProfileSchema).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const settings = qaStore.saveSettings(args);
      return {
        content: [{ type: 'text', text: `Saved Q&A settings (${settings.resolvedDbPath})` }],
        structuredContent: { settings },
      };
    },
  );

  server.registerTool(
    'app_test_qa_profile',
    {
      title: 'Test Custom Q&A Model Connection',
      description: 'App-only tool to send a tiny probe request to verify a custom LLM profile works.',
      inputSchema: {
        profile: QaModelProfileSchema,
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const res = await qaStore.testProfileConnection(args.profile);
      return {
        content: [{ type: 'text', text: res.ok ? `OK (${res.latencyMs}ms)` : `Failed: ${res.error}` }],
        structuredContent: res,
      };
    },
  );

  // ============================================================================
  // Bilingual Translation Tools (Side-by-Side Reader & Selection Translate)
  // ============================================================================

  const TranslateTargetLangEnum = z.enum(['zh-CN', 'en']);
  const TranslateEngineEnum = z.enum(['auto', 'custom_api', 'free_mt']);

  server.registerTool(
    'save_pdf_translation',
    {
      title: 'Save Bilingual PDF Translation',
      description:
        'Save translated paragraph(s) back into the PDF Reader bilingual translation cache (typically in response to a [PDF-TRANSLATE docId=... page=...] request from the user).',
      inputSchema: {
        docId: z.string().describe('PDF document ID.'),
        page: z.number().int().min(1).describe('1-based page number.'),
        targetLang: TranslateTargetLangEnum.optional().default('zh-CN'),
        items: z
          .array(
            z.object({
              segmentId: z.string(),
              sourceText: z.string(),
              translatedText: z.string(),
            }),
          )
          .min(1),
      },
    },
    async (args) => {
      const saved = translationStore.saveManualTranslations({
        docId: args.docId,
        page: args.page,
        targetLang: args.targetLang,
        items: args.items,
      });
      return {
        content: [
          {
            type: 'text',
            text: `已将 ${saved.length} 段双语译文写入第 ${args.page} 页缓存。`,
          },
        ],
        structuredContent: { entries: saved, count: saved.length },
      };
    },
  );

  server.registerTool(
    'app_get_page_translations',
    {
      title: 'Get Cached Bilingual Page Translations',
      description: 'App-only tool to load cached paragraph translations for a PDF page.',
      inputSchema: {
        docId: z.string(),
        page: z.number().int().min(1),
        targetLang: TranslateTargetLangEnum.optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const entries = translationStore.getPageTranslations(args.docId, args.page, args.targetLang ?? 'zh-CN');
      return {
        content: [{ type: 'text', text: `Loaded ${entries.length} cached segments` }],
        structuredContent: { entries },
      };
    },
  );

  server.registerTool(
    'app_translate_segments',
    {
      title: 'Translate PDF/Markdown Segments',
      description: 'App-only tool to translate selected text, image snapshot, or page paragraphs into bilingual entries with SQLite cache.',
      inputSchema: {
        docId: z.string(),
        page: z.number().int().min(1),
        segments: z
          .array(
            z.object({
              segmentId: z.string(),
              text: z.string(),
              rect: NormalizedRectSchema.optional(),
            }),
          )
          .min(1)
          .max(40),
        targetLang: TranslateTargetLangEnum.optional(),
        engine: TranslateEngineEnum.optional(),
        profileId: z.string().optional(),
        forceRefresh: z.boolean().optional(),
        snapshotBase64: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const res = await translationStore.translateSegments({
        docId: args.docId,
        page: args.page,
        segments: args.segments,
        targetLang: args.targetLang,
        engine: args.engine,
        profileId: args.profileId,
        forceRefresh: args.forceRefresh,
        snapshotBase64: args.snapshotBase64,
      });
      return {
        content: [
          {
            type: 'text',
            text: `Translated ${res.entries.length} segments via ${res.engineUsed}`,
          },
        ],
        structuredContent: res as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    'app_clear_page_translations',
    {
      title: 'Clear Cached Bilingual Translations',
      description: 'App-only tool to clear cached translations for a page or document.',
      inputSchema: {
        docId: z.string(),
        page: z.number().int().min(1).optional(),
        targetLang: TranslateTargetLangEnum.optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const cleared = translationStore.clearPageTranslations(args.docId, args.page, args.targetLang);
      return {
        content: [{ type: 'text', text: `Cleared ${cleared} cached translation segments` }],
        structuredContent: { cleared },
      };
    },
  );

  const TexCompileModeEnum = z.enum(['bilingual', 'replace']);
  const TexEngineEnum = z.enum(['auto', 'custom_api', 'free_mt']);
  const FigureTextModeEnum = z.enum(['keep', 'annotate', 'redraw']);

  server.registerTool(
    'save_pdf_tex_translation',
    {
      title: 'Save Translated TeX Segments & Compile Native PDF',
      description:
        'Save AI-translated TeX segments for a prepared [PDF-TEX-TRANSLATE jobId=... mode=...] job, re-inject them into the original/reverse TeX source preserving all [[TEX_k]] math/citation placeholders, and compile into a genuine native Chinese/Bilingual PDF via XeLaTeX.',
      inputSchema: {
        jobId: z.string().describe('Prepared TeX translation job ID from [PDF-TEX-TRANSLATE jobId=...].'),
        mode: TexCompileModeEnum.optional().default('bilingual'),
        figureTextMode: FigureTextModeEnum.optional(),
        saveAlongsidePdf: z.boolean().optional().default(false),
        items: z
          .array(
            z.object({
              index: z.number().int().min(0).optional(),
              segmentId: z.string().optional(),
              translatedText: z.string(),
            }),
          )
          .min(1),
      },
    },
    async (args) => {
      const res = await texTranslationStore.saveManualTexTranslationsAndCompile({
        jobId: args.jobId,
        mode: args.mode,
        figureTextMode: args.figureTextMode,
        saveAlongsidePdf: args.saveAlongsidePdf,
        items: args.items,
      });
      return {
        content: [
          {
            type: 'text',
            text: `已通过 XeLaTeX 成功编译原生译文 PDF（共 ${res.pageCount} 页）：${res.pdfPath}\n源码路径：${res.texPath}`,
          },
        ],
        structuredContent: res as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    'app_inspect_tex_source',
    {
      title: 'Inspect PDF LaTeX / arXiv Source Availability',
      description: 'App-only tool to inspect whether an arXiv ID or sibling .tex exists for native TeX translation, or whether PyMuPDF reverse-to-TeX will be used.',
      inputSchema: {
        docId: z.string().optional(),
        pdfPath: z.string().optional(),
        arxivIdOverride: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const info = await texTranslationStore.inspectSource(args);
      return {
        content: [{ type: 'text', text: `SourceType: ${info.sourceType}` }],
        structuredContent: info as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    'app_get_latest_tex_build',
    {
      title: 'Get Latest Compiled Native Translated PDF for Document',
      description: 'App-only tool to fetch the latest compiled native translated/bilingual PDF metadata and original/translated links for a document.',
      inputSchema: {
        docId: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const links = texTranslationStore.getTexLinksForDoc(args.docId);
      return {
        content: [{ type: 'text', text: links.latest ? links.latest.pdfPath : 'none' }],
        structuredContent: { latest: links.latest, links } as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    'app_prepare_tex_translate',
    {
      title: 'Prepare Native TeX Translation Job',
      description: 'App-only tool to extract arXiv/local TeX source (or reverse PDF into .tex via PyMuPDF) and return uncached segments for AI translation.',
      inputSchema: {
        docId: z.string(),
        arxivIdOverride: z.string().optional(),
        pages: z.string().optional(),
        targetLang: TranslateTargetLangEnum.optional(),
        figureTextMode: FigureTextModeEnum.optional(),
        forceRefresh: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const prep = await texTranslationStore.prepareTexJob(args);
      return {
        content: [{ type: 'text', text: `Prepared ${prep.jobId} (${prep.segmentCount} segments)` }],
        structuredContent: prep as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    'app_run_tex_translate',
    {
      title: 'Extract/Reverse TeX, Translate, and Compile Native PDF',
      description: 'App-only tool to run end-to-end TeX extraction/reconstruction, translation (Custom LLM API or Google GTX), and XeLaTeX native PDF compilation.',
      inputSchema: {
        docId: z.string(),
        mode: TexCompileModeEnum.optional().default('bilingual'),
        targetLang: TranslateTargetLangEnum.optional(),
        engine: TexEngineEnum.optional().default('auto'),
        profileId: z.string().optional(),
        arxivIdOverride: z.string().optional(),
        pages: z.string().optional(),
        figureTextMode: FigureTextModeEnum.optional(),
        forceRefresh: z.boolean().optional(),
        saveAlongsidePdf: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const res = await texTranslationStore.runAutoTranslateAndCompile({
        docId: args.docId,
        mode: args.mode,
        targetLang: args.targetLang,
        engine: args.engine,
        profileId: args.profileId,
        arxivIdOverride: args.arxivIdOverride,
        pages: args.pages,
        figureTextMode: args.figureTextMode,
        forceRefresh: args.forceRefresh,
        saveAlongsidePdf: args.saveAlongsidePdf,
      });
      return {
        content: [
          {
            type: 'text',
            text: `Compiled native PDF (${res.pageCount} pages): ${res.pdfPath}`,
          },
        ],
        structuredContent: res as unknown as Record<string, unknown>,
      };
    },
  );

  const PageLayoutEnum = z.enum(['single', 'double', 'double-cover']);
  const FitModeEnum = z.enum(['width', 'page', 'manual']);
  const CanvasQualityEnum = z.enum(['standard', 'high']);

  server.registerTool(
    'app_get_reader_settings',
    {
      title: 'Get Unified Reader Settings',
      description: 'App-only tool returning unified reading, translation, and cache preferences.',
      inputSchema: {},
      _meta: APP_ONLY_META,
    },
    async () => {
      const settings = store.getReaderSettings();
      return {
        content: [{ type: 'text', text: JSON.stringify(settings) }],
        structuredContent: { settings } as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    'app_save_reader_settings',
    {
      title: 'Save Unified Reader Settings',
      description: 'App-only tool to persist reading layout, fit mode, zoom, translation, and figure text settings.',
      inputSchema: {
        pageLayout: PageLayoutEnum.optional(),
        fitMode: FitModeEnum.optional(),
        defaultScale: z.number().min(0.45).max(3.0).optional(),
        darkPaper: z.boolean().optional(),
        autoReload: z.boolean().optional(),
        canvasQuality: CanvasQualityEnum.optional(),
        maxActivePages: z.number().int().min(2).max(8).optional(),
        openPdfTarget: z.enum(['inner-tab', 'host-tab']).optional(),
        defaultTranslateMode: TexCompileModeEnum.optional(),
        defaultTranslateEngine: TranslateEngineEnum.optional(),
        figureTextMode: FigureTextModeEnum.optional(),
        defaultSaveAlongside: z.boolean().optional(),
        autoLinkTranslatedPdf: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      const settings = store.saveReaderSettings(args);
      return {
        content: [{ type: 'text', text: 'Saved reader settings' }],
        structuredContent: { settings } as unknown as Record<string, unknown>,
      };
    },
  );

  server.registerTool(
    'app_clear_cache',
    {
      title: 'Clear Transient Preview & TeX Job Cache',
      description: 'App-only tool to clear transient page previews and temporary TeX job build folders without deleting annotations or translated PDFs.',
      inputSchema: {},
      _meta: APP_ONLY_META,
    },
    async () => {
      const stats = store.clearTransientCache();
      return {
        content: [{ type: 'text', text: `Cleared ${stats.previewsRemoved} previews, ${stats.texJobsRemoved} temp TeX jobs` }],
        structuredContent: stats as unknown as Record<string, unknown>,
      };
    },
  );

  return server;
}

async function main() {
  const options = resolveCoreOptions();
  if (process.platform !== 'win32' || process.argv.includes('--stdio-direct')) {
    const core = createCore(options);
    await createMcpServer(core, options.pluginRoot).connect(new StdioServerTransport());
    setTimeout(() => void core.warmUp(), 30).unref();
    return;
  }
  if (!process.argv.includes('--core-service')) {
    await proxyStdio(options, process.argv.slice(1), process.argv.includes('--mcp-agent') ? 'agent' : 'reader');
    return;
  }
  await serveCorePipe(options, () => {
    const core = createCore(options);
    setTimeout(() => void core.warmUp(), 30).unref();
    return (socket, profile) => {
      const transport = new StdioServerTransport(socket, socket, { maxBufferSize: 64 * 1024 * 1024 });
      socket.once('close', () => void transport.close());
      let server: McpServer;
      if (profile === 'agent') {
        server = new McpServer({ name: 'pdf-reader', version: '2.0.0-claude' });
        registerLiteratureTools({ server, ...core, importFromZoteroSqlite });
        registerAnnotationTools({ server, ...core });
      } else {
        server = createMcpServer(core, options.pluginRoot);
      }
      void server.connect(transport).then(() => socket.resume(), () => socket.destroy());
    };
  });
  process.send?.('ready');
}

main().catch((error) => {
  const code = (error as NodeJS.ErrnoException)?.code;
  if (process.argv.includes('--core-service') && (code === 'EADDRINUSE' || code === 'EACCES')) return;
  console.error('[pdf-reader MCP server]', error);
  process.exitCode = 1;
});
