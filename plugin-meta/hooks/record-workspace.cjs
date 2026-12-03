const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function isExcludedDir(dirPath, { rejectTmp = false } = {}) {
  const abs = path.resolve(dirPath);
  const norm = process.platform === 'win32' ? abs.toLowerCase() : abs;
  const homeNorm = process.platform === 'win32' ? path.resolve(os.homedir()).toLowerCase() : path.resolve(os.homedir());
  const tmpNorm = process.platform === 'win32' ? path.resolve(os.tmpdir()).toLowerCase() : path.resolve(os.tmpdir());

  if (norm === homeNorm) return true;
  if (rejectTmp && (norm === tmpNorm || norm.startsWith(`${tmpNorm}${path.sep}`))) return true;
  if (process.platform === 'win32' && /^[a-z]:\\?$/.test(norm)) return true;
  if (abs === path.sep) return true;
  if (norm.includes(`${path.sep}plugins${path.sep}pdf-reader`)) return true;
  if (norm.includes(`${path.sep}appdata${path.sep}local${path.sep}programs`)) return true;
  if (norm.includes(`${path.sep}appdata${path.sep}roaming`)) return true;
  if (norm.endsWith(`${path.sep}.gemini`) || norm.includes(`${path.sep}.gemini${path.sep}`)) return true;
  if (norm.includes(`${path.sep}program files`)) return true;
  if (norm.endsWith(`${path.sep}windows`) || norm.includes(`${path.sep}windows${path.sep}`)) return true;
  return false;
}

function validWorkspaceDir(raw, options) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const resolved = path.resolve(raw.trim());
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) return null;
    if (isExcludedDir(resolved, options)) return null;
    return resolved;
  } catch {
    return null;
  }
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return {};
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf-8');
  try {
    fs.renameSync(tmp, filePath);
  } catch {
    fs.copyFileSync(tmp, filePath);
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // ignore
    }
  }
}

function pruneByConversation(mapObj, maxEntries = 40) {
  const entries = Object.entries(mapObj || {}).filter(([, val]) => val && typeof val === 'object');
  if (entries.length <= maxEntries) return Object.fromEntries(entries);
  entries.sort((a, b) => (Number(b[1].updatedAt) || 0) - (Number(a[1].updatedAt) || 0));
  return Object.fromEntries(entries.slice(0, maxEntries));
}

function main() {
  let rawInput = '';
  try {
    rawInput = fs.readFileSync(0, 'utf-8');
  } catch {
    rawInput = '';
  }

  let payload = null;
  try {
    if (rawInput.trim()) {
      payload = JSON.parse(rawInput);
    }
  } catch {
    payload = null;
  }

  if (payload && typeof payload === 'object') {
    const dataDir =
      process.env.PLUGIN_DATA ||
      path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'pdf-reader');

    const rawPaths = Array.isArray(payload.workspacePaths) ? payload.workspacePaths : [];
    const seen = new Set();
    const availableRoots = [];
    for (const entry of rawPaths) {
      const dir = validWorkspaceDir(entry);
      if (!dir) continue;
      const key = process.platform === 'win32' ? dir.toLowerCase() : dir;
      if (seen.has(key)) continue;
      seen.add(key);
      availableRoots.push(dir);
    }

    // Fallback to hook payload cwd ONLY when workspacePaths is absent and cwd is a valid workspace
    if (availableRoots.length === 0 && typeof payload.cwd === 'string') {
      const fallbackDir = validWorkspaceDir(payload.cwd, { rejectTmp: true });
      if (fallbackDir) {
        availableRoots.push(fallbackDir);
      }
    }

    const outPath = path.join(dataDir, 'active-workspace.json');
    const existing = readJsonSafe(outPath);
    const byConversation =
      existing.byConversation && typeof existing.byConversation === 'object'
        ? { ...existing.byConversation }
        : {};

    const conversationId =
      typeof payload.conversationId === 'string' && payload.conversationId.trim()
        ? payload.conversationId.trim()
        : '';
    const now = Date.now();
    const rootDir = availableRoots[0] || '';

    if (conversationId) {
      byConversation[conversationId] = {
        rootDir,
        availableRoots,
        updatedAt: now,
      };
    }

    writeJsonAtomic(outPath, {
      rootDir,
      availableRoots,
      conversationId,
      hookEventName: typeof payload.hookEventName === 'string' ? payload.hookEventName : '',
      updatedAt: now,
      byConversation: pruneByConversation(byConversation, 40),
    });
  }

  process.stdout.write('{}\n');
}

try {
  main();
} catch {
  process.stdout.write('{}\n');
}
