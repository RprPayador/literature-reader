import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

async function loadTsModule(relPath) {
  const fullPath = path.join(rootDir, relPath);
  const src = fs.readFileSync(fullPath, 'utf-8');
  const transpiled = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const dataUrl = `data:text/javascript;base64,${Buffer.from(transpiled, 'utf-8').toString('base64')}`;
  return import(dataUrl);
}

test('mergeLineRects heals LaTeX radical/superscript shifted glyph boxes without gaps or vertical spill', async () => {
  const { mergeLineRects } = await loadTsModule('web/src/rectUtils.ts');

  // Exact 14 raw rects captured from real XeLaTeX paragraph containing "0.1 °/√h"
  const rawRects = [
    { x: 0.21309, y: 0.51395, w: 0.64419, h: 0.01420 },
    { x: 0.21309, y: 0.53470, w: 0.64414, h: 0.02057 },
    { x: 0.21309, y: 0.55763, w: 0.65830, h: 0.02073 },
    // Broken shifted `√` boxes + split line 4 ("... (0.1 °" | "/" | "√" | "h) 及旋转...")
    { x: 0.56750, y: 0.57230, w: 0.02010, h: 0.01420 },
    { x: 0.21309, y: 0.58071, w: 0.35009, h: 0.02082 },
    { x: 0.56750, y: 0.56887, w: 0.02010, h: 0.02057 },
    { x: 0.55769, y: 0.58097, w: 0.00708, h: 0.02057 },
    { x: 0.58429, y: 0.58097, w: 0.27292, h: 0.02057 },
    { x: 0.21309, y: 0.60415, w: 0.64416, h: 0.02057 },
    { x: 0.21309, y: 0.62707, w: 0.64410, h: 0.02073 },
    { x: 0.21309, y: 0.65015, w: 0.64410, h: 0.02100 },
    { x: 0.21309, y: 0.67333, w: 0.64419, h: 0.02082 },
    { x: 0.21309, y: 0.69909, w: 0.64426, h: 0.01420 },
    { x: 0.21309, y: 0.71959, w: 0.23192, h: 0.02082 },
  ];

  const merged = mergeLineRects(rawRects);
  // 10 visual lines -> must produce EXACTLY 10 clean non-overlapping line strips!
  assert.equal(merged.length, 10, `Expected 10 clean line rects, got ${merged.length}: ${JSON.stringify(merged)}`);

  // Line 4 (index 3) must bridge cleanly from x=0.21309 to ~0.85721 with ZERO gap over √ and ZERO upward spill into line 3!
  const line3 = merged[2];
  const line4 = merged[3];
  assert.ok(line4.y >= line3.y + line3.h, `Line 4 (y=${line4.y}) must not overlap Line 3 bottom (${line3.y + line3.h})`);
  assert.ok(Math.abs(line4.x - 0.21309) < 0.001);
  assert.ok(Math.abs(line4.x + line4.w - 0.85721) < 0.002, `Expected full line 4 right edge ~0.857, got ${line4.x + line4.w}`);
  assert.ok(line4.h <= 0.022, `Line 4 height should stay clean (${line4.h})`);
});

test('mergeLineRects preserves two-column separation when horizontal gap exceeds column gutter', async () => {
  const { mergeLineRects } = await loadTsModule('web/src/rectUtils.ts');

  const twoCol = [
    { x: 0.08, y: 0.30, w: 0.38, h: 0.018 }, // left col: 0.08..0.46
    { x: 0.54, y: 0.30, w: 0.38, h: 0.018 }, // right col: 0.54..0.92 (gutter = 0.08 > 0.038)
  ];
  const merged = mergeLineRects(twoCol);
  assert.equal(merged.length, 2, 'Two-column text separated by 8% gutter must NOT merge');
});

test('PDF highlight strips keep adjacent rows apart without clipping other columns or same-line marks', async () => {
  const { fitHighlightRects } = await loadTsModule('web/src/rectUtils.ts');
  const rects = [
    { x: 0.12, y: 0.216, w: 0.30, h: 0.024 },
    { x: 0.10, y: 0.200, w: 0.32, h: 0.024 },
    { x: 0.56, y: 0.212, w: 0.30, h: 0.024 },
    { x: 0.11, y: 0.201, w: 0.18, h: 0.024 },
  ];
  const originals = structuredClone(rects);
  const [lower, upper, rightColumn, sameLine] = fitHighlightRects(rects);

  assert.ok(upper.y + upper.h < lower.y);
  assert.ok(sameLine.y + sameLine.h < lower.y);
  assert.ok(upper.y < sameLine.y + sameLine.h && sameLine.y < upper.y + upper.h);
  assert.deepEqual(rightColumn, fitHighlightRects([rects[2]])[0]);
  assert.deepEqual(rects, originals);
  assert.deepEqual([lower.x, lower.w], [rects[0].x, rects[0].w]);
});
