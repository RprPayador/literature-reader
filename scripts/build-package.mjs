import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const outDir = path.join(rootDir, 'dist-package');

const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));

function requireFile(relPath) {
  const full = path.join(rootDir, relPath);
  if (!fs.existsSync(full)) {
    throw new Error(`[build-package] Missing required build artifact: ${relPath}`);
  }
  return full;
}

function dirSizeBytes(target) {
  if (!fs.existsSync(target)) return 0;
  const stat = fs.statSync(target);
  if (!stat.isDirectory()) return stat.size;
  let total = 0;
  for (const entry of fs.readdirSync(target)) {
    total += dirSizeBytes(path.join(target, entry));
  }
  return total;
}

// 1. Validate required upstream build outputs
requireFile('plugin-dist/dist/server.cjs');
requireFile('plugin-dist/dist/viewer.html');
requireFile('dist-host-ui/viewer.html');
const orcaWorkerSrc = requireFile('dist-orca/worker.mjs');
const orcaManifestSrc = requireFile('hosts/orca/orca-plugin.json');
const claudeServerSrc = requireFile('claude-mcp/dist/server.cjs');
const cliEntry = requireFile('bin/literature-reader.mjs');

// 2. Ensure CLI bin entrypoint uses LF line endings for macOS/Linux shebang compatibility
const cliRaw = fs.readFileSync(cliEntry, 'utf8');
if (cliRaw.includes('\r\n')) {
  fs.writeFileSync(cliEntry, cliRaw.replace(/\r\n/g, '\n'), 'utf8');
  console.log('[build-package] Normalized bin/literature-reader.mjs line endings to LF');
}

// 3. Stage deduplicated host-specific shells in dist-package/
fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(path.join(outDir, 'orca'), { recursive: true });
fs.mkdirSync(path.join(outDir, 'claude-mcp', 'dist'), { recursive: true });

const orcaManifest = JSON.parse(fs.readFileSync(orcaManifestSrc, 'utf8'));
orcaManifest.version = pkg.version;
fs.writeFileSync(
  path.join(outDir, 'orca', 'orca-plugin.json'),
  `${JSON.stringify(orcaManifest, null, 2)}\n`,
  'utf8',
);
fs.copyFileSync(orcaWorkerSrc, path.join(outDir, 'orca', 'worker.mjs'));
fs.copyFileSync(claudeServerSrc, path.join(outDir, 'claude-mcp', 'dist', 'server.cjs'));

const pluginBytes = dirSizeBytes(path.join(rootDir, 'plugin-dist'));
const hostUiBytes = dirSizeBytes(path.join(rootDir, 'dist-host-ui'));
const pkgShellBytes = dirSizeBytes(outDir);
const totalBytes = pluginBytes + hostUiBytes + pkgShellBytes;

console.log(`[build-package] Staged dist-package/ for ${pkg.name}@${pkg.version}`);
console.log(`  plugin-dist/   ${(pluginBytes / (1024 * 1024)).toFixed(2)} MiB`);
console.log(`  dist-host-ui/  ${(hostUiBytes / (1024 * 1024)).toFixed(2)} MiB`);
console.log(`  dist-package/  ${(pkgShellBytes / (1024 * 1024)).toFixed(2)} MiB`);
console.log(`  total staged   ${(totalBytes / (1024 * 1024)).toFixed(2)} MiB (uncompressed)`);
