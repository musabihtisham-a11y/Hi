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

function cleanLine(line) {
  const words = (line.words || []).filter((w) => !isEdgeJunk(w) && (HAS_ALNUM.test(w.text)
    ? w.confidence >= MIN_WORD : w.confidence >= MIN_SYMBOL));
  if (!words.length || !words.some((w) => HAS_ALNUM.test(w.text))) return '';
  const avg = words.reduce((sum, w) => sum + w.confidence, 0) / words.length;
  if (avg < MIN_LINE) return '';
  return words.map((w) => w.text).join(' ').trim();
}

function textFromBlocks(blocks) {
  const paragraphs = [];
  for (const block of blocks || []) {
    for (const para of block.paragraphs || []) {
      const lines = (para.lines || []).map(cleanLine).filter(Boolean);
      if (lines.length) paragraphs.push(lines.join('\n'));
    }
  }
  return paragraphs.join('\n\n');
}

/** OCR a canvas or image source. Returns cleaned text ('' if none found). */
export async function readText(source, onStatus) {
  const worker = await getWorker(onStatus);
  const { data } = await worker.recognize(source, {}, { text: true, blocks: true });
  const text = data.blocks ? textFromBlocks(data.blocks) : (data.text || '').trim();
  return text;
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
