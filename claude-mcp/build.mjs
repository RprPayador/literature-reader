import * as esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Bundle the Claude-side MCP server. `src/` is imported straight from the AGY plugin
// source tree so there is exactly one implementation of LibraryStore / PdfStore / QaStore.
//
// We add a SQLite busy-timeout via a tiny plugin (source → source) so that when Claude
// Code and Antigravity hold library.sqlite / qa-history.sqlite open at the same time,
// a writer waits instead of failing with SQLITE_BUSY. This is applied ONLY to the
// Claude bundle — the AGY plugin's own dist/ is untouched.

const SQLITE_TIMEOUT_OPTION = '{ timeout: 10_000 }';

/** @type {import('esbuild').Plugin} */
const sqliteBusyTimeoutPlugin = {
  name: 'sqlite-busy-timeout',
  setup(build) {
    build.onLoad({ filter: /[\\/]src[\\/](libraryStore|qaStore)\.ts$/ }, async (args) => {
      let contents = await fs.promises.readFile(args.path, 'utf-8');
      // new DatabaseSync(<expr>)  →  new DatabaseSync(<expr>, { timeout: 10_000 })
      // Only for writable connections (readOnly ones already pass an options object).
      contents = contents.replace(
        /new DatabaseSync\(([^,()]+(?:\([^()]*\))?[^,()]*)\)/g,
        (m, arg) => `new DatabaseSync(${arg}, ${SQLITE_TIMEOUT_OPTION})`,
      );
      return { contents, loader: 'ts' };
    });
  },
};

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const outFile = path.join(__dirname, 'dist', 'server.cjs');
fs.mkdirSync(path.dirname(outFile), { recursive: true });

await esbuild.build({
  entryPoints: [path.join(__dirname, 'server.ts')],
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  // node:sqlite is built into Node >= 22.5 and must stay external.
  external: ['node:sqlite'],
  outfile: outFile,
  sourcemap: false,
  minify: false,
  plugins: [sqliteBusyTimeoutPlugin],
  banner: {
    js: '// Claude-side bundle of the AGY pdf-reader plugin (shares its data; no UI tools)\n',
  },
  logLevel: 'info',
});
