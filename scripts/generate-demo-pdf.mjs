import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Builds a clean, valid 2-page demo PDF with:
 * - Outline bookmarks (Page 1 & Page 2)
 * - Page 1: Clickable external hyperlink (https://antigravity.google/docs/mcp-apps)
 *           + Clickable internal jump link -> Page 2
 * - Page 2: Clickable internal return link -> Page 1
 */
export function buildDemoPdf() {
  const objects = [];
  const addObj = (body) => {
    objects.push(body);
    return objects.length;
  };

  // 1: Catalog (with Outlines 11 0 R)
  addObj('<< /Type /Catalog /Pages 2 0 R /Outlines 11 0 R /PageMode /UseOutlines >>');
  // 2: Pages
  addObj('<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>');
  // 3: Page 1
  addObj(
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ' +
      '/Resources << /Font << /F1 5 0 R /F2 6 0 R >> >> ' +
      '/Contents 7 0 R /Annots [9 0 R 10 0 R] >>',
  );
  // 4: Page 2
  addObj(
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ' +
      '/Resources << /Font << /F1 5 0 R /F2 6 0 R >> >> ' +
      '/Contents 8 0 R /Annots [14 0 R] >>',
  );
  // 5: Helvetica-Bold, 6: Helvetica
  addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>');
  addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');

  const p1 = [
    'BT',
    '/F1 20 Tf 60 720 Td (Antigravity PDF Reader - Interactive Demo) Tj',
    '/F2 12 Tf 0 -34 Td (1. Select any sentence here to highlight, comment, or insert directly into Chat.) Tj',
    '0 -24 Td (2. Test External Hyperlink: ) Tj',
    '0 0 0.85 rg (https://antigravity.google/docs/mcp-apps) Tj 0 0 0 rg',
    '0 -26 Td (3. Test Internal Cross-Reference: ) Tj',
    '0.45 0.12 0.78 rg (Jump to Section 2 on Page 2 ->) Tj 0 0 0 rg',
    '0 -38 Td (4. Try Area Box mode on the diagram below to attach an image crop to Chat:) Tj',
    'ET',
    '0.95 0.97 1.0 rg 60 470 490 110 re f',
    '0.2 0.45 0.85 RG 1.5 w 60 470 490 110 re S',
    '0 0 0 rg BT /F1 13 Tf 84 548 Td (Formula / Diagram Box Test Region) Tj',
    '/F2 12 Tf 0 -24 Td (Attention(Q, K, V) = softmax(Q K^T / sqrt(d_k)) V) Tj',
    '0 -22 Td (Drag a rectangle over this box in Area Mode to capture PNG + text!) Tj ET',
  ].join('\n');
  addObj(`<< /Length ${Buffer.byteLength(p1)} >>\nstream\n${p1}\nendstream`);

  const p2 = [
    'BT',
    '/F1 20 Tf 60 720 Td (Section 2 - Internal Link Target (Page 2)) Tj',
    '/F2 12 Tf 0 -34 Td (You arrived here via an internal PDF hyperlink or TOC bookmark!) Tj',
    '0 -24 Td (Click the Back arrow (<-) in the toolbar or Alt+Left to return to Page 1.) Tj',
    '0 -28 Td 0.45 0.12 0.78 rg (<- Return to Page 1 via Internal Link) Tj 0 0 0 rg',
    'ET',
  ].join('\n');
  addObj(`<< /Length ${Buffer.byteLength(p2)} >>\nstream\n${p2}\nendstream`);

  // 9: External link on Page 1
  addObj(
    '<< /Type /Annot /Subtype /Link /Rect [205 656 465 674] /Border [0 0 0] ' +
      '/A << /Type /Action /S /URI /URI (https://antigravity.google/docs/mcp-apps) >> >>',
  );
  // 10: Internal link on Page 1 -> Page 2
  addObj(
    '<< /Type /Annot /Subtype /Link /Rect [240 630 430 648] /Border [0 0 0] ' +
      '/Dest [4 0 R /XYZ 0 740 0] >>',
  );
  // 11: Outlines root
  addObj('<< /Type /Outlines /First 12 0 R /Last 13 0 R /Count 2 >>');
  // 12: Outline item 1
  addObj('<< /Title (1. Interactive Demo & Hyperlinks) /Parent 11 0 R /Next 13 0 R /Dest [3 0 R /XYZ 0 760 0] >>');
  // 13: Outline item 2
  addObj('<< /Title (2. Internal Link Target Page) /Parent 11 0 R /Prev 12 0 R /Dest [4 0 R /XYZ 0 760 0] >>');
  // 14: Internal link on Page 2 -> Page 1
  addObj(
    '<< /Type /Annot /Subtype /Link /Rect [60 628 290 646] /Border [0 0 0] ' +
      '/Dest [3 0 R /XYZ 0 760 0] >>',
  );

  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(pdf, 'utf-8'));
    pdf += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xrefPos = Buffer.byteLength(pdf, 'utf-8');
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += '0000000000 65535 f \n';
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(pdf, 'utf-8');
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && pathToFileURL(fs.realpathSync(process.argv[1])).href === import.meta.url) {
  const outPath = path.resolve(process.argv[2] || 'demo-guide.pdf');
  fs.writeFileSync(outPath, buildDemoPdf());
  console.log(`Generated ${outPath}`);
}
