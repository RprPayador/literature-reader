import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const outPluginDir = path.join(rootDir, 'plugin-dist');
const installTarget = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'pdf-reader');

function copyRecursive(src, dest) {
  if (!fs.existsSync(src)) return;
  const base = path.basename(src);
  if (base === '__pycache__' || base.endsWith('.pyc') || base.endsWith('.pyo')) return;
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src)) {
      copyRecursive(path.join(src, entry), path.join(dest, entry));
    }
  } else {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
}

function cleanDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
}

cleanDir(outPluginDir);

// 1. Copy plugin metadata, skills, rules, README, logo
copyRecursive(path.join(rootDir, 'plugin-meta'), outPluginDir);

// 2. Copy bundled server & single-file viewer HTML
const distDir = path.join(outPluginDir, 'dist');
fs.mkdirSync(distDir, { recursive: true });

const serverSrc = path.join(rootDir, 'dist-server', 'server.cjs');
const viewerSrc = path.join(rootDir, 'dist-ui', 'viewer.html');
if (!fs.existsSync(serverSrc)) {
  throw new Error(`Missing server bundle: ${serverSrc}. Run npm run build:server first.`);
}
if (!fs.existsSync(viewerSrc)) {
  throw new Error(`Missing UI bundle: ${viewerSrc}. Run npm run build:ui first.`);
}

fs.copyFileSync(serverSrc, path.join(distDir, 'server.cjs'));
fs.copyFileSync(viewerSrc, path.join(distDir, 'viewer.html'));

// 3. Copy pdfjs-dist cmaps & standard_fonts for offline CJK & academic PDF fidelity
const pdfjsRoot = path.join(rootDir, 'node_modules', 'pdfjs-dist');
copyRecursive(path.join(pdfjsRoot, 'cmaps'), path.join(outPluginDir, 'assets', 'cmaps'));
copyRecursive(path.join(pdfjsRoot, 'standard_fonts'), path.join(outPluginDir, 'assets', 'standard_fonts'));

// Check HTML size limit (< 10 MiB for Antigravity MCP Apps)
const htmlSize = fs.statSync(path.join(distDir, 'viewer.html')).size;
const serverSize = fs.statSync(path.join(distDir, 'server.cjs')).size;
console.log(`[build-plugin] viewer.html: ${(htmlSize / (1024 * 1024)).toFixed(2)} MiB (limit 10 MiB)`);
console.log(`[build-plugin] server.cjs:  ${(serverSize / 1024).toFixed(1)} KiB`);
if (htmlSize >= 10 * 1024 * 1024) {
  throw new Error(`viewer.html exceeds Antigravity 10 MiB limit! Size: ${htmlSize} bytes`);
}

// 4. Sync in-place to ~/.gemini/config/plugins/pdf-reader unless --no-install
// (Avoid rmSync on installTarget root because on Windows a running MCP server locks its cwd.)
if (!process.argv.includes('--no-install')) {
  fs.mkdirSync(installTarget, { recursive: true });
  copyRecursive(outPluginDir, installTarget);
  console.log(`[build-plugin] Installed plugin to ${installTarget}`);
}
