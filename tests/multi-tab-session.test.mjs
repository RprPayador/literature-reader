import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

async function loadTsModule(relPath) {
  const result = await esbuild.build({
    entryPoints: [path.join(rootDir, relPath)],
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
  });
  const tmpFile = path.join(rootDir, `.tmp-tab-test-${Date.now()}-${Math.random().toString(16).slice(2)}.mjs`);
  fs.writeFileSync(tmpFile, result.outputFiles[0].text, 'utf-8');
  try {
    return await import(`file:///${tmpFile.replace(/\\/g, '/')}`);
  } finally {
    try {
      fs.rmSync(tmpFile, { force: true });
    } catch {
      // Ignore cleanup error
    }
  }
}

test('PdfStore.saveOpenTabs and getOpenTabs persist, deduplicate, prune missing paths, and cap at 12', async () => {
  const { PdfStore } = await loadTsModule('src/store.ts');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-tabs-store-'));
  const dataDir = path.join(tmpDir, 'data');

  try {
    const store = new PdfStore(dataDir);
    const existingFiles = [];
    for (let i = 0; i < 14; i++) {
      const fp = path.join(tmpDir, `paper-${i}.pdf`);
      fs.writeFileSync(fp, `%PDF-1.4\n%test-${i}\n`);
      existingFiles.push(fp);
    }
    const missingFile = path.join(tmpDir, 'deleted-paper.pdf');

    const inputTabs = [
      // Missing path at start will be pruned on reload (and won't consume a recent slot when >12 exist)
      {
        id: 'missing_tab',
        docId: 'doc_missing',
        name: 'deleted-paper.pdf',
        path: missingFile,
        lastPage: 2,
      },
      ...existingFiles.map((fp, idx) => ({
        id: `path:${fp.replace(/\\/g, '/').toLowerCase()}`,
        docId: `doc_${idx}`,
        name: `paper-${idx}.pdf`,
        path: fp,
        lastPage: idx + 1,
      })),
      // Duplicate path should be deduplicated
      {
        id: `dup_id`,
        docId: `doc_duplicate`,
        name: 'paper-13.pdf',
        path: existingFiles[13],
        lastPage: 99,
      },
    ];

    const saved = store.saveOpenTabs(inputTabs, existingFiles[13] ? `path:${existingFiles[13].replace(/\\/g, '/').toLowerCase()}` : undefined);
    assert.equal(saved.tabs.length, 12, 'Should keep at most 12 open tabs');
    const activeTab = saved.tabs[11];
    assert.equal(saved.activeTabId, activeTab.id);

    // Reload from disk with fresh PdfStore instance
    const store2 = new PdfStore(dataDir);
    const loaded = store2.getOpenTabs();
    assert.equal(loaded.tabs.length, 12);
    assert.equal(loaded.tabs.some((t) => t.id === 'missing_tab'), false);

    // Delete file 13 on disk -> getOpenTabs prunes stale entry & drops dangling activeTabId
    fs.rmSync(existingFiles[13], { force: true });
    const loadedAfterDelete = store2.getOpenTabs();
    assert.equal(loadedAfterDelete.tabs.length, 11);
    assert.equal(loadedAfterDelete.activeTabId, undefined);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('tabState helpers handle upsert, active/inactive close, max-12 eviction, and RFC-3986 file URIs', async () => {
  const {
    MAX_VIEWER_TABS,
    closeViewerTab,
    makeTabId,
    toFileUri,
    upsertViewerTab,
  } = await loadTsModule('web/src/tabState.ts');

  assert.equal(MAX_VIEWER_TABS, 12);
  assert.equal(
    makeTabId({ path: 'D:\\Literature\\MixVPR.pdf' }),
    makeTabId({ path: 'd:/literature/mixvpr.pdf' }),
  );

  // Upsert preserves position & updates fields, evicts oldest beyond 12
  let tabs = [];
  for (let i = 0; i < 13; i++) {
    const res = upsertViewerTab(tabs, {
      id: `path:d:/p${i}.pdf`,
      docId: `d${i}`,
      name: `p${i}.pdf`,
      path: `D:\\p${i}.pdf`,
      lastPage: 1,
    });
    tabs = res.tabs;
  }
  assert.equal(tabs.length, 12);
  assert.equal(tabs[0].id, 'path:d:/p1.pdf', 'Oldest inactive tab p0 should be evicted');

  // Re-opening p5 updates it in place instead of creating a duplicate
  const updated = upsertViewerTab(tabs, {
    id: 'path:d:/p5.pdf',
    docId: 'd5',
    name: 'p5.pdf',
    path: 'D:\\p5.pdf',
    lastPage: 7,
  });
  assert.equal(updated.tabs.length, 12);
  assert.equal(updated.activeTabId, 'path:d:/p5.pdf');
  assert.equal(updated.tabs.find((t) => t.id === 'path:d:/p5.pdf')?.lastPage, 7);

  // Closing inactive tab preserves activeTabId
  const afterCloseInactive = closeViewerTab(updated.tabs, 'path:d:/p1.pdf', 'path:d:/p5.pdf');
  assert.equal(afterCloseInactive.tabs.length, 11);
  assert.equal(afterCloseInactive.nextActiveTab?.id, 'path:d:/p5.pdf');

  // Closing active tab selects adjacent neighbor
  const afterCloseActive = closeViewerTab(afterCloseInactive.tabs, 'path:d:/p5.pdf', 'path:d:/p5.pdf');
  assert.equal(afterCloseActive.tabs.length, 10);
  assert.equal(afterCloseActive.nextActiveTab?.id, 'path:d:/p6.pdf');

  // File URI encoding preserves drive colon & encodes spaces / CJK / # / ? / %
  assert.equal(
    toFileUri('D:\\论文 资料\\100% #1?a.pdf'),
    'file:///D:/%E8%AE%BA%E6%96%87%20%E8%B5%84%E6%96%99/100%25%20%231%3Fa.pdf',
  );
  assert.equal(toFileUri('/Users/test/my paper.pdf'), 'file:///Users/test/my%20paper.pdf');
  assert.equal(toFileUri('\\\\fileserver\\share\\doc 1.pdf'), 'file://fileserver/share/doc%201.pdf');
  assert.equal(toFileUri('file:///D:/already.pdf'), 'file:///D:/already.pdf');
});
