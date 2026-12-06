import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Code2,
  ExternalLink,
  FileText,
  Languages,
  Loader2,
  RefreshCw,
  RotateCcw,
  Settings,
  X,
} from 'lucide-react';
import type {
  FigureTextMode,
  PdfDocumentRecord,
  QaSettings,
  ReaderPreferences,
  TexCompileMode,
  TexInspectResult,
  TexLinksSummary,
  TexTranslateBuildResult,
  TexTranslateEngine,
} from '../../../src/types.js';
import type { HostCapabilitiesSummary, McpBridge } from '../mcpBridge.js';
import { attachPdfDragData } from '../tabState.js';

interface NativeTranslateDrawerProps {
  bridge: McpBridge;
  docMeta: PdfDocumentRecord;
  numPages: number;
  qaSettings: QaSettings | null;
  readerSettings: ReaderPreferences;
  texLinks?: TexLinksSummary | null;
  caps: HostCapabilitiesSummary;
  onLinksUpdated?: (links: TexLinksSummary) => void;
  onOpenCompiledPdf: (pdfPath: string, docId?: string) => Promise<void>;
  onOpenInNewHostTab?: (pdfPath: string) => void;
  onOpenTexFile: (texPath: string) => Promise<void>;
  onOpenSettings: () => void;
  onShowToast: (msg: string) => void;
  onClose: () => void;
}

export const NativeTranslateDrawer: React.FC<NativeTranslateDrawerProps> = ({
  bridge,
  docMeta,
  numPages,
  qaSettings,
  readerSettings,
  texLinks,
  caps,
  onLinksUpdated,
  onOpenCompiledPdf,
  onOpenInNewHostTab,
  onOpenTexFile,
  onOpenSettings,
  onShowToast,
  onClose,
}) => {
  const hasCustomLlm = Boolean(qaSettings?.profiles && qaSettings.profiles.length > 0 && qaSettings.profiles[0]?.apiKey?.trim());
  const defaultEngine = (): TexTranslateEngine => {
    if (readerSettings.defaultTranslateEngine === 'custom_api' && hasCustomLlm) return 'custom_api';
    if (readerSettings.defaultTranslateEngine === 'free_mt') return 'free_mt';
    return hasCustomLlm ? 'custom_api' : caps.canSendMessage ? 'agy_session' : 'free_mt';
  };

  const [inspecting, setInspecting] = useState(false);
  const [inspectResult, setInspectResult] = useState<TexInspectResult | null>(null);
  const [arxivOverride, setArxivOverride] = useState('');
  const [pageRange, setPageRange] = useState('all');
  const [compileMode, setCompileMode] = useState<TexCompileMode>(readerSettings.defaultTranslateMode);
  const [figureTextMode, setFigureTextMode] = useState<FigureTextMode>(readerSettings.figureTextMode);
  const [engine, setEngine] = useState<TexTranslateEngine>(defaultEngine);
  const [saveAlongside, setSaveAlongside] = useState(readerSettings.defaultSaveAlongside);
  const [forceRefresh, setForceRefresh] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);

  const [running, setRunning] = useState(false);
  const [statusText, setStatusText] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [linksState, setLinksState] = useState<TexLinksSummary | null>(texLinks ?? null);
  const pollRef = useRef<number | null>(null);

  useEffect(() => {
    setLinksState(texLinks ?? null);
  }, [texLinks]);

  const runInspect = useCallback(
    async (manualArxiv?: string, overridePdfPath?: string, overrideDocId?: string) => {
      if (!caps.canCallServerTools) return;
      setInspecting(true);
      setErrorText(null);
      try {
        const res = await bridge.inspectTexSource({
          docId: overrideDocId ?? docMeta.docId,
          pdfPath: overridePdfPath ?? docMeta.path,
          arxivIdOverride: manualArxiv?.trim() || undefined,
        });
        setInspectResult(res);
        if (res.arxivId && !manualArxiv) {
          setArxivOverride(res.arxivId);
        }
      } catch (err) {
        setInspectResult(null);
        setErrorText(err instanceof Error ? err.message : String(err));
      } finally {
        setInspecting(false);
      }
    },
    [bridge, caps.canCallServerTools, docMeta.docId, docMeta.path],
  );

  const refreshLinks = useCallback(async () => {
    if (!caps.canCallServerTools) return null;
    try {
      const links = await bridge.getTexLinks(docMeta.docId);
      setLinksState(links);
      onLinksUpdated?.(links);
      return links;
    } catch {
      return null;
    }
  }, [bridge, caps.canCallServerTools, docMeta.docId, onLinksUpdated]);

  useEffect(() => {
    if (caps.canCallServerTools) {
      void refreshLinks().then((links) => {
        if (links?.isTranslatedDoc && links.originalPdfPath) {
          void runInspect(links.latest?.arxivId ?? undefined, links.originalPdfPath, links.originalDocId);
        } else {
          void runInspect();
        }
      });
    } else {
      void runInspect();
    }
    return () => {
      if (pollRef.current !== null) window.clearTimeout(pollRef.current);
    };
  }, [caps.canCallServerTools, docMeta.docId, refreshLinks, runInspect]);

  const latestBuild: TexTranslateBuildResult | null = linksState?.latest ?? null;
  const effectiveDocId =
    linksState?.isTranslatedDoc && linksState.originalDocId ? linksState.originalDocId : docMeta.docId;

  const handleRunCompile = async () => {
    if (!caps.canCallServerTools || running) return;
    if (!docMeta.path) {
      setErrorText('请打开本地或工作区中的 PDF 文件');
      return;
    }

    setRunning(true);
    setErrorText(null);

    const targetEngine: TexTranslateEngine =
      engine === 'auto'
        ? hasCustomLlm
          ? 'custom_api'
          : caps.canSendMessage
            ? 'agy_session'
            : 'free_mt'
        : engine;

    if (targetEngine === 'agy_session') {
      try {
        setStatusText('提取源码与图表...');
        const prep = await bridge.prepareTexTranslate({
          docId: effectiveDocId,
          arxivIdOverride: arxivOverride.trim() || undefined,
          pages: pageRange.trim() || 'all',
          targetLang: 'zh-CN',
          figureTextMode,
          forceRefresh,
        });

        if (prep.uncachedSegments.length === 0) {
          setStatusText('编译 PDF 中...');
          const built = await bridge.runTexTranslate({
            docId: effectiveDocId,
            mode: compileMode,
            targetLang: 'zh-CN',
            engine: 'free_mt',
            arxivIdOverride: arxivOverride.trim() || undefined,
            pages: pageRange.trim() || 'all',
            figureTextMode,
            forceRefresh: false,
            saveAlongsidePdf: saveAlongside,
          });
          await refreshLinks();
          setStatusText(`编译完成（${built.pageCount} 页）`);
          setRunning(false);
          if (built.pdfPath) await onOpenCompiledPdf(built.pdfPath, built.compiledDocId);
          return;
        }

        if (!caps.canSendMessage) {
          throw new Error('请先在设置中配置 API 模型或切换免费机翻');
        }

        setStatusText(`已提取 ${prep.uncachedSegments.length} 段，等待对话 AI 翻译...`);
        const packed = prep.uncachedSegments.map((s) => `[${s.id}] (${s.kind}) ${s.maskedText}`).join('\n\n');
        const prompt =
          `[PDF-TEX-TRANSLATE jobId=${prep.jobId} mode=${compileMode} figureTextMode=${figureTextMode} saveAlongside=${saveAlongside ? '1' : '0'}]\n` +
          `请将《${docMeta.name}》提取出的以下 ${prep.uncachedSegments.length} 个 LaTeX 片段逐段精准翻译为严谨学术中文，完成后立即调用 \`save_pdf_tex_translation\`（jobId="${prep.jobId}", mode="${compileMode}", figureTextMode="${figureTextMode}", saveAlongsidePdf=${saveAlongside}）。\n` +
          `规则：原样保留所有 [[TEX_k]] 占位符；保持 LaTeX 花括号配对。\n\n` +
          packed;

        const sent = await bridge.sendMessage(prompt);
        if (!sent) throw new Error('未能发送翻译请求到对话');
        onShowToast('已发送至当前对话翻译');

        const baselineUpdatedAt = latestBuild?.updatedAt ?? '';
        let attempts = 0;
        const pollBuild = () => {
          attempts++;
          bridge
            .getTexLinks(effectiveDocId)
            .then((links) => {
              if (links.latest && links.latest.updatedAt !== baselineUpdatedAt) {
                setLinksState(links);
                onLinksUpdated?.(links);
                setStatusText(`编译完成（${links.latest.pageCount} 页）`);
                setRunning(false);
                void onOpenCompiledPdf(links.latest.pdfPath, links.latest.compiledDocId);
                return;
              }
              if (attempts < 45) {
                pollRef.current = window.setTimeout(pollBuild, 2000);
              } else {
                setRunning(false);
                setStatusText('后台仍在处理，稍后可点击刷新结果');
              }
            })
            .catch(() => setRunning(false));
        };
        pollRef.current = window.setTimeout(pollBuild, 3000);
      } catch (err) {
        setErrorText(err instanceof Error ? err.message : String(err));
        setStatusText(null);
        setRunning(false);
      }
      return;
    }

    try {
      setStatusText('翻译并编译中...');
      const res = await bridge.runTexTranslate({
        docId: effectiveDocId,
        mode: compileMode,
        targetLang: 'zh-CN',
        engine: targetEngine === 'custom_api' ? 'custom_api' : 'free_mt',
        arxivIdOverride: arxivOverride.trim() || undefined,
        pages: pageRange.trim() || 'all',
        figureTextMode,
        forceRefresh,
        saveAlongsidePdf: saveAlongside,
      });
      await refreshLinks();
      setStatusText(`编译完成（${res.pageCount} 页）`);
      await onOpenCompiledPdf(res.pdfPath, res.compiledDocId);
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : String(err));
      setStatusText(null);
    } finally {
      setRunning(false);
    }
  };

  const sourceLabel = inspectResult
    ? inspectResult.sourceType === 'arxiv_source'
      ? `arXiv 源码 (${inspectResult.arxivId})`
      : inspectResult.sourceType === 'local_tex'
        ? '本地 .tex 源码'
        : 'PDF 逆向排版'
    : '检测中...';

  return (
    <aside className="side-drawer right native-tex-drawer">
      <div className="drawer-header">
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <Languages size={14} /> 原生 TeX 翻译
        </span>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          <button type="button" className="icon-btn" onClick={onOpenSettings} title="翻译与模型设置">
            <Settings size={13} />
          </button>
          <button type="button" className="icon-btn" onClick={onClose} title="关闭">
            <X size={14} />
          </button>
        </div>
      </div>

      <div className="native-tex-body">
        <div className="native-tex-section">
          <div className="native-tex-label-row">
            <span className={`native-tex-source-badge ${inspectResult?.sourceType === 'pdf_reverse_tex' ? 'reverse' : 'exact'}`}>
              {sourceLabel}
            </span>
            <button
              type="button"
              className="icon-btn tiny"
              onClick={() => void runInspect(arxivOverride)}
              disabled={inspecting}
              title="重新探测"
            >
              <RefreshCw size={11} className={inspecting ? 'spin' : undefined} />
            </button>
          </div>

          <div className="settings-seg-group">
            <button
              type="button"
              className={`mini-btn ${compileMode === 'bilingual' ? 'accent' : ''}`}
              onClick={() => setCompileMode('bilingual')}
            >
              双语对照
            </button>
            <button
              type="button"
              className={`mini-btn ${compileMode === 'replace' ? 'accent' : ''}`}
              onClick={() => setCompileMode('replace')}
            >
              纯中文版
            </button>
          </div>

          <div className="native-tex-field">
            <label>图表文字</label>
            <div className="settings-seg-group">
              {(
                [
                  ['keep', '保持原图'],
                  ['annotate', '旁注译文'],
                  ['redraw', '重绘译文'],
                ] as Array<[FigureTextMode, string]>
              ).map(([val, lbl]) => (
                <button
                  key={val}
                  type="button"
                  className={`mini-btn ${figureTextMode === val ? 'accent' : ''}`}
                  onClick={() => setFigureTextMode(val)}
                >
                  {lbl}
                </button>
              ))}
            </div>
          </div>

          <div className="native-tex-field">
            <label>翻译引擎</label>
            <select
              className="settings-field-input"
              value={engine}
              onChange={(e) => setEngine(e.target.value as TexTranslateEngine)}
            >
              {hasCustomLlm && (
                <option value="custom_api">API 模型（{qaSettings?.profiles[0]?.model}）</option>
              )}
              {caps.canSendMessage && <option value="agy_session">当前对话 AI</option>}
              {!hasCustomLlm && <option value="custom_api">自定义 API（未配置）</option>}
              <option value="free_mt">Google 机翻</option>
            </select>
          </div>

          <button
            type="button"
            className="mini-btn"
            style={{ alignSelf: 'flex-start' }}
            onClick={() => setShowAdvanced((v) => !v)}
          >
            {showAdvanced ? <ChevronDown size={11} /> : <ChevronRight size={11} />} 高级选项
          </button>

          {showAdvanced && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingTop: 2 }}>
              <div style={{ display: 'flex', gap: 6 }}>
                <input
                  type="text"
                  className="settings-field-input"
                  placeholder="arXiv ID (如 2401.12345)"
                  value={arxivOverride}
                  onChange={(e) => setArxivOverride(e.target.value)}
                />
                <button
                  type="button"
                  className="mini-btn"
                  onClick={() => void runInspect(arxivOverride)}
                  disabled={inspecting}
                >
                  探测
                </button>
              </div>
              {inspectResult?.sourceType === 'pdf_reverse_tex' && (
                <input
                  type="text"
                  className="settings-field-input"
                  placeholder={`页码范围 (共 ${numPages} 页，如 all / 1-3)`}
                  value={pageRange}
                  onChange={(e) => setPageRange(e.target.value)}
                />
              )}
              <label className="native-tex-check">
                <input
                  type="checkbox"
                  checked={saveAlongside}
                  onChange={(e) => setSaveAlongside(e.target.checked)}
                />
                保存到原 PDF 同级目录
              </label>
              <label className="native-tex-check">
                <input
                  type="checkbox"
                  checked={forceRefresh}
                  onChange={(e) => setForceRefresh(e.target.checked)}
                />
                忽略缓存重译
              </label>
            </div>
          )}
        </div>

        <div className="native-tex-actions">
          <button
            type="button"
            className="primary-btn native-tex-run-btn"
            disabled={running || !docMeta.path}
            onClick={() => void handleRunCompile()}
          >
            {running ? <Loader2 size={14} className="spin" /> : <Languages size={14} />}
            {running ? ' 编译中...' : ' 开始翻译并编译'}
          </button>

          {statusText && (
            <div className="native-tex-status">
              <span>{statusText}</span>
              {running && engine === 'agy_session' && (
                <button type="button" className="mini-btn" onClick={() => void refreshLinks()}>
                  刷新
                </button>
              )}
            </div>
          )}

          {errorText && <pre className="native-tex-error">{errorText}</pre>}
        </div>

        {linksState && (linksState.builds.length > 0 || (linksState.isTranslatedDoc && linksState.originalPdfPath)) && (
          <div className="native-tex-result-card">
            <div className="native-tex-result-title">
              <CheckCircle2 size={13} style={{ color: 'var(--text-success)' }} />
              <span>关联版本</span>
            </div>

            {linksState.isTranslatedDoc && linksState.originalPdfPath && (
              <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="mini-btn accent"
                  onClick={() => void onOpenCompiledPdf(linksState.originalPdfPath!, linksState.originalDocId)}
                >
                  <RotateCcw size={11} /> 原版 PDF
                </button>
                {onOpenInNewHostTab && (
                  <button
                    type="button"
                    className="mini-btn"
                    onClick={() => onOpenInNewHostTab(linksState.originalPdfPath!)}
                    title="独立标签打开"
                  >
                    <ExternalLink size={11} />
                  </button>
                )}
              </div>
            )}

            {linksState.builds.map((b) => {
              const isCurrent = b.compiledDocId === docMeta.docId;
              return (
                <div
                  key={`${b.mode}-${b.updatedAt}`}
                  draggable
                  onDragStart={(e) => {
                    attachPdfDragData(e.dataTransfer, {
                      path: b.pdfPath,
                      name: b.compiledDocName || 'translated.pdf',
                      docId: b.compiledDocId,
                    });
                  }}
                  style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}
                  title={`${b.pdfPath}（可拖入对话）`}
                >
                  <button
                    type="button"
                    className={`mini-btn ${isCurrent ? '' : 'accent'}`}
                    disabled={isCurrent}
                    onClick={() => void onOpenCompiledPdf(b.pdfPath, b.compiledDocId)}
                  >
                    <FileText size={11} /> {b.mode === 'bilingual' ? '双语版' : '纯中文版'} ({b.pageCount}p)
                  </button>
                  {onOpenInNewHostTab && (
                    <button
                      type="button"
                      className="mini-btn"
                      onClick={() => onOpenInNewHostTab(b.pdfPath)}
                      title="独立标签打开"
                    >
                      <ExternalLink size={11} />
                    </button>
                  )}
                  <button
                    type="button"
                    className="mini-btn"
                    onClick={() => void onOpenTexFile(b.texPath)}
                    title="查看 .tex 源码"
                  >
                    <Code2 size={11} />
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </aside>
  );
};
