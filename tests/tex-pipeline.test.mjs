import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const pluginDir = path.join(rootDir, 'plugin-dist');
const pipelineScript = path.join(rootDir, 'plugin-meta', 'scripts', 'tex_pipeline.py');

function hasXelatexAndPython() {
  try {
    const py = spawnSync('python', ['--version'], { stdio: 'ignore' });
    const xe = spawnSync('xelatex', ['--version'], { stdio: 'ignore' });
    return py.status === 0 && xe.status === 0;
  } catch {
    return false;
  }
}

test('tex_pipeline.py + MCP save_pdf_tex_translation compile real TeX into native bilingual PDF', { skip: !hasXelatexAndPython() }, async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-reader-tex-test-'));
  const dataDir = path.join(tmpDir, 'data');
  const paperDir = path.join(tmpDir, 'paper');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(paperDir, { recursive: true });

  // Create a local TeX source fixture with math, citations, abstract, and comments inside equation
  const texPath = path.join(paperDir, 'sample.tex');
  fs.writeFileSync(
    texPath,
    String.raw`\documentclass[11pt,a4paper]{article}
\usepackage{amsmath}
\usepackage{graphicx}
\title{Weakly Supervised Visual Localization}
\author{Alice Researcher}
\begin{document}
\maketitle
\begin{abstract}
We present a differentiable VLAD layer \cite{arandjelovic2016} with scalar loss $L_\theta(q, p)$ for place recognition.
\end{abstract}
\section{Introduction}
Visual localization remains challenging across lighting changes. Our method computes descriptor residuals $r_k(x) = x - c_k$ cleanly.
\begin{equation}
% Comment inside equation must not insert blank line
y = \sum_{k=1}^{K} \alpha_k (x - c_k)
\end{equation}
\begin{thebibliography}{1}
\bibitem{arandjelovic2016} R. Arandjelovic et al., NetVLAD, CVPR 2016.
\end{thebibliography}
\end{document}
`,
    'utf-8',
  );

  // Compile original fixture once to get a valid local sample.pdf next to sample.tex
  execFileSync('xelatex', ['-interaction=nonstopmode', '-file-line-error', 'sample.tex'], {
    cwd: paperDir,
    stdio: 'pipe',
  });
  const pdfPath = path.join(paperDir, 'sample.pdf');
  assert.equal(fs.existsSync(pdfPath), true);

  // 1. Direct CLI inspect check
  const inspectOut = execFileSync('python', [pipelineScript, 'inspect', '--pdf', pdfPath], {
    encoding: 'utf-8',
  });
  const inspectJson = JSON.parse(inspectOut.trim());
  assert.equal(inspectJson.sourceType, 'local_tex');
  assert.equal(path.basename(inspectJson.localTexPath), 'sample.tex');

  // 2. Full MCP client round-trip via plugin-dist/dist/server.cjs
  const transport = new StdioClientTransport({
    command: 'node',
    args: [
      path.join(pluginDir, 'dist', 'server.cjs'),
      '--stdio-direct',
      `--plugin-root=${pluginDir}`,
      `--data-dir=${dataDir}`,
    ],
    cwd: pluginDir,
  });
  const client = new Client({ name: 'tex-test-client', version: '1.0.0' });
  await client.connect(transport);

  try {
    const opened = await client.callTool({
      name: 'open_pdf',
      arguments: { path: pdfPath },
    });
    const openedDocId = opened.structuredContent?.docId;
    assert.ok(openedDocId);

    const appInspect = await client.callTool({
      name: 'app_inspect_tex_source',
      arguments: { docId: openedDocId },
    });
    assert.equal(appInspect.structuredContent?.sourceType, 'local_tex');

    const prep = await client.callTool({
      name: 'app_prepare_tex_translate',
      arguments: { docId: openedDocId, targetLang: 'zh-CN' },
    });
    const prepData = prep.structuredContent;
    assert.ok(prepData?.jobId);
    assert.ok((prepData?.segmentCount ?? 0) >= 3);

    // Verify [[TEX_k]] masking preserved inline math/cite in maskedText
    const absSeg = prepData.uncachedSegments.find((s) => s.maskedText.includes('differentiable VLAD layer'));
    assert.ok(absSeg);
    assert.ok(absSeg.maskedText.includes('[[TEX_0]]'));

    // Translate all segments keeping [[TEX_k]] intact
    const items = prepData.uncachedSegments.map((s) => {
      const tokens = s.maskedText.match(/\[\[TEX_\d+\]\]/g) || [];
      return {
        segmentId: s.id,
        index: s.index,
        translatedText: `这是针对第 ${s.index} 段的严谨学术中文译文：${tokens.join(' ')}。`,
      };
    });

    const compiled = await client.callTool({
      name: 'save_pdf_tex_translation',
      arguments: {
        jobId: prepData.jobId,
        mode: 'bilingual',
        items,
      },
    });
    const res = compiled.structuredContent;
    assert.equal(res?.ok, true);
    assert.ok(res?.compiledDocId);
    assert.ok((res?.pageCount ?? 0) >= 1);
    assert.equal(fs.existsSync(res.pdfPath), true);
    assert.equal(fs.existsSync(res.texPath), true);

    const header = fs.readFileSync(res.pdfPath).subarray(0, 5).toString('latin1');
    assert.equal(header, '%PDF-');
    const compiledTex = fs.readFileSync(res.texPath, 'utf-8');
    assert.ok(compiledTex.includes('\\usepackage{xeCJK}'));
    assert.ok(compiledTex.includes('这是针对第'));
    assert.ok(compiledTex.includes('\\cite{arandjelovic2016}'));

    // Verify lookup works from both original docId and compiledDocId
    const latestFromOrig = await client.callTool({
      name: 'app_get_latest_tex_build',
      arguments: { docId: openedDocId },
    });
    assert.equal(latestFromOrig.structuredContent?.latest?.compiledDocId, res.compiledDocId);

    const latestFromCompiled = await client.callTool({
      name: 'app_get_latest_tex_build',
      arguments: { docId: res.compiledDocId },
    });
    assert.equal(latestFromCompiled.structuredContent?.latest?.docId, openedDocId);
  } finally {
    await client.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('tex_pipeline.py normalizes pdfTeX-only packages (axessibility, flushend, glyphtounicode) and tokenizes glued environments/items/footnotes cleanly', { skip: !hasXelatexAndPython() }, async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-reader-tex-edge-'));
  const workDir = path.join(tmpDir, 'work');
  const paperDir = path.join(tmpDir, 'paper');
  fs.mkdirSync(paperDir, { recursive: true });

  const texPath = path.join(paperDir, 'edge_paper.tex');
  fs.writeFileSync(
    texPath,
    String.raw`\documentclass[10pt,twocolumn]{article}
\usepackage[utf8]{inputenc,fontenc}
\usepackage[accsupp]{axessibility}
\usepackage[keeplastbox]{flushend}
\usepackage{amsmath}
\usepackage{times}
\usepackage{xcolor}
\usepackage{caption}
\usepackage{subfig}
\usepackage{graphicx}
\usepackage{hyperref}
\input{glyphtounicode}
\pdfgentounicode=1
\DeclareUnicodeCharacter{2212}{-}
\newcommand{\subfigure}[2][]{\subfloat[#1]{#2}}
\newcommand{\highlight}[1]{\textcolor{darkgray}{\textbf{#1}}}
\title{Edge Template Stress Fixture \\ \href{https://example.org}{\color{blue}{example.org}}}
\author{Test Author\thanks{Equal contribution footnote in preamble.}}
\begin{document}
\maketitle
\footnotetext{This footnote must be translated.}
\begin{abstract}
Glued abstract first paragraph without blank line around environment boundaries.
\end{abstract}
\section{Method}
Glued body directly after section heading without blank lines. DOI: \href{https://doi.org/10.1000/xyz}{\textcolor{blue}{10.1000/xyz}}. Highlights \highlight{important phrase} cleanly.
\begin{itemize}
\item First glued item highlighting key property.
\item Second glued item referencing $x = y$.
\end{itemize}
\noindent\textbf{Design Note.} Inline noindent bold lead-in paragraph must also be tokenized.
\begin{figure}[t]
\centering
\subfigure[Detailed Subfigure Caption Label]{\rule{2cm}{1cm}}
\captionof{figure}{Splash caption inside captionof with \textbf{emphasis}.}
\end{figure}
\begin{table*}[t]
\centering
\begin{tabular}{ll}
ColA & ColB \\
\multicolumn{2}{l}{\begin{tabular}{@{}l@{}}Note inside multicolumn\end{tabular}} \\
\end{tabular}
\end{table*}
\end{document}
`,
    'utf-8',
  );

  // Create dummy valid PDF beside edge_paper.tex so inspect detects local_tex
  const pdfPath = path.join(paperDir, 'edge_paper.pdf');
  fs.writeFileSync(pdfPath, '%PDF-1.4\n%%EOF\n', 'utf-8');

  try {
    const prepOut = execFileSync(
      'python',
      [pipelineScript, 'prepare', '--pdf', pdfPath, '--work-dir', workDir],
      { encoding: 'utf-8' },
    );
    const prepJson = JSON.parse(prepOut.trim());
    assert.equal(prepJson.sourceType, 'local_tex');

    const manifest = JSON.parse(fs.readFileSync(prepJson.manifestPath, 'utf-8'));
    const texts = manifest.segments.map((s) => s.maskedText);
    assert.ok(texts.some((t) => t.includes('This footnote must be translated')), 'should extract footnotetext');
    assert.ok(texts.some((t) => t.includes('Glued abstract first paragraph')), 'should extract glued abstract');
    assert.ok(texts.some((t) => t.includes('Glued body directly after section')), 'should extract glued section body');
    assert.ok(texts.some((t) => t.includes('First glued item')), 'should extract first glued item');
    assert.ok(texts.some((t) => t.includes('Second glued item')), 'should extract second glued item');
    assert.ok(texts.some((t) => t.includes('Inline noindent bold lead-in')), 'should extract noindent paragraph');
    assert.ok(texts.some((t) => t.includes('Detailed Subfigure Caption Label')), 'should extract subfigure caption');
    assert.ok(
      manifest.segments.some((s) => s.kind === 'footnote' && s.maskedText.includes('Equal contribution footnote in preamble')),
      'should extract preamble thanks as footnote',
    );
    assert.ok(
      manifest.segments.some((s) => s.kind === 'caption' && s.maskedText.includes('Splash caption inside captionof')),
      'should extract captionof as caption',
    );
    const titleSeg = manifest.segments.find((s) => s.kind === 'title');
    assert.ok(
      titleSeg?.placeholders?.some((p) => p.includes('\\href{https://example.org}{\\color{blue}{example.org}}')),
      'title href placeholder must preserve both nested brace arguments',
    );
    const doiSeg = manifest.segments.find((s) => s.rawText.includes('10.1000/xyz'));
    assert.ok(
      doiSeg?.placeholders?.some((p) => p.includes('\\href{https://doi.org/10.1000/xyz}{\\textcolor{blue}{10.1000/xyz}}')),
      'body href placeholder must preserve both nested brace arguments',
    );

    const trObj = {};
    for (const seg of manifest.segments) {
      const tokens = seg.maskedText.match(/\[\[TEX_\d+\]\]/g) || [];
      if (seg.rawText.includes('\\highlight{')) {
        trObj[String(seg.index)] = `测试译文第${seg.index}段包含\\highlight{关键短语} ${tokens.join(' ')}`.trim();
      } else {
        trObj[String(seg.index)] = `测试译文第${seg.index}段 ${tokens.join(' ')}`.trim();
      }
    }
    const trPath = path.join(tmpDir, 'tr.json');
    fs.writeFileSync(trPath, JSON.stringify(trObj, null, 2), 'utf-8');

    for (const mode of ['replace', 'bilingual']) {
      const outPdf = path.join(tmpDir, `edge_${mode}.pdf`);
      const buildOut = execFileSync(
        'python',
        [pipelineScript, 'build', '--work-dir', workDir, '--translations-json', trPath, '--mode', mode, '--out-pdf', outPdf],
        { encoding: 'utf-8' },
      );
      const buildRes = JSON.parse(buildOut.trim());
      assert.equal(buildRes.ok, true, `${mode} mode should compile cleanly`);
      assert.ok(buildRes.pageCount >= 1);
      assert.equal(fs.readFileSync(outPdf).subarray(0, 5).toString('latin1'), '%PDF-');
      const compiledTex = fs.readFileSync(buildRes.texPath, 'utf-8');
      assert.equal(compiledTex.includes('\\pdfgentounicode=1'), false);
      assert.equal(compiledTex.includes('{axessibility}'), false);
      assert.equal(compiledTex.includes('keeplastbox'), false);
      assert.ok(compiledTex.includes('\\setmainfont{TeX Gyre Termes}'), 'should preserve Times metrics via TeX Gyre Termes');
      assert.ok(compiledTex.includes('\\agyrBilingualScope'), 'should define bilingual color scope helper');
      const logPath = path.join(workDir, 'src', mode === 'bilingual' ? 'translated_bilingual.log' : 'translated_zh.log');
      if (fs.existsSync(logPath)) {
        const logErrors = fs
          .readFileSync(logPath, 'utf-8')
          .split(/\r?\n/)
          .filter((l) => l.startsWith('! '));
        assert.equal(logErrors.length, 0, `${mode} log should have 0 LaTeX errors, got: ${logErrors.join(' | ')}`);
      }
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
