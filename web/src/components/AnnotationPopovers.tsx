import React, { useEffect, useRef, useState } from 'react';
import {
  Bot,
  Check,
  Copy,
  GripHorizontal,
  Loader2,
  MessageSquare,
  MessageSquarePlus,
  MoreHorizontal,
  PanelRightOpen,
  Send,
  Settings,
  Sparkles,
  Trash2,
  User,
  X,
} from 'lucide-react';
import type {
  AnnotationColor,
  AnnotationStatus,
  AnnotationStyle,
  PdfAnnotation,
  QaAskRouteMode,
  QaMessage,
  QaSettings,
  QaThread,
} from '../../../src/types.js';
import type { HostCapabilitiesSummary } from '../mcpBridge.js';
import { COLOR_HEX } from './Drawers.js';

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

/**
 * Lightweight draggable floating position hook clamped inside current viewport.
 */
function useDraggablePopover(initialPos: { left: number; top: number }, width: number, resetKey: string) {
  const [pos, setPos] = useState(initialPos);
  const dragRef = useRef<{ startX: number; startY: number; origLeft: number; origTop: number } | null>(null);

  useEffect(() => {
    setPos(initialPos);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resetKey]);

  const onHeaderMouseDown = (e: React.MouseEvent) => {
    if ((e.target as HTMLElement).closest('button, select, input, textarea')) return;
    e.preventDefault();
    dragRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      origLeft: pos.left,
      origTop: pos.top,
    };
    const onMove = (ev: MouseEvent) => {
      if (!dragRef.current) return;
      const dx = ev.clientX - dragRef.current.startX;
      const dy = ev.clientY - dragRef.current.startY;
      setPos({
        left: clamp(dragRef.current.origLeft + dx, 8, Math.max(8, window.innerWidth - width - 8)),
        top: clamp(dragRef.current.origTop + dy, 44, Math.max(44, window.innerHeight - 120)),
      });
    };
    const onUp = () => {
      dragRef.current = null;
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  return { pos, onHeaderMouseDown };
}

/**
 * Safe lightweight inline formatter for assistant Markdown answers (code spans, bold, bullet lines)
 * with ZERO dangerouslySetInnerHTML so strict CSP / XSS guarantees hold.
 */
function renderFormattedText(text: string): React.ReactNode {
  const lines = text.split(/\r?\n/);
  const renderInline = (line: string): React.ReactNode[] => {
    const parts: React.ReactNode[] = [];
    const regex = /(`[^`]+`|\*\*[^*]+\*\*)/g;
    let lastIdx = 0;
    let m: RegExpExecArray | null;
    let key = 0;
    while ((m = regex.exec(line)) !== null) {
      if (m.index > lastIdx) parts.push(line.slice(lastIdx, m.index));
      const tok = m[0];
      if (tok.startsWith('`') && tok.endsWith('`')) {
        parts.push(
          <code key={key++} className="qa-inline-code">
            {tok.slice(1, -1)}
          </code>,
        );
      } else if (tok.startsWith('**') && tok.endsWith('**')) {
        parts.push(<strong key={key++}>{tok.slice(2, -2)}</strong>);
      }
      lastIdx = m.index + tok.length;
    }
    if (lastIdx < line.length) parts.push(line.slice(lastIdx));
    return parts;
  };

  return lines.map((line, i) => (
    <div key={i} className="qa-msg-line">
      {line.trim() === '' ? '\u00A0' : renderInline(line)}
    </div>
  ));
}

// ============================================================================
// 1. Floating Comment Popover (opened via 💬 corner badge or highlight click)
// ============================================================================

export interface CommentFloatingPopoverProps {
  annotation: PdfAnnotation;
  anchor: { x: number; y: number };
  dualMode: boolean;
  caps: HostCapabilitiesSummary;
  onClose: () => void;
  onOpenSidebar: (ann: PdfAnnotation) => void;
  onOpenQaAlso: () => void;
  onUpdateAnnotation: (
    annotationId: string,
    patch: { comment?: string; color?: AnnotationColor; style?: AnnotationStyle; status?: AnnotationStatus },
  ) => Promise<void>;
  onAddReply: (annotationId: string, text: string) => Promise<void>;
  onDeleteAnnotation: (annotationId: string) => Promise<void>;
  onInsertAnnotation: (ann: PdfAnnotation) => void;
  onCopyAnnotation: (ann: PdfAnnotation) => void;
}

export const CommentFloatingPopover: React.FC<CommentFloatingPopoverProps> = ({
  annotation,
  anchor,
  dualMode,
  caps,
  onClose,
  onOpenSidebar: _onOpenSidebar,
  onOpenQaAlso: _onOpenQaAlso,
  onUpdateAnnotation,
  onAddReply: _onAddReply,
  onDeleteAnnotation,
  onInsertAnnotation,
  onCopyAnnotation,
}) => {
  const width = dualMode && window.innerWidth >= 700 ? 286 : Math.min(304, Math.max(236, window.innerWidth - 20));
  const initialLeft = clamp(anchor.x - width / 2, 10, Math.max(10, window.innerWidth - width - 10));
  const initialTop = clamp(anchor.y + 12, 48, Math.max(48, window.innerHeight - 230));

  const { pos, onHeaderMouseDown } = useDraggablePopover(
    { left: initialLeft, top: initialTop },
    width,
    `comment_${annotation.id}_${dualMode}`,
  );

  const [commentDraft, setCommentDraft] = useState(annotation.comment);
  const [busy, setBusy] = useState(false);
  const [showMore, setShowMore] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    setCommentDraft(annotation.comment);
    setShowMore(false);
  }, [annotation.id, annotation.comment]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(180, Math.max(42, el.scrollHeight))}px`;
  }, [annotation.id, commentDraft]);

  const canChangeStyle =
    annotation.style === 'highlight' || annotation.style === 'underline' || annotation.style === 'strike';

  const handleSave = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await onUpdateAnnotation(annotation.id, { comment: commentDraft });
    } finally {
      setBusy(false);
    }
  };

  const flipMoreMenuUp = pos.top > window.innerHeight - 250;

  return (
    <div
      className="float-window comment-float-window"
      style={{ left: pos.left, top: pos.top, width }}
      onMouseDown={(e) => {
        e.stopPropagation();
        onHeaderMouseDown(e);
      }}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="comment-card-top">
        <span className="pop-color-dot" style={{ background: COLOR_HEX[annotation.color] }} />
        <textarea
          ref={textareaRef}
          className="borderless-textarea"
          rows={1}
          placeholder="输入评论（Ctrl+Enter 保存）..."
          value={commentDraft}
          onChange={(e) => setCommentDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void handleSave();
            } else if (e.key === 'Escape') {
              onClose();
            }
          }}
        />
        <button type="button" className="comment-micro-close" onClick={onClose} title="关闭" aria-label="关闭">
          <X size={13} />
        </button>
      </div>

      {annotation.replies.length > 0 && (
        <div className="ann-replies" style={{ marginTop: 2 }}>
          {annotation.replies.map((r) => (
            <div key={r.id} className="ann-reply-item">
              {r.author === 'agent' ? <Bot size={11} /> : <User size={11} />}
              <span>{r.text}</span>
            </div>
          ))}
        </div>
      )}

      <div className="comment-float-footer">
        <div className="comment-footer-group">
          <button
            type="button"
            className="comment-ghost-btn"
            onClick={() => (caps.canUpdateModelContext ? onInsertAnnotation(annotation) : onCopyAnnotation(annotation))}
            title={caps.canUpdateModelContext ? '插入对话' : '复制批注'}
          >
            <MessageSquarePlus size={12} /> 插入
          </button>
          <button
            type="button"
            className="comment-ghost-btn danger"
            onClick={async () => {
              await onDeleteAnnotation(annotation.id);
              onClose();
            }}
            title="删除"
          >
            <Trash2 size={12} /> 删除
          </button>
        </div>

        <div className="comment-footer-group">
          <div className="comment-more-wrap">
            <button
              type="button"
              className={`comment-ghost-btn icon-only ${showMore ? 'active' : ''}`}
              onClick={() => setShowMore((v) => !v)}
              title="更多"
              aria-label="更多"
            >
              <MoreHorizontal size={14} />
            </button>
            {showMore && (
              <div
                className={`comment-more-menu ${flipMoreMenuUp ? 'flip-up' : ''}`}
                onClick={(e) => e.stopPropagation()}
              >
                <div>
                  <div className="comment-more-label">颜色</div>
                  <div className="comment-swatch-row">
                    {(Object.keys(COLOR_HEX) as AnnotationColor[]).map((c) => (
                      <button
                        key={c}
                        type="button"
                        className={`comment-swatch ${annotation.color === c ? 'selected' : ''}`}
                        style={{ background: COLOR_HEX[c] }}
                        title={`颜色: ${c}`}
                        onClick={() => void onUpdateAnnotation(annotation.id, { color: c })}
                      >
                        {annotation.color === c && <Check size={10} strokeWidth={3} color="#ffffff" />}
                      </button>
                    ))}
                  </div>
                </div>
                {canChangeStyle && (
                  <div>
                    <div className="comment-more-label">样式</div>
                    <div className="comment-seg-track">
                      {(
                        [
                          ['highlight', '高亮'],
                          ['underline', '下划线'],
                          ['strike', '删除线'],
                        ] as Array<[AnnotationStyle, string]>
                      ).map(([s, label]) => (
                        <button
                          key={s}
                          type="button"
                          className={`comment-seg-item ${annotation.style === s ? 'selected' : ''}`}
                          onClick={() => void onUpdateAnnotation(annotation.id, { style: s })}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
          <button
            type="button"
            className="comment-save-pill"
            disabled={busy}
            onClick={() => void handleSave()}
            title="保存评论"
          >
            保存
          </button>
        </div>
      </div>
    </div>
  );
};

// ============================================================================
// 2. Floating Multi-Turn AI Q&A Popover (opened via ✨ AI badge / 问 AI)
// ============================================================================

export interface QaFloatingPopoverProps {
  docId: string;
  annotation: PdfAnnotation;
  thread: QaThread | null;
  snapshotDataUrl?: string;
  anchor: { x: number; y: number };
  dualMode: boolean;
  asking: boolean;
  caps: HostCapabilitiesSummary;
  qaSettings: QaSettings | null;
  routeOverride: QaAskRouteMode | null;
  onChangeRouteOverride: (mode: QaAskRouteMode | null) => void;
  onAskQuestion: (question: string) => Promise<void>;
  onDeleteMessage: (messageId: string) => Promise<void>;
  onClearThread: () => Promise<void>;
  onOpenSettings: () => void;
  onOpenSidebar: (ann: PdfAnnotation) => void;
  onInsertThreadToChat: (thread: QaThread) => void;
  onCopyThread: (thread: QaThread) => void;
  onClose: () => void;
}

export const QaFloatingPopover: React.FC<QaFloatingPopoverProps> = ({
  annotation,
  thread,
  snapshotDataUrl,
  anchor,
  dualMode,
  asking,
  caps,
  qaSettings,
  routeOverride,
  onChangeRouteOverride,
  onAskQuestion,
  onDeleteMessage,
  onClearThread,
  onOpenSettings,
  onOpenSidebar,
  onInsertThreadToChat,
  onCopyThread,
  onClose,
}) => {
  const width = dualMode && window.innerWidth >= 700 ? 330 : Math.min(360, Math.max(255, window.innerWidth - 20));
  const initialLeft = dualMode
    ? window.innerWidth >= 700
      ? clamp(anchor.x + 8, 10, Math.max(10, window.innerWidth - width - 10))
      : clamp(anchor.x - width / 2, 10, Math.max(10, window.innerWidth - width - 10))
    : clamp(anchor.x - width / 2, 10, Math.max(10, window.innerWidth - width - 10));
  const initialTop = dualMode && window.innerWidth < 700
    ? clamp(anchor.y + 70, 80, Math.max(80, window.innerHeight - 360))
    : clamp(anchor.y + 12, 48, Math.max(48, window.innerHeight - 400));

  const { pos, onHeaderMouseDown } = useDraggablePopover(
    { left: initialLeft, top: initialTop },
    width,
    `qa_${annotation.id}_${dualMode}`,
  );

  const [input, setInput] = useState('');
  const [confirmClear, setConfirmClear] = useState(false);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  const messages: QaMessage[] = thread?.messages ?? [];
  const activeProfile =
    qaSettings?.profiles.find((p) => p.id === qaSettings.activeProfileId) ?? qaSettings?.profiles[0] ?? null;

  const effectiveMode: QaAskRouteMode = routeOverride ?? qaSettings?.askMode ?? 'auto';
  const resolvedDispatchLabel =
    effectiveMode === 'custom_api'
      ? activeProfile
        ? `自定义模型 · ${activeProfile.name}`
        : '自定义模型（未配置）'
      : effectiveMode === 'agy_session'
        ? caps.canSendMessage
          ? '同步当前 AGY 会话'
          : '无当前会话 · 存默认库'
        : caps.canSendMessage
          ? '智能: 发当前会话 + 记总库'
          : activeProfile
            ? `无会话 · ${activeProfile.name} 直答`
            : '无会话 · 存入默认库';

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages.length, asking]);

  useEffect(() => {
    const t = window.setTimeout(() => inputRef.current?.focus(), 60);
    return () => window.clearTimeout(t);
  }, [annotation.id]);

  useEffect(() => {
    if (!confirmClear) return;
    const t = window.setTimeout(() => setConfirmClear(false), 3000);
    return () => window.clearTimeout(t);
  }, [confirmClear]);

  const submitQuestion = async (q?: string) => {
    const text = (q ?? input).trim();
    if (!text || asking) return;
    if (!q) setInput('');
    await onAskQuestion(text);
  };

  return (
    <div
      className="float-window qa-float-window"
      style={{ left: pos.left, top: pos.top, width }}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="float-win-header qa-header" onMouseDown={onHeaderMouseDown}>
        <div className="float-win-title">
          <GripHorizontal size={12} style={{ opacity: 0.45 }} />
          <Sparkles size={13} style={{ color: '#6366f1' }} />
          <span>AI 问答 · 第 {annotation.page} 页</span>
          {messages.length > 0 && <span className="qa-count-pill">{messages.length} 条</span>}
        </div>
        <div className="float-win-actions">
          <select
            className="qa-route-select"
            style={{ fontSize: 11, padding: '1px 4px', height: 20, maxWidth: 82 }}
            value={effectiveMode}
            onChange={(e) => onChangeRouteOverride(e.target.value as QaAskRouteMode)}
            title={resolvedDispatchLabel}
          >
            <option value="auto">智能</option>
            <option value="agy_session">当前会话</option>
            <option value="custom_api">自定义</option>
          </select>
          <button
            type="button"
            className="icon-btn"
            onClick={onOpenSettings}
            title="问答设置"
          >
            <Settings size={13} />
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={() => onOpenSidebar(annotation)}
            title="在右侧总览栏中打开"
          >
            <PanelRightOpen size={13} />
          </button>
          <button type="button" className="icon-btn" onClick={onClose} title="收起为问答角标">
            <X size={14} />
          </button>
        </div>
      </div>

      {snapshotDataUrl && (
        <div className="qa-context-strip">
          <img
            src={snapshotDataUrl}
            alt="框选区域"
            className="qa-snip-thumb"
            style={{ maxHeight: 72, width: '100%', objectFit: 'contain' }}
          />
        </div>
      )}

      {/* Multi-turn conversation history */}
      <div className="qa-messages-scroll">
        {messages.length === 0 ? (
          <div className="qa-empty-hint">
            针对此处{annotation.hasSnapshot ? '框选区域' : '高亮'}直接提问（Enter 发送，Shift+Enter 换行）。
          </div>
        ) : (
          messages.map((msg) => (
            <div key={msg.id} className={`qa-bubble-wrap ${msg.role}`}>
              <div className="qa-bubble-meta">
                <span>
                  {msg.role === 'user' ? (
                    <>
                      <User size={10} /> 我
                    </>
                  ) : (
                    <>
                      <Bot size={10} /> {msg.model || 'AI'}
                    </>
                  )}
                </span>
                <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                  {msg.status === 'pending_reply' && (
                    <span className="qa-pending-tag">已发会话 · 等候回复同步</span>
                  )}
                  <button
                    type="button"
                    className="qa-msg-action"
                    onClick={() => void onDeleteMessage(msg.id)}
                    title="删除此条消息"
                  >
                    <X size={10} />
                  </button>
                </div>
              </div>
              <div className={`qa-bubble ${msg.role} ${msg.status === 'error' ? 'error' : ''}`}>
                {renderFormattedText(msg.content)}
              </div>
            </div>
          ))
        )}
        {asking && (
          <div className="qa-bubble-wrap assistant">
            <div className="qa-bubble assistant thinking">
              <Loader2 size={13} className="spin" /> 正在思考并写入问答库...
            </div>
          </div>
        )}
        <div ref={messagesEndRef} />
      </div>

      {/* Quick prompt chips */}
      <div className="qa-quick-chips">
        {['解释核心含义', '推导与物理意义', '翻译为中文', '总结关键结论'].map((q) => (
          <button
            key={q}
            type="button"
            className="qa-chip-btn"
            disabled={asking}
            onClick={() => void submitQuestion(q)}
          >
            {q}
          </button>
        ))}
      </div>

      {/* Multi-turn input footer */}
      <div className="qa-input-footer">
        <textarea
          ref={inputRef}
          className="qa-input-box"
          placeholder="针对该处提问或继续追问... (Enter 发送，Shift+Enter 换行)"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              void submitQuestion();
            } else if (e.key === 'Escape') {
              onClose();
            }
          }}
        />
        <div className="qa-footer-actions">
          <div style={{ display: 'flex', gap: 4 }}>
            {thread && messages.length > 0 && (
              <>
                <button
                  type="button"
                  className="mini-btn"
                  onClick={() => onInsertThreadToChat(thread)}
                  title={caps.canUpdateModelContext ? '把本轮多轮问答一键插入对话框' : '复制本轮多轮问答'}
                >
                  <MessageSquarePlus size={11} />
                </button>
                <button
                  type="button"
                  className="mini-btn"
                  onClick={() => onCopyThread(thread)}
                  title="复制完整问答记录"
                >
                  <Copy size={11} />
                </button>
                <button
                  type="button"
                  className="mini-btn"
                  style={confirmClear ? { color: '#fff', background: 'var(--text-danger)' } : { color: 'var(--text-danger)' }}
                  onClick={() => {
                    if (!confirmClear) {
                      setConfirmClear(true);
                      return;
                    }
                    setConfirmClear(false);
                    void onClearThread();
                  }}
                  title="清空该高亮的问答记录"
                >
                  <Trash2 size={11} /> {confirmClear ? '确认清空' : ''}
                </button>
              </>
            )}
          </div>
          <button
            type="button"
            className="mini-btn qa-send-btn"
            disabled={asking || !input.trim()}
            onClick={() => void submitQuestion()}
          >
            {asking ? <Loader2 size={12} className="spin" /> : <Send size={12} />} 发送提问
          </button>
        </div>
      </div>
    </div>
  );
};
