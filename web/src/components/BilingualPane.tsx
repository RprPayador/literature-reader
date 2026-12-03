import React, { useMemo } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Columns2,
  Copy,
  Languages,
  MessageSquarePlus,
  RefreshCw,
  Rows2,
  Send,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import type {
  BilingualTranslationEntry,
  QaSettings,
  TranslateEngineMode,
  TranslateTargetLang,
} from '../../../src/types.js';
import type { ExtractedParagraph } from '../pdfParagraphs.js';

export type BilingualLayoutMode = 'stacked' | 'side' | 'target_only';

interface BilingualPaneProps {
  title?: string;
  pageNumber: number;
  numPages?: number;
  paragraphs: ExtractedParagraph[];
  extracting: boolean;
  translating: boolean;
  translatingSegmentId: string | null;
  translationsBySegment: Map<string, BilingualTranslationEntry>;
  targetLang: TranslateTargetLang;
  engine: TranslateEngineMode;
  layoutMode: BilingualLayoutMode;
  qaSettings: QaSettings;
  canSendMessage: boolean;
  canInsertChat: boolean;
  syncingSession?: boolean;
  activeSegmentId?: string | null;
  onChangeTargetLang: (lang: TranslateTargetLang) => void;
  onChangeEngine: (engine: TranslateEngineMode) => void;
  onChangeLayoutMode: (mode: BilingualLayoutMode) => void;
  onJumpPage?: (page: number) => void;
  onTranslatePage: (forceRefresh?: boolean) => void;
  onTranslateSingle: (paragraph: ExtractedParagraph) => void;
  onClearPageCache: () => void;
  onSendToChatTranslate?: () => void;
  onFocusParagraph?: (paragraph: ExtractedParagraph) => void;
  onCopyText: (text: string, toastMsg: string) => void;
  onInsertToChat: (markdown: string, label: string) => void;
  onOpenModelSettings: () => void;
  onClose: () => void;
}

export const BilingualPane: React.FC<BilingualPaneProps> = ({
  title,
  pageNumber,
  numPages,
  paragraphs,
  extracting,
  translating,
  translatingSegmentId,
  translationsBySegment,
  targetLang,
  engine,
  layoutMode,
  qaSettings,
  canSendMessage,
  canInsertChat,
  syncingSession = false,
  activeSegmentId,
  onChangeTargetLang,
  onChangeEngine,
  onChangeLayoutMode,
  onJumpPage,
  onTranslatePage,
  onTranslateSingle,
  onClearPageCache,
  onSendToChatTranslate,
  onFocusParagraph,
  onCopyText,
  onInsertToChat,
  onOpenModelSettings,
  onClose,
}) => {
  const translatedCount = useMemo(() => {
    let count = 0;
    for (const p of paragraphs) {
      if (translationsBySegment.has(p.segmentId)) count++;
    }
    return count;
  }, [paragraphs, translationsBySegment]);

  const activeProfile = useMemo(() => {
    if (!qaSettings.profiles.length) return null;
    return (
      qaSettings.profiles.find((p) => p.id === qaSettings.activeProfileId) ??
      qaSettings.profiles[0]
    );
  }, [qaSettings]);

  const copyAllBilingual = () => {
    const blocks = paragraphs.map((p) => {
      const tr = translationsBySegment.get(p.segmentId);
      if (!tr) return p.text;
      return `${p.text}\n【译】${tr.translatedText}`;
    });
    onCopyText(blocks.join('\n\n'), '已复制本页双语对照文本');
  };

  const getEngineTag = (entry: BilingualTranslationEntry) => {
    if (entry.engine === 'agy_session') return '对话 AI';
    if (entry.engine === 'custom_api') return entry.model || 'LLM';
    return 'Google 机翻';
  };

  return (
    <aside className="side-drawer right bilingual-pane">
      <div className="drawer-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
          <Languages size={15} style={{ color: 'var(--ring-primary)', flexShrink: 0 }} />
          <strong style={{ fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {title || `双语对照 · 第 ${pageNumber}${numPages ? ` / ${numPages}` : ''} 页`}
          </strong>
        </div>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          {numPages && onJumpPage && (
            <>
              <button
                type="button"
                className="icon-btn"
                disabled={pageNumber <= 1}
                onClick={() => onJumpPage(pageNumber - 1)}
                title="上一页"
              >
                <ChevronLeft size={13} />
              </button>
              <button
                type="button"
                className="icon-btn"
                disabled={pageNumber >= numPages}
                onClick={() => onJumpPage(pageNumber + 1)}
                title="下一页"
              >
                <ChevronRight size={13} />
              </button>
            </>
          )}
          <button type="button" className="icon-btn" onClick={onClose} title="关闭双语对照栏">
            <X size={14} />
          </button>
        </div>
      </div>

      <div className="bilingual-controls">
        <div className="bilingual-control-row">
          <select
            className="bilingual-select"
            value={targetLang}
            onChange={(e) => onChangeTargetLang(e.target.value as TranslateTargetLang)}
            title="选择目标译文语言"
          >
            <option value="zh-CN">→ 简体中文</option>
            <option value="en">→ English</option>
          </select>

          <select
            className="bilingual-select"
            value={engine}
            onChange={(e) => onChangeEngine(e.target.value as TranslateEngineMode)}
            title="选择翻译引擎"
          >
            <option value="auto">
              {activeProfile ? `大模型 (${activeProfile.name})` : '未配 API (选对话精译或机翻)'}
            </option>
            <option value="custom_api">
              {activeProfile ? `自定义 LLM (${activeProfile.model})` : '自定义 LLM (点右侧「模型」配置)'}
            </option>
            <option value="free_mt">Google 机翻 (免费无上下文，易直译)</option>
          </select>

          <div className="bilingual-layout-pills" title="切换对照排版">
            <button
              type="button"
              className={`mini-btn ${layoutMode === 'stacked' ? 'accent' : ''}`}
              onClick={() => onChangeLayoutMode('stacked')}
              title="上下逐段对照"
            >
              <Rows2 size={12} />
            </button>
            <button
              type="button"
              className={`mini-btn ${layoutMode === 'side' ? 'accent' : ''}`}
              onClick={() => onChangeLayoutMode('side')}
              title="左右双栏对照"
            >
              <Columns2 size={12} />
            </button>
            <button
              type="button"
              className={`mini-btn ${layoutMode === 'target_only' ? 'accent' : ''}`}
              onClick={() => onChangeLayoutMode('target_only')}
              title="仅看译文"
            >
              译
            </button>
          </div>
        </div>

        <div className="bilingual-control-row">
          <button
            type="button"
            className="mini-btn accent"
            disabled={translating || extracting || paragraphs.length === 0}
            onClick={() => onTranslatePage(false)}
          >
            <Languages size={12} />
            {translating
              ? ' 翻译中...'
              : translatedCount >= paragraphs.length && paragraphs.length > 0
                ? ` 已译 ${translatedCount}/${paragraphs.length}`
                : ` 译本页 (${translatedCount}/${paragraphs.length})`}
          </button>

          {canSendMessage && onSendToChatTranslate && (
            <button
              type="button"
              className="mini-btn"
              disabled={syncingSession || paragraphs.length === 0}
              onClick={onSendToChatTranslate}
              title="交由当前对话 AI 学术精译并自动写回此对照栏"
            >
              <Send size={11} />
              {syncingSession ? ' 精译中...' : ' 对话精译'}
            </button>
          )}

          <button
            type="button"
            className="mini-btn"
            disabled={paragraphs.length === 0}
            onClick={copyAllBilingual}
            title="复制本页全部双语对照内容"
          >
            <Copy size={11} /> 复制
          </button>

          <button
            type="button"
            className="mini-btn"
            disabled={translating || translatedCount === 0}
            onClick={onClearPageCache}
            title="清除本页翻译缓存（随后可重新翻译）"
          >
            <Trash2 size={11} />
          </button>

          <button
            type="button"
            className="mini-btn"
            onClick={onOpenModelSettings}
            title="配置自定义翻译/问答 LLM API"
            style={{ marginLeft: 'auto' }}
          >
            <Sparkles size={11} /> 模型
          </button>
        </div>
      </div>

      <div className="bilingual-scroll">
        {extracting ? (
          <div className="empty-state">正在解析本页排版与段落...</div>
        ) : paragraphs.length === 0 ? (
          <div className="empty-state">
            本页未提取到可选文字（可能是纯扫描图片页，可用顶部「框选区域」框选后直接点「翻译」或「问 AI」）。
          </div>
        ) : (
          paragraphs.map((p) => {
            const entry = translationsBySegment.get(p.segmentId);
            const isBusy = translatingSegmentId === p.segmentId || (translating && !entry);
            const isActive = activeSegmentId === p.segmentId;
            return (
              <div
                key={p.segmentId}
                className={`bilingual-card layout-${layoutMode} ${p.kind === 'heading' ? 'is-heading' : ''} ${isActive ? 'active' : ''}`}
                onClick={() => onFocusParagraph?.(p)}
              >
                {layoutMode !== 'target_only' && (
                  <div className="bilingual-source">
                    <span className="bilingual-seg-num">#{p.index + 1}</span>
                    <span>{p.text}</span>
                  </div>
                )}

                <div className="bilingual-target">
                  {entry ? (
                    <div className="bilingual-target-text">{entry.translatedText}</div>
                  ) : isBusy ? (
                    <div className="bilingual-placeholder">正在翻译本段...</div>
                  ) : (
                    <button
                      type="button"
                      className="mini-btn"
                      onClick={(e) => {
                        e.stopPropagation();
                        onTranslateSingle(p);
                      }}
                    >
                      <Languages size={11} /> 译此段
                    </button>
                  )}

                  <div className="bilingual-card-actions" onClick={(e) => e.stopPropagation()}>
                    {entry && (
                      <>
                        <span className="bilingual-engine-chip">{getEngineTag(entry)}</span>
                        <button
                          type="button"
                          className="icon-btn tiny"
                          onClick={() => onTranslateSingle(p)}
                          title="重新翻译本段"
                        >
                          <RefreshCw size={11} />
                        </button>
                        <button
                          type="button"
                          className="icon-btn tiny"
                          onClick={() => onCopyText(`${p.text}\n${entry.translatedText}`, '已复制该段双语对照')}
                          title="复制本段双语"
                        >
                          <Copy size={11} />
                        </button>
                        {canInsertChat && (
                          <button
                            type="button"
                            className="icon-btn tiny"
                            onClick={() =>
                              onInsertToChat(
                                `> ${p.text}\n\n**译文**：${entry.translatedText}`,
                                `双语对照 p.${pageNumber} #${p.index + 1}`,
                              )
                            }
                            title="将此段原文与译文插入对话框"
                          >
                            <MessageSquarePlus size={11} />
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </div>
              </div>
            );
          })
        )}
      </div>
    </aside>
  );
};
