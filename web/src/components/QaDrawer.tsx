import React, { useEffect, useState } from 'react';
import {
  Loader2,
  Search,
  Settings,
  Sparkles,
  X,
} from 'lucide-react';
import type { QaSettings, QaThread } from '../../../src/types.js';
import type { McpBridge } from '../mcpBridge.js';

interface QaHubDrawerProps {
  bridge: McpBridge;
  currentDocId?: string;
  currentDocName?: string;
  settings: QaSettings | null;
  onOpenSettings?: () => void;
  onJumpToThread: (thread: QaThread) => void;
  onClose: () => void;
  onShowToast: (msg: string) => void;
}

export const QaHubDrawer: React.FC<QaHubDrawerProps> = ({
  bridge,
  currentDocId,
  onOpenSettings,
  onJumpToThread,
  onClose,
  onShowToast,
}) => {
  const [scope, setScope] = useState<'current' | 'all'>(currentDocId ? 'current' : 'all');
  const [query, setQuery] = useState('');
  const [threads, setThreads] = useState<QaThread[]>([]);
  const [loading, setLoading] = useState(false);

  const loadHistory = async () => {
    setLoading(true);
    try {
      const res = await bridge.getQaThreads({
        docId: scope === 'current' && currentDocId ? currentDocId : undefined,
        query: query.trim() || undefined,
        limit: 120,
      });
      setThreads(res.threads);
    } catch (err) {
      onShowToast(`加载失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadHistory();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope, currentDocId, query]);

  return (
    <aside className="side-drawer right qa-hub-drawer">
      <div className="drawer-header">
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <Sparkles size={14} style={{ color: '#6366f1' }} /> 问答记录 ({threads.length})
        </span>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          {onOpenSettings && (
            <button type="button" className="icon-btn" onClick={onOpenSettings} title="问答与模型设置">
              <Settings size={13} />
            </button>
          )}
          <button type="button" className="icon-btn" onClick={onClose} title="关闭">
            <X size={14} />
          </button>
        </div>
      </div>

      <div className="drawer-subbar">
        <div className="search-input-wrap" style={{ height: 26 }}>
          <Search size={12} style={{ color: 'var(--text-tertiary)' }} />
          <input
            placeholder="搜索提问、回答或文档..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          {query && (
            <button type="button" className="tray-chip-x" onClick={() => setQuery('')}>
              <X size={12} />
            </button>
          )}
        </div>
        <div style={{ display: 'flex', gap: 4, width: '100%' }}>
          {currentDocId && (
            <button
              type="button"
              className={`mini-btn ${scope === 'current' ? 'accent' : ''}`}
              onClick={() => setScope('current')}
            >
              当前文档
            </button>
          )}
          <button
            type="button"
            className={`mini-btn ${scope === 'all' ? 'accent' : ''}`}
            onClick={() => setScope('all')}
          >
            全部文档
          </button>
        </div>
      </div>

      <div className="drawer-scroll">
        {loading ? (
          <div className="empty-state">
            <Loader2 size={14} className="spin" /> 加载中...
          </div>
        ) : threads.length === 0 ? (
          <div className="empty-state">暂无问答记录</div>
        ) : (
          threads.map((t) => {
            const lastMsg = t.messages[t.messages.length - 1];
            return (
              <div key={t.id} className="ann-card qa-hub-card" onClick={() => onJumpToThread(t)}>
                <div className="ann-card-header">
                  <span className="ann-meta-tag" title={t.docPath || t.docName}>
                    <Sparkles size={11} style={{ color: '#6366f1' }} />
                    {t.docName} · p.{t.page}
                  </span>
                  <span className="qa-route-badge">{t.messages.length} 轮</span>
                </div>
                <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-primary)' }}>{t.title}</div>
                {lastMsg && (
                  <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', lineHeight: 1.45 }}>
                    <strong style={{ fontWeight: 600 }}>
                      {lastMsg.role === 'user' ? '问：' : `${lastMsg.model || 'AI'}：`}
                    </strong>
                    {lastMsg.content.slice(0, 140)}
                    {lastMsg.content.length > 140 ? '…' : ''}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </aside>
  );
};
