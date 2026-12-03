import React, { useEffect, useState } from 'react';
import {
  BookOpen,
  Database,
  FolderCog,
  Languages,
  Loader2,
  Plus,
  Settings,
  Sparkles,
  Trash2,
  Wifi,
  X,
} from 'lucide-react';
import type {
  CanvasQualityMode,
  FigureTextMode,
  PageLayoutMode,
  PdfFitMode,
  QaAskRouteMode,
  QaModelProfile,
  QaProviderType,
  QaSettings,
  ReaderPreferences,
  TexCompileMode,
  TranslateEngineMode,
} from '../../../src/types.js';
import type { HostCapabilitiesSummary, McpBridge } from '../mcpBridge.js';

export type SettingsTabKey = 'reading' | 'translate' | 'qa' | 'library';

interface SettingsDrawerProps {
  bridge: McpBridge;
  caps: HostCapabilitiesSummary;
  initialTab: SettingsTabKey;
  readerSettings: ReaderPreferences;
  qaSettings: QaSettings | null;
  onReaderSettingsSaved: (next: ReaderPreferences) => void;
  onQaSettingsSaved: (next: QaSettings) => void;
  onLibraryRootChanged?: () => void;
  onShowToast: (msg: string) => void;
  onClose: () => void;
}

const PROVIDER_PRESETS: Array<{ label: string; provider: QaProviderType; baseUrl: string; model: string }> = [
  { label: 'DeepSeek', provider: 'openai-compatible', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  { label: 'OpenAI', provider: 'openai-compatible', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  { label: 'Gemini', provider: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com', model: 'gemini-2.5-flash' },
  { label: 'Claude', provider: 'anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude-sonnet-4-20250514' },
  { label: 'Ollama', provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:7b' },
];

export const SettingsDrawer: React.FC<SettingsDrawerProps> = ({
  bridge,
  caps,
  initialTab,
  readerSettings,
  qaSettings,
  onReaderSettingsSaved,
  onQaSettingsSaved,
  onLibraryRootChanged,
  onShowToast,
  onClose,
}) => {
  const [tab, setTab] = useState<SettingsTabKey>(initialTab);
  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  // Reading + Translate preferences draft
  const [prefs, setPrefs] = useState<ReaderPreferences>(readerSettings);
  const [savingPrefs, setSavingPrefs] = useState(false);

  // Q&A settings state
  const [dbPathDraft, setDbPathDraft] = useState(qaSettings?.qaDbPath ?? '');
  const [resolvedDbPath, setResolvedDbPath] = useState(qaSettings?.resolvedDbPath ?? '');
  const [askModeDraft, setAskModeDraft] = useState<QaAskRouteMode>(qaSettings?.askMode ?? 'auto');
  const [activeProfileIdDraft, setActiveProfileIdDraft] = useState(qaSettings?.activeProfileId ?? '');
  const [systemPromptDraft, setSystemPromptDraft] = useState(qaSettings?.defaultSystemPrompt ?? '');
  const [profilesDraft, setProfilesDraft] = useState<QaModelProfile[]>(qaSettings?.profiles ?? []);
  const [editingProfileId, setEditingProfileId] = useState<string | null>(null);
  const [testingProfileId, setTestingProfileId] = useState<string | null>(null);
  const [savingQa, setSavingQa] = useState(false);

  // Library root + Cache state
  const [libRootDraft, setLibRootDraft] = useState('');
  const [migrateOnChange, setMigrateOnChange] = useState(true);
  const [savingLib, setSavingLib] = useState(false);
  const [clearingCache, setClearingCache] = useState(false);

  useEffect(() => {
    setPrefs(readerSettings);
  }, [readerSettings]);

  useEffect(() => {
    if (!caps.canCallServerTools) return;
    bridge
      .getQaSettings()
      .then((s) => {
        onQaSettingsSaved(s);
        setDbPathDraft(s.qaDbPath ?? '');
        setResolvedDbPath(s.resolvedDbPath ?? '');
        setAskModeDraft(s.askMode);
        setActiveProfileIdDraft(s.activeProfileId ?? s.profiles[0]?.id ?? '');
        setSystemPromptDraft(s.defaultSystemPrompt ?? '');
        setProfilesDraft(s.profiles ?? []);
      })
      .catch(() => {});

    bridge
      .litGetOverview({ limit: 1 })
      .then((ov) => {
        if (ov?.config?.libraryRoot) setLibRootDraft(ov.config.libraryRoot);
      })
      .catch(() => {});
  }, [bridge, caps.canCallServerTools]); // eslint-disable-line react-hooks/exhaustive-deps

  const updatePref = async (patch: Partial<ReaderPreferences>) => {
    const optimistic = { ...prefs, ...patch };
    setPrefs(optimistic);
    if (!caps.canCallServerTools) {
      onReaderSettingsSaved(optimistic);
      return;
    }
    setSavingPrefs(true);
    try {
      const saved = await bridge.saveReaderSettings(patch);
      setPrefs(saved);
      onReaderSettingsSaved(saved);
    } catch (err) {
      onShowToast(`保存失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSavingPrefs(false);
    }
  };

  const addNewProfile = (preset?: (typeof PROVIDER_PRESETS)[number]) => {
    const id = `prof_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const next: QaModelProfile = {
      id,
      name: preset ? preset.label : '自定义模型',
      provider: preset?.provider ?? 'openai-compatible',
      baseUrl: preset?.baseUrl ?? 'https://api.openai.com/v1',
      apiKey: '',
      model: preset?.model ?? 'gpt-4o-mini',
      temperature: 0.3,
    };
    setProfilesDraft((prev) => [...prev, next]);
    if (!activeProfileIdDraft) setActiveProfileIdDraft(id);
    setEditingProfileId(id);
  };

  const handleSaveQa = async () => {
    setSavingQa(true);
    try {
      const saved = await bridge.saveQaSettings({
        qaDbPath: dbPathDraft.trim(),
        askMode: askModeDraft,
        activeProfileId: activeProfileIdDraft || profilesDraft[0]?.id,
        defaultSystemPrompt: systemPromptDraft.trim(),
        profiles: profilesDraft,
      });
      onQaSettingsSaved(saved);
      setResolvedDbPath(saved.resolvedDbPath ?? '');
      onShowToast('问答与模型设置已保存');
    } catch (err) {
      onShowToast(`保存失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSavingQa(false);
    }
  };

  const handleTestProfile = async (profile: QaModelProfile) => {
    setTestingProfileId(profile.id);
    try {
      const res = await bridge.testQaProfile(profile);
      onShowToast(res.ok ? `连接成功 (${res.latencyMs}ms)` : `连接失败：${res.error}`);
    } catch (err) {
      onShowToast(`测试失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setTestingProfileId(null);
    }
  };

  const handleApplyLibraryRoot = async () => {
    if (!libRootDraft.trim()) return;
    setSavingLib(true);
    try {
      const cfg = await bridge.litSetLibraryRoot(libRootDraft.trim(), migrateOnChange);
      setLibRootDraft(cfg.libraryRoot);
      onLibraryRootChanged?.();
      onShowToast(`文献库目录已更新：${cfg.libraryRoot}`);
    } catch (err) {
      onShowToast(`切换失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSavingLib(false);
    }
  };

  const handleClearCache = async () => {
    setClearingCache(true);
    try {
      const res = await bridge.clearTransientCache();
      const mb = (res.bytesFreed / (1024 * 1024)).toFixed(2);
      onShowToast(`已清理预览 ${res.previewsRemoved} 项、临时编译目录 ${res.texJobsRemoved} 项（释放 ${mb} MB）`);
    } catch (err) {
      onShowToast(`清理失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setClearingCache(false);
    }
  };

  return (
    <aside className="side-drawer right unified-settings-drawer" aria-label="设置">
      <div className="drawer-header">
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <Settings size={14} /> 设置中心
          {savingPrefs && <Loader2 size={11} className="spin" />}
        </span>
        <button type="button" className="icon-btn" onClick={onClose} title="关闭设置">
          <X size={14} />
        </button>
      </div>

      <div className="drawer-status-tabs">
        <button
          type="button"
          className={`drawer-status-tab ${tab === 'reading' ? 'active' : ''}`}
          onClick={() => setTab('reading')}
        >
          <BookOpen size={11} /> 阅读
        </button>
        <button
          type="button"
          className={`drawer-status-tab ${tab === 'translate' ? 'active' : ''}`}
          onClick={() => setTab('translate')}
        >
          <Languages size={11} /> 翻译
        </button>
        <button
          type="button"
          className={`drawer-status-tab ${tab === 'qa' ? 'active' : ''}`}
          onClick={() => setTab('qa')}
        >
          <Sparkles size={11} /> 模型
        </button>
        <button
          type="button"
          className={`drawer-status-tab ${tab === 'library' ? 'active' : ''}`}
          onClick={() => setTab('library')}
        >
          <FolderCog size={11} /> 文献库
        </button>
      </div>

      <div className="drawer-scroll" style={{ padding: 10, display: 'flex', flexDirection: 'column', gap: 12 }}>
        {tab === 'reading' && (
          <>
            <div className="qa-settings-section">
              <div className="qa-section-title">页面布局</div>
              <div className="settings-seg-group">
                {(
                  [
                    ['single', '单页'],
                    ['double', '双页'],
                    ['double-cover', '封面双页'],
                  ] as Array<[PageLayoutMode, string]>
                ).map(([val, label]) => (
                  <button
                    key={val}
                    type="button"
                    className={`mini-btn ${prefs.pageLayout === val ? 'accent' : ''}`}
                    onClick={() => void updatePref({ pageLayout: val })}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <div className="qa-settings-section">
              <div className="qa-section-title">打开 PDF 默认方式</div>
              <div className="settings-seg-group">
                {(
                  [
                    ['inner-tab', '内嵌新标签'],
                    ['host-tab', '独立宿主窗口'],
                  ] as const
                ).map(([val, label]) => (
                  <button
                    key={val}
                    type="button"
                    className={`mini-btn ${prefs.openPdfTarget === val ? 'accent' : ''}`}
                    onClick={() => void updatePref({ openPdfTarget: val })}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <div className="qa-settings-section">
              <div className="qa-section-title">默认缩放模式</div>
              <div className="settings-seg-group">
                {(
                  [
                    ['width', '适应宽度'],
                    ['page', '适应整页'],
                    ['manual', '固定比例'],
                  ] as Array<[PdfFitMode, string]>
                ).map(([val, label]) => (
                  <button
                    key={val}
                    type="button"
                    className={`mini-btn ${prefs.fitMode === val ? 'accent' : ''}`}
                    onClick={() => void updatePref({ fitMode: val })}
                  >
                    {label}
                  </button>
                ))}
              </div>
              {prefs.fitMode === 'manual' && (
                <div className="settings-inline-row">
                  <span>比例 {Math.round(prefs.defaultScale * 100)}%</span>
                  <input
                    type="range"
                    min={60}
                    max={200}
                    step={5}
                    value={Math.round(prefs.defaultScale * 100)}
                    onChange={(e) => void updatePref({ defaultScale: Number(e.target.value) / 100 })}
                  />
                </div>
              )}
            </div>

            <div className="qa-settings-section">
              <div className="qa-section-title">性能与显示</div>
              <div className="settings-seg-group">
                {(
                  [
                    ['standard', '标准画质 (省内存)'],
                    ['high', '高清画质'],
                  ] as Array<[CanvasQualityMode, string]>
                ).map(([val, label]) => (
                  <button
                    key={val}
                    type="button"
                    className={`mini-btn ${prefs.canvasQuality === val ? 'accent' : ''}`}
                    onClick={() => void updatePref({ canvasQuality: val })}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <div className="settings-inline-row">
                <span>缓存页数上限：{prefs.maxActivePages}</span>
                <input
                  type="range"
                  min={2}
                  max={8}
                  step={1}
                  value={prefs.maxActivePages}
                  onChange={(e) => void updatePref({ maxActivePages: Number(e.target.value) })}
                />
              </div>
              <label className="native-tex-check">
                <input
                  type="checkbox"
                  checked={prefs.darkPaper}
                  onChange={(e) => void updatePref({ darkPaper: e.target.checked })}
                />
                暗色护眼纸面
              </label>
              <label className="native-tex-check">
                <input
                  type="checkbox"
                  checked={prefs.autoReload}
                  onChange={(e) => void updatePref({ autoReload: e.target.checked })}
                />
                文件变更自动重载
              </label>
            </div>
          </>
        )}

        {tab === 'translate' && (
          <>
            <div className="qa-settings-section">
              <div className="qa-section-title">默认输出格式</div>
              <div className="settings-seg-group">
                {(
                  [
                    ['bilingual', '双语对照'],
                    ['replace', '纯中文'],
                  ] as Array<[TexCompileMode, string]>
                ).map(([val, label]) => (
                  <button
                    key={val}
                    type="button"
                    className={`mini-btn ${prefs.defaultTranslateMode === val ? 'accent' : ''}`}
                    onClick={() => void updatePref({ defaultTranslateMode: val })}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <div className="qa-settings-section">
              <div className="qa-section-title">图表文字处理</div>
              <div className="settings-seg-group">
                {(
                  [
                    ['keep', '保持原图'],
                    ['annotate', '旁注译文'],
                    ['redraw', '重绘译文'],
                  ] as Array<[FigureTextMode, string]>
                ).map(([val, label]) => (
                  <button
                    key={val}
                    type="button"
                    className={`mini-btn ${prefs.figureTextMode === val ? 'accent' : ''}`}
                    onClick={() => void updatePref({ figureTextMode: val })}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <div className="qa-settings-section">
              <div className="qa-section-title">默认翻译引擎</div>
              <select
                className="qa-field-input"
                value={prefs.defaultTranslateEngine}
                onChange={(e) =>
                  void updatePref({ defaultTranslateEngine: e.target.value as TranslateEngineMode })
                }
              >
                <option value="auto">智能选择</option>
                <option value="custom_api">自定义大模型 API</option>
                <option value="free_mt">Google 机翻</option>
              </select>
            </div>

            <div className="qa-settings-section">
              <label className="native-tex-check">
                <input
                  type="checkbox"
                  checked={prefs.autoLinkTranslatedPdf}
                  onChange={(e) => void updatePref({ autoLinkTranslatedPdf: e.target.checked })}
                />
                编译后自动关联到原文献附件
              </label>
              <label className="native-tex-check">
                <input
                  type="checkbox"
                  checked={prefs.defaultSaveAlongside}
                  onChange={(e) => void updatePref({ defaultSaveAlongside: e.target.checked })}
                />
                同时输出至原 PDF 目录
              </label>
            </div>
          </>
        )}

        {tab === 'qa' && (
          <>
            <div className="qa-settings-section">
              <div className="qa-section-title">
                <Database size={12} /> 问答数据库 (SQLite)
              </div>
              <input
                className="qa-field-input"
                placeholder="留空使用默认路径"
                value={dbPathDraft}
                onChange={(e) => setDbPathDraft(e.target.value)}
              />
              {resolvedDbPath && <div className="qa-hint-text">{resolvedDbPath}</div>}
            </div>

            <div className="qa-settings-section">
              <div className="qa-section-title">问答路由</div>
              <select
                className="qa-field-input"
                value={askModeDraft}
                onChange={(e) => setAskModeDraft(e.target.value as QaAskRouteMode)}
              >
                <option value="auto">自动选择</option>
                <option value="agy_session">当前对话 AI</option>
                <option value="custom_api">自定义 API</option>
              </select>
              <textarea
                className="popover-textarea"
                style={{ minHeight: 46, fontSize: 11.5 }}
                placeholder="系统提示词（可选）"
                value={systemPromptDraft}
                onChange={(e) => setSystemPromptDraft(e.target.value)}
              />
            </div>

            <div className="qa-settings-section">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <span className="qa-section-title">API 模型 ({profilesDraft.length})</span>
                <button type="button" className="mini-btn accent" onClick={() => addNewProfile()}>
                  <Plus size={11} /> 新增
                </button>
              </div>
              <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                {PROVIDER_PRESETS.map((preset) => (
                  <button
                    key={preset.label}
                    type="button"
                    className="qa-chip-btn"
                    onClick={() => addNewProfile(preset)}
                  >
                    + {preset.label}
                  </button>
                ))}
              </div>
              {profilesDraft.map((p) => {
                const isEditing = editingProfileId === p.id;
                const isActive = activeProfileIdDraft === p.id;
                return (
                  <div key={p.id} className={`qa-profile-card ${isActive ? 'active' : ''}`}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                      <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer', fontSize: 12, fontWeight: 600 }}>
                        <input
                          type="radio"
                          name="settings-qa-profile"
                          checked={isActive}
                          onChange={() => setActiveProfileIdDraft(p.id)}
                        />
                        {p.name}
                        <span style={{ fontSize: 10.5, fontWeight: 400, color: 'var(--text-tertiary)' }}>{p.model}</span>
                      </label>
                      <div style={{ display: 'flex', gap: 4 }}>
                        <button
                          type="button"
                          className="mini-btn"
                          onClick={() => void handleTestProfile(p)}
                          disabled={testingProfileId === p.id}
                        >
                          {testingProfileId === p.id ? <Loader2 size={11} className="spin" /> : <Wifi size={11} />} 测试
                        </button>
                        <button
                          type="button"
                          className="mini-btn"
                          onClick={() => setEditingProfileId(isEditing ? null : p.id)}
                        >
                          {isEditing ? '收起' : '编辑'}
                        </button>
                        <button
                          type="button"
                          className="mini-btn"
                          style={{ color: 'var(--text-danger)' }}
                          onClick={() => {
                            setProfilesDraft((prev) => prev.filter((x) => x.id !== p.id));
                            if (activeProfileIdDraft === p.id) setActiveProfileIdDraft('');
                          }}
                        >
                          <Trash2 size={11} />
                        </button>
                      </div>
                    </div>
                    {isEditing && (
                      <div className="qa-profile-form">
                        <input
                          className="qa-field-input"
                          placeholder="名称"
                          value={p.name}
                          onChange={(e) =>
                            setProfilesDraft((prev) => prev.map((x) => (x.id === p.id ? { ...x, name: e.target.value } : x)))
                          }
                        />
                        <select
                          className="qa-field-input"
                          value={p.provider}
                          onChange={(e) =>
                            setProfilesDraft((prev) =>
                              prev.map((x) => (x.id === p.id ? { ...x, provider: e.target.value as QaProviderType } : x)),
                            )
                          }
                        >
                          <option value="openai-compatible">OpenAI 兼容</option>
                          <option value="gemini">Gemini</option>
                          <option value="anthropic">Anthropic</option>
                        </select>
                        <input
                          className="qa-field-input"
                          placeholder="Base URL"
                          value={p.baseUrl}
                          onChange={(e) =>
                            setProfilesDraft((prev) => prev.map((x) => (x.id === p.id ? { ...x, baseUrl: e.target.value } : x)))
                          }
                        />
                        <input
                          className="qa-field-input"
                          placeholder="Model ID"
                          value={p.model}
                          onChange={(e) =>
                            setProfilesDraft((prev) => prev.map((x) => (x.id === p.id ? { ...x, model: e.target.value } : x)))
                          }
                        />
                        <input
                          type="password"
                          className="qa-field-input"
                          placeholder="API Key"
                          value={p.apiKey}
                          onChange={(e) =>
                            setProfilesDraft((prev) => prev.map((x) => (x.id === p.id ? { ...x, apiKey: e.target.value } : x)))
                          }
                        />
                      </div>
                    )}
                  </div>
                );
              })}
              <button type="button" className="primary-btn" disabled={savingQa} onClick={() => void handleSaveQa()}>
                {savingQa ? '保存中...' : '保存模型配置'}
              </button>
            </div>
          </>
        )}

        {tab === 'library' && (
          <>
            <div className="qa-settings-section">
              <div className="qa-section-title">文献库根目录</div>
              <input
                className="qa-field-input"
                placeholder="例如 D:\Literature"
                value={libRootDraft}
                onChange={(e) => setLibRootDraft(e.target.value)}
              />
              <label className="native-tex-check">
                <input
                  type="checkbox"
                  checked={migrateOnChange}
                  onChange={(e) => setMigrateOnChange(e.target.checked)}
                />
                切换目录时迁移库与附件
              </label>
              <button
                type="button"
                className="mini-btn accent"
                disabled={savingLib || !libRootDraft.trim()}
                onClick={() => void handleApplyLibraryRoot()}
              >
                {savingLib ? '应用中...' : '应用目录'}
              </button>
            </div>

            <div className="qa-settings-section">
              <div className="qa-section-title">缓存管理</div>
              <button
                type="button"
                className="mini-btn"
                disabled={clearingCache}
                onClick={() => void handleClearCache()}
              >
                {clearingCache ? <Loader2 size={11} className="spin" /> : <Trash2 size={11} />} 清理临时预览与编译缓存
              </button>
            </div>
          </>
        )}
      </div>
    </aside>
  );
};
