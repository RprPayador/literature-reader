export type AnnotationStyle = 'highlight' | 'underline' | 'strike' | 'area' | 'note';

export type AnnotationColor = 'yellow' | 'green' | 'blue' | 'pink' | 'purple';

export type AnnotationStatus = 'open' | 'resolved' | 'outdated';

export interface NormalizedRect {
  /** 0..1 relative to page width */
  x: number;
  /** 0..1 relative to page height */
  y: number;
  /** 0..1 relative to page width */
  w: number;
  /** 0..1 relative to page height */
  h: number;
}

export interface CommentReply {
  id: string;
  author: 'user' | 'agent';
  text: string;
  createdAt: string;
}

export interface PdfAnnotation {
  id: string;
  docId: string;
  page: number; // 1-based page number
  style: AnnotationStyle;
  color: AnnotationColor;
  rects: NormalizedRect[];
  quote?: string;
  /** Surrounding text snippet on the page (e.g. `…脉冲【当量】 / 备注…`) for unambiguous locating */
  context?: string;
  /** Nearest preceding section heading, table/figure caption, or PDF outline title */
  section?: string;
  /** Review lifecycle status (defaults to 'open' when omitted) */
  status?: AnnotationStatus;
  /** The docId against which page/rects were last verified or re-anchored */
  anchoredDocId?: string;
  comment: string;
  replies: CommentReply[];
  hasSnapshot?: boolean;
  author: 'user' | 'agent';
  createdAt: string;
  updatedAt: string;
}

export interface PdfDocumentRecord {
  docId: string;
  name: string;
  path?: string;
  size: number;
  mtimeMs?: number;
  lastOpenedAt: string;
  lastPage?: number;
  lastScrollRatio?: number;
  lastScale?: number;
  fitWidth?: boolean;
  darkPaper?: boolean;
  annotationCount: number;
}

export interface FileWatchStatus {
  exists: boolean;
  path?: string;
  size?: number;
  mtimeMs?: number;
  docId?: string;
  changed: boolean;
  ready: boolean;
  annotationCount: number;
  annotationsRevision?: string;
  qaRevision?: string;
}

export interface WorkspacePdfEntry {
  name: string;
  path: string;
  relativePath: string;
  size: number;
  mtimeMs: number;
  fileType?: 'pdf' | 'md';
}

export type PageLayoutMode = 'single' | 'double' | 'double-cover';

export type PdfFitMode = 'width' | 'page' | 'manual';

export type CanvasQualityMode = 'standard' | 'high';

export type FigureTextMode = 'keep' | 'annotate' | 'redraw';
export type OpenPdfTargetMode = 'inner-tab' | 'host-tab';

export interface ReaderPreferences {
  pageLayout: PageLayoutMode;
  fitMode: PdfFitMode;
  defaultScale: number;
  darkPaper: boolean;
  autoReload: boolean;
  canvasQuality: CanvasQualityMode;
  maxActivePages: number;
  openPdfTarget: OpenPdfTargetMode;
  defaultTranslateMode: 'bilingual' | 'replace';
  defaultTranslateEngine: 'auto' | 'custom_api' | 'free_mt';
  figureTextMode: FigureTextMode;
  defaultSaveAlongside: boolean;
  autoLinkTranslatedPdf: boolean;
}

export interface StagedChatItem {
  id: string;
  kind: 'selection' | 'annotation' | 'page' | 'all_annotations' | 'document';
  docId: string;
  docName: string;
  docPath?: string;
  page?: number;
  quote?: string;
  comment?: string;
  annotationId?: string;
  hasSnapshot?: boolean;
  resourceUri?: string;
  label: string;
  /** Full formatted markdown block for this item */
  markdown: string;
}

export interface OpenPdfTab {
  id: string;
  docId?: string;
  docKind?: 'pdf' | 'md';
  name: string;
  path?: string;
  lastPage?: number;
  lastScrollRatio?: number;
  lastScale?: number;
  fitWidth?: boolean;
  darkPaper?: boolean;
}

export interface PdfBootstrapPayload {
  mode: 'full' | 'head_tail';
  totalSize: number;
  headOffset: number;
  headBase64: string;
  tailOffset?: number;
  tailBase64?: string;
}

export interface OpenPdfToolResult {
  mode: 'document' | 'browser' | 'file';
  docId?: string;
  name?: string;
  path?: string;
  size?: number;
  mtimeMs?: number;
  initialPage?: number;
  lastScrollRatio?: number;
  lastScale?: number;
  fitWidth?: boolean;
  darkPaper?: boolean;
  initialQuery?: string;
  annotations?: PdfAnnotation[];
  annotationCount?: number;
  recentDocs?: PdfDocumentRecord[];
  openTabs?: OpenPdfTab[];
  activeTabId?: string;
  workspacePdfs?: WorkspacePdfEntry[];
  workspaceRoot?: string;
  availableWorkspaceRoots?: string[];
  workspaceRootSource?: 'explicit' | 'mcp_roots' | 'hook' | 'none';
  conversationId?: string;
  defaultDir?: string;
  litItemId?: string;
  readerSettings?: ReaderPreferences;
  file?: {
    name: string;
    resourceUri: string;
  };
}

// ============================================================================
// Independent Literature Library (Zotero Replacement) Types
// ============================================================================

export type LitItemType =
  | 'journalArticle'
  | 'conferencePaper'
  | 'bookSection'
  | 'book'
  | 'thesis'
  | 'preprint'
  | 'report'
  | 'webpage'
  | 'misc';

export type LitReadStatus = 'unread' | 'reading' | 'read';

export type CitationFormat = 'bibtex' | 'gbt7714' | 'ieee' | 'apa' | 'markdown' | 'ris' | 'csljson' | 'csv';

export type LitSortField =
  | 'updatedAt'
  | 'createdAt'
  | 'title'
  | 'author'
  | 'year'
  | 'publicationTitle'
  | 'rating'
  | 'readStatus';

export interface LitSearchCriteria {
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
  sortBy?: LitSortField;
  sortDir?: 'asc' | 'desc';
}

export interface LitSavedSearch {
  id: string;
  name: string;
  criteria: LitSearchCriteria;
  createdAt: string;
  updatedAt: string;
}

export interface LitAttachment {
  id: string;
  itemId: string;
  title: string;
  kind: 'pdf' | 'file' | 'link';
  path?: string;
  relativePath?: string;
  url?: string;
  mimeType: string;
  docId?: string;
  isPrimary: boolean;
  createdAt: string;
}

export interface LitRelatedItem {
  id: string;
  title: string;
  year: string;
  citationKey: string;
  creators: LitCreator[];
}

export interface LitDuplicateGroup {
  reason: 'doi' | 'arxiv' | 'title';
  matchKey: string;
  items: LitItem[];
}

export interface LitCreator {
  firstName: string;
  lastName: string;
  creatorType: 'author' | 'editor' | 'translator';
}

export interface LitNote {
  id: string;
  itemId: string;
  title: string;
  content: string;
  createdAt: string;
  updatedAt: string;
}

export interface LitCollection {
  id: string;
  name: string;
  parentId: string | null;
  sortOrder: number;
  itemCount: number;
  zoteroKey?: string;
  createdAt: string;
  updatedAt: string;
}

export interface LitTag {
  id: string;
  name: string;
  color?: string;
  itemCount: number;
}

export interface LitItem {
  id: string;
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
  isbn?: string;
  issn?: string;
  language?: string;
  citationKey: string;
  readStatus: LitReadStatus;
  rating: number;
  starred: boolean;
  pdfPath?: string;
  pdfRelativePath?: string;
  pdfDocId?: string;
  hasFulltext?: boolean;
  attachmentCount?: number;
  translatedBadges?: Array<{ mode: TexCompileMode; path: string; docId?: string; title: string }>;
  annotationCount: number;
  collectionIds: string[];
  tags: string[];
  noteCount: number;
  extra: string;
  zoteroKey?: string;
  deletedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface LitItemDetail extends LitItem {
  notes: LitNote[];
  attachments: LitAttachment[];
  relatedItems: LitRelatedItem[];
  citations: {
    bibtex: string;
    gbt7714: string;
    ieee: string;
    apa: string;
    markdown: string;
  };
}

export interface LitLibraryConfig {
  libraryRoot: string;
  zoteroDbPath?: string;
  defaultCitationFormat?: CitationFormat;
}

export interface LitOverviewResult {
  config: LitLibraryConfig;
  zoteroDetectedPath: string | null;
  totalItems: number;
  unreadCount: number;
  readingCount: number;
  starredCount: number;
  unfiledCount: number;
  trashCount: number;
  duplicateGroupCount: number;
  collections: LitCollection[];
  tags: LitTag[];
  savedSearches: LitSavedSearch[];
  items: LitItem[];
}

export interface LitImportZoteroResult {
  sourceDbPath: string;
  libraryRoot: string;
  collectionsImported: number;
  itemsImported: number;
  itemsUpdated: number;
  pdfsCopied: number;
  pdfsMissing: number;
  notesImported: number;
  annotationsImported: number;
  warnings: string[];
}

// ============================================================================
// Highlight / Box AI Q&A Thread & Configurable Database Types
// ============================================================================

export type QaProviderType = 'openai-compatible' | 'gemini' | 'anthropic';

export type QaAskRouteMode = 'auto' | 'agy_session' | 'custom_api';

export type QaMessageSourceMode = 'agy_chat' | 'custom_api' | 'manual';

export type QaMessageStatus = 'done' | 'pending_reply' | 'error';

export interface QaModelProfile {
  id: string;
  name: string;
  provider: QaProviderType;
  baseUrl: string;
  apiKey: string;
  model: string;
  systemPrompt?: string;
  temperature?: number;
}

export interface QaSettings {
  /** Custom path to SQLite Q&A database file; empty means default under PLUGIN_DATA/qa-history.sqlite */
  qaDbPath?: string;
  /** Resolved effective SQLite file path (read-only informational field returned by server) */
  resolvedDbPath?: string;
  askMode: QaAskRouteMode;
  activeProfileId?: string;
  /** Default academic assistant system prompt applied when profile omits one */
  defaultSystemPrompt?: string;
  profiles: QaModelProfile[];
}

export interface QaMessage {
  id: string;
  threadId: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  model?: string;
  sourceMode: QaMessageSourceMode;
  status: QaMessageStatus;
  errorText?: string;
  createdAt: string;
}

export interface QaThread {
  id: string;
  docId: string;
  docName: string;
  docPath?: string;
  annotationId: string;
  page: number;
  quote?: string;
  context?: string;
  section?: string;
  hasSnapshot?: boolean;
  sessionScope: 'agy_session' | 'custom_api' | 'default_db';
  sessionLabel: string;
  title: string;
  model?: string;
  status: 'active' | 'archived';
  createdAt: string;
  updatedAt: string;
  messages: QaMessage[];
}

export interface QaThreadSummary {
  annotationId: string;
  threadId: string;
  messageCount: number;
  pendingCount: number;
  lastRole?: 'user' | 'assistant' | 'system';
  lastSnippet?: string;
  updatedAt: string;
}

// ============================================================================
// Bilingual Translation & Side-by-Side Reading Types
// ============================================================================

export type TranslateEngineMode = 'auto' | 'custom_api' | 'free_mt';

export type TranslateTargetLang = 'zh-CN' | 'en';

export interface BilingualSegmentInput {
  segmentId: string;
  text: string;
  rect?: NormalizedRect;
}

export interface BilingualTranslationEntry {
  docId: string;
  page: number;
  segmentId: string;
  sourceText: string;
  translatedText: string;
  targetLang: TranslateTargetLang;
  engine: string;
  model?: string;
  cached?: boolean;
  updatedAt: string;
}

// ============================================================================
// Native TeX Extraction / Reverse-Reconstruction & XeLaTeX Compile Types
// ============================================================================

export type TexSourceType = 'arxiv_source' | 'local_tex' | 'pdf_reverse_tex';

export type TexCompileMode = 'bilingual' | 'replace';

export type TexTranslateEngine = 'auto' | 'custom_api' | 'agy_session' | 'free_mt';

export interface TexInspectResult {
  pdfPath: string;
  arxivId?: string | null;
  localTexPath?: string | null;
  sourceType: TexSourceType;
  hasEmbeddedTex: boolean;
}

export interface TexPreparedSegment {
  id: string;
  index: number;
  kind: string;
  isHeading?: boolean;
  isPlainText?: boolean;
  rawText: string;
  maskedText: string;
  placeholders?: string[];
}

export interface TexPrepareResult {
  jobId: string;
  docId: string;
  sourceType: TexSourceType;
  arxivId?: string | null;
  fallbackReason?: string | null;
  targetLang: TranslateTargetLang;
  figureTextMode?: FigureTextMode;
  segmentCount: number;
  cachedCount: number;
  uncachedCount: number;
  manifestPath: string;
  uncachedSegments: Array<{
    id: string;
    index: number;
    kind: string;
    maskedText: string;
  }>;
}

export interface TexTranslateBuildResult {
  ok: boolean;
  jobId: string;
  docId: string;
  originalPdfPath?: string;
  compiledDocId?: string;
  compiledDocName?: string;
  pdfPath: string;
  texPath: string;
  pageCount: number;
  sourceType: TexSourceType;
  arxivId?: string | null;
  fallbackReason?: string | null;
  mode: TexCompileMode;
  figureTextMode?: FigureTextMode;
  targetLang: TranslateTargetLang;
  engineUsed: string;
  modelUsed?: string;
  segmentCount: number;
  translatedCount: number;
  logTail?: string;
  updatedAt: string;
}

export interface TexLinksSummary {
  isTranslatedDoc: boolean;
  originalDocId?: string;
  originalPdfPath?: string;
  originalDocName?: string;
  builds: TexTranslateBuildResult[];
  latest: TexTranslateBuildResult | null;
}
