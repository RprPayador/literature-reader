import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

// 滚动更新时旧核心可能仍连接其他宿主。仅兼容其中的翻译模型配置接口。
const legacyModelTools = new Map([
  ['app_get_model_settings', 'app_get_qa_settings'],
  ['app_save_model_settings', 'app_save_qa_settings'],
  ['app_test_model_profile', 'app_test_qa_profile'],
]);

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
    if (typeof name !== 'string' || /(?:^|_)qa(?:_|$)/.test(name) || !(name.startsWith('app_') || name === 'open_pdf')) {
      throw new Error('阅读器请求的方法不可用');
    }
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      throw new Error('阅读器请求参数无效');
    }
    const client = await (connecting ??= connect());
    const callTool = (tool) => client.callTool({ name: tool, arguments: args }, undefined, {
      signal,
      timeout: ['app_prepare_tex_translate', 'app_run_tex_translate'].includes(name) ? 115_000 : 25_000,
    });
    const legacyTool = legacyModelTools.get(name);
    let result;
    if (!legacyTool) {
      result = await callTool(name);
    } else {
      const missing = `Tool ${name} not found`;
      const missingMessage = `MCP error -32602: ${missing}`;
      try {
        result = await callTool(name);
      } catch (error) {
        if (!((error?.code === -32602 && error.message.endsWith(missing)) || error?.message === missingMessage)) throw error;
      }
      if (!result || (result.isError && result.content?.some(item => item.type === 'text' && item.text === missingMessage))) {
        result = await callTool(legacyTool);
      }
    }
    if (result.isError) {
      const message = result.content?.find(item => item.type === 'text')?.text;
      throw new Error(message || `阅读器工具执行失败 (${name})`);
    }
    const content = result.structuredContent ?? {};
    if (legacyTool && content.settings) {
      const { profiles, activeProfileId, defaultSystemPrompt } = content.settings;
      return { settings: { profiles, ...(activeProfileId !== undefined && { activeProfileId }), ...(defaultSystemPrompt !== undefined && { defaultSystemPrompt }) } };
    }
    return content;
  }

  return {
    call,
    async close() {
      const pending = connecting;
      if (pending) await pending.then(client => client.close(), () => {});
    },
  };
}
