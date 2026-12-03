import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createReaderClient } from '../core-client.mjs';

let client;

export default function activate(orca) {
  const pluginRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), 'backend');
  client = createReaderClient({ pluginRoot, dataDir: process.env.LITERATURE_READER_DATA_DIR });

  async function focusedDirectory() {
    const workspace = await orca.host.call('workspace.readContext');
    if (!workspace?.workspaceId) return undefined;
    const { workspaces } = await orca.host.call('workspace.list');
    return workspaces.find(item => item.id === workspace.workspaceId &&
      (item.hostId === 'local' || (item.kind === 'folder' && item.hostId === null)))?.path;
  }

  orca.panels.handle('reader.bootstrap', async (input, context) => {
    const editor = context.panel.surface === 'editor';
    const workspace = editor ? undefined : await focusedDirectory();
    const result = await client.call('app_reader_bootstrap', { host: 'orca', workspace }, context.signal);
    return editor ? { ...result, openTabs: [] } : result;
  });
  orca.panels.handle('reader.call', async (input, context) => {
    if (!input || typeof input !== 'object') throw new Error('阅读器请求参数无效');
    const { name, args } = input;
    if (name === 'app_save_open_tabs') {
      if (context.panel.surface === 'editor') return {};
      return client.call(name, { ...args, host: 'orca' }, context.signal);
    }
    if (name === 'app_scan_workspace' && !args?.rootDir) {
      const rootDir = await focusedDirectory();
      if (!rootDir) return { rootDir: '', entries: [], availableRoots: [] };
      return client.call(name, { ...args, rootDir }, context.signal);
    }
    return client.call(name, args, context.signal);
  });
}

export async function deactivate() {
  await client?.close();
}
