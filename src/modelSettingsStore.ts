import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { QaModelProfile, QaProviderType, QaSettings } from './types.js';

function newProfileId(): string {
  return `prof_${crypto.randomBytes(5).toString('hex')}`;
}

function normalizeProvider(raw?: string): QaProviderType {
  if (raw === 'gemini' || raw === 'anthropic') return raw;
  return 'openai-compatible';
}

function normalizeTemperature(value?: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(2, value)) : 0.3;
}

function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error('模型 API Base URL 不能为空');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`无效的 API Base URL: ${trimmed}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`仅支持 http/https 协议的 API 端点: ${parsed.protocol}`);
  }
  return parsed.toString().replace(/\/+$/, '');
}

export class ModelSettingsStore {
  private readonly configPath: string;
  private settings: QaSettings;

  constructor(dataDir: string) {
    fs.mkdirSync(dataDir, { recursive: true });
    // Retain the existing filename so saved translation profiles are available on upgrade.
    this.configPath = path.join(dataDir, 'qa-config.json');
    this.settings = this.readSettingsFile();
  }

  private readSettingsFile(): QaSettings {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.configPath, 'utf-8')) as Partial<QaSettings>;
      const profiles: QaModelProfile[] = Array.isArray(parsed.profiles)
        ? parsed.profiles
            .filter((p) => p && typeof p.name === 'string' && typeof p.baseUrl === 'string' && typeof p.model === 'string')
            .map((p) => ({
              id: p.id || newProfileId(),
              name: p.name.trim(),
              provider: normalizeProvider(p.provider),
              baseUrl: p.baseUrl.trim(),
              apiKey: typeof p.apiKey === 'string' ? p.apiKey : '',
              model: p.model.trim(),
              systemPrompt: typeof p.systemPrompt === 'string' ? p.systemPrompt : undefined,
              temperature: normalizeTemperature(p.temperature),
            }))
        : [];
      return {
        activeProfileId:
          typeof parsed.activeProfileId === 'string' && profiles.some((p) => p.id === parsed.activeProfileId)
            ? parsed.activeProfileId
            : profiles[0]?.id,
        defaultSystemPrompt: typeof parsed.defaultSystemPrompt === 'string' ? parsed.defaultSystemPrompt : undefined,
        profiles,
      };
    } catch {
      // Missing or corrupt config: start with defaults.
      return { profiles: [] };
    }
  }

  getSettings(): QaSettings {
    return { ...this.settings, profiles: this.settings.profiles.map((p) => ({ ...p })) };
  }

  saveSettings(next: Partial<QaSettings>): QaSettings {
    const profiles = next.profiles === undefined
      ? this.settings.profiles
      : next.profiles
          .filter((p) => p.name?.trim() && p.baseUrl?.trim() && p.model?.trim())
          .map((p) => ({
            id: p.id?.trim() || newProfileId(),
            name: p.name.trim(),
            provider: normalizeProvider(p.provider),
            baseUrl: p.baseUrl.trim(),
            apiKey: p.apiKey ?? '',
            model: p.model.trim(),
            systemPrompt: p.systemPrompt?.trim() || undefined,
            temperature: normalizeTemperature(p.temperature),
          }));
    const activeProfileId = next.activeProfileId ?? this.settings.activeProfileId;
    const settings: QaSettings = {
      activeProfileId: profiles.some((p) => p.id === activeProfileId) ? activeProfileId : profiles[0]?.id,
      defaultSystemPrompt: next.defaultSystemPrompt === undefined
        ? this.settings.defaultSystemPrompt
        : next.defaultSystemPrompt.trim() || undefined,
      profiles,
    };
    const tmp = `${this.configPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(settings, null, 2), 'utf-8');
    fs.renameSync(tmp, this.configPath);
    this.settings = settings;
    return this.getSettings();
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
    const { profile, systemPrompt, userPrompt, snapshotBase64 } = params;
    const baseUrl = normalizeBaseUrl(profile.baseUrl);
    const apiKey = profile.apiKey.trim();
    const temperature = params.temperature ?? profile.temperature ?? 0.3;
    const signal = AbortSignal.timeout(90_000);

    if (profile.provider === 'gemini') {
      const endpoint = baseUrl.includes(':generateContent')
        ? baseUrl
        : `${baseUrl}/models/${encodeURIComponent(profile.model)}:generateContent`;
      const url = apiKey ? `${endpoint}${endpoint.includes('?') ? '&' : '?'}key=${encodeURIComponent(apiKey)}` : endpoint;
      const parts: Array<Record<string, unknown>> = [{ text: userPrompt }];
      if (snapshotBase64) parts.push({ inlineData: { mimeType: 'image/png', data: snapshotBase64 } });

      const resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal,
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents: [{ role: 'user', parts }],
          generationConfig: { temperature },
        }),
      });
      const data = (await resp.json()) as {
        error?: { message?: string };
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      };
      if (!resp.ok) throw new Error(data.error?.message || `Gemini HTTP ${resp.status}`);
      const text = data.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('').trim();
      if (!text) throw new Error('模型返回内容为空');
      return text;
    }

    if (profile.provider === 'anthropic') {
      const endpoint = baseUrl.endsWith('/messages') ? baseUrl : `${baseUrl}/v1/messages`;
      const cleanEndpoint = endpoint.replace(/\/v1\/v1\//g, '/v1/');
      const content: Array<Record<string, unknown>> = [];
      if (snapshotBase64) {
        content.push({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: snapshotBase64 } });
      }
      content.push({ type: 'text', text: userPrompt });

      const resp = await fetch(cleanEndpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        signal,
        body: JSON.stringify({
          model: profile.model,
          max_tokens: 4096,
          temperature,
          system: systemPrompt,
          messages: [{ role: 'user', content }],
        }),
      });
      const data = (await resp.json()) as {
        error?: { message?: string };
        content?: Array<{ type?: string; text?: string }>;
      };
      if (!resp.ok) throw new Error(data.error?.message || `Anthropic HTTP ${resp.status}`);
      const text = (data.content ?? []).filter((b) => b.type === 'text').map((b) => b.text ?? '').join('').trim();
      if (!text) throw new Error('模型返回内容为空');
      return text;
    }

    const endpoint = baseUrl.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`;
    const userContent = snapshotBase64
      ? [
          { type: 'text', text: userPrompt },
          { type: 'image_url', image_url: { url: `data:image/png;base64,${snapshotBase64}` } },
        ]
      : userPrompt;
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    const resp = await fetch(endpoint, {
      method: 'POST',
      headers,
      signal,
      body: JSON.stringify({
        model: profile.model,
        temperature,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userContent },
        ],
      }),
    });
    const data = (await resp.json()) as {
      error?: { message?: string };
      choices?: Array<{ message?: { content?: string | Array<{ text?: string }> } }>;
    };
    if (!resp.ok) throw new Error(data.error?.message || `API HTTP ${resp.status}`);
    const rawContent = data.choices?.[0]?.message?.content;
    const text = Array.isArray(rawContent)
      ? rawContent.map((p) => p.text ?? '').join('').trim()
      : typeof rawContent === 'string' ? rawContent.trim() : '';
    if (!text) throw new Error('模型返回内容为空');
    return text;
  }

  async testProfileConnection(profile: QaModelProfile): Promise<{ ok: boolean; reply?: string; latencyMs: number; error?: string }> {
    const start = Date.now();
    try {
      const reply = await this.completePromptWithProfile({
        profile,
        systemPrompt: profile.systemPrompt?.trim() || this.settings.defaultSystemPrompt?.trim() || '你是学术翻译助手。',
        userPrompt: '请只回复「连接正常」四个字。',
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
