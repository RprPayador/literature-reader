import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

async function loadTsModule(relPath) {
  const result = await esbuild.build({
    entryPoints: [path.join(rootDir, relPath)],
    bundle: true,
    format: 'esm',
    platform: 'node',
    packages: 'external',
    plugins: [{ name: 'omit-css-in-node', setup(build) {
      build.onResolve({ filter: /\.css$/ }, args => ({ path: args.path, namespace: 'empty-css' }));
      build.onLoad({ filter: /.*/, namespace: 'empty-css' }, () => ({ contents: '' }));
    } }],
    write: false,
  });
  const tmpFile = path.join(rootDir, `.tmp-md-test-${Date.now()}-${Math.random().toString(16).slice(2)}.mjs`);
  fs.writeFileSync(tmpFile, result.outputFiles[0].text, 'utf-8');
  try {
    return await import(`file:///${tmpFile.replace(/\\/g, '/')}`);
  } finally {
    try {
      fs.rmSync(tmpFile, { force: true });
    } catch {
      // Ignore cleanup
    }
  }
}

test('parseMarkdownDocument parses frontmatter, headings, callouts, lists, aligned tables, display math, and code blocks', async () => {
  const { parseMarkdownDocument } = await loadTsModule('web/src/markdownEngine.ts');

  const source = [
    '---',
    'title: GNSS Kinematic Positioning',
    'tags: [gnss, rtk]',
    '---',
    '',
    '# Chapter 1: Ambiguity Resolution',
    '',
    'Inline formula $E = mc^2$ costs $100 or $50 today.',
    '',
    '$$',
    'x = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}',
    '$$',
    '',
    '> [!TIP] Key Insight',
    '> Integer least-squares via LAMBDA.',
    '',
    '- [x] Cycle slip check',
    '  - [ ] Dual-frequency GF',
    '- [ ] Ratio test',
    '',
    '| Method | Accuracy | Speed |',
    '| :--- | :---: | ---: |',
    '| Float | 0.25m | 10ms |',
    '| Fixed | 0.01m | 15ms |',
    '',
    '```python',
    'def resolve(n: int) -> float:',
    '    return n * 1.5',
    '```',
  ].join('\n');

  const parsed = parseMarkdownDocument(source);
  assert.ok(Array.isArray(parsed.frontmatter));
  assert.ok(parsed.frontmatter.some((e) => e.key === 'title' && e.value.includes('GNSS Kinematic Positioning')));

  assert.equal(parsed.headings.length, 1);
  assert.equal(parsed.headings[0].level, 1);
  assert.equal(parsed.headings[0].text, 'Chapter 1: Ambiguity Resolution');

  const kinds = parsed.blocks.map((b) => b.kind);
  assert.ok(kinds.includes('heading'));
  assert.ok(kinds.includes('paragraph'));
  assert.ok(kinds.includes('math'));
  assert.ok(kinds.includes('callout'));
  assert.ok(kinds.includes('list'));
  assert.ok(kinds.includes('table'));
  assert.ok(kinds.includes('code'));

  const mathBlock = parsed.blocks.find((b) => b.kind === 'math');
  assert.ok(mathBlock && mathBlock.tex.includes('\\frac'));

  const callout = parsed.blocks.find((b) => b.kind === 'callout');
  assert.equal(callout.calloutType, 'tip');
  assert.equal(callout.title, 'Key Insight');

  const table = parsed.blocks.find((b) => b.kind === 'table');
  assert.deepEqual(table.alignments, ['left', 'center', 'right']);
  assert.equal(table.rows.length, 2);

  const list = parsed.blocks.find((b) => b.kind === 'list');
  assert.equal(list.items[0].checked, true);
  assert.ok(list.items[0].children && list.items[0].children.items[0].checked === false);
});

test('tokenizeInlineMarkdown distinguishes inline math vs currency, code spans, highlight, links, wikilinks, and images', async () => {
  const { tokenizeInlineMarkdown } = await loadTsModule('web/src/markdownEngine.ts');

  const tokens = tokenizeInlineMarkdown(
    'Price is $100 and $200, formula $a^2 + b^2 = c^2$, ==important==, `x + y`, [[Notes#Sec|Alias]], [site](https://example.com), ![fig](img/fig.png).'
  );
  const mathTokens = tokens.filter((t) => t.kind === 'math');
  assert.equal(mathTokens.length, 1);
  assert.equal(mathTokens[0].tex, 'a^2 + b^2 = c^2');
  assert.ok(tokens.some((t) => t.kind === 'text' && t.text.includes('$100')));
  assert.ok(tokens.some((t) => t.kind === 'highlight' && t.text === 'important'));
  assert.ok(tokens.some((t) => t.kind === 'code' && t.text === 'x + y'));
  assert.ok(tokens.some((t) => t.kind === 'wikilink' && t.target === 'Notes#Sec' && t.text === 'Alias'));
  assert.ok(tokens.some((t) => t.kind === 'link' && t.href === 'https://example.com'));
  assert.ok(tokens.some((t) => t.kind === 'image' && t.src === 'img/fig.png' && t.alt === 'fig'));
});

test('resolveMarkdownAnnotations, findMarkdownSearchMatches, sliceInlineTextWithMarks, and tokenizeCodeLine work accurately', async () => {
  const {
    parseMarkdownDocument,
    resolveMarkdownAnnotations,
    findMarkdownSearchMatches,
    sliceInlineTextWithMarks,
    tokenizeCodeLine,
  } = await loadTsModule('web/src/markdownEngine.ts');

  const src = [
    '# Title',
    '',
    'First paragraph with target phrase inside text.',
    '',
    'Second paragraph repeats target phrase here.',
  ].join('\n');

  const parsed = parseMarkdownDocument(src);
  const p1 = parsed.blocks.find((b) => b.kind === 'paragraph' && b.plainText.includes('First'));
  const p2 = parsed.blocks.find((b) => b.kind === 'paragraph' && b.plainText.includes('Second'));
  assert.ok(p1 && p2);

  const phrase = 'target phrase';
  const exactStart = p1.plainText.indexOf(phrase);
  const ratio = exactStart / Math.max(1, p1.plainText.length);

  const annotations = [
    {
      id: 'ann-exact',
      docId: 'md_0000',
      page: p1.blockIdx + 1,
      style: 'highlight',
      color: 'yellow',
      quote: phrase,
      comment: 'note 1',
      rects: [{ x: ratio, y: p1.blockIdx, w: 0.2, h: 0 }],
      createdAt: '2026-12-01T00:00:00.000Z',
    },
    {
      id: 'ann-fallback',
      docId: 'md_0000',
      page: 99,
      style: 'highlight',
      color: 'blue',
      quote: 'repeats target phrase',
      comment: 'note 2',
      rects: [{ x: 0, y: 0, w: 0.2, h: 0 }],
      createdAt: '2026-12-01T00:00:01.000Z',
    },
  ];

  const resolved = resolveMarkdownAnnotations(parsed.blocks, annotations);
  const p1Marks = resolved.get(p1.blockIdx) || [];
  const p2Marks = resolved.get(p2.blockIdx) || [];
  assert.equal(p1Marks.length, 1);
  assert.equal(p1Marks[0].annotation.id, 'ann-exact');
  assert.equal(p2Marks.length, 1);
  assert.equal(p2Marks[0].annotation.id, 'ann-fallback');

  const matches = findMarkdownSearchMatches(parsed.blocks, 'target phrase');
  assert.equal(matches.length, 2);

  const p1Search = matches.filter((m) => m.blockIdx === p1.blockIdx);
  const slices = sliceInlineTextWithMarks(p1.plainText, 0, p1Marks, p1Search, 0);
  assert.ok(slices.some((s) => s.text === phrase && s.ann?.id === 'ann-exact' && s.isActiveSearchHit === true));

  const codeTokens = tokenizeCodeLine('const x = 42; // hi', 'ts');
  assert.ok(codeTokens.some((t) => t.type === 'kw' && t.text === 'const'));
  assert.ok(codeTokens.some((t) => t.type === 'num' && t.text === '42'));
  assert.ok(codeTokens.some((t) => t.type === 'comment' && t.text.includes('hi')));
});

test('PdfStore supports Markdown reading, status checks without %%EOF, local image assets, relative path resolution, and open tabs persistence', async () => {
  const { PdfStore } = await loadTsModule('src/store.ts');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-reader-md-store-'));
  const dataDir = path.join(tmpDir, 'data');
  const docsDir = path.join(tmpDir, 'docs');
  const assetsDir = path.join(docsDir, 'assets');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(assetsDir, { recursive: true });

  const mdPath = path.join(docsDir, 'notes.md');
  const otherPath = path.join(docsDir, 'other.md');
  const pngPath = path.join(assetsDir, 'fig.png');
  const pngBytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64'
  );
  fs.writeFileSync(mdPath, '# Hello\n\nSome content.\n', 'utf-8');
  fs.writeFileSync(otherPath, '# Other\n', 'utf-8');
  fs.writeFileSync(pngPath, pngBytes);

  try {
    const store = new PdfStore(dataDir);
    const read1 = store.readWorkspaceTextFile(mdPath);
    assert.ok(read1.docId && read1.docId.startsWith('md_'));
    assert.equal(read1.name, 'notes.md');
    assert.ok(Array.isArray(read1.annotations));

    // Markdown docs stay out of PDF recentDocs list
    const recent = store.getRecentDocs();
    assert.ok(!recent.some((d) => d.docId === read1.docId));

    // Save annotation on md docId and reload
    const added = store.addAnnotation({
      docId: read1.docId,
      page: 1,
      style: 'highlight',
      color: 'green',
      quote: 'Some content.',
      comment: 'saved',
      rects: [{ x: 0, y: 1, w: 0.2, h: 0 }],
    });
    const read2 = store.readWorkspaceTextFile(mdPath);
    assert.equal(read2.annotations.length, 1);
    assert.equal(read2.annotations[0].id, added.id);
    assert.equal(read2.annotations[0].comment, 'saved');

    // checkFileStatus succeeds without %%EOF
    const initialMtime = fs.statSync(mdPath).mtimeMs;
    fs.writeFileSync(mdPath, '# Hello\n\nUpdated content without PDF trailer.\n', 'utf-8');
    const settledPastTime = new Date(Date.now() - 2000);
    fs.utimesSync(mdPath, settledPastTime, settledPastTime);
    const status = store.checkFileStatus({
      docId: read1.docId,
      path: mdPath,
      size: read1.size,
      lastMtimeMs: initialMtime,
    });
    assert.equal(status.exists, true);
    assert.equal(status.changed, true);
    assert.equal(status.ready, true);

    // Local image loading + external rejection
    const imgAsset = store.readLocalImageAsset(mdPath, './assets/fig.png');
    assert.ok(imgAsset && imgAsset.dataUrl.startsWith('data:image/png;base64,'));
    assert.throws(() => store.readLocalImageAsset(mdPath, 'https://example.com/fig.png'));

    // Relative link resolution (.md suffix auto-discovery)
    const resolved = store.resolveRelativeDocPath(mdPath, 'other');
    assert.equal(resolved.exists, true);
    assert.equal(resolved.kind, 'md');
    assert.equal(path.normalize(resolved.resolvedPath), path.normalize(otherPath));

    // Open tabs persistence preserves docKind: 'md'
    const tabsRes = store.saveOpenTabs(
      [
        {
          id: read1.docId,
          docId: read1.docId,
          docKind: 'md',
          name: 'notes.md',
          path: mdPath,
          lastPage: 1,
        },
      ],
      read1.docId
    );
    assert.equal(tabsRes.tabs[0].docKind, 'md');
    assert.equal(store.getOpenTabs().tabs[0].docKind, 'md');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});


test('large CRLF notes preserve block anchors and reuse the search index across queries', async () => {
  const { parseMarkdownDocument, findMarkdownSearchMatches } = await loadTsModule('web/src/markdownEngine.ts');
  const paragraph = '导航 Mixed Case with $100 and $x+y$. '.repeat(18);
  const source = Array.from({ length: 3200 }, (_, i) => `# H${i}\r\n\r\n${paragraph}İ𐐀 **Needle${i}**`).join('\r\n\r\n');
  assert.ok(Buffer.byteLength(source) > 2 * 1024 * 1024);
  const { blocks, headings } = parseMarkdownDocument(source);
  assert.equal(blocks.length, 6400);
  assert.equal(headings.at(-1).blockIdx, 6398);
  let reads = 0;
  const counted = blocks.map(block => ({ ...block, get plainText() { reads++; return block.plainText; } }));
  const hits = findMarkdownSearchMatches(counted, 'needle');
  assert.equal(hits.length, 3200);
  for (const hit of hits) {
    assert.equal(hit.blockIdx, hit.matchIndex * 2 + 1);
    assert.equal(blocks[hit.blockIdx].plainText.slice(hit.start, hit.end), 'Needle');
  }
  assert.equal(findMarkdownSearchMatches(counted, '𐐨').length, 3200);
  assert.equal(findMarkdownSearchMatches(counted, 'needle3199')[0].blockIdx, 6399);
  assert.equal(reads, counted.length, 'only one source-text read per block across three searches');
  assert.deepEqual(findMarkdownSearchMatches(parseMarkdownDocument('# replaced').blocks, 'needle'), []);
});

test('annotation fallback stops at the first viable block, respects context and reuses unchanged anchors', async () => {
  const { parseMarkdownDocument, resolveMarkdownAnnotations } = await loadTsModule('web/src/markdownEngine.ts');
  const { blocks } = parseMarkdownDocument('title\n\nleft quote only\n\nmatching context quote quote\n\n' + 'later\n\n'.repeat(8000));
  let reads = 0;
  const counted = blocks.map(block => ({ ...block, get plainText() { reads++; return block.plainText; } }));
  const a = { page: 1, quote: 'quote', rects: [{ x: 1 }] };
  const b = { ...a, context: '…matching context…' };
  const marks = resolveMarkdownAnnotations(counted, [a, b]);
  assert.equal(marks.get(1)[0].start, 5);
  assert.equal(marks.get(2)[0].start, blocks[2].plainText.lastIndexOf('quote'));
  assert.ok(reads < 20, 'fallback should stop before unrelated blocks');
  reads = 0;
  const next = resolveMarkdownAnnotations(counted, [a, b]);
  assert.equal(reads, 0);
  assert.equal(next.get(1)[0], marks.get(1)[0]);
  assert.equal(resolveMarkdownAnnotations(parseMarkdownDocument('unrelated').blocks, [a]).size, 0);
});

test('token caches reuse hot entries, evict cold entries and bypass oversized inputs', async () => {
  const { tokenizeInlineMarkdown, tokenizeCodeLine } = await loadTsModule('web/src/markdownEngine.ts');
  for (const tokenize of [tokenizeInlineMarkdown, tokenizeCodeLine]) {
    const first = tokenize('cold');
    const hot = tokenize('hot');
    for (let i = 0; i < 4096; i++) {
      tokenize(`unique ${i}`);
      assert.equal(tokenize('hot'), hot);
    }
    assert.notEqual(tokenize('cold'), first);
    const large = 'words '.repeat(4096);
    assert.notEqual(tokenize(large), tokenize(large));
  }
});

test('dense search spans retain UTF-16 offsets, overlapping annotations and the last active hit', async () => {
  const { parseMarkdownDocument, findMarkdownSearchMatches, sliceInlineTextWithMarks } = await loadTsModule('web/src/markdownEngine.ts');
  const text = 'ab '.repeat(12000);
  const blocks = parseMarkdownDocument(text).blocks;
  const hits = findMarkdownSearchMatches(blocks, 'ab');
  const last = hits.at(-1);
  const annotation = { id: 'last' };
  const slices = sliceInlineTextWithMarks(text, 0, [{ start: last.start, end: last.end, annotation }], hits, last.matchIndex);
  assert.equal(slices.length, 24000);
  assert.equal(slices.map(s => s.text).join(''), text);
  assert.equal(slices.at(-2).isActiveSearchHit, true);
  assert.equal(slices.at(-2).ann, annotation);
});

test('unrecognized fence and heading openers always advance the paragraph parser', async () => {
  const { parseMarkdownDocument } = await loadTsModule('web/src/markdownEngine.ts');
  const { blocks } = parseMarkdownDocument('```lang with options\nbody\n\n# \n\n# Valid');
  assert.deepEqual(blocks.map(b => b.kind), ['paragraph', 'paragraph', 'heading']);
});


test('rendered compound blocks expose match and annotation spans at their true block-relative offsets', async () => {
  const { MarkdownViewer } = await loadTsModule('web/src/components/MarkdownViewer.tsx');
  const { parseMarkdownDocument } = await loadTsModule('web/src/markdownEngine.ts');
  const source = [
    'intro', '- root\n  - [x] **needle**\n- tail',
    '| left | right |\n| --- | --- |\n| value | needle |',
    '> [!TIP] Tip\n> context\n> needle', '> first\n> needle',
    '```js\nconst x = 42;\n// needle\n```',
  ].join('\n\n');
  const { blocks } = parseMarkdownDocument(source);
  for (const [i, block] of blocks.slice(1).entries()) {
    const annotation = { id: 'example', page: block.blockIdx + 1, quote: 'needle', rects: [{ x: 0 }],
      style: 'highlight', color: 'yellow', comment: 'comment', replies: [] };
    const html = renderToStaticMarkup(createElement(MarkdownViewer, {
      file: { name: 'test.md', path: 'test.md', content: source }, docId: 'fixture', scale: 1,
      annotations: [annotation], searchQuery: 'needle', activeMatchIndex: i, readHoverRef: { current: null },
    }));
    const start = block.plainText.indexOf('needle');
    assert.ok(html.includes(`data-md-s="${start}" data-md-e="${start + 6}" data-ann-id="example" data-search-match="active"`), block.kind);
  }
});


test('repeated formulas expose the active visual search target while retaining KaTeX markup', async () => {
  const { MarkdownViewer } = await loadTsModule('web/src/components/MarkdownViewer.tsx');
  const html = renderToStaticMarkup(createElement(MarkdownViewer, {
    file: { path: 'math.md', name: 'math.md', content: '$x+y$ and $x+y$.\n\n$$x+y$$' }, docId: 'math',
    scale: 1, annotations: [], searchQuery: 'x+y', activeMatchIndex: 1, readHoverRef: { current: null },
  }));
  assert.equal((html.match(/data-search-match="active"/g) ?? []).length, 1);
  assert.equal((html.match(/data-search-match="hit"/g) ?? []).length, 2);
  assert.match(html, /class="md-math-inline" data-search-match="active" data-md-s="10"/);
  assert.match(html, /class="katex-display"/);
});
