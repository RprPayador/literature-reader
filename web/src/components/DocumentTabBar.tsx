import React from 'react';
import { ExternalLink, FileCode2, FileText, FolderOpen, Paperclip, Plus, X } from 'lucide-react';
import { attachPdfDragData, type ViewerTab } from '../tabState.js';

function isMarkdownTab(tab: ViewerTab): boolean {
  if (tab.docKind === 'md') return true;
  if (tab.docKind === 'pdf') return false;
  return /\.(?:md|markdown|txt)$/i.test(tab.name || tab.path || '');
}

interface DocumentTabBarProps {
  tabs: ViewerTab[];
  activeTabId: string | null;
  isLibraryActive: boolean;
  canPopOut: boolean;
  onSelectLibrary: () => void;
  onSelectTab: (tab: ViewerTab) => void;
  onCloseTab: (tabId: string) => void;
  onNewTab: () => void;
  onPopOutTab?: (tab: ViewerTab) => void;
  onAttachTabToChat?: (tab: ViewerTab) => void;
}

export const DocumentTabBar: React.FC<DocumentTabBarProps> = ({
  tabs,
  activeTabId,
  isLibraryActive,
  canPopOut,
  onSelectLibrary,
  onSelectTab,
  onCloseTab,
  onNewTab,
  onPopOutTab,
  onAttachTabToChat,
}) => {
  const activeTab = activeTabId ? tabs.find((t) => t.id === activeTabId) : undefined;
  const canPopActive = Boolean(canPopOut && onPopOutTab && activeTab?.path);
  const canAttachActive = Boolean(onAttachTabToChat && activeTab && !isLibraryActive);

  return (
    <div className="doc-tab-bar" role="tablist" aria-label="文档标签页">
      <button
        type="button"
        className={`doc-tab-library ${isLibraryActive ? 'active' : ''}`}
        onClick={onSelectLibrary}
        title="文献库"
      >
        <FolderOpen size={13} />
        <span>文献库</span>
      </button>

      <div className="doc-tab-list">
        {tabs.map((tab) => {
          const isActive = !isLibraryActive && tab.id === activeTabId;
          const isMd = isMarkdownTab(tab);
          return (
            <div
              key={tab.id}
              role="tab"
              aria-selected={isActive}
              draggable={Boolean(tab.path)}
              onDragStart={(e) => {
                if (tab.path) {
                  attachPdfDragData(e.dataTransfer, {
                    path: tab.path,
                    name: tab.name,
                    docId: tab.docId,
                  });
                }
              }}
              className={`doc-tab ${isActive ? 'active' : ''}`}
              title={tab.path ? `${tab.path}（可拖入对话）` : tab.name}
              onClick={() => onSelectTab(tab)}
              onAuxClick={(e) => {
                if (e.button === 1) {
                  e.preventDefault();
                  onCloseTab(tab.id);
                }
              }}
            >
              {isMd ? (
                <FileCode2 size={12} className="doc-tab-icon tree-icon-md" />
              ) : (
                <FileText size={12} className="doc-tab-icon" />
              )}
              <span className="doc-tab-name">{tab.name}</span>
              {!isMd && isActive && tab.lastPage && tab.lastPage >= 1 && (
                <span className="doc-tab-page">p.{tab.lastPage}</span>
              )}
              <button
                type="button"
                className="doc-tab-close"
                aria-label={`关闭 ${tab.name}`}
                title="关闭"
                onClick={(e) => {
                  e.stopPropagation();
                  onCloseTab(tab.id);
                }}
              >
                <X size={11} />
              </button>
            </div>
          );
        })}

        <button
          type="button"
          className="doc-tab-add"
          onClick={onNewTab}
          title="打开更多文档"
        >
          <Plus size={13} />
        </button>
      </div>

      {canAttachActive && activeTab && (
        <button
          type="button"
          className="doc-tab-popout"
          onClick={() => onAttachTabToChat!(activeTab)}
          title="附加当前文档到对话"
        >
          <Paperclip size={12} />
        </button>
      )}

      {canPopActive && activeTab && (
        <button
          type="button"
          className="doc-tab-popout"
          onClick={() => onPopOutTab!(activeTab)}
          title="在独立标签页中打开"
        >
          <ExternalLink size={12} />
        </button>
      )}
    </div>
  );
};
