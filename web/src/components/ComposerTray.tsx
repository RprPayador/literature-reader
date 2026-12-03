import React, { useState } from 'react';
import { CheckCircle2, Copy, Send, Trash2, X } from 'lucide-react';
import type { StagedChatItem } from '../../../src/types.js';
import type { HostCapabilitiesSummary } from '../mcpBridge.js';

interface ComposerTrayProps {
  items: StagedChatItem[];
  caps: HostCapabilitiesSummary;
  onRemoveItem: (id: string) => void;
  onClearAll: () => void;
  onCopyAll: () => void;
  onSendNow: (prompt: string) => Promise<void>;
}

export const ComposerTray: React.FC<ComposerTrayProps> = ({
  items,
  caps,
  onRemoveItem,
  onClearAll,
  onCopyAll,
  onSendNow,
}) => {
  const [quickPrompt, setQuickPrompt] = useState('');
  const [sending, setSending] = useState(false);

  if (items.length === 0) return null;

  const handleSend = async () => {
    if (sending) return;
    setSending(true);
    try {
      await onSendNow(quickPrompt.trim() || '请结合我从 PDF 中插入的引用和批注为我解答分析。');
      setQuickPrompt('');
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="composer-tray">
      <div className="tray-header">
        <span
          className="tray-title"
          title="插入上下文由 Antigravity 宿主路由至打开此 PDF 面板的所属对话。若发现插入到了子代理会话，请关闭此 PDF 标签并从主对话重新打开，或直接点击右侧「复制」粘贴到主对话。"
        >
          <CheckCircle2 size={14} />
          {caps.canUpdateModelContext
            ? `已插入当前所属对话上下文 (${items.length} 项 · 如发偏到子代理请从主对话重开或点复制)`
            : `已暂存引用 (${items.length} 项 · 全屏模式可复制粘贴)`}
        </span>

        <div style={{ display: 'flex', gap: 4 }}>
          <button type="button" className="mini-btn" onClick={onCopyAll} title="复制全部引用 Markdown">
            <Copy size={11} /> 复制
          </button>
          <button
            type="button"
            className="mini-btn"
            style={{ color: 'var(--text-danger)' }}
            onClick={onClearAll}
            title="清空已插入的上下文"
          >
            <Trash2 size={11} /> 清空
          </button>
        </div>
      </div>

      <div className="tray-chips">
        {items.map((item) => (
          <span key={item.id} className="tray-chip" title={item.markdown}>
            <span className="tray-chip-text">{item.label}</span>
            <button
              type="button"
              className="tray-chip-x"
              onClick={() => onRemoveItem(item.id)}
              aria-label={`移除 ${item.label}`}
            >
              <X size={12} />
            </button>
          </span>
        ))}
      </div>

      {caps.canSendMessage && (
        <div style={{ display: 'flex', gap: 6 }}>
          <input
            style={{
              flex: 1,
              height: 28,
              padding: '0 8px',
              borderRadius: 6,
              border: '1px solid var(--border-secondary)',
              background: 'var(--bg-primary)',
              fontSize: 12,
              minWidth: 0,
            }}
            placeholder="也可在此输入问题，按回车随上述 PDF 引用直接发给 AI..."
            value={quickPrompt}
            onChange={(e) => setQuickPrompt(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void handleSend();
              }
            }}
            disabled={sending}
          />
          <button
            type="button"
            className="icon-btn primary"
            style={{ height: 28 }}
            disabled={sending}
            onClick={() => void handleSend()}
          >
            <Send size={12} /> 发送
          </button>
        </div>
      )}
    </div>
  );
};
