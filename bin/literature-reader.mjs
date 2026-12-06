#!/usr/bin/env node
import {
  RELEASES_URL,
  REPO_URL,
  checkNodeVersion,
  getInstallStatus,
  installTargets,
  readPackageMeta,
  runMcpServer,
  uninstallTargets,
} from '../scripts/installer.mjs';

function printHelp(meta) {
  console.log(`${meta.name} v${meta.version}
Local-first academic literature library & PDF/Markdown reader
Repository: ${REPO_URL}

Usage:
  npx literature-reader install [options]     Auto-detect hosts and install (default)
  npx literature-reader install --all         Install for Antigravity, Orca, and Claude Code
  npx literature-reader install -t agy,orca   Install selected targets (agy, orca, claude, all)
  npx literature-reader status [--json]       Show installed targets & shared data paths
  npx literature-reader uninstall [options]   Remove installed plugins (keeps user library data)
  npx literature-reader desktop               Show Windows standalone desktop download/build info
  npx literature-reader mcp [--agent]         Run bundled stdio MCP server directly

Options:
  -t, --target <list>      Comma-separated targets: antigravity (agy), orca, claude, all
  --all                    Apply to all supported targets (antigravity, orca, claude)
  --home <dir>             Override home directory (useful for isolated installs/tests)
  --install-dir <dir>      Override runtime directory (default: ~/.literature-reader)
  --agy-dir <dir>          Override Antigravity plugin path
  --claude-config <file>   Override Claude Code config path (default: ~/.claude.json)
  --no-orca-cli            Stage Orca plugin without invoking \`orca plugin install\`
  --dry-run                Preview changes without writing any files
  --json                   Print machine-readable JSON output
  -v, --version            Show version
  -h, --help               Show this help message`);
}

function parseFlags(argv) {
  const opts = {
    targets: [],
    all: false,
    dryRun: false,
    json: false,
    noOrcaCli: false,
    home: undefined,
    installDir: undefined,
    agyDir: undefined,
    claudeConfig: undefined,
  };
  const rest = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--all') {
      opts.all = true;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--no-orca-cli') {
      opts.noOrcaCli = true;
    } else if (arg === '-t' || arg === '--target') {
      const value = argv[++i];
      if (!value) throw new Error(`${arg} requires a value`);
      opts.targets.push(value);
    } else if (arg.startsWith('--target=')) {
      opts.targets.push(arg.slice('--target='.length));
    } else if (arg === '--home') {
      opts.home = argv[++i];
      if (!opts.home) throw new Error('--home requires a directory path');
    } else if (arg.startsWith('--home=')) {
      opts.home = arg.slice('--home='.length);
    } else if (arg === '--install-dir') {
      opts.installDir = argv[++i];
      if (!opts.installDir) throw new Error('--install-dir requires a directory path');
    } else if (arg.startsWith('--install-dir=')) {
      opts.installDir = arg.slice('--install-dir='.length);
    } else if (arg === '--agy-dir') {
      opts.agyDir = argv[++i];
      if (!opts.agyDir) throw new Error('--agy-dir requires a directory path');
    } else if (arg.startsWith('--agy-dir=')) {
      opts.agyDir = arg.slice('--agy-dir='.length);
    } else if (arg === '--claude-config') {
      opts.claudeConfig = argv[++i];
      if (!opts.claudeConfig) throw new Error('--claude-config requires a file path');
    } else if (arg.startsWith('--claude-config=')) {
      opts.claudeConfig = arg.slice('--claude-config='.length);
    } else {
      rest.push(arg);
    }
  }

  return { opts, rest };
}

function printInstallSummary(summary) {
  const modeLabel = summary.dryRun ? '[DRY RUN] ' : '';
  console.log(`${modeLabel}Literature Reader v${summary.version} (${summary.selectionMode})`);
  console.log(`Targets: ${summary.targets.join(', ')}\n`);

  if (summary.results.antigravity) {
    console.log(`[Antigravity] ${summary.dryRun ? 'Would install' : 'Installed'} -> ${summary.results.antigravity.path}`);
    console.log(`  Next: ${summary.results.antigravity.note}`);
  }

  if (summary.results.orca) {
    const reg = summary.results.orca.registration;
    console.log(`[Orca] ${summary.dryRun ? 'Would stage' : 'Staged'} -> ${summary.results.orca.path}`);
    console.log(`  Status: ${reg.status} - ${reg.message}`);
    if (reg.status !== 'installed' && reg.command) {
      console.log(`  Run:    ${reg.command}`);
    }
  }

  if (summary.results.claude) {
    console.log(`[Claude Code MCP] ${summary.dryRun ? 'Would install' : 'Installed'} -> ${summary.results.claude.path}`);
    console.log(`  Config: ${summary.results.claude.configPath} (mcpServers["pdf-reader"])`);
    console.log(`  Next:   ${summary.results.claude.note}`);
  }

  console.log(`\nShared data dir:  ${summary.paths.dataDir}`);
  console.log(`Windows Desktop:  ${summary.desktopReleaseUrl}`);
}

function printStatus(status) {
  console.log(`${status.package} v${status.version} (Node ${status.node.version})`);
  console.log(`Detected hosts: ${status.detectedHosts.length ? status.detectedHosts.join(', ') : '(none)'}\n`);
  console.log(
    `[Antigravity]     ${status.antigravity.installed ? `installed (v${status.antigravity.version || 'unknown'})` : 'not installed'}  ${status.antigravity.path}`,
  );
  console.log(
    `[Orca]            ${status.orca.installed ? `staged (v${status.orca.version || 'unknown'})` : 'not staged'}  ${status.orca.path}`,
  );
  console.log(
    `[Claude Code MCP] ${status.claude.registered ? 'registered' : 'not registered'} (bundle: ${status.claude.bundleInstalled ? 'present' : 'missing'})  ${status.claude.configPath}`,
  );
  console.log(
    `[Shared Library]  dataDir=${status.data.dataDir}  libraryRoot=${status.data.libraryRoot || '(not initialized yet)'}${status.data.libraryDbExists ? ' (library.sqlite found)' : ''}`,
  );
}

function printUninstallSummary(summary) {
  const modeLabel = summary.dryRun ? '[DRY RUN] ' : '';
  console.log(`${modeLabel}Literature Reader uninstall (${summary.targets.join(', ')})\n`);
  if (summary.removed.antigravity) {
    console.log(`[Antigravity]     ${summary.removed.antigravity.removed ? 'removed' : 'not present'}  ${summary.removed.antigravity.path}`);
  }
  if (summary.removed.orca) {
    console.log(`[Orca]            ${summary.removed.orca.removed ? 'removed' : 'not present'}  ${summary.removed.orca.path}`);
  }
  if (summary.removed.claude) {
    console.log(
      `[Claude Code MCP] bundle=${summary.removed.claude.bundleRemoved ? 'removed' : 'not present'}, config=${summary.removed.claude.configRemoved ? 'removed' : 'not present'}  ${summary.removed.claude.configPath}`,
    );
  }
  console.log(`\nPreserved user data: ${summary.preservedUserData.dataDir}`);
  console.log(summary.preservedUserData.note);
}

async function main() {
  const meta = readPackageMeta();
  const argv = process.argv.slice(2);

  if (argv.includes('-h') || argv.includes('--help') || argv[0] === 'help') {
    printHelp(meta);
    return;
  }

  if (argv.includes('-v') || argv.includes('--version') || argv[0] === 'version') {
    console.log(meta.version);
    return;
  }

  const nodeCheck = checkNodeVersion();
  if (!nodeCheck.supported) {
    console.error(
      `[literature-reader] Node.js >= 22.5.0 is required (for built-in node:sqlite). Current version: ${nodeCheck.version}`,
    );
    process.exit(1);
  }

  const first = argv[0];
  const isCommand = first && !first.startsWith('-');
  const command = isCommand ? first : 'install';
  const commandArgs = isCommand ? argv.slice(1) : argv;

  if (command === 'mcp') {
    const exitCode = await runMcpServer(commandArgs);
    process.exit(exitCode);
  }

  if (command === 'desktop') {
    console.log(`Literature Reader Standalone Desktop App (Windows Portable)
  Download: ${RELEASES_URL}
  Source:   ${REPO_URL}

Build from source on Windows (Node.js 24+):
  git clone ${REPO_URL}.git
  cd literature-reader
  npm ci
  npm run build:portable
  # Output: dist-portable/Literature Reader/Literature Reader.exe`);
    return;
  }

  const { opts, rest } = parseFlags(commandArgs);
  if (rest.length > 0) {
    throw new Error(`Unexpected arguments for "${command}": ${rest.join(' ')}`);
  }

  if (command === 'install') {
    const summary = installTargets(opts);
    if (opts.json) {
      console.log(JSON.stringify(summary, null, 2));
    } else {
      printInstallSummary(summary);
    }
    return;
  }

  if (command === 'status') {
    const status = getInstallStatus(opts);
    if (opts.json) {
      console.log(JSON.stringify(status, null, 2));
    } else {
      printStatus(status);
    }
    return;
  }

  if (command === 'uninstall') {
    const summary = uninstallTargets(opts);
    if (opts.json) {
      console.log(JSON.stringify(summary, null, 2));
    } else {
      printUninstallSummary(summary);
    }
    return;
  }

  throw new Error(`Unknown command "${command}". Run \`literature-reader --help\` for usage.`);
}

main().catch((err) => {
  console.error(`[literature-reader] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
