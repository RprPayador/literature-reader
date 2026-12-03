import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { LibraryStore } from '../src/libraryStore.js';
import { QaStore } from '../src/qaStore.js';
import { PdfStore } from '../src/store.js';
import { importFromZoteroSqlite } from '../src/zoteroImporter.js';
import { registerAnnotationTools } from './annotationTools.js';
import { registerLiteratureTools } from './litTools.js';
import { assertSharedLibraryReachable, resolveSharedStorePaths } from './sharedPaths.js';
import { cliArg } from '../src/coreRuntime.js';
import { proxyStdio } from '../src/corePipe.js';

async function main(): Promise<void> {
  const paths = resolveSharedStorePaths();
  assertSharedLibraryReachable(paths);
  if (process.platform === 'win32' && !process.argv.includes('--stdio-direct')) {
    const pluginRoot = path.resolve(__dirname, '..', '..', 'plugin-dist');
    const libraryRoot = cliArg('--library-root') || process.env.PDF_READER_LIBRARY_ROOT;
    const args = [path.join(pluginRoot, 'dist', 'server.cjs'), '--plugin-root', pluginRoot, '--data-dir', paths.dataDir];
    if (libraryRoot) args.push('--library-root', libraryRoot);
    if (paths.qaDbPath) args.push('--qa-db', paths.qaDbPath);
    await proxyStdio({ ...paths, pluginRoot, libraryRoot }, args, 'agent');
    return;
  }

  const store = new PdfStore(paths.dataDir);
  const libraryStore = new LibraryStore(paths.dataDir, store, paths.libraryRoot);
  const qaStore = new QaStore(paths.dataDir, paths.qaDbPath);
  store.setOnDocMigratedHook((oldId, newId) => {
    qaStore.migrateDocId(oldId, newId);
  });
  const server = new McpServer({ name: 'pdf-reader', version: '2.0.0-claude' });
  registerLiteratureTools({ server, libraryStore, store, importFromZoteroSqlite });
  registerAnnotationTools({ server, store, qaStore });
  await server.connect(new StdioServerTransport());
}

main().catch((err) => {
  console.error('[pdf-reader MCP server (claude)] Fatal error:', err);
  process.exit(1);
});
