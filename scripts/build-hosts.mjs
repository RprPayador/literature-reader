import { createRequire } from 'node:module';
import * as esbuild from 'esbuild';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));

async function copy(from, to) {
  await fs.cp(path.resolve(root, from), path.resolve(root, to), { recursive: true });
}

async function assemble(host, entry) {
  const output = path.join(root, `dist-${host}`);
  await fs.mkdir(output, { recursive: true });
  await fs.rm(path.join(output, 'ui'), { recursive: true, force: true });
  await fs.rm(path.join(output, 'backend'), { recursive: true, force: true });
  await copy('dist-host-ui', path.join(output, 'ui'));
  await copy('plugin-dist', path.join(output, 'backend'));
  await esbuild.build({
    entryPoints: [path.join(root, 'hosts', host, entry)],
    outfile: path.join(output, entry), bundle: true, minify: true,
    format: 'esm', platform: 'node', target: 'node22', external: ['electron'],
    banner: { js: "import { createRequire as _createRequire } from 'node:module'; const require = _createRequire(import.meta.url);" },
  });
  return output;
}

const desktop = await assemble('desktop', 'main.mjs');
await copy('hosts/desktop/preload.cjs', path.join(desktop, 'preload.cjs'));
await fs.writeFile(path.join(desktop, 'package.json'), JSON.stringify({
  name: 'literature-reader', productName: 'Literature Reader', version: '0.1.0', main: 'main.mjs',
}, null, 2));
const viewerPath = path.join(desktop, 'ui', 'viewer.html');
const viewer = await fs.readFile(viewerPath, 'utf8');
const csp = `default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; worker-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'none'`;
await fs.writeFile(viewerPath, viewer.replace('<head>', `<head>\n    <meta http-equiv="Content-Security-Policy" content="${csp}">`));

const orca = await assemble('orca', 'worker.mjs');
await copy('hosts/orca/orca-plugin.json', path.join(orca, 'orca-plugin.json'));

if (process.argv.includes('--portable')) {
  if (process.platform !== 'win32') throw new Error('Windows 便携包需要在 Windows 上构建');
  if (Number.parseInt(process.versions.node, 10) < 24) throw new Error('请使用 Node.js 24 或更新版本构建 Windows 便携包');
  const require = createRequire(import.meta.url);
  const electronExecutable = require('electron');
  const portable = path.join(root, 'dist-portable', 'Literature Reader');
  await copy(path.dirname(electronExecutable), portable);
  const app = path.join(portable, 'resources', 'app');
  await copy(desktop, app);
  await fs.mkdir(path.join(app, 'runtime'), { recursive: true });
  await fs.copyFile(process.execPath, path.join(app, 'runtime', 'node.exe'));
  await fs.copyFile(path.join(portable, 'electron.exe'), path.join(portable, 'Literature Reader.exe'));
  await fs.rm(path.join(portable, 'electron.exe'));
  console.log(`[reader] ${path.join(portable, 'Literature Reader.exe')}`);
}
console.log(`[reader] ${desktop}\n[reader] ${orca}`);
