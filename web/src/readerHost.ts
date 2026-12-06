import type { OpenPdfToolResult } from '../../src/types.js';
import { computeDocId } from './pdfEngine.js';

export type HostTheme = 'light' | 'dark';

export interface ReaderHost {
  kind?: 'orca';
  bootstrap(): Promise<OpenPdfToolResult>;
  callTool(name: string, args: Record<string, unknown>): Promise<unknown>;
  openLink(url: string): Promise<boolean>;
  theme(): Promise<HostTheme>;
  onThemeChange?(handler: (theme: HostTheme) => void): void;
  onOpenFile?(handler: (path: string) => void): void;
  onDocument?(handler: (file: NonNullable<OpenPdfToolResult['file']>) => void): void;
  readFileResource?(uri: string): Promise<Uint8Array>;
  copyText?(text: string): Promise<void>;
}

type OrcaFrame = {
  plugin: { request(name: string, input?: unknown, options?: { timeoutMs: number }): Promise<unknown> };
  shell?: { openExternal(url: string): Promise<{ opened: boolean }> };
  on(event: 'theme', handler: (payload: { colorScheme: HostTheme }) => void): unknown;
  document?: {
    onDidChange(handler: (payload: { version: number; content: { kind: 'bytes'; bytes: ArrayBuffer } | { kind: 'text'; text: string } }) => void): unknown;
  };
};

function createOrcaHost(frame: OrcaFrame): ReaderHost {
  let documentBytes: Uint8Array | undefined;
  let resourceUri: string | undefined;
  let documentChange = 0;
  return {
    kind: 'orca',
    bootstrap: () => frame.plugin.request('reader.bootstrap', { editor: Boolean(frame.document) }) as Promise<OpenPdfToolResult>,
    // Orca 只接受 JSON 值。按 MCP 的 JSON 序列化规则省略未赋值的可选字段。
    callTool: (name, args) => frame.plugin.request('reader.call', {
      name,
      args: JSON.parse(JSON.stringify(args)),
    }, { timeoutMs: 120_000 }),
    openLink: async url => Boolean((await frame.shell?.openExternal(url))?.opened),
    theme: async () => document.documentElement.classList.contains('dark') ? 'dark' : 'light',
    onThemeChange: handler => { frame.on('theme', ({ colorScheme }) => handler(colorScheme)); },
    onDocument: frame.document ? handler => {
      frame.document?.onDidChange(async ({ version, content }) => {
        if (content.kind !== 'bytes') return;
        const change = ++documentChange;
        const bytes = new Uint8Array(content.bytes);
        const id = await computeDocId(bytes);
        if (change !== documentChange) return;
        documentBytes = bytes;
        resourceUri = `orca-pdf://${id}/${version}`;
        handler({ name: `PDF-${id}.pdf`, resourceUri, docId: id });
      });
    } : undefined,
    async readFileResource(uri) {
      if (!documentBytes || uri !== resourceUri) throw new Error('Orca 编辑器中的 PDF 已更新');
      return documentBytes.slice();
    },
  };
}

export function detectReaderHost(): ReaderHost | undefined {
  const host = window as Window & { literatureReader?: ReaderHost; orca?: OrcaFrame };
  if (host.literatureReader) return host.literatureReader;
  if (host.orca?.plugin) return createOrcaHost(host.orca);
  return undefined;
}
