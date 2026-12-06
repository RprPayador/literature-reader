import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const cliPath = path.join(rootDir, 'bin', 'literature-reader.mjs');

function runCli(args, extraEnv = {}) {
  return execFileSync(process.execPath, [cliPath, ...args], {
    cwd: rootDir,
    encoding: 'utf8',
    env: { ...process.env, ...extraEnv },
  });
}

test('CLI entrypoint uses LF shebang and supports --help, --version, and desktop subcommand', () => {
  const raw = fs.readFileSync(cliPath, 'utf8');
  assert.ok(raw.startsWith('#!/usr/bin/env node\n'), 'bin/literature-reader.mjs must start with LF shebang');
  assert.equal(raw.includes('\r\n'), false, 'bin/literature-reader.mjs must not contain CRLF line endings');

  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  assert.equal(runCli(['--version']).trim(), pkg.version);

  const helpText = runCli(['--help']);
  assert.match(helpText, /npx literature-reader install/);
  assert.match(helpText, /github\.com\/RprPayador\/literature-reader/);

  const desktopText = runCli(['desktop']);
  assert.match(desktopText, /releases\/latest/);
});

test('CLI dry-run, isolated full install, MCP handshake on installed bundle, status, and safe uninstall', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'lit-reader-cli-test-'));
  const claudeConfig = path.join(tmpHome, '.claude.json');
  const existingUserDataDir = path.join(tmpHome, '.gemini', 'antigravity', 'plugin_data', 'pdf-reader');
  const fakeLibraryDir = path.join(tmpHome, 'MyLibrary');

  try {
    // Seed an existing Claude config with another MCP server to verify non-destructive merge
    fs.writeFileSync(
      claudeConfig,
      JSON.stringify(
        {
          theme: 'dark',
          mcpServers: {
            'keep-me': { type: 'stdio', command: 'echo', args: ['ok'], env: {} },
          },
        },
        null,
        2,
      ),
      'utf8',
    );

    // 1. Dry-run writes nothing
    const dryJson = JSON.parse(runCli(['install', '--all', '--dry-run', '--home', tmpHome, '--json']));
    assert.equal(dryJson.dryRun, true);
    assert.deepEqual(dryJson.targets, ['antigravity', 'orca', 'claude']);
    assert.equal(fs.existsSync(path.join(tmpHome, '.literature-reader')), false);
    assert.equal(fs.existsSync(path.join(tmpHome, '.gemini', 'config', 'plugins', 'pdf-reader')), false);

    // 2. Full isolated install (Antigravity + Orca + Claude Code MCP)
    const installJson = JSON.parse(
      runCli(['install', '--all', '--no-orca-cli', '--home', tmpHome, '--json']),
    );
    assert.equal(installJson.dryRun, false);
    assert.equal(installJson.results.antigravity.installed, true);
    assert.equal(installJson.results.orca.installed, true);
    assert.equal(installJson.results.claude.installed, true);

    const agyDir = path.join(tmpHome, '.gemini', 'config', 'plugins', 'pdf-reader');
    const orcaDir = path.join(tmpHome, '.literature-reader', 'orca-plugin');
    const claudeBundle = path.join(tmpHome, '.literature-reader', 'claude-mcp', 'dist', 'server.cjs');
    const sharedPluginDist = path.join(tmpHome, '.literature-reader', 'plugin-dist');

    assert.ok(fs.existsSync(path.join(agyDir, 'plugin.json')));
    assert.ok(fs.existsSync(path.join(agyDir, 'dist', 'server.cjs')));
    assert.ok(fs.existsSync(path.join(agyDir, 'dist', 'viewer.html')));
    assert.ok(fs.existsSync(path.join(agyDir, 'rules', 'AGENTS.md')));
    assert.ok(fs.existsSync(path.join(agyDir, 'skills', 'pdf-reader', 'SKILL.md')));

    assert.ok(fs.existsSync(path.join(orcaDir, 'orca-plugin.json')));
    assert.ok(fs.existsSync(path.join(orcaDir, 'worker.mjs')));
    assert.ok(fs.existsSync(path.join(orcaDir, 'ui', 'viewer.html')));
    assert.ok(fs.existsSync(path.join(orcaDir, 'backend', 'dist', 'server.cjs')));

    assert.ok(fs.existsSync(claudeBundle));
    assert.ok(fs.existsSync(path.join(sharedPluginDist, 'dist', 'server.cjs')));

    const mergedClaude = JSON.parse(fs.readFileSync(claudeConfig, 'utf8'));
    assert.equal(mergedClaude.theme, 'dark');
    assert.deepEqual(mergedClaude.mcpServers['keep-me'], {
      type: 'stdio',
      command: 'echo',
      args: ['ok'],
      env: {},
    });
    assert.equal(mergedClaude.mcpServers['pdf-reader'].command, 'node');
    assert.equal(mergedClaude.mcpServers['pdf-reader'].args[0], claudeBundle);
    assert.equal(mergedClaude.mcpServers['pdf-reader'].args[1], '--plugin-root');
    assert.equal(mergedClaude.mcpServers['pdf-reader'].args[2], sharedPluginDist);

    // 3. Seed user data and verify status reports all hosts + library
    fs.mkdirSync(existingUserDataDir, { recursive: true });
    fs.mkdirSync(fakeLibraryDir, { recursive: true });
    fs.writeFileSync(path.join(fakeLibraryDir, 'library.sqlite'), 'dummy-db', 'utf8');
    fs.writeFileSync(
      path.join(existingUserDataDir, 'library-config.json'),
      JSON.stringify({ libraryRoot: fakeLibraryDir }),
      'utf8',
    );

    const statusJson = JSON.parse(runCli(['status', '--home', tmpHome, '--json']));
    assert.equal(statusJson.antigravity.installed, true);
    assert.equal(statusJson.orca.installed, true);
    assert.equal(statusJson.claude.registered, true);
    assert.equal(statusJson.claude.bundleInstalled, true);
    assert.equal(statusJson.data.libraryDbExists, true);

    // 4. Verify installed AGY server bundle boots and answers MCP listTools cleanly
    const liveDataDir = path.join(tmpHome, 'mcp-smoke-data');
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        path.join(agyDir, 'dist', 'server.cjs'),
        '--stdio-direct',
        '--data-dir',
        liveDataDir,
        '--plugin-root',
        agyDir,
      ],
    });
    const client = new Client({ name: 'installer-smoke', version: '1.0.0' });
    await client.connect(transport);
    try {
      const { tools } = await client.listTools();
      const names = new Set(tools.map((t) => t.name));
      assert.ok(names.has('open_pdf'), 'installed server must expose open_pdf');
      assert.ok(names.has('lit_search'), 'installed server must expose lit_search');
    } finally {
      await client.close();
    }

    // 5. Uninstall removes installed targets and Claude entry but preserves user data and other MCP entries
    const uninstallJson = JSON.parse(runCli(['uninstall', '--all', '--home', tmpHome, '--json']));
    assert.equal(uninstallJson.removed.antigravity.removed, true);
    assert.equal(uninstallJson.removed.orca.removed, true);
    assert.equal(uninstallJson.removed.claude.configRemoved, true);
    assert.equal(fs.existsSync(agyDir), false);
    assert.equal(fs.existsSync(orcaDir), false);
    assert.equal(fs.existsSync(path.join(tmpHome, '.literature-reader')), false);

    const postClaude = JSON.parse(fs.readFileSync(claudeConfig, 'utf8'));
    assert.equal(postClaude.mcpServers['pdf-reader'], undefined);
    assert.ok(postClaude.mcpServers['keep-me'], 'uninstall must preserve unrelated MCP servers');

    // User library & plugin data must remain untouched
    assert.ok(fs.existsSync(path.join(existingUserDataDir, 'library-config.json')));
    assert.ok(fs.existsSync(path.join(fakeLibraryDir, 'library.sqlite')));
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
