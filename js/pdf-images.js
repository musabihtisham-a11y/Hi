// Finds the pictures on each PDF page (charts, infographics, scans) with
// PDF.js, renders the page, and crops each picture so it can be OCR'd.

const base = new URL('../', import.meta.url);
let pdfjsPromise = null;

function pdfjs() {
  pdfjsPromise ??= import(new URL('vendor/pdfjs/pdf.min.mjs', base).href).then((lib) => {
    lib.GlobalWorkerOptions.workerSrc = new URL('vendor/pdfjs/pdf.worker.min.mjs', base).href;
    return lib;
  });
  return pdfjsPromise;
}

export async function openPdf(bytes) {
  const lib = await pdfjs();
  const task = lib.getDocument({
    data: bytes,
    cMapUrl: new URL('vendor/pdfjs/cmaps/', base).href,
    cMapPacked: true,
    standardFontDataUrl: new URL('vendor/pdfjs/standard_fonts/', base).href,
    wasmUrl: new URL('vendor/pdfjs/wasm/', base).href,
    isEvalSupported: false,
  });
  const pdf = await task.promise;
  pdf.close = () => task.destroy();
  return pdf;
}

const mul = (m, n) => [
  m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
];
const apply = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];

/**
 * Boxes (in canvas pixels for `viewport`) of the images drawn on a page.
 * Follows the drawing transform through save/restore and form XObjects:
 * every image is drawn into the unit square of the current transform.
 */
async function imageBoxes(page, viewport, OPS) {
  const ops = await page.getOperatorList();
  const imageOps = new Set([OPS.paintImageXObject, OPS.paintInlineImageXObject,
    OPS.paintImageMaskXObject, OPS.paintImageXObjectRepeat].filter((v) => v !== undefined));
  let ctm = viewport.transform.slice();
  const stack = [];
  const boxes = [];
  for (let i = 0; i < ops.fnArray.length; i++) {
    const fn = ops.fnArray[i];
    const args = ops.argsArray[i];
    if (fn === OPS.save) stack.push(ctm);
    else if (fn === OPS.restore) ctm = stack.pop() || ctm;
    else if (fn === OPS.transform) ctm = mul(ctm, args);
    else if (fn === OPS.paintFormXObjectBegin) {
      stack.push(ctm);
      const m = args?.[0];
      if (Array.isArray(m) || ArrayBuffer.isView(m)) ctm = mul(ctm, Array.from(m));
    } else if (fn === OPS.paintFormXObjectEnd) ctm = stack.pop() || ctm;
    else if (imageOps.has(fn)) {
      const pts = [[0, 0], [1, 0], [0, 1], [1, 1]].map(([x, y]) => apply(ctm, x, y));
      const xs = pts.map((p) => p[0]);
      const ys = pts.map((p) => p[1]);
      boxes.push({
        x: Math.max(0, Math.min(...xs)), y: Math.max(0, Math.min(...ys)),
        x2: Math.min(viewport.width, Math.max(...xs)), y2: Math.min(viewport.height, Math.max(...ys)),
      });
    }
  }
  return boxes;
}

function dedupe(boxes) {
  const out = [];
  for (const b of boxes) {
    const area = (b.x2 - b.x) * (b.y2 - b.y);
    const dup = out.some((o) => {
      const ix = Math.max(0, Math.min(o.x2, b.x2) - Math.max(o.x, b.x));
      const iy = Math.max(0, Math.min(o.y2, b.y2) - Math.max(o.y, b.y));
      return ix * iy > 0.8 * Math.min(area, (o.x2 - o.x) * (o.y2 - o.y));
    });
    if (!dup) out.push(b);
  }
  // Reading order: top to bottom, then left to right.
  return out.sort((a, b) => (Math.abs(a.y - b.y) > 20 ? a.y - b.y : a.x - b.x));
}

const TARGET_LONG_SIDE = 2200; // px; about 190 dpi for A4, good for OCR
const MAX_CROP_SIDE = 1600; // px; longest side of a picture crop sent to OCR
const MAX_PIXELS = 12e6; // stay under mobile Safari's canvas limit

/**
 * Look at one page and return what needs OCR:
 *  { kind: 'page', canvas }           whole page (scanned, or forced)
 *  { kind: 'images', canvases: [...] } cropped pictures
 *  null                                nothing to read
 */
export async function picturesOnPage(pdf, pageNumber, { pageHasText, forceFullPage }) {
  const lib = await pdfjs();
  const page = await pdf.getPage(pageNumber);
  try {
    const unscaled = page.getViewport({ scale: 1 });
    let scale = TARGET_LONG_SIDE / Math.max(unscaled.width, unscaled.height);
    scale = Math.min(scale, Math.sqrt(MAX_PIXELS / (unscaled.width * unscaled.height)));
    const viewport = page.getViewport({ scale });
    const pageArea = viewport.width * viewport.height;

    let boxes = [];
    if (!forceFullPage && pageHasText) {
      boxes = dedupe((await imageBoxes(page, viewport, lib.OPS)).filter((b) => {
        const w = b.x2 - b.x;
        const h = b.y2 - b.y;
        if (w < 80 || h < 40 || w * h < 0.015 * pageArea) return false; // icons, logos, rules
        if (w * h > 0.85 * pageArea) return false; // page background behind real text
        return true;
      }));
      if (!boxes.length) return null;
    }

    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, canvas, viewport }).promise;

    if (forceFullPage || !pageHasText) return { kind: 'page', canvas };

    const canvases = boxes.map((b) => {
      const c = document.createElement('canvas');
      const w = Math.max(1, Math.round(b.x2 - b.x));
      const h = Math.max(1, Math.round(b.y2 - b.y));
      // Big crops are scaled down: OCR time grows with pixels.
      const k = Math.min(1, MAX_CROP_SIDE / Math.max(w, h));
      c.width = Math.max(1, Math.round(w * k));
      c.height = Math.max(1, Math.round(h * k));
      c.getContext('2d').drawImage(canvas, b.x, b.y, w, h, 0, 0, c.width, c.height);
      return c;
    });
    canvas.width = canvas.height = 0; // free memory early on phones
    return { kind: 'images', canvases };
  } finally {
    page.cleanup();
  }
}
