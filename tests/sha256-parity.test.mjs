import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pdfEnginePath = path.resolve(__dirname, '../web/src/pdfEngine.ts');

// Extract the pure-JS sha256SyncHex24 implementation directly from web/src/pdfEngine.ts
// so we verify exact parity with Node's crypto.createHash('sha256') across boundary lengths.
test('pure-JS sha256SyncHex24 matches Node crypto.createHash(sha256) at all boundary lengths', () => {
  const src = fs.readFileSync(pdfEnginePath, 'utf-8');
  const start = src.indexOf('const SHA256_K');
  const end = src.indexOf('export async function computeDocId');
  assert.ok(start > 0 && end > start, 'Could not locate sha256SyncHex24 in pdfEngine.ts');

  const jsSnippet = src
    .slice(start, end)
    .replace('function sha256SyncHex24(data: Uint8Array): string', 'function sha256SyncHex24(data)');
  const fn = new Function(`${jsSnippet}\nreturn sha256SyncHex24;`)();

  const lengths = [0, 1, 3, 55, 56, 57, 63, 64, 65, 128, 1024, 65537];
  for (const len of lengths) {
    const buf = crypto.randomBytes(len);
    const expected = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 24);
    const actual = fn(new Uint8Array(buf));
    assert.equal(actual, expected, `SHA-256 mismatch for length ${len}`);
  }
});
