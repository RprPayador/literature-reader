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

function buildPageMetrics(count, scale, baseH = 842, gap = 14, padTop = 14) {
  const pageH = Math.round(baseH * scale);
  const pages = [];
  for (let p = 1; p <= count; p++) {
    pages.push({ page: p, offsetTop: padTop + (p - 1) * (pageH + gap), height: pageH });
  }
  const totalHeight = padTop + count * pageH + (count - 1) * gap + 60;
  return { pages, totalHeight };
}

test('scrollAnchor keeps exact page and reading line locked across drawer toggle and fullscreen maximize', async () => {
  const { captureAnchorFromMetrics, computeRestoredScrollTop } = await loadTsModule('web/src/scrollAnchor.ts');

  // Reading Page 18 at 40% down on a 45-page PDF at scale = 1.2
  const vpH = 800;
  const before = buildPageMetrics(45, 1.2);
  const p18Before = before.pages[17];
  const initialScrollTop = Math.round(p18Before.offsetTop + 0.4 * p18Before.height - 48);

  const anchor = captureAnchorFromMetrics(initialScrollTop, vpH, before.pages);
  assert.equal(anchor.page, 18);
  assert.ok(Math.abs(anchor.fraction - 0.4) < 0.005);

  // 1. Open Annotations Drawer (width shrinks => scale drops 1.2 -> 0.72)
  const drawerOpen = buildPageMetrics(45, 0.72);
  const p18Drawer = drawerOpen.pages[17];
  const scrollDrawer = computeRestoredScrollTop(anchor, p18Drawer, drawerOpen.totalHeight - vpH);
  const verifyDrawer = captureAnchorFromMetrics(scrollDrawer, vpH, drawerOpen.pages);
  assert.equal(verifyDrawer.page, 18, 'Opening annotations drawer must stay on Page 18');
  assert.ok(Math.abs(verifyDrawer.fraction - 0.4) < 0.01, `Fraction drifted after drawer open: ${verifyDrawer.fraction}`);

  // 2. Maximize to Full Screen (width expands => scale jumps 0.72 -> 2.1)
  const fullscreen = buildPageMetrics(45, 2.1);
  const p18Full = fullscreen.pages[17];
  const scrollFull = computeRestoredScrollTop(anchor, p18Full, fullscreen.totalHeight - vpH);
  const verifyFull = captureAnchorFromMetrics(scrollFull, vpH, fullscreen.pages);
  assert.equal(verifyFull.page, 18, 'Maximizing to full screen must stay on Page 18');
  assert.ok(Math.abs(verifyFull.fraction - 0.4) < 0.01, `Fraction drifted after fullscreen: ${verifyFull.fraction}`);
});
