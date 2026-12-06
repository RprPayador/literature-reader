import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const pluginMetaDir = path.join(rootDir, 'plugin-meta');
const pipelineScript = path.join(pluginMetaDir, 'scripts', 'tex_pipeline.py');
const zhuPdfPath = 'D:\\Literature\\pdfs\\2016_Zhu_Lane-Level Vehicular Localization Utilizing Smartphones.pdf';

function hasPythonFitz() {
  try {
    const r = spawnSync('python', ['-c', 'import fitz; print("OK")'], { stdio: 'ignore' });
    return r.status === 0;
  } catch {
    return false;
  }
}

function hasXelatexAndZhu() {
  if (!hasPythonFitz() || !fs.existsSync(zhuPdfPath)) return false;
  try {
    const xe = spawnSync('xelatex', ['--version'], { stdio: 'ignore' });
    return xe.status === 0;
  } catch {
    return false;
  }
}

async function loadTsModule(relPath) {
  const result = await esbuild.build({
    entryPoints: [path.join(rootDir, relPath)],
    bundle: true,
    format: 'esm',
    platform: 'node',
    packages: 'external',
    write: false,
  });
  const tmpFile = path.join(rootDir, `.tmp-texunit-${Date.now()}-${Math.random().toString(16).slice(2)}.mjs`);
  fs.writeFileSync(tmpFile, result.outputFiles[0].text, 'utf-8');
  try {
    return await import(`file:///${tmpFile.replace(/\\/g, '/')}`);
  } finally {
    try {
      fs.rmSync(tmpFile, { force: true });
    } catch {
      // ignore cleanup error
    }
  }
}

function buildMinimalPdf(label) {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  const s = `BT /F1 12 Tf 72 720 Td (${label}) Tj ET`;
  objects.push(`<< /Length ${Buffer.byteLength(s)} >>\nstream\n${s}\nendstream`);
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(pdf, 'utf-8'));
    pdf += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xref = Buffer.byteLength(pdf, 'utf-8');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'utf-8');
}

test('tex_pipeline.py normalizes Unicode math, Greek symbols, strict headings, and ligatures', { skip: !hasPythonFitz() }, () => {
  const pyCode = `
import json, sys
sys.path.insert(0, r'${path.dirname(pipelineScript).replace(/\\/g, '\\\\')}')
import tex_pipeline as tp

res = {
  "math1": tp.convert_unicode_math_runs_to_latex("where \\U0001d441 windows with \\U0001d438_{\\U0001d45c,\\U0001d458} and \\U0001d703 = 10^{-4}"),
  "sub": tp.reconstruct_line_with_spans({
    "bbox": [100, 190, 130, 205],
    "spans": [
      {"text": "\\U0001d45c", "size": 9.8, "origin": [100, 200], "bbox": [100, 190, 106, 200]},
      {"text": "k", "size": 6.8, "origin": [106, 203], "bbox": [106, 195, 111, 203]},
      {"text": "\\u2212", "size": 6.8, "origin": [111, 203], "bbox": [111, 195, 115, 203]},
      {"text": "N", "size": 6.8, "origin": [115, 203], "bbox": [115, 195, 120, 203]},
      {"text": "+1", "size": 6.8, "origin": [120, 203], "bbox": [120, 195, 127, 203]},
    ]
  }, 9.8),
  "heading1": tp.is_strict_heading("IV. LANE LOCALIZATION", 11.0, 9.8),
  "heading2": tp.is_strict_heading("10^{-4}", 9.8, 9.8),
  "heading3": tp.is_strict_heading("Algorithm 1. If |θ(k) - θ(k-1)| > 20, a turn occurs.", 9.8, 9.8),
  "lig": tp.normalize_ligatures("difﬁcult efﬁcient ﬂow"),
}
print(json.dumps(res, ensure_ascii=False))
`;
  const out = execFileSync('python', ['-c', pyCode], { encoding: 'utf-8' }).trim();
  const parsed = JSON.parse(out);
  assert.ok(parsed.math1.includes('N'), `Expected N in ${parsed.math1}`);
  assert.ok(parsed.math1.includes('\\theta'), `Expected \\theta in ${parsed.math1}`);
  assert.ok(!parsed.sub.includes('}_{'), `Expected collapsed subscript in ${parsed.sub}`);
  assert.equal(parsed.heading1, true);
  assert.equal(parsed.heading2, false);
  assert.equal(parsed.heading3, false);
  assert.equal(parsed.lig, 'difficult efficient flow');
});

test('tex_pipeline.py builds 2016_Zhu across keep, annotate, and redraw modes cleanly', { skip: !hasXelatexAndZhu() }, () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-zhu-modes-'));
  try {
    for (const figMode of ['keep', 'annotate', 'redraw']) {
      const workDir = path.join(tmpDir, `work_${figMode}`);
      const mode = figMode === 'keep' ? 'bilingual' : 'replace';
      const outPdf = path.join(tmpDir, `zhu_${figMode}.pdf`);
      execFileSync(
        'python',
        [
          pipelineScript,
          'prepare',
          '--pdf',
          zhuPdfPath,
          '--work-dir',
          workDir,
          '--pages',
          '1-3',
          '--figure-text-mode',
          figMode,
        ],
        { encoding: 'utf-8', timeout: 120_000 },
      );

      const manifest = JSON.parse(fs.readFileSync(path.join(workDir, 'manifest.json'), 'utf-8'));
      assert.ok(manifest.segments.length >= 10, `expected >= 10 segments, got ${manifest.segments.length}`);
      const figSegs = manifest.segments.filter((s) => s.kind === 'figure_label');
      if (figMode === 'keep') {
        assert.equal(figSegs.length, 0, 'keep mode should not emit figure_label segments');
      } else {
        assert.ok(figSegs.length > 0, `${figMode} mode should emit figure_label segments`);
      }

      const trMap = {};
      for (const seg of manifest.segments) {
        const tokens = seg.maskedText.match(/\[\[TEX_\d+\]\]/g) || [];
        trMap[String(seg.index)] =
          seg.kind === 'figure_label'
            ? `图注${seg.index}`
            : `测试学术译文第${seg.index}段 ${tokens.join(' ')}`.trim();
      }
      const trPath = path.join(workDir, 'tr.json');
      fs.writeFileSync(trPath, JSON.stringify(trMap), 'utf-8');

      const buildStdout = execFileSync(
        'python',
        [
          pipelineScript,
          'build',
          '--work-dir',
          workDir,
          '--mode',
          mode,
          '--translations-json',
          trPath,
          '--out-pdf',
          outPdf,
          '--figure-text-mode',
          figMode,
        ],
        { encoding: 'utf-8', timeout: 120_000 },
      );
      const parsedBuild = JSON.parse(buildStdout.trim());
      assert.equal(parsedBuild.ok, true);
      assert.ok(parsedBuild.pageCount >= 1);
      assert.ok(fs.existsSync(outPdf) && fs.statSync(outPdf).size > 20_000);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('TexTranslationStore + LibraryStore maintain coexisting builds, sibling backfill, and symmetrical linking', async () => {
  const { PdfStore } = await loadTsModule('src/store.ts');
  const { ModelSettingsStore } = await loadTsModule('src/modelSettingsStore.ts');
  const { TexTranslationStore } = await loadTsModule('src/texTranslationStore.ts');
  const { LibraryStore } = await loadTsModule('src/libraryStore.ts');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-tex-link-'));
  const dataDir = path.join(tmpDir, 'data');
  const libDir = path.join(tmpDir, 'lib');
  const pdfDir = path.join(tmpDir, 'papers');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(libDir, { recursive: true });
  fs.mkdirSync(pdfDir, { recursive: true });

  let texStore;
  let texStore2;
  let libStore;
  try {
    const store = new PdfStore(dataDir);
    const modelSettings = new ModelSettingsStore(dataDir);
    texStore = new TexTranslationStore(dataDir, pluginMetaDir, store, modelSettings);
    libStore = new LibraryStore(dataDir, store, libDir);

    const origPdfPath = path.join(pdfDir, 'LanePaper.pdf');
    fs.writeFileSync(origPdfPath, buildMinimalPdf('Original Lane Paper'));
    const origRec = await store.registerLocalFile(origPdfPath);

    const { item: createdItem } = await libStore.addItem({
      itemType: 'conferencePaper',
      title: 'Lane-Level Vehicular Localization',
      year: '2016',
      sourcePdfPath: origPdfPath,
      copyPdf: false,
    });
    assert.ok(createdItem.id);

    const outDocDir = path.join(dataDir, 'translated_pdfs', origRec.docId);
    fs.mkdirSync(outDocDir, { recursive: true });
    const biPdfPath = path.join(outDocDir, 'LanePaper.bilingual.pdf');
    const zhPdfPath = path.join(outDocDir, 'LanePaper.zh.pdf');
    fs.writeFileSync(biPdfPath, buildMinimalPdf('Bilingual Compiled PDF'));
    fs.writeFileSync(zhPdfPath, buildMinimalPdf('Zh Compiled PDF'));

    const biRec = await store.registerLocalFile(biPdfPath);
    const zhRec = await store.registerLocalFile(zhPdfPath);

    // Seed tex_jobs with only the latest ('replace') build to exercise sibling backfill for .bilingual.pdf!
    const db = texStore.ensureDb();
    const manifestPath = path.join(dataDir, 'tex_jobs', 'job_mock', 'manifest.json');
    fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
    fs.writeFileSync(
      manifestPath,
      JSON.stringify({
        pdfPath: origPdfPath,
        sourceType: 'pdf_extract',
        templatePath: '',
        srcDir: path.dirname(manifestPath),
        segments: [],
      }),
    );
    db.prepare(
      `INSERT INTO tex_jobs (
        job_id, doc_id, pdf_path, source_type, target_lang, figure_text_mode, work_dir, manifest_path,
        compiled_mode, compiled_pdf_path, compiled_tex_path, compiled_doc_id, page_count, engine_used, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'job_mock',
      origRec.docId,
      origPdfPath,
      'pdf_extract',
      'zh-CN',
      'keep',
      path.dirname(manifestPath),
      manifestPath,
      'replace',
      zhPdfPath,
      '',
      zhRec.docId,
      1,
      'agy_session',
      new Date().toISOString(),
    );
    texStore.closeDb();

    // Reopen fresh instance so ensureDb() runs backfill + sibling scan
    texStore2 = new TexTranslationStore(dataDir, pluginMetaDir, store, modelSettings);
    const builds = texStore2.listCompiledBuilds();
    assert.equal(builds.length, 2, 'should discover both .zh.pdf and sibling .bilingual.pdf builds');

    const linksFromOrig = texStore2.getTexLinksForDoc(origRec.docId);
    assert.equal(linksFromOrig.isTranslatedDoc, false);
    assert.equal(linksFromOrig.originalDocId, origRec.docId);
    assert.equal(linksFromOrig.builds.length, 2);

    const linksFromBi = texStore2.getTexLinksForDoc(biRec.docId);
    assert.equal(linksFromBi.isTranslatedDoc, true);
    assert.equal(linksFromBi.originalDocId, origRec.docId);
    assert.equal(linksFromBi.originalPdfPath, origPdfPath);
    assert.equal(linksFromBi.builds.length, 2);

    // Link both builds idempotently into LibraryStore
    for (const b of builds) {
      const res1 = await libStore.linkTranslatedPdf({
        originalDocId: b.docId,
        originalPdfPath: b.originalPdfPath,
        compiledPdfPath: b.pdfPath,
        compiledDocId: b.compiledDocId,
        mode: b.mode,
        targetLang: b.targetLang,
      });
      assert.equal(res1.linked, true);
      const res2 = await libStore.linkTranslatedPdf({
        originalDocId: b.docId,
        originalPdfPath: b.originalPdfPath,
        compiledPdfPath: b.pdfPath,
        compiledDocId: b.compiledDocId,
        mode: b.mode,
        targetLang: b.targetLang,
      });
      assert.equal(res2.attachmentId, res1.attachmentId, 'linkTranslatedPdf must be idempotent');
    }

    const detail = libStore.getItem(createdItem.id);
    assert.ok(detail);
    const atts = libStore.listAttachments(createdItem.id);
    assert.equal(atts.length, 3, 'original primary PDF + 2 linked translated attachments');
    assert.equal(atts.filter((a) => a.isPrimary).length, 1);
    assert.ok(detail.translatedBadges?.some((b) => b.mode === 'bilingual'));
    assert.ok(detail.translatedBadges?.some((b) => b.mode === 'replace'));

    const resolvedFromCompiled = libStore.getItemByDocId(biRec.docId);
    assert.ok(resolvedFromCompiled);
    assert.equal(resolvedFromCompiled.id, createdItem.id, 'compiled docId must resolve back to original LitItem');
  } finally {
    texStore2?.closeDb?.();
    texStore?.closeDb?.();
    libStore?.close?.();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});
