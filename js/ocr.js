// Reads text from pictures with Tesseract.js (runs on the device, no network).
// Loaded only when a file actually has pictures in it.

const base = new URL('../', import.meta.url);
let workerPromise = null;

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.onload = resolve;
    s.onerror = () => reject(new Error('Could not load ' + src));
    document.head.appendChild(s);
  });
}

async function getWorker(onStatus) {
  if (!workerPromise) {
    workerPromise = (async () => {
      onStatus?.('Loading the text reader (first time only)…');
      if (!window.Tesseract) await loadScript(new URL('vendor/tesseract/tesseract.min.js', base).href);
      const worker = await window.Tesseract.createWorker('eng', 1, {
        workerPath: new URL('vendor/tesseract/worker.min.js', base).href,
        corePath: new URL('vendor/tesseract-core/', base).href,
        langPath: new URL('vendor/tessdata/', base).href,
        gzip: true,
        workerBlobURL: false,
      });
      return worker;
    })();
    workerPromise.catch(() => { workerPromise = null; });
  }
  return workerPromise;
}

// Keep words Tesseract is reasonably sure about; drop the noise it "sees"
// in chart bars, icons and photos (stray symbols like "©", "[]", "|").
const HAS_ALNUM = /[\p{L}\p{N}]/u;
const MIN_WORD = 20; // words with letters or digits
const MIN_SYMBOL = 60; // words made only of punctuation or symbols
const MIN_LINE = 45; // average of the words kept
// Short fragments with brackets or bars are almost always a chart edge read as text.
const EDGE_JUNK = /^.{0,3}$/u;
const EDGE_CHARS = /[[\]|{}<>~_]/;
const isEdgeJunk = (w) => EDGE_JUNK.test(w.text) && EDGE_CHARS.test(w.text) && w.confidence < 85;

// Words of a line that survive the filters ([] when the whole line is noise).
function keptWords(line) {
  const words = (line.words || []).filter((w) => !isEdgeJunk(w) && (HAS_ALNUM.test(w.text)
    ? w.confidence >= MIN_WORD : w.confidence >= MIN_SYMBOL));
  if (!words.length || !words.some((w) => HAS_ALNUM.test(w.text))) return [];
  const avg = words.reduce((sum, w) => sum + w.confidence, 0) / words.length;
  return avg < MIN_LINE ? [] : words;
}

const joinWords = (words) => words.map((w) => w.text).join(' ').trim();

// ---------- simple tables ----------
// Conservative on purpose: a table is 3+ consecutive rows whose cells line up
// in the same 2+ columns. Anything else (charts, prose, ragged layouts) stays text.
const median = (a) => {
  const s = [...a].sort((x, y) => x - y);
  return s.length ? s[s.length >> 1] : 0;
};
const MIN_TABLE_ROWS = 3;

function groupRows(words, medH) {
  const rows = [];
  for (const w of [...words].sort((a, b) => (a.cy - b.cy))) {
    const last = rows[rows.length - 1];
    if (last && Math.abs(w.cy - last.cy) <= 0.6 * medH) {
      last.words.push(w);
      last.cy = last.words.reduce((t, x) => t + x.cy, 0) / last.words.length;
    } else rows.push({ words: [w], cy: w.cy });
  }
  return rows;
}

function splitCells(row, gapMin) {
  const ws = row.words.sort((a, b) => a.x0 - b.x0);
  const cells = [];
  for (const w of ws) {
    const c = cells[cells.length - 1];
    if (c && w.x0 - c.x1 <= gapMin) {
      c.words.push(w);
      c.x1 = Math.max(c.x1, w.x1);
    } else cells.push({ words: [w], x0: w.x0, x1: w.x1 });
  }
  for (const c of cells) c.text = joinWords(c.words);
  row.cells = cells;
}

// Columns = groups of cells whose horizontal extents overlap (or nearly touch).
function findColumns(rows, gapMin) {
  const spans = rows.flatMap((r) => r.cells.map((c) => [c.x0, c.x1])).sort((a, b) => a[0] - b[0]);
  const cols = [];
  for (const [x0, x1] of spans) {
    const c = cols[cols.length - 1];
    if (c && x0 - c.x1 <= gapMin) c.x1 = Math.max(c.x1, x1);
    else cols.push({ x0, x1 });
  }
  return cols;
}

function tryTable(run, gapMin) {
  const cols = findColumns(run, gapMin);
  if (cols.length < 2 || cols.length > 12) return null;
  const colOf = (c) => cols.findIndex((k) => c.x0 >= k.x0 - 1 && c.x1 <= k.x1 + 1);
  const grid = [];
  for (const r of run) {
    const line = new Array(cols.length).fill('');
    for (const c of r.cells) {
      const i = colOf(c);
      if (i < 0 || line[i]) return null; // two cells in one column: not a clean grid
      line[i] = c.text;
    }
    grid.push(line);
  }
  const filled = (row) => row.filter(Boolean).length;
  if (filled(grid[0]) < 2 || filled(grid[grid.length - 1]) < 2) return null;
  const sparse = grid.filter((r) => filled(r) < 2).length;
  if (sparse > Math.floor(grid.length / 4)) return null;
  // every column must carry real content in most rows
  for (let i = 0; i < cols.length; i++) {
    if (grid.filter((r) => r[i]).length < Math.ceil(grid.length * 0.6)) return null;
  }
  return grid;
}

// Returns [{ rows: [row...], grid }] for each table found.
function findTables(words) {
  if (words.length < 6) return [];
  const medH = median(words.map((w) => w.y1 - w.y0));
  const charW = median(words.filter((w) => w.text.length > 1).map((w) => (w.x1 - w.x0) / w.text.length)) || medH / 2;
  if (!(medH > 0)) return [];
  const gapMin = Math.max(2.2 * charW, 0.8 * medH);
  const rows = groupRows(words, medH);
  rows.forEach((r) => splitCells(r, gapMin));
  const pitch = median(rows.slice(1).map((r, i) => r.cy - rows[i].cy));
  const tables = [];
  let i = 0;
  while (i < rows.length) {
    if (rows[i].cells.length < 2) { i++; continue; }
    // grow a run of rows: multi-cell rows, tolerating a single-cell row inside
    let end = i;
    for (let j = i + 1; j < rows.length; j++) {
      if (rows[j].cy - rows[j - 1].cy > Math.max(2.5 * pitch, 2.5 * medH)) break;
      if (rows[j].cells.length >= 2) end = j;
      else if (j + 1 < rows.length && rows[j + 1].cells.length >= 2) continue;
      else break;
    }
    let grid = null;
    let stop = end;
    // if the whole run is not a clean grid, shrink it from the bottom
    for (; stop - i + 1 >= MIN_TABLE_ROWS; stop--) {
      if (rows[stop].cells.length < 2) continue;
      grid = tryTable(rows.slice(i, stop + 1), gapMin);
      if (grid) break;
    }
    if (grid) { tables.push({ rows: rows.slice(i, stop + 1), grid }); i = stop + 1; } else i++;
  }
  return tables;
}

const mdCell = (t) => t.replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();
function gridToMarkdown(grid) {
  const line = (r) => `| ${r.map(mdCell).join(' | ')} |`;
  return [line(grid[0]), `| ${grid[0].map(() => '---').join(' | ')} |`, ...grid.slice(1).map(line)].join('\n');
}

/** Build Markdown from Tesseract blocks: plain text, with simple tables as Markdown tables. */
export function textFromBlocks(blocks) {
  const lines = []; // { words (kept), para }
  let paraId = 0;
  for (const block of blocks || []) {
    for (const para of block.paragraphs || []) {
      paraId++;
      for (const line of para.lines || []) {
        const words = keptWords(line);
        if (words.length) lines.push({ words, para: paraId });
      }
    }
  }
  const all = lines.flatMap((l) => l.words);
  const tables = all.every((w) => w.bbox)
    ? findTables(all.map((w) => ({ text: w.text, x0: w.bbox.x0, x1: w.bbox.x1, y0: w.bbox.y0, y1: w.bbox.y1,
      cy: (w.bbox.y0 + w.bbox.y1) / 2, src: w }))) : [];

  const owner = new Map(); // word object -> table
  for (const t of tables) for (const r of t.rows) for (const w of r.words) owner.set(w.src, t);

  const out = [];
  let cur = null;
  let curPara = -1;
  const flush = () => { if (cur && cur.length) out.push(cur.join('\n')); cur = null; };
  const emitted = new Set();
  for (const { words, para } of lines) {
    if (para !== curPara) { flush(); curPara = para; }
    const rest = words.filter((w) => !owner.has(w));
    for (const t of new Set(words.filter((w) => owner.has(w)).map((w) => owner.get(w)))) {
      if (emitted.has(t)) continue;
      emitted.add(t);
      flush();
      out.push(gridToMarkdown(t.grid));
    }
    if (rest.length) (cur = cur || []).push(joinWords(rest));
  }
  flush();
  return out.join('\n\n');
}

// Table rules confuse the text finder (a ruled grid reads as one blob).
// Paint long thin dark lines white. Returns the same canvas when there are none.
function removeRules(canvas) {
  const W = canvas.width;
  const H = canvas.height;
  if (W < 100 || H < 100) return canvas;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const img = ctx.getImageData(0, 0, W, H);
  const px = img.data;
  const dark = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i++) dark[i] = (px[i * 4] * 0.3 + px[i * 4 + 1] * 0.59 + px[i * 4 + 2] * 0.11) < 140 ? 1 : 0;
  const maxThick = Math.max(6, Math.round(0.008 * Math.max(W, H)));
  const minH = Math.max(80, Math.round(0.15 * W));
  const minV = Math.max(80, Math.round(0.15 * H));
  const mask = new Uint8Array(W * H);
  let lines = 0;
  // long dark runs along one direction, kept only where thin across it
  const mark = (horizontal) => {
    const n1 = horizontal ? H : W;
    const n2 = horizontal ? W : H;
    const minLen = horizontal ? minH : minV;
    const cand = new Uint8Array(W * H);
    for (let a = 0; a < n1; a++) {
      let start = -1;
      for (let b = 0; b <= n2; b++) {
        const on = b < n2 && dark[horizontal ? a * W + b : b * W + a];
        if (on && start < 0) start = b;
        if (!on && start >= 0) {
          if (b - start >= minLen) for (let k = start; k < b; k++) cand[horizontal ? a * W + k : k * W + a] = 1;
          start = -1;
        }
      }
    }
    for (let b = 0; b < n2; b++) {
      let start = -1;
      for (let a = 0; a <= n1; a++) {
        const on = a < n1 && cand[horizontal ? a * W + b : b * W + a];
        if (on && start < 0) start = a;
        if (!on && start >= 0) {
          if (a - start <= maxThick) {
            for (let k = start; k < a; k++) mask[horizontal ? k * W + b : b * W + k] = 1;
            lines++;
          }
          start = -1;
        }
      }
    }
  };
  mark(true);
  mark(false);
  if (lines < 4 * maxThick) return canvas; // need a few real rules, not one stray edge
  const out = document.createElement('canvas');
  out.width = W;
  out.height = H;
  const octx = out.getContext('2d');
  const oimg = octx.createImageData(W, H);
  oimg.data.set(px);
  const d = oimg.data;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      let hit = mask[y * W + x];
      // widen by one pixel to remove anti-aliased edges
      if (!hit && dark[y * W + x] === 0 && ((x > 0 && mask[y * W + x - 1]) || (x < W - 1 && mask[y * W + x + 1])
        || (y > 0 && mask[(y - 1) * W + x]) || (y < H - 1 && mask[(y + 1) * W + x]))) hit = 1;
      if (hit) { const o = (y * W + x) * 4; d[o] = d[o + 1] = d[o + 2] = 255; d[o + 3] = 255; }
    }
  }
  octx.putImageData(oimg, 0, 0);
  return out;
}

/** OCR a canvas or image source. Returns cleaned text ('' if none found).
 *  Simple tables come back as Markdown tables, set apart by blank lines. */
export async function readText(source, onStatus) {
  const worker = await getWorker(onStatus);
  let input = source;
  if (typeof HTMLCanvasElement !== 'undefined' && source instanceof HTMLCanvasElement) {
    try { input = removeRules(source); } catch { input = source; }
  }
  const { data } = await worker.recognize(input, {}, { text: true, blocks: true });
  if (input !== source) { input.width = input.height = 0; }
  return data.blocks ? textFromBlocks(data.blocks) : (data.text || '').trim();
}

export const MAX_SIDE = 1600; // px; larger pictures are scaled down for OCR
export const MIN_SIDE = 120; // px; smaller pictures are icons, logos, decorations

/** Decode a Blob/File/data URL to an ImageBitmap (caller closes it). */
export async function decodeImage(src) {
  if (typeof src === 'string') src = await (await fetch(src)).blob();
  return createImageBitmap(src);
}

/** True if the bitmap is too small (either side under MIN_SIDE) to hold readable text. */
export const isTiny = (bitmap) => Math.min(bitmap.width, bitmap.height) < MIN_SIDE;

/** Draw a decoded bitmap onto a canvas no larger than maxSide. Closes the bitmap. */
export function bitmapToCanvas(bitmap, maxSide = MAX_SIDE) {
  let { width, height } = bitmap;
  // Small images (icons, tiny charts) read better when enlarged a little.
  const scale = Math.min(maxSide / Math.max(width, height), width < 800 ? 2 : 1);
  width = Math.max(1, Math.round(width * scale));
  height = Math.max(1, Math.round(height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff'; // transparent PNGs otherwise OCR as black-on-black
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(bitmap, 0, 0, width, height);
  bitmap.close?.();
  return canvas;
}

/** Draw any image (Blob/File/data URL) onto a canvas no larger than maxSide. */
export async function imageToCanvas(src, maxSide = MAX_SIDE) {
  return bitmapToCanvas(await decodeImage(src), maxSide);
}
