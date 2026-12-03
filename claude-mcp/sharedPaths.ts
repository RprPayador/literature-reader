import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Shared access to the SAME on-disk stores the Antigravity `pdf-reader` plugin uses.
 *
 * Nothing is copied or re-homed: the Claude-side MCP server points at
 *   - ~/.gemini/antigravity/plugin_data/pdf-reader   (index.json / annotations / snips / previews / qa-history.sqlite)
 *   - D:\Literature                                   (library.sqlite + pdfs/, path comes from library-config.json)
 * exactly like the AGY plugin does, so both hosts edit one dataset.
 *
 * These helpers are also the only place that knows those default paths, so a future
 * relocation only needs to change them here (and in the AGY plugin's own defaults).
 */

export interface SharedStorePaths {
  /** AGY plugin data dir (PLUGIN_DATA). Holds index.json, annotations/, snips/, previews/, qa-history.sqlite */
  dataDir: string;
  /** Literature library root holding library.sqlite and pdfs/ */
  libraryRoot: string | undefined;
  /** Explicit override if the user wants a different qa-history.sqlite */
  qaDbPath: string | undefined;
}

export function defaultAgyPluginDataDir(pluginName = 'pdf-reader'): string {
  return path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', pluginName);
}

function parseCliArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && idx + 1 < process.argv.length) {
    return process.argv[idx + 1];
  }
  const prefix = `${flag}=`;
  const hit = process.argv.find((arg) => arg.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : undefined;
}

/**
 * Resolve where the shared stores live.
 *
 * Precedence (mirrors the AGY plugin so both sides agree without coordination):
 *   1. Explicit CLI flags (--data-dir / --library-root / --qa-db)
 *   2. PDF_READER_LIBRARY_ROOT env (read by LibraryStore itself)
 *   3. library-config.json written by the AGY plugin  →  libraryRoot
 *   4. Built-in defaults (AGY plugin data dir, D:\Literature on Windows)
 */
export function resolveSharedStorePaths(): SharedStorePaths {
  const dataDir = path.resolve(
    parseCliArg('--data-dir') ||
      process.env.PDF_READER_PLUGIN_DATA ||
      path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'pdf-reader'),
  );

  const explicitLibraryRoot = parseCliArg('--library-root');
  const explicitQaDbPath = parseCliArg('--qa-db');

  // library-config.json is the AGY plugin's own source of truth for libraryRoot.
  // Read it directly (read-only) instead of instantiating LibraryStore twice.
  // LibraryStore's constructor also re-reads it, so both hosts converge on the same root.
  const configPath = path.join(dataDir, 'library-config.json');
  let configLibraryRoot: string | undefined;
  try {
    if (fs.existsSync(configPath)) {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf-8')) as { libraryRoot?: string };
      if (typeof parsed.libraryRoot === 'string' && parsed.libraryRoot.trim()) {
        configLibraryRoot = path.resolve(parsed.libraryRoot.trim());
      }
    }
  } catch {
    // Ignore unreadable config; fall back to defaults below
  }

  return {
    dataDir,
    libraryRoot: explicitLibraryRoot
      ? path.resolve(explicitLibraryRoot)
      : process.env.PDF_READER_LIBRARY_ROOT
        ? path.resolve(process.env.PDF_READER_LIBRARY_ROOT)
        : configLibraryRoot,
    qaDbPath: explicitQaDbPath,
  };
}

/**
 * Safety guard: the Claude side must NEVER fall back to its own private copy of the
 * library. If we cannot locate the shared library root, refuse to start rather than
 * silently creating an empty library.sqlite somewhere else.
 */
export function assertSharedLibraryReachable(paths: SharedStorePaths): void {
  const root = paths.libraryRoot;
  if (!root) {
    throw new Error(
      '[pdf-reader-claude] 无法定位共享文献库：未找到 library-config.json 中的 libraryRoot，' +
        '且未设置 PDF_READER_LIBRARY_ROOT / --library-root。请先在 Antigravity 中打开一次 PDF Reader 插件。',
    );
  }
  if (!fs.existsSync(root)) {
    throw new Error(`[pdf-reader-claude] 共享文献库目录不存在: ${root}`);
  }
  if (!fs.existsSync(path.join(root, 'library.sqlite'))) {
    throw new Error(
      `[pdf-reader-claude] 共享文献库数据库不存在: ${path.join(root, 'library.sqlite')} —— 为避免创建平行空库，拒绝启动。`,
    );
  }
}
