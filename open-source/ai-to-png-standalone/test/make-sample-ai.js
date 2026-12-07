/*
 * Generates sample-3-artboards.ai next to this script: a minimal
 * PDF-compatible ".ai" file (3 pages = 3 artboards, each a filled
 * rectangle in a different color) that the demo can parse with PDF.js.
 *
 * Run with: node test/make-sample-ai.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

const PAGE_COLORS = [
  [0.85, 0.2, 0.2], // red
  [0.2, 0.7, 0.3], // green
  [0.2, 0.4, 0.9] // blue
];

const objects = [];

// 1: catalog, 2: pages
objects.push('<< /Type /Catalog /Pages 2 0 R >>');

const pageIds = PAGE_COLORS.map((_, i) => 3 + i * 2);
const kids = pageIds.map((id) => `${id} 0 R`).join(' ');
objects.push(`<< /Type /Pages /Kids [${kids}] /Count ${PAGE_COLORS.length} >>`);

PAGE_COLORS.forEach(([r, g, b], i) => {
  const contentId = 4 + i * 2;
  objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 240 300] /Resources << >> /Contents ${contentId} 0 R >>`);
  const stream = `${r} ${g} ${b} rg\n0 0 240 300 re f\n1 1 1 rg\n40 120 160 60 re f\n`;
  objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}endstream`);
});

let pdf = '%PDF-1.4\n';
const offsets = [0];
objects.forEach((body, i) => {
  offsets.push(pdf.length);
  pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
});

const xrefStart = pdf.length;
pdf += `xref\n0 ${objects.length + 1}\n`;
pdf += '0000000000 65535 f \n';
for (let i = 1; i <= objects.length; i += 1) {
  pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
}
pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;

const outPath = path.join(__dirname, 'sample-3-artboards.ai');
fs.writeFileSync(outPath, pdf, 'binary');
console.log(`Wrote ${outPath} (${pdf.length} bytes, ${PAGE_COLORS.length} artboards)`);
