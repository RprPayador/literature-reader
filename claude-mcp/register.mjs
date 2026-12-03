// Registers the Claude-side pdf-reader MCP server in ~/.claude.json.
// Idempotent; touches only mcpServers["pdf-reader"].
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const target = path.join(os.homedir(), '.claude.json');
const bundle = path.join(path.dirname(fileURLToPath(import.meta.url)), 'dist', 'server.cjs');

if (!fs.existsSync(bundle)) {
  console.error(`bundle not found: ${bundle} — run \`node claude-mcp/build.mjs\` first`);
  process.exit(1);
}

const j = JSON.parse(fs.readFileSync(target, 'utf8'));
j.mcpServers = j.mcpServers || {};
const before = JSON.stringify(j.mcpServers['pdf-reader'] ?? null);
j.mcpServers['pdf-reader'] = { type: 'stdio', command: 'node', args: [bundle], env: {} };

const tmp = `${target}.tmp-${process.pid}`;
fs.writeFileSync(tmp, JSON.stringify(j, null, 2), 'utf8');
fs.renameSync(tmp, target);

console.log('pdf-reader entry:', JSON.stringify(j.mcpServers['pdf-reader'], null, 2));
console.log(before === JSON.stringify(j.mcpServers['pdf-reader']) ? '(unchanged)' : '(updated)');
console.log('servers:', Object.keys(j.mcpServers).join(', '));
