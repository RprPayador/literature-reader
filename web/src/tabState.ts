import type { OpenPdfTab } from '../../src/types.js';

export interface ViewerTab extends OpenPdfTab {
  file?: {
    name: string;
    resourceUri: string;
  };
  uploadKey?: string;
  previewDataUrl?: string;
}

export const MAX_VIEWER_TABS = 12;

export function normalizeTabPath(filePath: string): string {
  return filePath.replace(/\\/g, '/').trim().toLowerCase();
}

export function makeTabId(input: {
  path?: string;
  docId?: string;
  file?: { resourceUri: string };
  uploadKey?: string;
  name?: string;
}): string {
  if (input.path && input.path.trim()) {
    return `path:${normalizeTabPath(input.path)}`;
  }
  if (input.file?.resourceUri) {
    return `file:${input.file.resourceUri}`;
  }
  if (input.uploadKey) {
    return `upload:${input.uploadKey}`;
  }
  if (input.docId && !input.docId.startsWith('pending_')) {
    return `doc:${input.docId}`;
  }
  return `name:${(input.name || 'document').trim().toLowerCase()}`;
}

export function upsertViewerTab(
  tabs: ViewerTab[],
  incoming: ViewerTab,
): { tabs: ViewerTab[]; activeTabId: string } {
  const normIncomingPath = incoming.path ? normalizeTabPath(incoming.path) : '';
  const hasRealDocId = Boolean(incoming.docId && !incoming.docId.startsWith('pending_'));

  const existingIdx = tabs.findIndex((t) => {
    if (t.id === incoming.id) return true;
    if (normIncomingPath && t.path && normalizeTabPath(t.path) === normIncomingPath) return true;
    if (incoming.file?.resourceUri && t.file?.resourceUri === incoming.file.resourceUri) return true;
    if (hasRealDocId && t.docId && t.docId === incoming.docId) return true;
    return false;
  });

  if (existingIdx !== -1) {
    const prev = tabs[existingIdx];
    const merged: ViewerTab = {
      ...prev,
      ...incoming,
      id: incoming.path ? incoming.id : prev.id,
      docId: hasRealDocId ? incoming.docId : prev.docId,
      docKind: incoming.docKind ?? prev.docKind,
      name: incoming.name || prev.name,
      path: incoming.path || prev.path,
      file: incoming.file ?? prev.file,
      uploadKey: incoming.uploadKey ?? prev.uploadKey,
      previewDataUrl: incoming.previewDataUrl ?? prev.previewDataUrl,
    };
    const nextTabs = [...tabs];
    nextTabs[existingIdx] = merged;
    return { tabs: nextTabs, activeTabId: merged.id };
  }

  const nextTabs = [...tabs, incoming];
  while (nextTabs.length > MAX_VIEWER_TABS) {
    // Evict oldest inactive tab so the newly added active tab is always preserved
    const dropIdx = nextTabs.findIndex((t) => t.id !== incoming.id);
    if (dropIdx === -1) break;
    nextTabs.splice(dropIdx, 1);
  }
  return { tabs: nextTabs, activeTabId: incoming.id };
}

export function updateViewerTabMeta(
  tabs: ViewerTab[],
  tabId: string,
  patch: Partial<ViewerTab>,
): ViewerTab[] {
  const idx = tabs.findIndex((t) => t.id === tabId);
  if (idx === -1) return tabs;
  const next = [...tabs];
  next[idx] = { ...next[idx], ...patch };
  return next;
}

export function closeViewerTab(
  tabs: ViewerTab[],
  tabId: string,
  activeTabId: string | null,
): { tabs: ViewerTab[]; nextActiveTab: ViewerTab | null } {
  const closedIdx = tabs.findIndex((t) => t.id === tabId);
  if (closedIdx === -1) {
    const active = activeTabId ? tabs.find((t) => t.id === activeTabId) ?? null : null;
    return { tabs, nextActiveTab: active };
  }
  const nextTabs = tabs.filter((t) => t.id !== tabId);
  if (nextTabs.length === 0) {
    return { tabs: nextTabs, nextActiveTab: null };
  }
  if (activeTabId === tabId) {
    const targetIdx = Math.min(closedIdx, nextTabs.length - 1);
    return { tabs: nextTabs, nextActiveTab: nextTabs[targetIdx] };
  }
  const currentActive = activeTabId ? nextTabs.find((t) => t.id === activeTabId) ?? null : null;
  return { tabs: nextTabs, nextActiveTab: currentActive };
}

export function toFileUri(filePath: string): string {
  const trimmed = (filePath || '').trim();
  if (!trimmed) return 'file:///';
  if (/^file:\/\//i.test(trimmed)) {
    return trimmed;
  }

  const slashPath = trimmed.replace(/\\/g, '/');

  // UNC network share: //server/share/path -> file://server/share/path
  if (slashPath.startsWith('//')) {
    const uncParts = slashPath.slice(2).split('/').filter(Boolean);
    if (uncParts.length === 0) return 'file:///';
    const [host, ...rest] = uncParts;
    return `file://${host}/${rest.map((s) => encodeURIComponent(s)).join('/')}`;
  }

  const isWinDrive = /^[A-Za-z]:(\/|$)/.test(slashPath);
  const rawSegments = slashPath.replace(/^\/+/, '').split('/');
  const encodedSegments = rawSegments.map((seg, idx) => {
    if (idx === 0 && isWinDrive && /^[A-Za-z]:$/.test(seg)) {
      return `${seg[0].toUpperCase()}:`;
    }
    return encodeURIComponent(seg);
  });

  return `file:///${encodedSegments.join('/')}`;
}

export interface PdfDragPayloadInput {
  path?: string;
  name: string;
  docId?: string;
  mimeType?: string;
}

export function buildPdfDragPayload(input: PdfDragPayloadInput): {
  fileUri: string;
  codeUriList: string;
  plainText: string;
  downloadUrl: string;
} | null {
  const cleanPath = (input.path || '').trim();
  if (!cleanPath) return null;
  const fileUri = toFileUri(cleanPath);
  const name = (input.name || 'document.pdf').trim() || 'document.pdf';
  const mime =
    input.mimeType ||
    (/\.(?:md|markdown)$/i.test(name) ? 'text/markdown' : /\.txt$/i.test(name) ? 'text/plain' : 'application/pdf');
  return {
    fileUri,
    codeUriList: fileUri,
    plainText: cleanPath,
    downloadUrl: `${mime}:${encodeURIComponent(name)}:${fileUri}`,
  };
}

export function attachPdfDragData(
  dt: DataTransfer | null | undefined,
  input: PdfDragPayloadInput,
  opts?: { preserveInternal?: boolean },
): boolean {
  if (!dt) return false;
  const payload = buildPdfDragPayload(input);
  if (!payload) return false;
  try {
    dt.effectAllowed = opts?.preserveInternal ? 'copyMove' : 'copy';
    dt.setData('text/uri-list', payload.fileUri);
    dt.setData('application/vnd.code.uri-list', payload.codeUriList);
    dt.setData('text/plain', payload.plainText);
    dt.setData('DownloadURL', payload.downloadUrl);
    return true;
  } catch {
    return false;
  }
}
