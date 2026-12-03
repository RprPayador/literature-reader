import React, { useEffect, useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FileCode2,
  FileText,
  Folder,
  FolderOpen,
  FolderTree,
  Paperclip,
  RefreshCw,
  Search,
} from 'lucide-react';
import type { WorkspacePdfEntry } from '../../../src/types.js';
import { attachPdfDragData } from '../tabState.js';

interface DirNode {
  name: string;
  key: string;
  dirs: DirNode[];
  files: WorkspacePdfEntry[];
  totalCount: number;
}

interface WorkspaceTreeProps {
  entries: WorkspacePdfEntry[];
  workspaceRoot: string;
  availableRoots: string[];
  scanning: boolean;
  canSyncSession?: boolean;
  syncingSession?: boolean;
  onScanWorkspace: (rootDir?: string) => void;
  onSyncSessionWorkspace?: () => void;
  onOpenEntry: (entry: WorkspacePdfEntry) => void;
  onOpenInNewHostTab?: (filePath: string) => void;
  onAttachPdfToChat?: (file: { path: string; name: string }) => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function getEntryType(entry: WorkspacePdfEntry): 'pdf' | 'md' {
  if (entry.fileType === 'md' || entry.fileType === 'pdf') return entry.fileType;
  const lower = entry.name.toLowerCase();
  return lower.endsWith('.md') || lower.endsWith('.markdown') ? 'md' : 'pdf';
}

function buildTree(entries: WorkspacePdfEntry[]): { root: DirNode; allDirKeys: string[] } {
  interface MutableDirNode {
    name: string;
    key: string;
    dirsMap: Map<string, MutableDirNode>;
    files: WorkspacePdfEntry[];
  }

  const root: MutableDirNode = {
    name: '',
    key: '',
    dirsMap: new Map(),
    files: [],
  };

  for (const entry of entries) {
    const rel = (entry.relativePath || entry.name).replace(/\\/g, '/').replace(/^\/+/, '');
    const parts = rel.split('/').filter(Boolean);
    if (parts.length <= 1) {
      root.files.push(entry);
      continue;
    }
    let cursor = root;
    let currentKey = '';
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i];
      currentKey = currentKey ? `${currentKey}/${seg}` : seg;
      let child = cursor.dirsMap.get(seg);
      if (!child) {
        child = {
          name: seg,
          key: currentKey,
          dirsMap: new Map(),
          files: [],
        };
        cursor.dirsMap.set(seg, child);
      }
      cursor = child;
    }
    cursor.files.push(entry);
  }

  const allDirKeys: string[] = [];
  const finalize = (node: MutableDirNode): DirNode => {
    if (node.key) allDirKeys.push(node.key);
    const dirs = Array.from(node.dirsMap.values())
      .map(finalize)
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
    const files = [...node.files].sort((a, b) =>
      a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }),
    );
    const totalCount = files.length + dirs.reduce((sum, d) => sum + d.totalCount, 0);
    return {
      name: node.name,
      key: node.key,
      dirs,
      files,
      totalCount,
    };
  };

  return { root: finalize(root), allDirKeys };
}

export const WorkspaceTree: React.FC<WorkspaceTreeProps> = ({
  entries,
  workspaceRoot,
  availableRoots,
  scanning,
  canSyncSession = false,
  syncingSession = false,
  onScanWorkspace,
  onSyncSessionWorkspace,
  onOpenEntry,
  onOpenInNewHostTab,
  onAttachPdfToChat,
}) => {
  const [typeFilter, setTypeFilter] = useState<'all' | 'pdf' | 'md'>('all');
  const [query, setQuery] = useState('');
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(() => new Set());

  const counts = useMemo(() => {
    let pdf = 0;
    let md = 0;
    for (const item of entries) {
      if (getEntryType(item) === 'md') md++;
      else pdf++;
    }
    return { all: entries.length, pdf, md };
  }, [entries]);

  const filteredEntries = useMemo(() => {
    const q = query.trim().toLowerCase();
    return entries.filter((entry) => {
      const t = getEntryType(entry);
      if (typeFilter !== 'all' && t !== typeFilter) return false;
      if (!q) return true;
      return (
        entry.name.toLowerCase().includes(q) ||
        entry.relativePath.toLowerCase().includes(q)
      );
    });
  }, [entries, typeFilter, query]);

  const { root, allDirKeys } = useMemo(() => buildTree(filteredEntries), [filteredEntries]);

  useEffect(() => {
    if (allDirKeys.length === 0) return;
    if (filteredEntries.length <= 40 || allDirKeys.length <= 8) {
      setExpandedDirs(new Set(allDirKeys));
    } else {
      const topDirs = allDirKeys.filter((k) => !k.includes('/'));
      setExpandedDirs(new Set(topDirs));
    }
  }, [workspaceRoot, entries.length]); // eslint-disable-line react-hooks/exhaustive-deps

  const forceExpandAll = query.trim().length > 0;

  const toggleDir = (key: string) => {
    setExpandedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const renderFileRow = (entry: WorkspacePdfEntry, depth: number) => {
    const fileType = getEntryType(entry);
    const isMd = fileType === 'md';
    return (
      <div
        key={entry.path}
        draggable
        onDragStart={(e) => {
          attachPdfDragData(e.dataTransfer, {
            path: entry.path,
            name: entry.name,
            mimeType: isMd ? 'text/markdown' : 'application/pdf',
          });
        }}
        className="tree-file-row"
        style={{ paddingLeft: `${10 + depth * 18}px` }}
        onClick={(e) => {
          if (!isMd && (e.ctrlKey || e.metaKey) && onOpenInNewHostTab) {
            onOpenInNewHostTab(entry.path);
            return;
          }
          onOpenEntry(entry);
        }}
        title={isMd ? entry.path : `${entry.path}（可拖入对话 · Ctrl+点击独立标签）`}
      >
        {isMd ? (
          <FileCode2 size={15} className="tree-icon-md" />
        ) : (
          <FileText size={15} className="tree-icon-pdf" />
        )}
        <span className="tree-file-name">{entry.name}</span>
        <span className={`tree-type-badge ${isMd ? 'md' : 'pdf'}`}>{isMd ? 'MD' : 'PDF'}</span>
        <span className="tree-file-size">{formatBytes(entry.size)}</span>
        {!isMd && onAttachPdfToChat && (
          <button
            type="button"
            className="file-row-popout"
            title="附加到对话"
            onClick={(e) => {
              e.stopPropagation();
              onAttachPdfToChat({ path: entry.path, name: entry.name });
            }}
          >
            <Paperclip size={11} />
          </button>
        )}
        {!isMd && onOpenInNewHostTab && (
          <button
            type="button"
            className="file-row-popout"
            title="在独立标签页中打开"
            onClick={(e) => {
              e.stopPropagation();
              onOpenInNewHostTab(entry.path);
            }}
          >
            <ExternalLink size={12} />
          </button>
        )}
      </div>
    );
  };

  const renderDirNode = (node: DirNode, depth: number): React.ReactNode => {
    const isExpanded = forceExpandAll || expandedDirs.has(node.key);
    return (
      <div key={node.key} className="tree-dir-group">
        <div
          className="tree-dir-row"
          style={{ paddingLeft: `${8 + depth * 18}px` }}
          onClick={() => toggleDir(node.key)}
          title={node.key}
        >
          <span className="tree-chevron">
            {isExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          </span>
          {isExpanded ? (
            <FolderOpen size={15} className="tree-icon-folder" />
          ) : (
            <Folder size={15} className="tree-icon-folder" />
          )}
          <span className="tree-dir-name">{node.name}</span>
          <span className="tree-dir-count">{node.totalCount}</span>
        </div>
        {isExpanded && (
          <div className="tree-dir-children">
            {node.dirs.map((sub) => renderDirNode(sub, depth + 1))}
            {node.files.map((file) => renderFileRow(file, depth + 1))}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="workspace-panel">
      <div className="workspace-controls">
        <div className="workspace-root-bar">
          <FolderTree size={14} style={{ color: 'var(--ring-primary)', flexShrink: 0 }} />
          <span className="workspace-root-label">当前工作区</span>
          {availableRoots.length > 1 ? (
            <div className="workspace-multi-roots">
              {availableRoots.map((r) => (
                <button
                  key={r}
                  type="button"
                  className={`pill-btn ${r === workspaceRoot ? 'active' : ''}`}
                  onClick={() => onScanWorkspace(r)}
                  title={r}
                >
                  {r.split(/[/\\]/).filter(Boolean).pop() || r}
                </button>
              ))}
            </div>
          ) : (
            <code className="workspace-root-badge" title={workspaceRoot || '未检测到宿主工作区根目录'}>
              {workspaceRoot || '未检测到宿主工作区根目录'}
            </code>
          )}
          <div style={{ marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            {canSyncSession && onSyncSessionWorkspace && (
              <button
                type="button"
                className={`mini-btn ${workspaceRoot ? '' : 'accent'}`}
                disabled={syncingSession}
                onClick={onSyncSessionWorkspace}
                title="让当前对话助手把本会话的工作区根目录同步到工作区文档树"
              >
                {syncingSession ? '同步中...' : workspaceRoot ? '同步当前会话' : '关联当前会话工作区'}
              </button>
            )}
            <button
              type="button"
              className="mini-btn"
              disabled={scanning}
              onClick={() => onScanWorkspace(workspaceRoot || undefined)}
              title="重新扫描当前工作区中的 PDF 与 Markdown 文件"
            >
              <RefreshCw size={12} className={scanning ? 'spin' : undefined} />
              {scanning ? ' 扫描中...' : ' 重新扫描'}
            </button>
          </div>
        </div>

        <div className="workspace-filter-bar">
          <div className="workspace-type-pills">
            <button
              type="button"
              className={`pill-btn ${typeFilter === 'all' ? 'active' : ''}`}
              onClick={() => setTypeFilter('all')}
            >
              全部 ({counts.all})
            </button>
            <button
              type="button"
              className={`pill-btn ${typeFilter === 'pdf' ? 'active' : ''}`}
              onClick={() => setTypeFilter('pdf')}
            >
              PDF ({counts.pdf})
            </button>
            <button
              type="button"
              className={`pill-btn ${typeFilter === 'md' ? 'active' : ''}`}
              onClick={() => setTypeFilter('md')}
            >
              Markdown ({counts.md})
            </button>
          </div>

          <div className="workspace-search-box">
            <Search size={13} style={{ color: 'var(--text-tertiary)', flexShrink: 0 }} />
            <input
              value={query}
              placeholder="筛选工作区文件名或相对路径..."
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>

          {allDirKeys.length > 0 && (
            <div style={{ display: 'inline-flex', gap: 4 }}>
              <button
                type="button"
                className="mini-btn"
                onClick={() => setExpandedDirs(new Set(allDirKeys))}
              >
                展开全部
              </button>
              <button
                type="button"
                className="mini-btn"
                onClick={() => setExpandedDirs(new Set())}
              >
                折叠全部
              </button>
            </div>
          )}
        </div>
      </div>

      {scanning && entries.length === 0 ? (
        <div className="empty-state">扫描中...</div>
      ) : filteredEntries.length === 0 ? (
        <div className="empty-state">
          {!workspaceRoot ? (
            <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8 }}>
              <div>未关联工作区路径</div>
              {canSyncSession && onSyncSessionWorkspace && (
                <button
                  type="button"
                  className="mini-btn accent"
                  disabled={syncingSession}
                  onClick={onSyncSessionWorkspace}
                >
                  {syncingSession ? '正在关联...' : '关联当前工作区'}
                </button>
              )}
            </div>
          ) : entries.length === 0 ? (
            '当前工作区暂无 PDF / Markdown 文件'
          ) : (
            '无匹配文档'
          )}
        </div>
      ) : (
        <div className="workspace-tree">
          {root.dirs.map((dir) => renderDirNode(dir, 0))}
          {root.files.map((file) => renderFileRow(file, 0))}
        </div>
      )}
    </div>
  );
};
