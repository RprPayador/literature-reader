import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps/app-with-deps';
import type {
  AnnotationColor,
  AnnotationStatus,
  AnnotationStyle,
  CitationFormat,
  FileWatchStatus,
  LitAttachment,
  LitCollection,
  LitCreator,
  LitDuplicateGroup,
  LitImportZoteroResult,
  LitItem,
  LitItemDetail,
  LitItemType,
  LitLibraryConfig,
  LitNote,
  LitOverviewResult,
  LitReadStatus,
  LitRelatedItem,
  LitSavedSearch,
  LitSearchCriteria,
  LitSortField,
  NormalizedRect,
  OpenPdfTab,
  OpenPdfToolResult,
  PdfAnnotation,
  PdfBootstrapPayload,
  PdfDocumentRecord,
  QaAskRouteMode,
  QaMessage,
  QaModelProfile,
  QaSettings,
  QaThread,
  QaThreadSummary,
  BilingualSegmentInput,
  BilingualTranslationEntry,
  FigureTextMode,
  ReaderPreferences,
  TexCompileMode,
  TexInspectResult,
  TexLinksSummary,
  TexPrepareResult,
  TexTranslateBuildResult,
  TranslateEngineMode,
  TranslateTargetLang,
  WorkspacePdfEntry,
} from '../../src/types.js';
import { toFileUri } from './tabState.js';
import { detectReaderHost } from './readerHost.js';

export interface HostCapabilitiesSummary {
  connected: boolean;
  canUpdateModelContext: boolean;
  canSendMessage: boolean;
  canOpenLinks: boolean;
  canCallServerTools: boolean;
  supportsResourceLinks: boolean;
}

export interface BrowseDirectoryResult {
  currentDir: string;
  parentDir: string | null;
  directories: { name: string; path: string }[];
  pdfs: WorkspacePdfEntry[];
  quickRoots: { name: string; path: string }[];
}

export interface WorkspaceScanResult {
  rootDir: string;
  availableRoots: string[];
  source?: 'explicit' | 'mcp_roots' | 'hook' | 'none';
  updatedAt?: number;
  entries: WorkspacePdfEntry[];
}

export interface WorkspaceTextFileResult {
  path: string;
  name: string;
  content: string;
  size: number;
  mtimeMs: number;
  docId?: string;
  annotations?: PdfAnnotation[];
}

export interface PdfChunkResult {
  dataBase64: string;
  offset: number;
  bytesRead: number;
  totalSize: number;
  hasMore: boolean;
}

export type BridgeEventHandlers = {
  onToolInput?: (args: Record<string, unknown>) => void;
  onToolResult?: (result: OpenPdfToolResult, isError?: boolean, errorText?: string) => void;
  onCapabilitiesChange?: (caps: HostCapabilitiesSummary) => void;
  onThemeChange?: (theme: 'light' | 'dark') => void;
};

export class AbortLoadError extends Error {
  constructor(message = 'Load aborted by newer request') {
    super(message);
    this.name = 'AbortLoadError';
  }
}

/**
 * Concurrency semaphore keeping <= 3 in-flight `tools/call` requests at any time,
 * staying strictly beneath Antigravity's 4 concurrent calls/view cap.
 */
class Semaphore {
  private active = 0;
  private queue: (() => void)[] = [];
  constructor(private readonly maxConcurrency: number) {}

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.active >= this.maxConcurrency) {
      await new Promise<void>((resolve) => this.queue.push(resolve));
    }
    this.active++;
    try {
      return await task();
    } finally {
      this.active--;
      const next = this.queue.shift();
      if (next) next();
    }
  }
}

export function base64ToUint8Array(base64: string): Uint8Array {
  // Fast path: avoid allocating a multi-megabyte regex copy when payload has no whitespace
  const cleaned =
    base64.indexOf('\n') === -1 && base64.indexOf('\r') === -1 && base64.indexOf(' ') === -1
      ? base64
      : base64.replace(/\s+/g, '');
  const u8Ctor = Uint8Array as unknown as { fromBase64?: (s: string) => Uint8Array };
  if (typeof u8Ctor.fromBase64 === 'function') {
    try {
      return u8Ctor.fromBase64(cleaned);
    } catch {
      // Fallback to atob below
    }
  }
  const binary = atob(cleaned);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function extractResultText(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content
    .map((c) => (c && typeof c === 'object' && 'text' in c && typeof (c as { text?: unknown }).text === 'string'
      ? (c as { text: string }).text
      : ''))
    .filter(Boolean)
    .join('\n');
}

export class McpBridge {
  private app: App | null = null;
  private readonly readerHost = detectReaderHost();
  private localInit?: Promise<HostCapabilitiesSummary>;
  private localHandlers?: BridgeEventHandlers;
  private semaphore = new Semaphore(3);
  private connected = false;
  private readyResolved = false;
  private resolveReady!: () => void;
  private readyPromise: Promise<void>;
  private caps: HostCapabilitiesSummary = {
    connected: false,
    canUpdateModelContext: false,
    canSendMessage: false,
    canOpenLinks: false,
    canCallServerTools: false,
    supportsResourceLinks: false,
  };

  constructor() {
    this.readyPromise = new Promise<void>((resolve) => {
      this.resolveReady = () => {
        if (!this.readyResolved) {
          this.readyResolved = true;
          resolve();
        }
      };
    });
  }

  async init(handlers: BridgeEventHandlers): Promise<HostCapabilitiesSummary> {
    if (this.readerHost) {
      this.localHandlers = handlers;
      return this.localInit ??= this.initReaderHost();
    }
    const app = new App({ name: 'PDF Reader', version: '1.0.0' }, {}, { autoResize: false });
    this.app = app;

    const applyThemeFromContext = () => {
      const ctx = app.getHostContext();
      if (!ctx) return;
      if (ctx.theme) {
        applyDocumentTheme(ctx.theme);
        document.documentElement.setAttribute('data-theme', ctx.theme);
        handlers.onThemeChange?.(ctx.theme);
      }
      if (ctx.styles?.variables) {
        applyHostStyleVariables(ctx.styles.variables);
      }
      if (ctx.styles?.css?.fonts) {
        applyHostFonts(ctx.styles.css.fonts);
      }
    };

    // Register all handlers BEFORE connect() so no initial notification is missed,
    // AND wait for readyPromise so handlers NEVER race ahead of `this.connected = true` & `this.caps`!
    app.ontoolinput = (params) => {
      const args = (params.arguments ?? {}) as Record<string, unknown>;
      void this.readyPromise.then(() => {
        handlers.onToolInput?.(args);
      });
    };

    app.ontoolresult = (result) => {
      const sc = (result.structuredContent ?? {}) as unknown as OpenPdfToolResult;
      const isErr = Boolean(result.isError);
      const errText = isErr ? extractResultText(result.content) : undefined;
      void this.readyPromise.then(() => {
        handlers.onToolResult?.(sc, isErr, errText);
      });
    };

    app.onhostcontextchanged = (ctx) => {
      if (ctx.theme) {
        applyDocumentTheme(ctx.theme);
        document.documentElement.setAttribute('data-theme', ctx.theme);
        handlers.onThemeChange?.(ctx.theme);
      }
      if (ctx.styles?.variables) {
        applyHostStyleVariables(ctx.styles.variables);
      }
      if (ctx.styles?.css?.fonts) {
        applyHostFonts(ctx.styles.css.fonts);
      }
    };

    // In standalone browser preview (outside iframe host), connect() would hang forever — detect cleanly
    const inIframe = window.self !== window.top;
    if (!inIframe) {
      this.connected = false;
      this.resolveReady();
      handlers.onCapabilitiesChange?.(this.caps);
      return this.caps;
    }

    try {
      await app.connect();
      this.connected = true;
      applyThemeFromContext();
      const hostCaps = app.getHostCapabilities();
      this.caps = {
        connected: true,
        canUpdateModelContext: Boolean(hostCaps?.updateModelContext),
        canSendMessage: Boolean(hostCaps?.message),
        canOpenLinks: Boolean(hostCaps?.openLinks),
        canCallServerTools: Boolean(hostCaps?.serverTools),
        supportsResourceLinks: Boolean(
          hostCaps?.updateModelContext &&
            (hostCaps.updateModelContext.resourceLink !== undefined ||
              Object.keys(hostCaps.updateModelContext).length === 0),
        ),
      };
    } catch (err) {
      console.warn('[PDF Reader] Host connect failed, falling back to local mode:', err);
      this.connected = false;
    }

    handlers.onCapabilitiesChange?.(this.caps);
    this.resolveReady();
    return this.caps;
  }

  private async initReaderHost(): Promise<HostCapabilitiesSummary> {
    const host = this.readerHost!;
    const applyTheme = (theme: 'light' | 'dark') => {
      document.documentElement.setAttribute('data-theme', theme);
      this.localHandlers?.onThemeChange?.(theme);
    };
    try {
      applyTheme(await host.theme());
      host.onThemeChange?.(applyTheme);
      const payload = await host.bootstrap();
      this.connected = true;
      this.caps = { ...this.caps, connected: true, canCallServerTools: true, canOpenLinks: true };
      this.localHandlers?.onCapabilitiesChange?.(this.caps);
      this.resolveReady();
      this.localHandlers?.onToolResult?.(payload, false);
      host.onOpenFile?.(path => this.localHandlers?.onToolInput?.({ path }));
      host.onDocument?.(file => this.localHandlers?.onToolResult?.({ mode: 'file', file }, false));
    } catch (error) {
      this.resolveReady();
      this.localHandlers?.onToolResult?.({ mode: 'browser' }, true,
        error instanceof Error ? error.message : String(error));
    }
    return this.caps;
  }

  getCapabilities(): HostCapabilitiesSummary {
    return this.caps;
  }

  getHostContextSummary(): {
    toolName?: string;
    displayMode?: string;
    contextKeys: string[];
    nonStyleContext?: Record<string, unknown>;
  } {
    const ctx = this.app?.getHostContext();
    if (!ctx) return { contextKeys: [] };
    const nonStyleContext: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(ctx)) {
      if (k !== 'styles') {
        nonStyleContext[k] = v;
      }
    }
    return {
      toolName: ctx.toolInfo?.tool?.name,
      displayMode: ctx.displayMode,
      contextKeys: Object.keys(ctx).filter((k) => k !== 'styles'),
      nonStyleContext,
    };
  }

  private async callTool<T>(name: string, args: Record<string, unknown>): Promise<T> {
    await this.readyPromise;
    const host = this.readerHost;
    if (host && this.connected) return this.semaphore.run(async () => (await host.callTool(name, args)) as T);
    if (!this.app || !this.connected) {
      throw new Error('MCP host not connected');
    }
    return this.semaphore.run(async () => {
      const res = await this.app!.callServerTool({ name, arguments: args });
      if (res.isError) {
        const msg = extractResultText(res.content) || `Tool ${name} failed`;
        throw new Error(msg);
      }
      return (res.structuredContent ?? {}) as T;
    });
  }

  async findPdfByName(params: { name: string; size?: number; docId?: string }): Promise<WorkspacePdfEntry[]> {
    const res = await this.callTool<{ matches: WorkspacePdfEntry[] }>('app_find_pdf_by_name', params);
    return res.matches ?? [];
  }

  async logDiagnostic(level: 'info' | 'warn' | 'error', event: string, detail?: string): Promise<void> {
    if (!this.connected || !this.caps.canCallServerTools) return;
    // Defer low-priority info logs so startup semaphore slots stay 100% free for PDF/hint/asset loading
    if (level === 'info' && typeof window !== 'undefined') {
      window.setTimeout(() => {
        if (!this.connected || !this.caps.canCallServerTools) return;
        void this.callTool('app_log_diagnostic', { level, event, detail }).catch(() => {});
      }, 1400);
      return;
    }
    try {
      await this.callTool('app_log_diagnostic', { level, event, detail });
    } catch {
      // Never block UI on diagnostic logging
    }
  }

  async browseDirectory(dir?: string): Promise<BrowseDirectoryResult> {
    return this.callTool<BrowseDirectoryResult>('app_browse_directory', dir ? { dir } : {});
  }

  async scanWorkspace(params?: {
    rootDir?: string;
    includeMd?: boolean;
    conversationId?: string;
  }): Promise<WorkspaceScanResult> {
    return this.callTool<WorkspaceScanResult>('app_scan_workspace', params ?? {});
  }

  async readTextFile(filePath: string): Promise<WorkspaceTextFileResult> {
    return this.callTool<WorkspaceTextFileResult>('app_read_text_file', { path: filePath });
  }

  async readLocalAsset(basePath: string, src: string): Promise<{ dataUrl: string; resolvedPath: string }> {
    return this.callTool<{ dataUrl: string; resolvedPath: string }>('app_read_local_asset', {
      basePath,
      src,
    });
  }

  async resolveRelativePath(
    basePath: string,
    target: string,
  ): Promise<{ exists: boolean; resolvedPath?: string; kind?: 'pdf' | 'md' }> {
    return this.callTool<{ exists: boolean; resolvedPath?: string; kind?: 'pdf' | 'md' }>(
      'app_resolve_relative_path',
      { basePath, target },
    );
  }

  async openFileInHostEditor(filePath: string): Promise<boolean> {
    if (!this.app || !this.connected) return false;
    const fileUri = toFileUri(filePath);
    const passthroughSchema = {
      '~standard': {
        version: 1 as const,
        vendor: 'pdf-reader',
        validate: (value: unknown) => ({ value }),
      },
    };
    try {
      const appAny = this.app as unknown as {
        request?: (
          req: { method: string; params?: Record<string, unknown> },
          schema: typeof passthroughSchema,
        ) => Promise<{ isError?: boolean }>;
      };
      if (typeof appAny.request === 'function') {
        const res = await appAny.request(
          {
            method: 'com.google.antigravity/toggle-aux-pane',
            params: { tabType: 'fileView', uri: fileUri },
          },
          passthroughSchema,
        );
        if (!res?.isError) return true;
      }
    } catch {
      // Fallback handled by caller
    }
    return false;
  }

  async saveOpenTabs(tabs: OpenPdfTab[], activeTabId?: string): Promise<void> {
    if (!this.connected || !this.caps.canCallServerTools) return;
    await this.callTool('app_save_open_tabs', {
      tabs,
      ...(activeTabId ? { activeTabId } : {}),
    });
  }

  async openLocalPath(
    filePath: string,
    includeBootstrap = true,
  ): Promise<{
    doc: PdfDocumentRecord;
    annotations: PdfAnnotation[];
    qaSummaries?: Record<string, QaThreadSummary>;
    recentDocs: PdfDocumentRecord[];
    bootstrap?: PdfBootstrapPayload;
    previewDataUrl?: string | null;
  }> {
    return this.callTool('app_open_local_path', { path: filePath, includeBootstrap });
  }

  async readPdfRange(params: {
    path?: string;
    docId?: string;
    offset: number;
    length: number;
  }): Promise<Uint8Array> {
    const safeOffset = Math.max(0, Math.floor(params.offset));
    const safeLength = Math.max(0, Math.floor(params.length));
    if (safeLength === 0) return new Uint8Array(0);
    const maxSingle = 640 * 1024;
    if (safeLength <= maxSingle) {
      const res = await this.callTool<PdfChunkResult>('app_read_pdf_chunk', {
        path: params.path,
        docId: params.docId,
        offset: safeOffset,
        length: Math.max(1024, safeLength),
      });
      if (!res.dataBase64 || res.bytesRead === 0) return new Uint8Array(0);
      const decoded = base64ToUint8Array(res.dataBase64);
      return decoded.byteLength > safeLength ? decoded.subarray(0, safeLength) : decoded;
    }

    const parts: Uint8Array[] = [];
    const jobs: Array<Promise<void>> = [];
    let idx = 0;
    for (let cursor = 0; cursor < safeLength; cursor += maxSingle) {
      const sliceIdx = idx++;
      const reqLen = Math.min(maxSingle, safeLength - cursor);
      const reqOffset = safeOffset + cursor;
      jobs.push(
        this.callTool<PdfChunkResult>('app_read_pdf_chunk', {
          path: params.path,
          docId: params.docId,
          offset: reqOffset,
          length: Math.max(1024, reqLen),
        }).then((res) => {
          if (res.dataBase64 && res.bytesRead > 0) {
            const decoded = base64ToUint8Array(res.dataBase64);
            parts[sliceIdx] = decoded.byteLength > reqLen ? decoded.subarray(0, reqLen) : decoded;
          }
        }),
      );
    }
    await Promise.all(jobs);
    let total = 0;
    for (const part of parts) {
      if (part) total += part.byteLength;
    }
    const merged = new Uint8Array(total);
    let outPos = 0;
    for (const part of parts) {
      if (!part) continue;
      merged.set(part, outPos);
      outPos += part.byteLength;
    }
    return merged;
  }

  async registerOpaqueDoc(params: {
    docId: string;
    name: string;
    size: number;
    path?: string;
  }): Promise<{
    doc: PdfDocumentRecord;
    annotations: PdfAnnotation[];
    qaSummaries?: Record<string, QaThreadSummary>;
    recentDocs: PdfDocumentRecord[];
  }> {
    return this.callTool('app_register_opaque_doc', params);
  }

  async readPdfBytesChunked(
    params: { path?: string; docId?: string; totalSize?: number },
    onProgress?: (loaded: number, total: number) => void,
    shouldAbort?: () => boolean,
  ): Promise<Uint8Array> {
    const chunkSize = 640 * 1024;
    let total = params.totalSize && params.totalSize > 0 ? params.totalSize : 0;
    const parts: Uint8Array[] = [];
    let loadedBytes = 0;

    // If totalSize is unknown, fetch chunk 0 first to learn totalSize, then pipeline the rest in parallel
    let startIndex = 0;
    if (total === 0) {
      if (shouldAbort?.()) throw new AbortLoadError();
      const first = await this.callTool<PdfChunkResult>('app_read_pdf_chunk', {
        path: params.path,
        docId: params.docId,
        offset: 0,
        length: chunkSize,
      });
      if (shouldAbort?.()) throw new AbortLoadError();
      total = first.totalSize;
      if (first.bytesRead > 0 && first.dataBase64) {
        parts[0] = base64ToUint8Array(first.dataBase64);
        loadedBytes += parts[0].byteLength;
      }
      onProgress?.(loadedBytes, total);
      if (!first.hasMore || first.bytesRead === 0) {
        return parts[0] ?? new Uint8Array(0);
      }
      startIndex = 1;
    }

    const totalChunks = Math.ceil(total / chunkSize);
    let nextChunkIdx = startIndex;
    let tailHasMore = false;
    let lastChunkEndOffset = total;

    // Pipeline up to 3 concurrent chunk RPCs (strictly beneath Antigravity's 4 concurrent calls/view cap)
    const workerCount = Math.min(3, Math.max(0, totalChunks - startIndex));
    const worker = async () => {
      while (true) {
        if (shouldAbort?.()) throw new AbortLoadError();
        const idx = nextChunkIdx++;
        if (idx >= totalChunks) break;
        const offset = idx * chunkSize;
        const res = await this.callTool<PdfChunkResult>('app_read_pdf_chunk', {
          path: params.path,
          docId: params.docId,
          offset,
          length: chunkSize,
        });
        if (shouldAbort?.()) throw new AbortLoadError();
        if (res.totalSize > total) total = res.totalSize;
        if (res.bytesRead > 0 && res.dataBase64) {
          const decoded = base64ToUint8Array(res.dataBase64);
          parts[idx] = decoded;
          loadedBytes += decoded.byteLength;
        }
        if (idx === totalChunks - 1 && res.hasMore && res.bytesRead > 0) {
          tailHasMore = true;
          lastChunkEndOffset = offset + res.bytesRead;
        }
        onProgress?.(Math.min(loadedBytes, total || loadedBytes), total);
      }
    };

    if (workerCount > 0) {
      await Promise.all(Array.from({ length: workerCount }, () => worker()));
    }

    // Handle edge case where the file grew slightly while streaming
    if (tailHasMore) {
      let tailOffset = lastChunkEndOffset;
      while (true) {
        if (shouldAbort?.()) throw new AbortLoadError();
        const res = await this.callTool<PdfChunkResult>('app_read_pdf_chunk', {
          path: params.path,
          docId: params.docId,
          offset: tailOffset,
          length: chunkSize,
        });
        if (shouldAbort?.()) throw new AbortLoadError();
        if (res.bytesRead > 0 && res.dataBase64) {
          const decoded = base64ToUint8Array(res.dataBase64);
          parts.push(decoded);
          loadedBytes += decoded.byteLength;
          tailOffset += res.bytesRead;
        }
        onProgress?.(loadedBytes, Math.max(res.totalSize, loadedBytes));
        if (!res.hasMore || res.bytesRead === 0) break;
      }
    }

    let exactLen = 0;
    for (const part of parts) {
      if (part) exactLen += part.byteLength;
    }
    const combined = new Uint8Array(exactLen);
    let cursor = 0;
    for (const part of parts) {
      if (!part) continue;
      combined.set(part, cursor);
      cursor += part.byteLength;
    }
    return combined;
  }

  async readHostFileResource(uri: string): Promise<Uint8Array> {
    await this.readyPromise;
    if (this.readerHost?.readFileResource) return this.readerHost.readFileResource(uri);
    if (!this.app || !this.connected) {
      throw new Error('MCP host not connected');
    }
    // ext-apps@2.0.4 App.readServerResource directly sends `resources/read` using its built-in jitless schema
    // without blocking on serverResources capability, and accepts any string URI (including antigravity-file://).
    const result = await this.app.readServerResource({ uri });
    const item = result.contents?.[0];
    if (!item) {
      throw new Error(`Empty resource returned for ${uri}`);
    }
    if ('blob' in item && typeof item.blob === 'string') {
      return base64ToUint8Array(item.blob);
    }
    if ('text' in item && typeof item.text === 'string') {
      return new TextEncoder().encode(item.text);
    }
    throw new Error(`Unsupported resource payload for ${uri}`);
  }

  async getPdfjsAsset(kind: 'cMapUrl' | 'standardFontDataUrl', filename: string): Promise<Uint8Array> {
    const res = await this.callTool<{ base64: string }>('app_get_pdfjs_asset', { kind, filename });
    return base64ToUint8Array(res.base64);
  }

  async getAnnotations(docId: string): Promise<PdfAnnotation[]> {
    const res = await this.callTool<{ annotations: PdfAnnotation[] }>('app_get_annotations', { docId });
    return res.annotations ?? [];
  }

  async saveAnnotation(params: {
    docId: string;
    page: number;
    style: AnnotationStyle;
    color: AnnotationColor;
    rects: NormalizedRect[];
    quote?: string;
    context?: string;
    section?: string;
    comment: string;
    snapshotBase64?: string;
  }): Promise<PdfAnnotation> {
    const res = await this.callTool<{ annotation: PdfAnnotation }>('app_save_annotation', params);
    return res.annotation;
  }

  async updateAnnotation(params: {
    docId: string;
    annotationId: string;
    comment?: string;
    color?: AnnotationColor;
    style?: AnnotationStyle;
    quote?: string;
    page?: number;
    rects?: NormalizedRect[];
    status?: AnnotationStatus;
    anchoredDocId?: string;
  }): Promise<PdfAnnotation> {
    const res = await this.callTool<{ annotation: PdfAnnotation }>('app_update_annotation', params);
    return res.annotation;
  }

  async batchReanchorAnnotations(
    docId: string,
    updates: Array<{
      annotationId: string;
      page?: number;
      rects?: NormalizedRect[];
      status?: AnnotationStatus;
      anchoredDocId?: string;
    }>,
  ): Promise<PdfAnnotation[]> {
    const res = await this.callTool<{ annotations: PdfAnnotation[] }>('app_batch_reanchor_annotations', {
      docId,
      updates,
    });
    return res.annotations ?? [];
  }

  async clearAnnotations(
    docId: string,
    mode: 'resolved_and_outdated' | 'all',
  ): Promise<{ removedCount: number; annotations: PdfAnnotation[] }> {
    return this.callTool('app_clear_annotations', { docId, mode });
  }

  async addReply(params: { docId: string; annotationId: string; text: string }): Promise<PdfAnnotation> {
    const res = await this.callTool<{ annotation: PdfAnnotation }>('app_add_reply', params);
    return res.annotation;
  }

  async deleteAnnotation(docId: string, annotationId: string): Promise<boolean> {
    const res = await this.callTool<{ deleted: boolean }>('app_delete_annotation', { docId, annotationId });
    return Boolean(res.deleted);
  }

  async updateLastPage(docId: string, page: number): Promise<void> {
    if (!this.connected) return;
    try {
      await this.callTool('app_update_last_page', { docId, page });
    } catch {
      // Best-effort reading position sync
    }
  }

  async updateViewState(
    docId: string,
    patch: {
      page?: number;
      scrollRatio?: number;
      scale?: number;
      fitWidth?: boolean;
      darkPaper?: boolean;
      previewDataUrl?: string;
    },
  ): Promise<void> {
    if (!this.connected || !this.caps.canCallServerTools) return;
    try {
      await this.callTool('app_update_view_state', { docId, ...patch });
    } catch {
      // Best-effort view state sync
    }
  }

  async getDocHint(
    name: string,
  ): Promise<{
    doc: PdfDocumentRecord | null;
    previewDataUrl: string | null;
    annotations: PdfAnnotation[];
    qaSummaries: Record<string, QaThreadSummary>;
  }> {
    if (!this.connected || !this.caps.canCallServerTools) {
      return { doc: null, previewDataUrl: null, annotations: [], qaSummaries: {} };
    }
    try {
      const res = await this.callTool<{
        doc: PdfDocumentRecord | null;
        previewDataUrl?: string | null;
        annotations?: PdfAnnotation[];
        qaSummaries?: Record<string, QaThreadSummary>;
      }>('app_get_doc_hint', { name });
      return {
        doc: res.doc ?? null,
        previewDataUrl: res.previewDataUrl ?? null,
        annotations: Array.isArray(res.annotations) ? res.annotations : [],
        qaSummaries: res.qaSummaries ?? {},
      };
    } catch {
      return { doc: null, previewDataUrl: null, annotations: [], qaSummaries: {} };
    }
  }

  async checkFileStatus(params: {
    docId: string;
    path?: string;
    name?: string;
    size?: number;
    lastMtimeMs?: number;
  }): Promise<FileWatchStatus> {
    return this.callTool<FileWatchStatus>('app_check_file_status', params);
  }

  async exportAnnotationsMarkdown(
    docId: string,
    saveBesidePdf = false,
  ): Promise<{ markdown: string; savedPath?: string; saveError?: string }> {
    return this.callTool('app_export_annotations_markdown', { docId, saveBesidePdf });
  }

  async copyText(text: string): Promise<void> {
    if (this.readerHost?.copyText) return this.readerHost.copyText(text);
    return navigator.clipboard.writeText(text);
  }

  async openExternalLink(url: string): Promise<boolean> {
    if (this.readerHost && this.connected) return this.readerHost.openLink(url);
    if (!this.app || !this.connected || !this.caps.canOpenLinks) {
      return false;
    }
    const res = await this.app.openLink({ url });
    return !res.isError;
  }

  async updateModelContext(
    content: Array<
      | { type: 'text'; text: string }
      | { type: 'resource_link'; uri: string; name: string; mimeType?: string; description?: string }
    >,
  ): Promise<boolean> {
    if (!this.app || !this.connected || !this.caps.canUpdateModelContext) {
      return false;
    }
    await this.app.updateModelContext({ content });
    return true;
  }

  async sendMessage(text: string): Promise<boolean> {
    if (!this.app || !this.connected || !this.caps.canSendMessage) {
      return false;
    }
    const res = await this.app.sendMessage({
      role: 'user',
      content: [{ type: 'text', text }],
    });
    return !res.isError;
  }

  // ==========================================================================
  // Literature Library (Zotero Replacement) App Tools
  // ==========================================================================

  async litGetOverview(filter?: {
    query?: string;
    collectionId?: string;
    unfiledOnly?: boolean;
    tag?: string;
    readStatus?: LitReadStatus;
    starredOnly?: boolean;
    itemType?: LitItemType;
    yearFrom?: string;
    yearTo?: string;
    hasPdf?: boolean;
    minRating?: number;
    savedSearchId?: string;
    sortBy?: LitSortField;
    sortDir?: 'asc' | 'desc';
    limit?: number;
  }): Promise<LitOverviewResult> {
    return this.callTool<LitOverviewResult>('app_lit_get_overview', filter ?? {});
  }

  async litGetItemDetail(itemId: string): Promise<LitItemDetail> {
    const res = await this.callTool<{ item: LitItemDetail }>('app_lit_get_item_detail', { itemId });
    return res.item;
  }

  async litGetByDocId(docId: string): Promise<LitItemDetail | null> {
    if (!this.connected || !this.caps.canCallServerTools) return null;
    try {
      const res = await this.callTool<{ item: LitItemDetail | null }>('app_lit_get_by_doc_id', { docId });
      return res.item ?? null;
    } catch {
      return null;
    }
  }

  async litAddByInput(params: {
    identifier?: string;
    bibtexOrRis?: string;
    pdfPath?: string;
    extractedText?: string;
    title?: string;
    itemType?: LitItemType;
    creators?: LitCreator[];
    year?: string;
    publicationTitle?: string;
    doi?: string;
    arxivId?: string;
    url?: string;
    abstractNote?: string;
    collectionIds?: string[];
    tags?: string[];
    downloadPdf?: boolean;
  }): Promise<{ items: LitItem[]; warnings: string[] }> {
    return this.callTool('app_lit_add_by_input', params);
  }

  async litUploadPdfAndIngest(params: {
    fileName: string;
    bytes: Uint8Array;
    extractedText?: string;
    fulltext?: string;
    collectionIds?: string[];
    tags?: string[];
  }): Promise<{ items: LitItem[]; warnings: string[] }> {
    const chunkSize = 480 * 1024;
    let uploadId = '';
    const total = params.bytes.byteLength;
    for (let offset = 0; offset < total || offset === 0; offset += chunkSize) {
      const slice = params.bytes.subarray(offset, Math.min(total, offset + chunkSize));
      let binary = '';
      for (let i = 0; i < slice.length; i += 0x8000) {
        binary += String.fromCharCode(...slice.subarray(i, i + 0x8000));
      }
      const b64 = btoa(binary);
      const res = await this.callTool<{ uploadId: string }>('app_lit_upload_pdf_chunk', {
        uploadId: uploadId || undefined,
        fileName: params.fileName,
        dataBase64: b64,
        isFirst: offset === 0,
      });
      uploadId = res.uploadId;
      if (offset + chunkSize >= total) break;
    }
    return this.callTool('app_lit_finish_pdf_upload', {
      uploadId,
      extractedText: params.extractedText,
      fulltext: params.fulltext,
      collectionIds: params.collectionIds,
      tags: params.tags,
    });
  }

  async litUpdateItem(
    itemId: string,
    patch: {
      title?: string;
      itemType?: LitItemType;
      creators?: LitCreator[];
      year?: string;
      publicationTitle?: string;
      volume?: string;
      issue?: string;
      pages?: string;
      publisher?: string;
      doi?: string;
      arxivId?: string;
      url?: string;
      abstractNote?: string;
      isbn?: string;
      issn?: string;
      language?: string;
      extra?: string;
      citationKey?: string;
      readStatus?: LitReadStatus;
      rating?: number;
      starred?: boolean;
      collectionIds?: string[];
      tags?: string[];
    },
  ): Promise<LitItem> {
    const res = await this.callTool<{ item: LitItem }>('app_lit_update_item', { itemId, ...patch });
    return res.item;
  }

  async litAttachPdf(itemId: string, pdfPath: string): Promise<{ item: LitItem; copied: boolean }> {
    return this.callTool('app_lit_attach_pdf', { itemId, pdfPath });
  }

  async litDeleteItem(itemId: string, permanent = false, deletePdfFile = false): Promise<boolean> {
    const res = await this.callTool<{ deleted: boolean }>('app_lit_delete_item', {
      itemId,
      permanent,
      deletePdfFile,
    });
    return Boolean(res.deleted);
  }

  async litBatchUpdate(
    itemIds: string[],
    patch: {
      addCollectionIds?: string[];
      removeCollectionIds?: string[];
      addTags?: string[];
      removeTags?: string[];
      readStatus?: LitReadStatus;
      starred?: boolean;
      trash?: boolean;
      restore?: boolean;
    },
  ): Promise<{ updatedCount: number }> {
    return this.callTool('app_lit_batch_update', { itemIds, ...patch });
  }

  async litTrashAction(
    action: 'list' | 'restore' | 'empty',
    params?: { itemIds?: string[]; deletePdfFiles?: boolean },
  ): Promise<{ items?: LitItem[]; updatedCount?: number; removedCount?: number }> {
    return this.callTool('app_lit_trash_action', { action, ...params });
  }

  async litFindDuplicates(): Promise<LitDuplicateGroup[]> {
    const res = await this.callTool<{ groups: LitDuplicateGroup[] }>('app_lit_find_duplicates', {});
    return res.groups ?? [];
  }

  async litMergeItems(keepId: string, mergeIds: string[]): Promise<LitItemDetail> {
    const res = await this.callTool<{ item: LitItemDetail }>('app_lit_merge_items', { keepId, mergeIds });
    return res.item;
  }

  async litManageAttachments(params: {
    action: 'list' | 'add' | 'remove' | 'set_primary';
    itemId?: string;
    attachmentId?: string;
    kind?: 'pdf' | 'file' | 'link';
    path?: string;
    url?: string;
    title?: string;
    setPrimary?: boolean;
    deleteFile?: boolean;
  }): Promise<{ attachments?: LitAttachment[]; attachment?: LitAttachment; item?: LitItem; removed?: boolean }> {
    return this.callTool('app_lit_manage_attachments', params);
  }

  async litManageRelations(params: {
    action: 'list' | 'add' | 'remove';
    itemId: string;
    relatedItemId?: string;
  }): Promise<LitRelatedItem[]> {
    const res = await this.callTool<{ relatedItems: LitRelatedItem[] }>('app_lit_manage_relations', params);
    return res.relatedItems ?? [];
  }

  async litManageSavedSearch(params: {
    action: 'list' | 'save' | 'delete';
    savedSearchId?: string;
    name?: string;
    criteria?: LitSearchCriteria;
  }): Promise<{ savedSearches?: LitSavedSearch[]; savedSearch?: LitSavedSearch; deleted?: boolean }> {
    return this.callTool('app_lit_manage_saved_search', params);
  }

  async litSetFulltext(itemId: string, fulltext: string): Promise<LitItem> {
    const res = await this.callTool<{ item: LitItem }>('app_lit_set_fulltext', { itemId, fulltext });
    return res.item;
  }

  async litManageCollection(params: {
    action: 'create' | 'rename' | 'move' | 'delete' | 'add_items' | 'remove_items';
    collectionId?: string;
    name?: string;
    parentId?: string | null;
    itemIds?: string[];
  }): Promise<{ collection?: LitCollection; deleted?: boolean; ok?: boolean }> {
    return this.callTool('app_lit_manage_collection', params);
  }

  async litSaveNote(params: {
    itemId: string;
    noteId?: string;
    title?: string;
    content: string;
  }): Promise<LitNote> {
    const res = await this.callTool<{ note: LitNote }>('app_lit_save_note', params);
    return res.note;
  }

  async litDeleteNote(noteId: string): Promise<boolean> {
    const res = await this.callTool<{ deleted: boolean }>('app_lit_delete_note', { noteId });
    return Boolean(res.deleted);
  }

  async litExportCitations(params: {
    format: CitationFormat;
    itemIds?: string[];
    collectionId?: string;
    saveToPath?: string;
  }): Promise<{ text: string; count: number; savedPath?: string }> {
    return this.callTool('app_lit_export_citations', params);
  }

  async litImportZotero(params?: {
    zoteroDbPath?: string;
    copyPdfs?: boolean;
  }): Promise<LitImportZoteroResult> {
    return this.callTool('app_lit_import_zotero', params ?? {});
  }

  async litSetLibraryRoot(libraryRoot: string, migrateExisting = true): Promise<LitLibraryConfig> {
    const res = await this.callTool<{ config: LitLibraryConfig }>('app_lit_set_library_root', {
      libraryRoot,
      migrateExisting,
    });
    return res.config;
  }

  // ==========================================================================
  // Highlight AI Q&A & Configurable Database App Tools
  // ==========================================================================

  async getQaThreads(params?: {
    docId?: string;
    annotationId?: string;
    query?: string;
    limit?: number;
  }): Promise<{ threads: QaThread[]; summaries: Record<string, QaThreadSummary>; snapshotDataUrl?: string | null }> {
    return this.callTool('app_get_qa_threads', params ?? {});
  }

  async askQa(params: {
    docId: string;
    docName?: string;
    docPath?: string;
    annotationId: string;
    page: number;
    quote?: string;
    context?: string;
    section?: string;
    hasSnapshot?: boolean;
    question: string;
    mode: 'agy_session' | 'custom_api' | 'record_only';
    profileId?: string;
    sessionLabel?: string;
  }): Promise<{
    thread: QaThread;
    userMessage: QaMessage;
    assistantMessage: QaMessage | null;
    summary: QaThreadSummary | null;
  }> {
    return this.callTool('app_ask_qa', params);
  }

  async deleteQaMessage(params: {
    docId: string;
    annotationId: string;
    messageId?: string;
  }): Promise<{ ok: boolean; thread: QaThread | null; summaries: Record<string, QaThreadSummary> }> {
    return this.callTool('app_delete_qa_message', params);
  }

  async getQaSettings(): Promise<QaSettings> {
    const res = await this.callTool<{ settings: QaSettings }>('app_get_qa_settings', {});
    return res.settings;
  }

  async saveQaSettings(params: {
    qaDbPath?: string;
    askMode?: QaAskRouteMode;
    activeProfileId?: string;
    defaultSystemPrompt?: string;
    profiles?: QaModelProfile[];
  }): Promise<QaSettings> {
    const res = await this.callTool<{ settings: QaSettings }>('app_save_qa_settings', params);
    return res.settings;
  }

  async testQaProfile(
    profile: QaModelProfile,
  ): Promise<{ ok: boolean; reply?: string; latencyMs: number; error?: string }> {
    return this.callTool('app_test_qa_profile', { profile });
  }

  // ==========================================================================
  // Bilingual Translation & Side-by-Side Reading App Tools
  // ==========================================================================

  async getPageTranslations(
    docId: string,
    page: number,
    targetLang: TranslateTargetLang = 'zh-CN',
  ): Promise<BilingualTranslationEntry[]> {
    const res = await this.callTool<{ entries: BilingualTranslationEntry[] }>('app_get_page_translations', {
      docId,
      page,
      targetLang,
    });
    return res.entries ?? [];
  }

  async translateSegments(params: {
    docId: string;
    page: number;
    segments: BilingualSegmentInput[];
    targetLang?: TranslateTargetLang;
    engine?: TranslateEngineMode;
    profileId?: string;
    forceRefresh?: boolean;
    snapshotBase64?: string | null;
  }): Promise<{
    entries: BilingualTranslationEntry[];
    engineUsed: 'custom_api' | 'free_mt';
    modelUsed?: string;
    cachedHits: number;
    newlyTranslated: number;
  }> {
    return this.callTool('app_translate_segments', {
      ...params,
      snapshotBase64: params.snapshotBase64 ?? undefined,
    });
  }

  async clearPageTranslations(
    docId: string,
    page?: number,
    targetLang?: TranslateTargetLang,
  ): Promise<number> {
    const res = await this.callTool<{ cleared: number }>('app_clear_page_translations', {
      docId,
      page,
      targetLang,
    });
    return res.cleared ?? 0;
  }

  // ==========================================================================
  // Native TeX Extraction / Reverse-Reconstruction & XeLaTeX Compile Tools
  // ==========================================================================

  async inspectTexSource(params: {
    docId?: string;
    pdfPath?: string;
    arxivIdOverride?: string;
  }): Promise<TexInspectResult> {
    return this.callTool<TexInspectResult>('app_inspect_tex_source', params);
  }

  async getLatestTexBuild(docId: string): Promise<TexTranslateBuildResult | null> {
    const res = await this.callTool<{ latest: TexTranslateBuildResult | null; links?: TexLinksSummary }>('app_get_latest_tex_build', {
      docId,
    });
    return res.latest ?? null;
  }

  async getTexLinks(docId: string): Promise<TexLinksSummary> {
    if (!this.connected || !this.caps.canCallServerTools) {
      return { isTranslatedDoc: false, builds: [], latest: null };
    }
    try {
      const res = await this.callTool<{ latest: TexTranslateBuildResult | null; links?: TexLinksSummary }>('app_get_latest_tex_build', {
        docId,
      });
      return (
        res.links ?? {
          isTranslatedDoc: false,
          builds: res.latest ? [res.latest] : [],
          latest: res.latest ?? null,
        }
      );
    } catch {
      return { isTranslatedDoc: false, builds: [], latest: null };
    }
  }

  async prepareTexTranslate(params: {
    docId: string;
    arxivIdOverride?: string;
    pages?: string;
    targetLang?: TranslateTargetLang;
    figureTextMode?: FigureTextMode;
    forceRefresh?: boolean;
  }): Promise<TexPrepareResult> {
    return this.callTool<TexPrepareResult>('app_prepare_tex_translate', params);
  }

  async runTexTranslate(params: {
    docId: string;
    mode?: TexCompileMode;
    targetLang?: TranslateTargetLang;
    engine?: 'auto' | 'custom_api' | 'free_mt';
    profileId?: string;
    arxivIdOverride?: string;
    pages?: string;
    figureTextMode?: FigureTextMode;
    forceRefresh?: boolean;
    saveAlongsidePdf?: boolean;
  }): Promise<TexTranslateBuildResult> {
    return this.callTool<TexTranslateBuildResult>('app_run_tex_translate', params);
  }

  async getReaderSettings(): Promise<ReaderPreferences> {
    const res = await this.callTool<{ settings: ReaderPreferences }>('app_get_reader_settings', {});
    return res.settings;
  }

  async saveReaderSettings(patch: Partial<ReaderPreferences>): Promise<ReaderPreferences> {
    const res = await this.callTool<{ settings: ReaderPreferences }>('app_save_reader_settings', patch);
    return res.settings;
  }

  async clearTransientCache(): Promise<{ previewsRemoved: number; texJobsRemoved: number; bytesFreed: number }> {
    return this.callTool('app_clear_cache', {});
  }
}
