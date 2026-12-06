import React, { useEffect, useRef, useState } from 'react';
import {
  Bot,
  Check,
  MessageSquarePlus,
  MoreHorizontal,
  Trash2,
  User,
  X,
} from 'lucide-react';
import type {
  AnnotationColor,
  AnnotationStatus,
  AnnotationStyle,
  PdfAnnotation,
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

export interface CommentFloatingPopoverProps {
  annotation: PdfAnnotation;
  anchor: { x: number; y: number };
  caps: HostCapabilitiesSummary;
  onClose: () => void;
  onOpenSidebar: (ann: PdfAnnotation) => void;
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
  caps,
  onClose,
  onOpenSidebar: _onOpenSidebar,
  onUpdateAnnotation,
  onAddReply: _onAddReply,
  onDeleteAnnotation,
  onInsertAnnotation,
  onCopyAnnotation,
}) => {
  const width = Math.min(304, Math.max(236, window.innerWidth - 20));
  const initialLeft = clamp(anchor.x - width / 2, 10, Math.max(10, window.innerWidth - width - 10));
  const initialTop = clamp(anchor.y + 12, 48, Math.max(48, window.innerHeight - 230));

  const { pos, onHeaderMouseDown } = useDraggablePopover(
    { left: initialLeft, top: initialTop },
    width,
    `comment_${annotation.id}`,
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
            <MessageSquarePlus size={12} /> {caps.canUpdateModelContext ? '插入' : '复制'}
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
