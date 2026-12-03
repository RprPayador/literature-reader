import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  QaAskRouteMode,
  QaMessage,
  QaMessageSourceMode,
  QaMessageStatus,
  QaModelProfile,
  QaProviderType,
  QaSettings,
  QaThread,
  QaThreadSummary,
} from './types.js';

const DEFAULT_SYSTEM_PROMPT =
  '你是严谨的学术文献与工程报告阅读助手。请结合用户选中的 PDF 高亮摘录或公式/图表框选截图、上下文段落及章节位置，给出准确、条理清晰且直击要点的解答；涉及公式推导或概念辨析时，一步步给出关键逻辑。';

function genId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(5).toString('hex')}`;
}

function sanitizeDocId(raw: string): string {
  return (raw || '').replace(/[^a-zA-Z0-9_-]/g, '');
}

function normalizeProvider(raw?: string): QaProviderType {
  if (raw === 'gemini' || raw === 'anthropic') return raw;
  return 'openai-compatible';
}

function normalizeAskMode(raw?: string): QaAskRouteMode {
  if (raw === 'agy_session' || raw === 'custom_api') return raw;
  return 'auto';
}

function trimSlash(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

function isAllowedRemoteOrLocalUrl(raw: string): URL {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('模型 API Base URL 不能为空');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`无效的 API Base URL: ${trimmed}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`仅支持 http/https 协议的 API 端点: ${parsed.protocol}`);
  }
  return parsed;
}

export class QaStore {
  private readonly defaultDbPath: string;
  private readonly configPath: string;
  private settings: QaSettings;
  private db: DatabaseSync | null = null;
  private currentDbPath = '';
  private revisionCounter = 0;

  constructor(private readonly dataDir: string, explicitDbPath?: string) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.defaultDbPath = explicitDbPath
      ? path.resolve(explicitDbPath)
      : path.join(dataDir, 'qa-history.sqlite');
    this.configPath = path.join(dataDir, 'qa-config.json');
    this.settings = this.readSettingsFile();
  }

  private readSettingsFile(): QaSettings {
    try {
      if (fs.existsSync(this.configPath)) {
        const parsed = JSON.parse(fs.readFileSync(this.configPath, 'utf-8')) as Partial<QaSettings>;
        const profiles: QaModelProfile[] = Array.isArray(parsed.profiles)
          ? parsed.profiles
              .filter((p) => p && typeof p.name === 'string' && typeof p.baseUrl === 'string' && typeof p.model === 'string')
              .map((p) => ({
                id: p.id || genId('prof'),
                name: p.name.trim(),
                provider: normalizeProvider(p.provider),
                baseUrl: p.baseUrl.trim(),
                apiKey: typeof p.apiKey === 'string' ? p.apiKey : '',
                model: p.model.trim(),
                systemPrompt: typeof p.systemPrompt === 'string' ? p.systemPrompt : undefined,
                temperature:
                  typeof p.temperature === 'number' && Number.isFinite(p.temperature)
                    ? Math.max(0, Math.min(2, p.temperature))
                    : 0.3,
              }))
          : [];
        return {
          qaDbPath: typeof parsed.qaDbPath === 'string' && parsed.qaDbPath.trim() ? parsed.qaDbPath.trim() : undefined,
          askMode: normalizeAskMode(parsed.askMode),
          activeProfileId:
            typeof parsed.activeProfileId === 'string' && profiles.some((p) => p.id === parsed.activeProfileId)
              ? parsed.activeProfileId
              : profiles[0]?.id,
          defaultSystemPrompt:
            typeof parsed.defaultSystemPrompt === 'string' ? parsed.defaultSystemPrompt : undefined,
          profiles,
        };
      }
    } catch {
      // Ignore corrupt config; start with defaults
    }
    return {
      askMode: 'auto',
      profiles: [],
    };
  }

  private writeSettingsFile(): void {
    const tmp = `${this.configPath}.${process.pid}.${Date.now()}.tmp`;
    const toWrite: QaSettings = {
      qaDbPath: this.settings.qaDbPath,
      askMode: this.settings.askMode,
      activeProfileId: this.settings.activeProfileId,
      defaultSystemPrompt: this.settings.defaultSystemPrompt,
      profiles: this.settings.profiles,
    };
    fs.writeFileSync(tmp, JSON.stringify(toWrite, null, 2), 'utf-8');
    fs.renameSync(tmp, this.configPath);
  }

  getResolvedDbPath(): string {
    const custom = this.settings.qaDbPath?.trim();
    if (!custom) return this.defaultDbPath;
    const abs = path.resolve(custom);
    // If user entered a folder path instead of a .sqlite/.db filename, store qa-history.sqlite inside it
    if (abs.endsWith(path.sep) || (fs.existsSync(abs) && fs.statSync(abs).isDirectory())) {
      return path.join(abs, 'qa-history.sqlite');
    }
    if (!/\.(sqlite|sqlite3|db)$/i.test(abs)) {
      return `${abs}.sqlite`;
    }
    return abs;
  }

  getSettings(): QaSettings {
    return {
      ...this.settings,
      resolvedDbPath: this.getResolvedDbPath(),
      profiles: this.settings.profiles.map((p) => ({ ...p })),
    };
  }

  saveSettings(next: {
    qaDbPath?: string;
    askMode?: QaAskRouteMode;
    activeProfileId?: string;
    defaultSystemPrompt?: string;
    profiles?: QaModelProfile[];
  }): QaSettings {
    const prevResolved = this.getResolvedDbPath();
    if (next.qaDbPath !== undefined) {
      this.settings.qaDbPath = next.qaDbPath.trim() || undefined;
    }
    if (next.askMode !== undefined) {
      this.settings.askMode = normalizeAskMode(next.askMode);
    }
    if (next.defaultSystemPrompt !== undefined) {
      this.settings.defaultSystemPrompt = next.defaultSystemPrompt.trim() || undefined;
    }
    if (next.profiles !== undefined) {
      this.settings.profiles = next.profiles
        .filter((p) => p.name?.trim() && p.baseUrl?.trim() && p.model?.trim())
        .map((p) => ({
          id: p.id?.trim() || genId('prof'),
          name: p.name.trim(),
          provider: normalizeProvider(p.provider),
          baseUrl: p.baseUrl.trim(),
          apiKey: p.apiKey ?? '',
          model: p.model.trim(),
          systemPrompt: p.systemPrompt?.trim() || undefined,
          temperature:
            typeof p.temperature === 'number' && Number.isFinite(p.temperature)
              ? Math.max(0, Math.min(2, p.temperature))
              : 0.3,
        }));
    }
    if (next.activeProfileId !== undefined) {
      this.settings.activeProfileId = this.settings.profiles.some((p) => p.id === next.activeProfileId)
        ? next.activeProfileId
        : this.settings.profiles[0]?.id;
    } else if (!this.settings.profiles.some((p) => p.id === this.settings.activeProfileId)) {
      this.settings.activeProfileId = this.settings.profiles[0]?.id;
    }

    const newResolved = this.getResolvedDbPath();
    // If database path changed and old DB exists while new DB doesn't, copy existing history seamlessly
    if (prevResolved !== newResolved && fs.existsSync(prevResolved) && !fs.existsSync(newResolved)) {
      this.closeDb();
      fs.mkdirSync(path.dirname(newResolved), { recursive: true });
      fs.copyFileSync(prevResolved, newResolved);
    } else if (prevResolved !== newResolved) {
      this.closeDb();
    }

    this.writeSettingsFile();
    this.ensureDb();
    this.revisionCounter++;
    return this.getSettings();
  }

  closeDb(): void {
    if (this.db) {
      try {
        this.db.close();
      } catch {
        // Ignore close errors
      }
      this.db = null;
      this.currentDbPath = '';
    }
  }

  private ensureDb(): DatabaseSync {
    const targetPath = this.getResolvedDbPath();
    if (this.db && this.currentDbPath === targetPath) {
      return this.db;
    }
    this.closeDb();
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    const db = new DatabaseSync(targetPath);
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS qa_threads (
        id TEXT PRIMARY KEY,
        doc_id TEXT NOT NULL,
        doc_name TEXT NOT NULL DEFAULT '',
        doc_path TEXT,
        annotation_id TEXT NOT NULL,
        page INTEGER NOT NULL DEFAULT 1,
        quote TEXT,
        context TEXT,
        section TEXT,
        has_snapshot INTEGER NOT NULL DEFAULT 0,
        session_scope TEXT NOT NULL DEFAULT 'default_db',
        session_label TEXT NOT NULL DEFAULT '统一默认问答库',
        title TEXT NOT NULL DEFAULT '',
        model TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(doc_id, annotation_id)
      );

      CREATE INDEX IF NOT EXISTS idx_qa_threads_doc ON qa_threads(doc_id);
      CREATE INDEX IF NOT EXISTS idx_qa_threads_ann ON qa_threads(annotation_id);
      CREATE INDEX IF NOT EXISTS idx_qa_threads_updated ON qa_threads(updated_at DESC);

      CREATE TABLE IF NOT EXISTS qa_messages (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES qa_threads(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        model TEXT,
        source_mode TEXT NOT NULL DEFAULT 'agy_chat',
        status TEXT NOT NULL DEFAULT 'done',
        error_text TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_qa_messages_thread ON qa_messages(thread_id, created_at ASC);
    `);
    this.db = db;
    this.currentDbPath = targetPath;
    return db;
  }

  getRevision(): string {
    try {
      const db = this.ensureDb();
      const row = db
        .prepare(`SELECT COUNT(*) AS cnt, MAX(created_at) AS lastMsg FROM qa_messages`)
        .get() as { cnt?: number; lastMsg?: string | null } | undefined;
      return `${row?.cnt ?? 0}:${row?.lastMsg ?? ''}:${this.revisionCounter}`;
    } catch {
      return `0::${this.revisionCounter}`;
    }
  }

  private mapThreadRow(row: Record<string, unknown>, messages: QaMessage[]): QaThread {
    return {
      id: String(row.id),
      docId: String(row.doc_id),
      docName: String(row.doc_name ?? ''),
      docPath: typeof row.doc_path === 'string' && row.doc_path ? row.doc_path : undefined,
      annotationId: String(row.annotation_id),
      page: Number(row.page ?? 1),
      quote: typeof row.quote === 'string' && row.quote ? row.quote : undefined,
      context: typeof row.context === 'string' && row.context ? row.context : undefined,
      section: typeof row.section === 'string' && row.section ? row.section : undefined,
      hasSnapshot: Boolean(row.has_snapshot),
      sessionScope:
        row.session_scope === 'agy_session' || row.session_scope === 'custom_api'
          ? row.session_scope
          : 'default_db',
      sessionLabel: String(row.session_label ?? '统一默认问答库'),
      title: String(row.title ?? ''),
      model: typeof row.model === 'string' && row.model ? row.model : undefined,
      status: row.status === 'archived' ? 'archived' : 'active',
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      messages,
    };
  }

  private mapMessageRow(row: Record<string, unknown>): QaMessage {
    return {
      id: String(row.id),
      threadId: String(row.thread_id),
      role: row.role === 'assistant' || row.role === 'system' ? row.role : 'user',
      content: String(row.content ?? ''),
      model: typeof row.model === 'string' && row.model ? row.model : undefined,
      sourceMode:
        row.source_mode === 'custom_api' || row.source_mode === 'manual' ? row.source_mode : 'agy_chat',
      status:
        row.status === 'pending_reply' || row.status === 'error' ? row.status : 'done',
      errorText: typeof row.error_text === 'string' && row.error_text ? row.error_text : undefined,
      createdAt: String(row.created_at),
    };
  }

  private getMessagesForThreadIds(threadIds: string[]): Map<string, QaMessage[]> {
    const out = new Map<string, QaMessage[]>();
    if (threadIds.length === 0) return out;
    const db = this.ensureDb();
    const placeholders = threadIds.map(() => '?').join(', ');
    const rows = db
      .prepare(`SELECT * FROM qa_messages WHERE thread_id IN (${placeholders}) ORDER BY created_at ASC, rowid ASC`)
      .all(...threadIds) as Record<string, unknown>[];
    for (const r of rows) {
      const msg = this.mapMessageRow(r);
      const list = out.get(msg.threadId);
      if (list) list.push(msg);
      else out.set(msg.threadId, [msg]);
    }
    return out;
  }

  listThreads(params?: {
    docId?: string;
    annotationId?: string;
    query?: string;
    limit?: number;
  }): QaThread[] {
    const db = this.ensureDb();
    const where: string[] = [];
    const args: Array<string | number> = [];

    if (params?.docId) {
      where.push('doc_id = ?');
      args.push(sanitizeDocId(params.docId));
    }
    if (params?.annotationId) {
      where.push('annotation_id = ?');
      args.push(params.annotationId.trim());
    }
    if (params?.query?.trim()) {
      const q = `%${params.query.trim()}%`;
      where.push(
        `(title LIKE ? OR quote LIKE ? OR doc_name LIKE ? OR section LIKE ? OR id IN (SELECT thread_id FROM qa_messages WHERE content LIKE ?))`,
      );
      args.push(q, q, q, q, q);
    }

    const limit = Math.max(1, Math.min(params?.limit ?? 100, 300));
    const sql =
      `SELECT * FROM qa_threads` +
      (where.length > 0 ? ` WHERE ${where.join(' AND ')}` : '') +
      ` ORDER BY updated_at DESC LIMIT ?`;
    args.push(limit);

    const rows = db.prepare(sql).all(...args) as Record<string, unknown>[];
    const msgMap = this.getMessagesForThreadIds(rows.map((r) => String(r.id)));
    return rows.map((r) => this.mapThreadRow(r, msgMap.get(String(r.id)) ?? []));
  }

  getDocSummaries(docId: string): Record<string, QaThreadSummary> {
    const cleanId = sanitizeDocId(docId);
    if (!cleanId) return {};
    const threads = this.listThreads({ docId: cleanId, limit: 300 });
    const out: Record<string, QaThreadSummary> = {};
    for (const t of threads) {
      if (t.messages.length === 0) continue;
      const last = t.messages[t.messages.length - 1];
      const pendingCount = t.messages.filter((m) => m.status === 'pending_reply').length;
      out[t.annotationId] = {
        annotationId: t.annotationId,
        threadId: t.id,
        messageCount: t.messages.length,
        pendingCount,
        lastRole: last?.role,
        lastSnippet: last?.content.replace(/\s+/g, ' ').trim().slice(0, 80),
        updatedAt: t.updatedAt,
      };
    }
    return out;
  }

  upsertThread(params: {
    docId: string;
    docName: string;
    docPath?: string;
    annotationId: string;
    page: number;
    quote?: string;
    context?: string;
    section?: string;
    hasSnapshot?: boolean;
    sessionScope: 'agy_session' | 'custom_api' | 'default_db';
    sessionLabel: string;
    title?: string;
    model?: string;
  }): QaThread {
    const db = this.ensureDb();
    const cleanDocId = sanitizeDocId(params.docId);
    if (!cleanDocId) throw new Error('Invalid docId');
    const now = new Date().toISOString();

    const existing = db
      .prepare(`SELECT * FROM qa_threads WHERE doc_id = ? AND annotation_id = ?`)
      .get(cleanDocId, params.annotationId) as Record<string, unknown> | undefined;

    if (existing) {
      const id = String(existing.id);
      db.prepare(
        `UPDATE qa_threads
         SET doc_name = ?, doc_path = COALESCE(?, doc_path), page = ?,
             quote = COALESCE(?, quote), context = COALESCE(?, context), section = COALESCE(?, section),
             has_snapshot = MAX(has_snapshot, ?),
             session_scope = ?, session_label = ?,
             title = COALESCE(NULLIF(?, ''), title),
             model = COALESCE(?, model),
             updated_at = ?
         WHERE id = ?`,
      ).run(
        params.docName || String(existing.doc_name ?? ''),
        params.docPath ?? null,
        Math.max(1, Math.floor(params.page || 1)),
        params.quote ?? null,
        params.context ?? null,
        params.section ?? null,
        params.hasSnapshot ? 1 : 0,
        params.sessionScope,
        params.sessionLabel,
        params.title?.trim() ?? '',
        params.model ?? null,
        now,
        id,
      );
      const updated = db.prepare(`SELECT * FROM qa_threads WHERE id = ?`).get(id) as Record<string, unknown>;
      const msgMap = this.getMessagesForThreadIds([id]);
      return this.mapThreadRow(updated, msgMap.get(id) ?? []);
    }

    const id = genId('qa');
    const autoTitle =
      params.title?.trim() ||
      (params.quote?.replace(/\s+/g, ' ').trim().slice(0, 36) || `第 ${params.page} 页划词问答`);
    db.prepare(
      `INSERT INTO qa_threads (
        id, doc_id, doc_name, doc_path, annotation_id, page, quote, context, section,
        has_snapshot, session_scope, session_label, title, model, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
    ).run(
      id,
      cleanDocId,
      params.docName || cleanDocId,
      params.docPath ?? null,
      params.annotationId,
      Math.max(1, Math.floor(params.page || 1)),
      params.quote ?? null,
      params.context ?? null,
      params.section ?? null,
      params.hasSnapshot ? 1 : 0,
      params.sessionScope,
      params.sessionLabel,
      autoTitle,
      params.model ?? null,
      now,
      now,
    );
    const created = db.prepare(`SELECT * FROM qa_threads WHERE id = ?`).get(id) as Record<string, unknown>;
    return this.mapThreadRow(created, []);
  }

  appendMessage(params: {
    threadId: string;
    role: 'user' | 'assistant' | 'system';
    content: string;
    model?: string;
    sourceMode: QaMessageSourceMode;
    status?: QaMessageStatus;
    errorText?: string;
  }): QaMessage {
    const db = this.ensureDb();
    const now = new Date().toISOString();
    const id = genId('msg');
    const status = params.status ?? 'done';

    // When an assistant answer arrives, automatically clear pending_reply on earlier user turns in the same thread
    if (params.role === 'assistant' && status === 'done') {
      db.prepare(
        `UPDATE qa_messages SET status = 'done' WHERE thread_id = ? AND role = 'user' AND status = 'pending_reply'`,
      ).run(params.threadId);
    }

    db.prepare(
      `INSERT INTO qa_messages (id, thread_id, role, content, model, source_mode, status, error_text, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      params.threadId,
      params.role,
      params.content,
      params.model ?? null,
      params.sourceMode,
      status,
      params.errorText ?? null,
      now,
    );

    db.prepare(`UPDATE qa_threads SET updated_at = ?, model = COALESCE(?, model) WHERE id = ?`).run(
      now,
      params.model ?? null,
      params.threadId,
    );
    this.revisionCounter++;

    const row = db.prepare(`SELECT * FROM qa_messages WHERE id = ?`).get(id) as Record<string, unknown>;
    return this.mapMessageRow(row);
  }

  recordAgyAnswer(params: {
    docId: string;
    docName?: string;
    docPath?: string;
    annotationId: string;
    page?: number;
    quote?: string;
    context?: string;
    section?: string;
    hasSnapshot?: boolean;
    answer: string;
    threadTitle?: string;
    model?: string;
  }): QaThread {
    const cleanId = sanitizeDocId(params.docId);
    const existing = this.listThreads({ docId: cleanId, annotationId: params.annotationId, limit: 1 })[0];
    const thread = this.upsertThread({
      docId: cleanId,
      docName: params.docName || existing?.docName || cleanId,
      docPath: params.docPath ?? existing?.docPath,
      annotationId: params.annotationId,
      page: params.page ?? existing?.page ?? 1,
      quote: params.quote ?? existing?.quote,
      context: params.context ?? existing?.context,
      section: params.section ?? existing?.section,
      hasSnapshot: params.hasSnapshot ?? existing?.hasSnapshot,
      sessionScope: 'agy_session',
      sessionLabel: existing?.sessionLabel || 'AGY 对话同步',
      title: params.threadTitle ?? existing?.title,
      model: params.model ?? existing?.model ?? 'Antigravity',
    });

    this.appendMessage({
      threadId: thread.id,
      role: 'assistant',
      content: params.answer,
      model: params.model || 'Antigravity',
      sourceMode: 'agy_chat',
      status: 'done',
    });

    return this.listThreads({ docId: cleanId, annotationId: params.annotationId, limit: 1 })[0] ?? thread;
  }

  deleteMessage(messageId: string): boolean {
    const db = this.ensureDb();
    const res = db.prepare(`DELETE FROM qa_messages WHERE id = ?`).run(messageId);
    if (Number(res.changes ?? 0) > 0) {
      this.revisionCounter++;
      return true;
    }
    return false;
  }

  clearThread(docId: string, annotationId: string): boolean {
    const db = this.ensureDb();
    const cleanId = sanitizeDocId(docId);
    const res = db
      .prepare(`DELETE FROM qa_threads WHERE doc_id = ? AND annotation_id = ?`)
      .run(cleanId, annotationId);
    if (Number(res.changes ?? 0) > 0) {
      this.revisionCounter++;
      return true;
    }
    return false;
  }

  migrateDocId(oldDocId: string, newDocId: string): number {
    const cleanOld = sanitizeDocId(oldDocId);
    const cleanNew = sanitizeDocId(newDocId);
    if (!cleanOld || !cleanNew || cleanOld === cleanNew) return 0;
    const db = this.ensureDb();
    const oldThreads = db
      .prepare(`SELECT id, annotation_id FROM qa_threads WHERE doc_id = ?`)
      .all(cleanOld) as Array<{ id: string; annotation_id: string }>;
    if (oldThreads.length === 0) return 0;

    let migrated = 0;
    for (const row of oldThreads) {
      const collision = db
        .prepare(`SELECT id FROM qa_threads WHERE doc_id = ? AND annotation_id = ?`)
        .get(cleanNew, row.annotation_id) as { id: string } | undefined;
      if (!collision) {
        db.prepare(`UPDATE qa_threads SET doc_id = ? WHERE id = ?`).run(cleanNew, row.id);
        migrated++;
      }
    }
    if (migrated > 0) this.revisionCounter++;
    return migrated;
  }

  getActiveProfile(profileId?: string): QaModelProfile | null {
    const id = profileId || this.settings.activeProfileId;
    if (!id) return this.settings.profiles[0] ?? null;
    return this.settings.profiles.find((p) => p.id === id) ?? this.settings.profiles[0] ?? null;
  }

  async completePromptWithProfile(params: {
    profile: QaModelProfile;
    systemPrompt: string;
    userPrompt: string;
    snapshotBase64?: string | null;
    temperature?: number;
  }): Promise<string> {
    return this.runProviderChat({
      profile: params.profile,
      systemPrompt: params.systemPrompt,
      history: [],
      currentUserText: params.userPrompt,
      snapshotBase64: params.snapshotBase64,
      temperatureOverride: params.temperature,
    });
  }

  async invokeCustomModel(params: {
    profile: QaModelProfile;
    thread: QaThread;
    history: QaMessage[];
    question: string;
    snapshotBase64?: string | null;
  }): Promise<string> {
    const { profile, thread, history, question, snapshotBase64 } = params;
    const systemPrompt = profile.systemPrompt?.trim() || this.settings.defaultSystemPrompt?.trim() || DEFAULT_SYSTEM_PROMPT;

    const contextHeaderLines = [
      `当前 PDF 文档：${thread.docName}${thread.docPath ? ` (${thread.docPath})` : ''}`,
      `页码与章节：第 ${thread.page} 页${thread.section ? ` · ${thread.section}` : ''}`,
    ];
    if (thread.quote) contextHeaderLines.push(`选中/高亮摘录：\n> ${thread.quote}`);
    if (thread.context) contextHeaderLines.push(`页内上下文：${thread.context}`);
    const anchorContextBlock = contextHeaderLines.join('\n');

    const priorTurns = history
      .filter((m) => (m.role === 'user' || m.role === 'assistant') && m.content.trim())
      .slice(-16)
      .map((m) => ({ role: m.role as 'user' | 'assistant', content: m.content }));

    const currentUserText = priorTurns.length === 0 ? `${anchorContextBlock}\n\n问题：${question}` : question;
    const formattedHistory = priorTurns.map((t, i) => ({
      role: t.role,
      content: i === 0 && t.role === 'user' ? `${anchorContextBlock}\n\n问题：${t.content}` : t.content,
    }));

    return this.runProviderChat({
      profile,
      systemPrompt,
      systemAnchorBlock: profile.provider === 'openai-compatible' ? anchorContextBlock : undefined,
      history: formattedHistory,
      currentUserText,
      snapshotBase64,
    });
  }

  private async runProviderChat(params: {
    profile: QaModelProfile;
    systemPrompt: string;
    systemAnchorBlock?: string;
    history: Array<{ role: 'user' | 'assistant'; content: string }>;
    currentUserText: string;
    snapshotBase64?: string | null;
    temperatureOverride?: number;
  }): Promise<string> {
    const {
      profile,
      systemPrompt,
      systemAnchorBlock,
      history,
      currentUserText,
      snapshotBase64,
      temperatureOverride,
    } = params;
    const baseUrl = trimSlash(isAllowedRemoteOrLocalUrl(profile.baseUrl).toString());
    const temperature = temperatureOverride ?? profile.temperature ?? 0.3;

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 90_000);
    try {
      if (profile.provider === 'gemini') {
        const cleanKey = profile.apiKey.trim();
        const endpoint = baseUrl.includes(':generateContent')
          ? baseUrl
          : `${baseUrl}/models/${encodeURIComponent(profile.model)}:generateContent`;
        const url = cleanKey ? `${endpoint}${endpoint.includes('?') ? '&' : '?'}key=${encodeURIComponent(cleanKey)}` : endpoint;

        const contents: Array<{ role: 'user' | 'model'; parts: Array<Record<string, unknown>> }> = history.map((turn) => ({
          role: turn.role === 'assistant' ? 'model' : 'user',
          parts: [{ text: turn.content }],
        }));
        const currentParts: Array<Record<string, unknown>> = [{ text: currentUserText }];
        if (snapshotBase64) {
          currentParts.push({ inlineData: { mimeType: 'image/png', data: snapshotBase64 } });
        }
        contents.push({ role: 'user', parts: currentParts });

        const resp = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: systemPrompt }] },
            contents,
            generationConfig: { temperature },
          }),
        });
        const data = (await resp.json()) as {
          error?: { message?: string };
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        };
        if (!resp.ok) {
          throw new Error(data.error?.message || `Gemini HTTP ${resp.status}`);
        }
        const text =
          data.candidates?.[0]?.content?.parts
            ?.map((p) => p.text ?? '')
            .join('')
            .trim() || '';
        if (!text) throw new Error('模型返回内容为空');
        return text;
      }

      if (profile.provider === 'anthropic') {
        const endpoint = baseUrl.endsWith('/messages') ? baseUrl : `${baseUrl}/v1/messages`;
        const cleanEndpoint = endpoint.replace(/\/v1\/v1\//g, '/v1/');
        const messages: Array<{ role: 'user' | 'assistant'; content: unknown }> = history.map((t) => ({
          role: t.role,
          content: t.content,
        }));
        const currentUserContent: Array<Record<string, unknown>> = [];
        if (snapshotBase64) {
          currentUserContent.push({
            type: 'image',
            source: { type: 'base64', media_type: 'image/png', data: snapshotBase64 },
          });
        }
        currentUserContent.push({ type: 'text', text: currentUserText });
        messages.push({ role: 'user', content: currentUserContent });

        const resp = await fetch(cleanEndpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-api-key': profile.apiKey.trim(),
            'anthropic-version': '2023-06-01',
          },
          signal: controller.signal,
          body: JSON.stringify({
            model: profile.model,
            max_tokens: 4096,
            temperature,
            system: systemPrompt,
            messages,
          }),
        });
        const data = (await resp.json()) as {
          error?: { message?: string };
          content?: Array<{ type?: string; text?: string }>;
        };
        if (!resp.ok) {
          throw new Error(data.error?.message || `Anthropic HTTP ${resp.status}`);
        }
        const text = (data.content ?? [])
          .filter((b) => b.type === 'text' && b.text)
          .map((b) => b.text)
          .join('')
          .trim();
        if (!text) throw new Error('模型返回内容为空');
        return text;
      }

      // Default: OpenAI-compatible `/chat/completions`
      const endpoint = baseUrl.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`;
      const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: unknown }> = [
        { role: 'system', content: systemAnchorBlock ? `${systemPrompt}\n\n${systemAnchorBlock}` : systemPrompt },
      ];
      for (const turn of history) {
        messages.push({ role: turn.role, content: turn.content });
      }
      if (snapshotBase64) {
        messages.push({
          role: 'user',
          content: [
            { type: 'text', text: currentUserText },
            { type: 'image_url', image_url: { url: `data:image/png;base64,${snapshotBase64}` } },
          ],
        });
      } else {
        messages.push({ role: 'user', content: currentUserText });
      }

      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (profile.apiKey.trim()) {
        headers.Authorization = `Bearer ${profile.apiKey.trim()}`;
      }
      const resp = await fetch(endpoint, {
        method: 'POST',
        headers,
        signal: controller.signal,
        body: JSON.stringify({
          model: profile.model,
          temperature,
          messages,
        }),
      });
      const data = (await resp.json()) as {
        error?: { message?: string };
        choices?: Array<{ message?: { content?: string | Array<{ text?: string }> } }>;
      };
      if (!resp.ok) {
        throw new Error(data.error?.message || `API HTTP ${resp.status}`);
      }
      const rawContent = data.choices?.[0]?.message?.content;
      const text = Array.isArray(rawContent)
        ? rawContent.map((p) => p.text ?? '').join('').trim()
        : typeof rawContent === 'string'
          ? rawContent.trim()
          : '';
      if (!text) throw new Error('模型返回内容为空');
      return text;
    } finally {
      clearTimeout(timeout);
    }
  }

  async testProfileConnection(profile: QaModelProfile): Promise<{ ok: boolean; reply?: string; latencyMs: number; error?: string }> {
    const start = Date.now();
    try {
      const dummyThread: QaThread = {
        id: 'qa_test',
        docId: 'test',
        docName: '连接测试',
        annotationId: 'ann_test',
        page: 1,
        sessionScope: 'custom_api',
        sessionLabel: profile.name,
        title: '连接测试',
        status: 'active',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        messages: [],
      };
      const reply = await this.invokeCustomModel({
        profile,
        thread: dummyThread,
        history: [],
        question: '请只回复「连接正常」四个字。',
      });
      return { ok: true, reply, latencyMs: Date.now() - start };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - start,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
