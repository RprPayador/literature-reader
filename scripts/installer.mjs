import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const REPO_URL = 'https://github.com/RprPayador/literature-reader';
export const RELEASES_URL = `${REPO_URL}/releases/latest`;
export const VALID_TARGETS = ['antigravity', 'orca', 'claude'];

const TARGET_ALIASES = new Map([
  ['agy', 'antigravity'],
  ['antigravity', 'antigravity'],
  ['gemini', 'antigravity'],
  ['orca', 'orca'],
  ['claude', 'claude'],
  ['claude-code', 'claude'],
  ['claudecode', 'claude'],
  ['mcp', 'claude'],
]);

export function getPackageRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
}

export function readPackageMeta(pkgRoot = getPackageRoot()) {
  const pkgPath = path.join(pkgRoot, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  return {
    name: pkg.name || 'literature-reader',
    version: pkg.version || '2.0.0',
    description: pkg.description || '',
  };
}

export function checkNodeVersion(versionString = process.versions.node) {
  const [majorStr = '0', minorStr = '0'] = String(versionString).split('.');
  const major = Number.parseInt(majorStr, 10) || 0;
  const minor = Number.parseInt(minorStr, 10) || 0;
  const supported = major > 22 || (major === 22 && minor >= 5);
  return { version: versionString, major, minor, supported };
}

export function resolvePackageAssets(pkgRoot = getPackageRoot()) {
  const pluginDistDir = path.join(pkgRoot, 'plugin-dist');
  const hostUiDir = path.join(pkgRoot, 'dist-host-ui');
  const orcaManifestPath = firstExisting([
    path.join(pkgRoot, 'dist-package', 'orca', 'orca-plugin.json'),
    path.join(pkgRoot, 'dist-orca', 'orca-plugin.json'),
    path.join(pkgRoot, 'hosts', 'orca', 'orca-plugin.json'),
  ]);
  const orcaWorkerPath = firstExisting([
    path.join(pkgRoot, 'dist-package', 'orca', 'worker.mjs'),
    path.join(pkgRoot, 'dist-orca', 'worker.mjs'),
  ]);
  const claudeServerPath = firstExisting([
    path.join(pkgRoot, 'dist-package', 'claude-mcp', 'dist', 'server.cjs'),
    path.join(pkgRoot, 'claude-mcp', 'dist', 'server.cjs'),
  ]);
  return {
    pkgRoot,
    pluginDistDir,
    hostUiDir,
    orcaManifestPath,
    orcaWorkerPath,
    claudeServerPath,
  };
}

function firstExisting(candidates) {
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return candidates[0];
}

export function resolveInstallPaths(options = {}) {
  const homeDir = path.resolve(options.home || os.homedir());
  const installDir = path.resolve(
    options.installDir ||
      (!options.home && process.env.LITERATURE_READER_HOME
        ? process.env.LITERATURE_READER_HOME
        : path.join(homeDir, '.literature-reader')),
  );
  const agyPluginsDir = path.resolve(
    options.agyDir ||
      (!options.home && process.env.AGY_PLUGINS_DIR
        ? path.join(process.env.AGY_PLUGINS_DIR, 'pdf-reader')
        : path.join(homeDir, '.gemini', 'config', 'plugins', 'pdf-reader')),
  );
  const orcaPluginDir = path.join(installDir, 'orca-plugin');
  const sharedPluginDistDir = path.join(installDir, 'plugin-dist');
  const claudeBundlePath = path.join(installDir, 'claude-mcp', 'dist', 'server.cjs');
  const claudeConfigPath = path.resolve(options.claudeConfig || path.join(homeDir, '.claude.json'));
  const dataDir = path.resolve(
    options.dataDir ||
      (!options.home && process.env.LITERATURE_READER_DATA_DIR
        ? process.env.LITERATURE_READER_DATA_DIR
        : path.join(homeDir, '.gemini', 'antigravity', 'plugin_data', 'pdf-reader')),
  );
  const manifestPath = path.join(installDir, 'install-manifest.json');

  return {
    homeDir,
    installDir,
    agyPluginsDir,
    orcaPluginDir,
    sharedPluginDistDir,
    claudeBundlePath,
    claudeConfigPath,
    dataDir,
    manifestPath,
  };
}

export function findExecutableInPath(name) {
  const pathEnv = process.env.PATH || '';
  if (!pathEnv) return null;
  const exts =
    process.platform === 'win32'
      ? (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM')
          .split(';')
          .filter(Boolean)
          .map((e) => e.toLowerCase())
      : [''];
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, `${name}${ext}`);
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return candidate;
        }
      } catch {
        // Ignore unreadable PATH entries
      }
    }
  }
  return null;
}

export function detectHosts(paths, { skipPathLookup = false } = {}) {
  const antigravity = fs.existsSync(path.join(paths.homeDir, '.gemini'));
  const orcaCli = skipPathLookup ? null : findExecutableInPath('orca');
  const orca = fs.existsSync(path.join(paths.homeDir, '.orca')) || Boolean(orcaCli);
  const claudeCli = skipPathLookup ? null : findExecutableInPath('claude');
  const claude =
    fs.existsSync(path.join(paths.homeDir, '.claude')) ||
    fs.existsSync(paths.claudeConfigPath) ||
    Boolean(claudeCli);

  const detected = [];
  if (antigravity) detected.push('antigravity');
  if (orca) detected.push('orca');
  if (claude) detected.push('claude');

  return {
    antigravity,
    orca,
    claude,
    orcaCli,
    claudeCli,
    detected,
  };
}

export function parseTargetList(rawTargets) {
  const tokens = rawTargets
    .flatMap((entry) => String(entry).split(','))
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);

  if (tokens.includes('all')) {
    return [...VALID_TARGETS];
  }

  const resolved = [];
  for (const token of tokens) {
    const mapped = TARGET_ALIASES.get(token);
    if (!mapped) {
      throw new Error(
        `Unknown target "${token}". Valid targets: antigravity (agy), orca, claude, all.`,
      );
    }
    if (!resolved.includes(mapped)) {
      resolved.push(mapped);
    }
  }
  return resolved;
}

function copyRecursiveSync(src, dest) {
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src)) {
      copyRecursiveSync(path.join(src, entry), path.join(dest, entry));
    }
    return;
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

function writeFileAtomicSync(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  try {
    fs.renameSync(tmpPath, filePath);
  } catch {
    fs.copyFileSync(tmpPath, filePath);
    fs.rmSync(tmpPath, { force: true });
  }
}

function assertExists(filePath, label) {
  if (!fs.existsSync(filePath)) {
    throw new Error(
      `Missing ${label}: ${filePath}. If running from a git checkout, run \`npm run build:package\` first.`,
    );
  }
}

function tryRegisterOrcaPlugin(orcaPluginDir, orcaCliPath) {
  if (!orcaCliPath) {
    return {
      status: 'manual',
      command: `orca plugin install "${orcaPluginDir}"`,
      message: 'Orca CLI was not found on PATH. Add the plugin folder in Orca Settings -> Plugins.',
    };
  }

  const isBatch = process.platform === 'win32' && /\.(cmd|bat)$/i.test(orcaCliPath);
  const run = isBatch
    ? spawnSync('cmd.exe', ['/d', '/s', '/c', orcaCliPath, 'plugin', 'install', orcaPluginDir, '--json'], {
        encoding: 'utf8',
        timeout: 15_000,
        windowsHide: true,
      })
    : spawnSync(orcaCliPath, ['plugin', 'install', orcaPluginDir, '--json'], {
        encoding: 'utf8',
        timeout: 15_000,
        windowsHide: true,
      });

  if (run.error) {
    return {
      status: 'manual',
      command: `orca plugin install "${orcaPluginDir}"`,
      message: `Could not invoke Orca CLI (${run.error.message}). Add the folder manually in Orca Settings -> Plugins.`,
    };
  }

  const rawOut = `${run.stdout || ''}\n${run.stderr || ''}`.trim();
  let parsed = null;
  try {
    if (run.stdout && run.stdout.trim().startsWith('{')) {
      parsed = JSON.parse(run.stdout.trim());
    }
  } catch {
    parsed = null;
  }

  if (run.status === 0) {
    return {
      status: 'installed',
      command: `orca plugin install "${orcaPluginDir}"`,
      message: 'Installed into Orca via `orca plugin install`.',
    };
  }

  if (run.status === 3 || parsed?.code === 'approval_required' || /--approve\s+\S+/.test(rawOut)) {
    const approveMatch = rawOut.match(/--approve\s+([A-Za-z0-9._:-]+)/);
    const fingerprint = parsed?.fingerprint || parsed?.approvalFingerprint || approveMatch?.[1];
    const approveCommand = fingerprint
      ? `orca plugin install "${orcaPluginDir}" --approve ${fingerprint}`
      : `orca plugin install "${orcaPluginDir}"`;
    return {
      status: 'approval_required',
      command: approveCommand,
      fingerprint: fingerprint || null,
      message:
        'Orca requires explicit user approval for trusted-worker plugins. Run the approval command below or add the folder in Orca Settings -> Plugins.',
    };
  }

  return {
    status: 'manual',
    command: `orca plugin install "${orcaPluginDir}"`,
    message: rawOut || `Orca CLI exited with code ${run.status}. Add the folder in Orca Settings -> Plugins.`,
  };
}

function registerClaudeMcp(paths, { dryRun }) {
  const entry = {
    type: 'stdio',
    command: 'node',
    args: [paths.claudeBundlePath, '--plugin-root', paths.sharedPluginDistDir],
    env: {},
  };

  if (dryRun) {
    return {
      configPath: paths.claudeConfigPath,
      bundlePath: paths.claudeBundlePath,
      entry,
      changed: true,
    };
  }

  let config = {};
  if (fs.existsSync(paths.claudeConfigPath)) {
    const raw = fs.readFileSync(paths.claudeConfigPath, 'utf8');
    if (raw.trim()) {
      try {
        config = JSON.parse(raw);
      } catch (err) {
        throw new Error(
          `Refusing to overwrite invalid JSON in ${paths.claudeConfigPath}: ${err.message}`,
        );
      }
      if (!config || typeof config !== 'object' || Array.isArray(config)) {
        throw new Error(`Refusing to overwrite non-object JSON in ${paths.claudeConfigPath}`);
      }
    }
  }

  if (!config.mcpServers || typeof config.mcpServers !== 'object' || Array.isArray(config.mcpServers)) {
    config.mcpServers = {};
  }

  const before = JSON.stringify(config.mcpServers['pdf-reader'] ?? null);
  config.mcpServers['pdf-reader'] = entry;
  const after = JSON.stringify(entry);
  const changed = before !== after;

  if (changed || !fs.existsSync(paths.claudeConfigPath)) {
    writeFileAtomicSync(paths.claudeConfigPath, `${JSON.stringify(config, null, 2)}\n`);
  }

  return {
    configPath: paths.claudeConfigPath,
    bundlePath: paths.claudeBundlePath,
    entry,
    changed,
  };
}

function unregisterClaudeMcp(paths, { dryRun }) {
  if (!fs.existsSync(paths.claudeConfigPath)) {
    return { configPath: paths.claudeConfigPath, removed: false };
  }
  const raw = fs.readFileSync(paths.claudeConfigPath, 'utf8');
  if (!raw.trim()) {
    return { configPath: paths.claudeConfigPath, removed: false };
  }
  const config = JSON.parse(raw);
  if (!config?.mcpServers || !Object.prototype.hasOwnProperty.call(config.mcpServers, 'pdf-reader')) {
    return { configPath: paths.claudeConfigPath, removed: false };
  }
  if (!dryRun) {
    delete config.mcpServers['pdf-reader'];
    writeFileAtomicSync(paths.claudeConfigPath, `${JSON.stringify(config, null, 2)}\n`);
  }
  return { configPath: paths.claudeConfigPath, removed: true };
}

export function installTargets(options = {}) {
  const pkgRoot = options.pkgRoot || getPackageRoot();
  const meta = readPackageMeta(pkgRoot);
  const assets = resolvePackageAssets(pkgRoot);
  const paths = resolveInstallPaths(options);
  const dryRun = Boolean(options.dryRun);
  const customHome = Boolean(options.home);
  const detection = detectHosts(paths, { skipPathLookup: customHome });

  let targets;
  let selectionMode = 'explicit';
  if (options.all) {
    targets = [...VALID_TARGETS];
    selectionMode = 'all';
  } else if (options.targets && options.targets.length > 0) {
    targets = parseTargetList(options.targets);
    selectionMode = 'explicit';
  } else if (detection.detected.length > 0) {
    targets = [...detection.detected];
    selectionMode = 'auto-detected';
  } else {
    targets = ['antigravity', 'orca'];
    selectionMode = 'default-fallback';
  }

  // Validate required package assets before writing anything
  assertExists(path.join(assets.pluginDistDir, 'dist', 'server.cjs'), 'plugin-dist server bundle');
  assertExists(path.join(assets.pluginDistDir, 'dist', 'viewer.html'), 'plugin-dist viewer bundle');
  if (targets.includes('orca')) {
    assertExists(path.join(assets.hostUiDir, 'viewer.html'), 'dist-host-ui bundle');
    assertExists(assets.orcaManifestPath, 'Orca plugin manifest');
    assertExists(assets.orcaWorkerPath, 'Orca worker bundle');
  }
  if (targets.includes('claude')) {
    assertExists(assets.claudeServerPath, 'Claude MCP server bundle');
  }

  const results = {};

  if (targets.includes('antigravity')) {
    if (!dryRun) {
      // Avoid rmSync on the root target dir because on Windows a running MCP server may lock its cwd.
      fs.mkdirSync(paths.agyPluginsDir, { recursive: true });
      copyRecursiveSync(assets.pluginDistDir, paths.agyPluginsDir);
    }
    results.antigravity = {
      installed: true,
      path: paths.agyPluginsDir,
      note: 'Reload or restart Antigravity to load the updated pdf-reader plugin.',
    };
  }

  if (targets.includes('orca')) {
    if (!dryRun) {
      fs.mkdirSync(paths.orcaPluginDir, { recursive: true });
      fs.rmSync(path.join(paths.orcaPluginDir, 'ui'), { recursive: true, force: true });
      fs.rmSync(path.join(paths.orcaPluginDir, 'backend'), { recursive: true, force: true });
      copyRecursiveSync(assets.hostUiDir, path.join(paths.orcaPluginDir, 'ui'));
      copyRecursiveSync(assets.pluginDistDir, path.join(paths.orcaPluginDir, 'backend'));
      fs.copyFileSync(assets.orcaManifestPath, path.join(paths.orcaPluginDir, 'orca-plugin.json'));
      fs.copyFileSync(assets.orcaWorkerPath, path.join(paths.orcaPluginDir, 'worker.mjs'));
    }
    const orcaRegistration =
      dryRun || options.noOrcaCli || customHome
        ? {
            status: 'staged',
            command: `orca plugin install "${paths.orcaPluginDir}"`,
            message: 'Staged Orca plugin folder. Install it with the command above or in Orca Settings -> Plugins.',
          }
        : tryRegisterOrcaPlugin(paths.orcaPluginDir, detection.orcaCli);
    results.orca = {
      installed: true,
      path: paths.orcaPluginDir,
      registration: orcaRegistration,
    };
  }

  if (targets.includes('claude')) {
    if (!dryRun) {
      fs.mkdirSync(paths.sharedPluginDistDir, { recursive: true });
      copyRecursiveSync(assets.pluginDistDir, paths.sharedPluginDistDir);
      fs.mkdirSync(path.dirname(paths.claudeBundlePath), { recursive: true });
      fs.copyFileSync(assets.claudeServerPath, paths.claudeBundlePath);
    }
    const claudeReg = registerClaudeMcp(paths, { dryRun });
    results.claude = {
      installed: true,
      path: paths.claudeBundlePath,
      configPath: claudeReg.configPath,
      changed: claudeReg.changed,
      note: 'Restart Claude Code to load mcpServers["pdf-reader"]. Open the reader once in Antigravity/Orca/Desktop if no library.sqlite exists yet.',
    };
  }

  if (!dryRun && (targets.includes('orca') || targets.includes('claude'))) {
    let prev = {};
    try {
      if (fs.existsSync(paths.manifestPath)) {
        prev = JSON.parse(fs.readFileSync(paths.manifestPath, 'utf8'));
      }
    } catch {
      prev = {};
    }
    const mergedTargets = Array.from(new Set([...(Array.isArray(prev.targets) ? prev.targets : []), ...targets]));
    writeFileAtomicSync(
      paths.manifestPath,
      `${JSON.stringify(
        {
          package: meta.name,
          version: meta.version,
          installedAt: new Date().toISOString(),
          targets: mergedTargets,
          paths: {
            antigravity: paths.agyPluginsDir,
            orca: paths.orcaPluginDir,
            claudeBundle: paths.claudeBundlePath,
            claudeConfig: paths.claudeConfigPath,
            dataDir: paths.dataDir,
          },
        },
        null,
        2,
      )}\n`,
    );
  }

  return {
    package: meta.name,
    version: meta.version,
    dryRun,
    selectionMode,
    targets,
    paths,
    results,
    desktopReleaseUrl: RELEASES_URL,
  };
}

export function getInstallStatus(options = {}) {
  const pkgRoot = options.pkgRoot || getPackageRoot();
  const meta = readPackageMeta(pkgRoot);
  const paths = resolveInstallPaths(options);
  const customHome = Boolean(options.home);
  const detection = detectHosts(paths, { skipPathLookup: customHome });

  const agyServerPath = path.join(paths.agyPluginsDir, 'dist', 'server.cjs');
  const agyManifestPath = path.join(paths.agyPluginsDir, 'plugin.json');
  let agyVersion = null;
  if (fs.existsSync(agyManifestPath)) {
    try {
      agyVersion = JSON.parse(fs.readFileSync(agyManifestPath, 'utf8')).version || null;
    } catch {
      agyVersion = null;
    }
  }

  const orcaManifestPath = path.join(paths.orcaPluginDir, 'orca-plugin.json');
  const orcaWorkerPath = path.join(paths.orcaPluginDir, 'worker.mjs');
  let orcaVersion = null;
  if (fs.existsSync(orcaManifestPath)) {
    try {
      orcaVersion = JSON.parse(fs.readFileSync(orcaManifestPath, 'utf8')).version || null;
    } catch {
      orcaVersion = null;
    }
  }

  let claudeRegistered = false;
  let claudeEntry = null;
  if (fs.existsSync(paths.claudeConfigPath)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(paths.claudeConfigPath, 'utf8'));
      if (cfg?.mcpServers && cfg.mcpServers['pdf-reader']) {
        claudeRegistered = true;
        claudeEntry = cfg.mcpServers['pdf-reader'];
      }
    } catch {
      claudeRegistered = false;
    }
  }

  let libraryRoot = null;
  let libraryDbExists = false;
  const libConfigPath = path.join(paths.dataDir, 'library-config.json');
  if (fs.existsSync(libConfigPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(libConfigPath, 'utf8'));
      if (typeof parsed.libraryRoot === 'string' && parsed.libraryRoot.trim()) {
        libraryRoot = path.resolve(parsed.libraryRoot.trim());
        libraryDbExists = fs.existsSync(path.join(libraryRoot, 'library.sqlite'));
      }
    } catch {
      libraryRoot = null;
    }
  }

  return {
    package: meta.name,
    version: meta.version,
    node: checkNodeVersion(),
    detectedHosts: detection.detected,
    antigravity: {
      installed: fs.existsSync(agyServerPath),
      version: agyVersion,
      path: paths.agyPluginsDir,
    },
    orca: {
      installed: fs.existsSync(orcaManifestPath) && fs.existsSync(orcaWorkerPath),
      version: orcaVersion,
      path: paths.orcaPluginDir,
      cliAvailable: Boolean(detection.orcaCli),
    },
    claude: {
      bundleInstalled: fs.existsSync(paths.claudeBundlePath),
      registered: claudeRegistered,
      bundlePath: paths.claudeBundlePath,
      configPath: paths.claudeConfigPath,
      entry: claudeEntry,
    },
    data: {
      dataDir: paths.dataDir,
      dataDirExists: fs.existsSync(paths.dataDir),
      libraryRoot,
      libraryDbExists,
    },
  };
}

export function uninstallTargets(options = {}) {
  const paths = resolveInstallPaths(options);
  const dryRun = Boolean(options.dryRun);
  const targets =
    options.all || !options.targets || options.targets.length === 0
      ? [...VALID_TARGETS]
      : parseTargetList(options.targets);

  const removed = {};

  if (targets.includes('antigravity')) {
    const existed = fs.existsSync(paths.agyPluginsDir);
    if (existed && !dryRun) {
      fs.rmSync(paths.agyPluginsDir, { recursive: true, force: true });
    }
    removed.antigravity = { path: paths.agyPluginsDir, removed: existed };
  }

  if (targets.includes('orca')) {
    const existed = fs.existsSync(paths.orcaPluginDir);
    if (existed && !dryRun) {
      fs.rmSync(paths.orcaPluginDir, { recursive: true, force: true });
    }
    removed.orca = { path: paths.orcaPluginDir, removed: existed };
  }

  if (targets.includes('claude')) {
    const claudeDir = path.join(paths.installDir, 'claude-mcp');
    const bundleExisted = fs.existsSync(claudeDir);
    if (bundleExisted && !dryRun) {
      fs.rmSync(claudeDir, { recursive: true, force: true });
    }
    const cfgRes = unregisterClaudeMcp(paths, { dryRun });
    removed.claude = {
      path: claudeDir,
      bundleRemoved: bundleExisted,
      configRemoved: cfgRes.removed,
      configPath: cfgRes.configPath,
    };
  }

  if (!dryRun && fs.existsSync(paths.installDir)) {
    const hasOrca = fs.existsSync(paths.orcaPluginDir);
    const hasClaude = fs.existsSync(path.join(paths.installDir, 'claude-mcp'));
    if (!hasOrca && !hasClaude) {
      fs.rmSync(paths.installDir, { recursive: true, force: true });
    }
  }

  return {
    dryRun,
    targets,
    removed,
    preservedUserData: {
      dataDir: paths.dataDir,
      note: 'User library.sqlite, PDFs, annotations, and translations are never deleted by uninstall.',
    },
  };
}

export function runMcpServer(extraArgs = [], options = {}) {
  const pkgRoot = options.pkgRoot || getPackageRoot();
  const assets = resolvePackageAssets(pkgRoot);
  const agentMode = extraArgs.includes('--agent');
  const forwarded = extraArgs.filter((arg) => arg !== '--agent');

  let entryScript;
  let args;
  if (agentMode && process.platform !== 'win32') {
    assertExists(assets.claudeServerPath, 'Claude MCP server bundle');
    entryScript = assets.claudeServerPath;
    args = [...forwarded];
  } else {
    entryScript = path.join(assets.pluginDistDir, 'dist', 'server.cjs');
    assertExists(entryScript, 'plugin-dist server bundle');
    args = ['--plugin-root', assets.pluginDistDir, ...forwarded];
    if (agentMode && !args.includes('--mcp-agent')) {
      args.push('--mcp-agent');
    }
  }

  const child = spawn(process.execPath, [entryScript, ...args], {
    stdio: 'inherit',
    env: process.env,
  });

  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      if (signal) {
        process.kill(process.pid, signal);
        return;
      }
      resolve(code ?? 0);
    });
  });
}
