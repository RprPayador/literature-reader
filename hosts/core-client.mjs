import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

export function createReaderClient({ pluginRoot, command = 'node', dataDir }) {
  let connecting;

  async function connect() {
    const client = new Client({ name: 'literature-reader-host', version: '1.0.0' });
    const args = [path.join(pluginRoot, 'dist', 'server.cjs'), '--plugin-root', pluginRoot];
    if (dataDir) args.push('--data-dir', dataDir);
    const env = Object.fromEntries(['LOCALAPPDATA', 'PDF_READER_LIBRARY_ROOT'].flatMap(key =>
      process.env[key] ? [[key, process.env[key]]] : [],
    ));
    const transport = new StdioClientTransport({ command, args, env, stderr: 'pipe' });
    transport.stderr?.resume();
    transport.onclose = () => { connecting = undefined; };
    try {
      await client.connect(transport);
      return client;
    } catch (error) {
      await client.close().catch(() => {});
      throw error;
    }
  }

  async function call(name, args, signal) {
    // These are the calls made by the existing reader UI and its bootstrap.
    if (typeof name !== 'string' || !(name.startsWith('app_') || name === 'open_pdf')) {
      throw new Error('阅读器请求的方法不可用');
    }
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      throw new Error('阅读器请求参数无效');
    }
    const client = await (connecting ??= connect());
    const result = await client.callTool({ name, arguments: args }, undefined, {
      signal,
      timeout: ['app_prepare_tex_translate', 'app_run_tex_translate'].includes(name) ? 115_000 : 25_000,
    });
    if (result.isError) {
      const message = result.content?.find(item => item.type === 'text')?.text;
      throw new Error(message || `阅读器工具执行失败 (${name})`);
    }
    return result.structuredContent ?? {};
  }

  return {
    call,
    async close() {
      const pending = connecting;
      if (pending) await pending.then(client => client.close(), () => {});
    },
  };
}
