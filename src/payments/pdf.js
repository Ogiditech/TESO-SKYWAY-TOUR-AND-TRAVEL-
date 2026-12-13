// OWNED BY AGENT 7 (Payments) — minimal dependency-free PDF 1.4 writer (Helvetica / Helvetica-Bold, WinAnsi).
// Supports text (left/right/center aligned), lines, filled rectangles, multiple A4 pages, correct xref table.
// Coordinates passed to the API are measured from the TOP-LEFT of the page (converted to PDF's bottom-left).

const A4 = { w: 595.28, h: 841.89 };

// Helvetica glyph widths (1/1000 em) for ASCII 32..126 (standard AFM metrics).
const HELV = [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556,
  556, 556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667,
  778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222,
  500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584];
// Helvetica-Bold widths for ASCII 32..126.
const HELVB = [278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556,
  556, 556, 556, 333, 333, 584, 584, 584, 611, 975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778, 667,
  778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556, 333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278,
  556, 278, 889, 611, 611, 611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584];

// Unicode → WinAnsiEncoding byte for the few non-Latin-1 characters we use.
const WIN_ANSI = new Map([['•', 0x95], ['€', 0x80], ['–', 0x96], ['—', 0x97], ['’', 0x92], ['‘', 0x91],
  ['“', 0x93], ['”', 0x94], ['…', 0x85]]);

/** Encode a JS string to WinAnsi bytes (unknown characters become '?'). */
function toWinAnsi(str) {
  const out = [];
  for (const ch of String(str ?? '')) {
    const cp = ch.codePointAt(0);
    if (WIN_ANSI.has(ch)) out.push(WIN_ANSI.get(ch));
    else if ((cp >= 32 && cp <= 126) || (cp >= 160 && cp <= 255)) out.push(cp);
    else if (cp === 9) out.push(32);
    else out.push(63);
  }
  return out;
}

function escapeBytes(bytes) {
  let s = '';
  for (const b of bytes) {
    if (b === 0x28 || b === 0x29 || b === 0x5c) s += '\\' + String.fromCharCode(b);
    else if (b < 32 || b > 126) s += '\\' + b.toString(8).padStart(3, '0');
    else s += String.fromCharCode(b);
  }
  return s;
}

/** Width of a string in points. */
export function textWidth(str, size = 10, bold = false) {
  const table = bold ? HELVB : HELV;
  let w = 0;
  for (const b of toWinAnsi(str)) w += b >= 32 && b <= 126 ? table[b - 32] : 556;
  return (w * size) / 1000;
}

const fmt = (n) => (Math.round(n * 100) / 100).toString();

function rgb(color) {
  if (!color) return [0, 0, 0];
  const hex = String(color).replace('#', '');
  return [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
}

export function createPdf({ title = 'Document', author = 'Teso Skyway', width = A4.w, height = A4.h } = {}) {
  const pages = [];
  let cur = null;

  function addPage() { cur = []; pages.push(cur); return api; }

  const api = {
    width, height,
    addPage,
    /** text(x, yTop, str, {size, bold, color, align:'left'|'right'|'center'}) */
    text(x, y, str, { size = 10, bold = false, color = '#000000', align = 'left' } = {}) {
      if (!cur) addPage();
      const w = textWidth(str, size, bold);
      const px = align === 'right' ? x - w : align === 'center' ? x - w / 2 : x;
      const [r, g, b] = rgb(color);
      cur.push(`BT ${fmt(r)} ${fmt(g)} ${fmt(b)} rg /${bold ? 'F2' : 'F1'} ${fmt(size)} Tf ${fmt(px)} ${fmt(height - y)} Td (${escapeBytes(toWinAnsi(str))}) Tj ET`);
      return api;
    },
    line(x1, y1, x2, y2, { width: lw = 0.5, color = '#000000' } = {}) {
      if (!cur) addPage();
      const [r, g, b] = rgb(color);
      cur.push(`${fmt(r)} ${fmt(g)} ${fmt(b)} RG ${fmt(lw)} w ${fmt(x1)} ${fmt(height - y1)} m ${fmt(x2)} ${fmt(height - y2)} l S`);
      return api;
    },
    rect(x, y, w, h, { fill = '#EEEEEE' } = {}) {
      if (!cur) addPage();
      const [r, g, b] = rgb(fill);
      cur.push(`${fmt(r)} ${fmt(g)} ${fmt(b)} rg ${fmt(x)} ${fmt(height - y - h)} ${fmt(w)} ${fmt(h)} re f`);
      return api;
    },
    textWidth,
    /** Serialize to a Buffer (valid PDF 1.4 with byte-exact xref). */
    toBuffer() {
      if (pages.length === 0) addPage();
      const objs = []; // index i → object number i+1, body string (latin1)
      const add = (body) => { objs.push(body); return objs.length; };
      const catalogNo = add(null);
      const pagesNo = add(null);
      const f1 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
      const f2 = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
      const kids = [];
      for (const ops of pages) {
        const stream = ops.join('\n');
        const len = Buffer.byteLength(stream, 'latin1');
        const contentNo = add(`<< /Length ${len} >>\nstream\n${stream}\nendstream`);
        kids.push(add(`<< /Type /Page /Parent ${pagesNo} 0 R /MediaBox [0 0 ${fmt(width)} ${fmt(height)}] /Resources << /Font << /F1 ${f1} 0 R /F2 ${f2} 0 R >> >> /Contents ${contentNo} 0 R >>`));
      }
      objs[catalogNo - 1] = `<< /Type /Catalog /Pages ${pagesNo} 0 R >>`;
      objs[pagesNo - 1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`;
      const pdfStr = (s) => `(${escapeBytes(toWinAnsi(s))})`;
      const d = new Date();
      const p2 = (n) => String(n).padStart(2, '0');
      const date = `D:${d.getUTCFullYear()}${p2(d.getUTCMonth() + 1)}${p2(d.getUTCDate())}${p2(d.getUTCHours())}${p2(d.getUTCMinutes())}${p2(d.getUTCSeconds())}Z`;
      const infoNo = add(`<< /Title ${pdfStr(title)} /Author ${pdfStr(author)} /Producer (Teso Skyway TestPay PDF 1.0) /CreationDate (${date}) >>`);

      let out = '%PDF-1.4\n%\xE2\xE3\xCF\xD3\n';
      const offsets = [];
      objs.forEach((body, i) => {
        offsets.push(Buffer.byteLength(out, 'latin1'));
        out += `${i + 1} 0 obj\n${body}\nendobj\n`;
      });
      const xrefAt = Buffer.byteLength(out, 'latin1');
      out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
      for (const o of offsets) out += `${String(o).padStart(10, '0')} 00000 n \n`;
      out += `trailer\n<< /Size ${objs.length + 1} /Root ${catalogNo} 0 R /Info ${infoNo} 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
      return Buffer.from(out, 'latin1');
    },
  };
  return api;
}
