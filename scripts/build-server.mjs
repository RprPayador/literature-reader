import * as esbuild from 'esbuild';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

await esbuild.build({
  entryPoints: [path.join(rootDir, 'src/server.ts')],
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  external: ['node:sqlite'],
  outfile: path.join(rootDir, 'dist-server/server.cjs'),
  sourcemap: false,
  minify: false,
  banner: {
    js: '// Bundled Antigravity PDF Reader MCP Server\n',
  },
});

console.log('[build-server] Built dist-server/server.cjs');
