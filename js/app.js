// Doc to Markdown: converts PDFs, Word files and pictures to Markdown on the
// device. markitdown (Python, in a worker) does PDFs and Word; Tesseract
// reads text inside pictures; nothing is uploaded anywhere.
import { readText, imageToCanvas, decodeImage, bitmapToCanvas, isTiny } from './ocr.js';
import { openPdf, picturesOnPage } from './pdf-images.js';
import { marked } from '../vendor/lib/marked.esm.js';
import DOMPurify from '../vendor/lib/purify.es.mjs';
import * as store from './store.js';

const $ = (sel, el = document) => el.querySelector(sel);
const els = {
  picker: $('#picker'),
  drop: $('#drop'),
  status: $('#status'),
  statusText: $('#status-text'),
  bar: $('#bar'),
  cancel: $('#cancel'),
  skip: $('#skip-pictures'),
  results: $('#results'),
  empty: $('#empty'),
  engine: $('#engine'),
  clearAll: $('#clear-all'),
  optOcr: $('#opt-ocr'),
  optFullPage: $('#opt-fullpage'),
  optKeepImages: $('#opt-keepimages'),
};

// ---------- settings (remembered on this device) ----------
const SETTINGS_KEY = 'd2m-settings';
const settings = { ocr: true, fullPage: false, keepImages: false,
  ...JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') };
for (const [key, el] of [['ocr', els.optOcr], ['fullPage', els.optFullPage], ['keepImages', els.optKeepImages]]) {
  el.checked = settings[key];
  el.addEventListener('change', () => {
    settings[key] = el.checked;
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  });
}

// ---------- markitdown worker ----------
const worker = new Worker(new URL('./convert-worker.js', import.meta.url), { type: 'module' });
const pending = new Map();
let nextId = 1;
let engineReady = false;
worker.onmessage = ({ data }) => {
  if (data.type === 'progress') {
    engineReady = data.fraction >= 1;
    els.engine.textContent = engineReady ? 'Ready · works offline' : `${data.text}`;
    els.engine.classList.toggle('ready', engineReady);
    if (busy && !engineReady) setStatus(data.text, data.fraction * 0.3);
    return;
  }
  if (data.type === 'fatal') {
    els.engine.textContent = 'Converter failed to load. Reload the page to try again.';
    for (const p of pending.values()) p.reject(new Error(data.error));
    pending.clear();
    return;
  }
  const p = pending.get(data.id);
  if (!p) return;
  pending.delete(data.id);
  data.ok ? p.resolve(data) : p.reject(new Error(data.error));
};
const ask = (message, transfer = []) => new Promise((resolve, reject) => {
  const id = nextId++;
  pending.set(id, { resolve, reject });
  worker.postMessage({ id, ...message }, transfer);
});
// Resolves {markdown, imageCount}. Pictures stay in the worker as md-image:N.
const markitdown = async (name, bytes) => {
  const { markdown, imageCount } = await ask({ type: 'convert', name, bytes });
  return { markdown, imageCount };
};
// Bytes of picture n from the last conversion: {bytes: Uint8Array, contentType}.
const getImage = async (n) => {
  const { bytes, contentType } = await ask({ type: 'image', n });
  return { bytes, contentType };
};
const releaseImages = () => worker.postMessage({ type: 'release' });

// ---------- status ----------
let busy = false;
let cancelled = false;
let skipPictures = false;
function setStatus(text, fraction) {
  els.statusText.textContent = text;
  if (fraction != null) els.bar.style.width = `${Math.round(Math.min(1, fraction) * 100)}%`;
}
class Cancelled extends Error {}
const checkCancel = () => { if (cancelled) throw new Cancelled(); };
els.cancel.addEventListener('click', () => { cancelled = true; setStatus('Stopping…'); });
els.skip.addEventListener('click', () => { skipPictures = true; setStatus('Skipping pictures…'); });

// Time per OCR'd picture in the current file, for the "about N min left" hint.
let ocrStats = { n: 0, ms: 0 };
async function timedRead(canvas, report) {
  const t = performance.now();
  const text = await readText(canvas, (s) => report(s));
  ocrStats.n++;
  ocrStats.ms += performance.now() - t;
  return text;
}
function eta(remaining) {
  if (!ocrStats.n || remaining <= 0) return '';
  const sec = (ocrStats.ms / ocrStats.n / 1000) * remaining;
  if (sec <= 20) return '';
  return ` · about ${sec < 90 ? `${Math.round(sec / 10) * 10} sec` : `${Math.round(sec / 60)} min`} left`;
}

// ---------- conversion ----------
const kindOf = (file) => {
  const name = file.name.toLowerCase();
  if (file.type === 'application/pdf' || name.endsWith('.pdf')) return 'pdf';
  if (name.endsWith('.docx')) return 'docx';
  if (name.endsWith('.pptx')) return 'pptx';
  if (file.type.startsWith('image/') || /\.(png|jpe?g|webp|gif|bmp|heic|heif|tiff?)$/.test(name)) return 'image';
  return 'other';
};

// OCR text is plain words, not Markdown: escape anything at the start of a
// line that Markdown would read as a list, quote or heading (arrows in
// infographics often come out as ">>>" or "- -").
const escapeLine = (l) => l.replace(/^(\s*)(?:([-+*>#])|(\d+)([.)]))/,
  (m, sp, mark, num, dot) => (mark ? `${sp}\\${mark}` : `${sp}${num}\\${dot}`));
const quote = (text) => text.split('\n').map((l) => (l ? `> ${escapeLine(l)}` : '>')).join('\n');

async function convertPdf(file, bytes, report) {
  report('Reading text…', 0.3);
  const { markdown: md } = await markitdown(file.name, bytes.slice());
  checkCancel();
  // pdfminer separates pages with a form feed.
  const pages = md.split('\f');
  if (!settings.ocr) return pages.join('\n\n');

  const pdf = await openPdf(bytes.slice());
  const out = [];
  let found = 0;
  try {
    for (let n = 1; n <= pdf.numPages; n++) {
      checkCancel();
      const text = (pages[n - 1] || '').trim();
      const pageHasText = text.replace(/\s/g, '').length >= 40;
      report(`Looking for pictures · page ${n} of ${pdf.numPages}`, 0.35 + 0.6 * ((n - 1) / pdf.numPages));
      const pageOut = [];
      if (skipPictures) {
        pageOut.push(text);
        if (!pageHasText) pageOut.push(`*(page ${n} not read: pictures skipped)*`);
        out.push(pageOut.filter(Boolean).join('\n\n'));
        continue;
      }
      const pics = await picturesOnPage(pdf, n, { pageHasText, forceFullPage: settings.fullPage });
      if (skipPictures) { // clicked while the page was being rendered
        if (pics?.canvas) pics.canvas.width = pics.canvas.height = 0;
        for (const c of pics?.canvases || []) c.width = c.height = 0;
        pageOut.push(text);
        if (!pageHasText) pageOut.push(`*(page ${n} not read: pictures skipped)*`);
        out.push(pageOut.filter(Boolean).join('\n\n'));
        continue;
      }
      if (!pics) {
        pageOut.push(text);
      } else if (pics.kind === 'page') {
        report(`Reading page ${n} of ${pdf.numPages} as an image${eta(pdf.numPages - n + 1)}`,
          0.35 + 0.6 * ((n - 0.5) / pdf.numPages));
        const ocr = await timedRead(pics.canvas, report);
        pics.canvas.width = pics.canvas.height = 0;
        if (ocr) { found++; pageOut.push(`<!-- page ${n}: text read from page image -->\n\n${ocr}`); }
        else pageOut.push(text);
      } else {
        pageOut.push(text);
        for (let i = 0; i < pics.canvases.length; i++) {
          checkCancel();
          if (skipPictures) { pics.canvases[i].width = pics.canvases[i].height = 0; continue; }
          report(`Reading picture ${i + 1} of ${pics.canvases.length} · page ${n} of ${pdf.numPages}`
            + eta(pics.canvases.length - i),
          0.35 + 0.6 * ((n - 1 + (i + 0.5) / pics.canvases.length) / pdf.numPages));
          const ocr = await timedRead(pics.canvases[i], report);
          pics.canvases[i].width = pics.canvases[i].height = 0;
          if (ocr) { found++; pageOut.push(`> **Text in picture (page ${n}):**\n>\n${quote(ocr)}`); }
        }
      }
      out.push(pageOut.filter(Boolean).join('\n\n'));
    }
  } finally {
    pdf.close();
  }
  return { markdown: out.join('\n\n'), picturesRead: found };
}

const blobToDataUri = (blob) => new Promise((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(r.result);
  r.onerror = () => reject(r.error);
  r.readAsDataURL(blob);
});

// Word and PowerPoint: markitdown, then OCR each embedded picture. The
// Markdown refers to pictures as md-image:N; the bytes are fetched from the
// worker one at a time, only for OCR or for "Keep pictures".
async function convertOffice(file, bytes, report) {
  try {
    report('Converting…', 0.3);
    let { markdown: md } = await markitdown(file.name, bytes);
    checkCancel();
    const re = /!\[([^\]]*)\]\(md-image:(\d+)\)/g;
    const matches = [...md.matchAll(re)];
    if (!matches.length) return md;
    const replacements = [];
    let found = 0;
    for (let i = 0; i < matches.length; i++) {
      checkCancel();
      const [, alt, n] = matches[i];
      let ocr = '';
      let dataUri = '';
      const wantOcr = settings.ocr && !skipPictures;
      if (wantOcr || settings.keepImages) {
        try {
          const { bytes: imgBytes, contentType } = await getImage(Number(n));
          const blob = new Blob([imgBytes], { type: contentType });
          if (settings.keepImages) dataUri = await blobToDataUri(blob);
          if (wantOcr) {
            const bitmap = await decodeImage(blob);
            if (isTiny(bitmap)) bitmap.close?.();
            else {
              report(`Reading picture ${i + 1} of ${matches.length}${eta(matches.length - i)}`,
                0.4 + 0.55 * (i / matches.length));
              ocr = await timedRead(bitmapToCanvas(bitmap), report);
            }
          }
        } catch (e) { if (e instanceof Cancelled) throw e; /* unreadable image format */ }
      }
      const parts = [];
      if (settings.keepImages && dataUri) parts.push(`![${alt}](${dataUri})`);
      else if (!ocr) parts.push(alt ? `*(picture: ${alt})*` : '*(picture)*');
      if (ocr) { found++; parts.push(`> **Text in picture${alt ? ` (${alt})` : ''}:**\n>\n${quote(ocr)}`); }
      replacements.push(parts.join('\n\n'));
    }
    let k = 0;
    md = md.replace(re, () => `\n\n${replacements[k++]}\n\n`);
    return { markdown: md, picturesRead: found };
  } finally {
    releaseImages();
  }
}

async function convertImage(file, report) {
  report('Reading text in picture…', 0.3);
  const canvas = await imageToCanvas(file);
  const text = await readText(canvas, (s) => report(s));
  canvas.width = canvas.height = 0;
  return { markdown: text || '*(No text found in this picture.)*', picturesRead: text ? 1 : 0 };
}

const tidy = (md) => md.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';

async function convertFile(file, index, total) {
  ocrStats = { n: 0, ms: 0 };
  const large = file.size > 150e6 ? 'Large file, this may take several minutes. ' : '';
  const prefix = large + (total > 1 ? `${index + 1}/${total} · ${file.name}: ` : `${file.name}: `);
  const report = (text, fraction) => setStatus(prefix + text,
    fraction == null ? null : (index + fraction) / total);
  const kind = kindOf(file);
  const t0 = performance.now();
  let result;
  if (kind === 'image') {
    result = await convertImage(file, report);
  } else {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (kind === 'pdf') result = await convertPdf(file, bytes, report);
    else if (kind === 'docx' || kind === 'pptx') result = await convertOffice(file, bytes, report);
    else { report('Converting…', 0.3); result = (await markitdown(file.name, bytes)).markdown; }
  }
  if (typeof result === 'string') result = { markdown: result, picturesRead: 0 };
  return {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    name: file.name,
    kind,
    markdown: tidy(result.markdown),
    picturesRead: result.picturesRead,
    seconds: Math.round((performance.now() - t0) / 100) / 10,
    created: Date.now(),
  };
}

function friendlyError(file, err) {
  const msg = String(err?.message || err);
  if (/\.pptx$/i.test(file.name) && /PptxLite/.test(msg)) {
    return 'This PowerPoint couldn\'t be read. Tap Details and send me what it says.';
  }
  if (/UnsupportedFormat|not supported|MissingDependency/i.test(msg)) {
    return `This file type isn't supported here. Try a PDF, Word (.docx), PowerPoint (.pptx) or a picture.`;
  }
  if (/password|PDFPasswordIncorrect|encrypt/i.test(msg)) return 'This PDF is password-protected.';
  if (/\.(doc|ppt)$/i.test(file.name)) return 'Old .doc and .ppt files aren\'t supported. Save as .docx or .pptx first.';
  return msg;
}

async function handleFiles(fileList) {
  const files = [...fileList].filter((f) => f.size > 0);
  if (!files.length || busy) return;
  busy = true;
  cancelled = false;
  skipPictures = false;
  document.body.classList.add('busy');
  els.status.hidden = false;
  setStatus(engineReady ? 'Starting…' : 'Getting the converter ready (first time takes a moment)…', 0);
  try {
    for (let i = 0; i < files.length; i++) {
      let result;
      try {
        result = await convertFile(files[i], i, files.length);
      } catch (err) {
        if (err instanceof Cancelled) break;
        console.error(err);
        renderError(files[i], friendlyError(files[i], err), String(err?.message || err));
        continue;
      }
      try { await store.put(result); } catch (e) { console.warn('Could not save result', e); }
      renderResult(result, { open: true, prepend: true });
    }
  } finally {
    busy = false;
    document.body.classList.remove('busy');
    els.status.hidden = true;
    els.picker.value = '';
    updateEmpty();
  }
}

// ---------- results ----------
const words = (md) => (md.match(/[\p{L}\p{N}]+/gu) || []).length;
const baseName = (name) => name.replace(/\.[^.]+$/, '');

function download(name, text) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

async function copy(text, button) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = Object.assign(document.createElement('textarea'), { value: text });
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
  flash(button, 'Copied');
}

async function share(result, button) {
  const fileName = `${baseName(result.name)}.md`;
  const file = new File([result.markdown], fileName, { type: 'text/markdown' });
  try {
    if (navigator.canShare?.({ files: [file] })) await navigator.share({ files: [file], title: fileName });
    else if (navigator.share) await navigator.share({ title: fileName, text: result.markdown });
    else { await copy(result.markdown, button); return; }
  } catch (e) {
    if (e?.name !== 'AbortError') flash(button, 'Couldn\'t share');
  }
}

function flash(button, text) {
  const old = button.textContent;
  button.textContent = text;
  button.disabled = true;
  setTimeout(() => { button.textContent = old; button.disabled = false; }, 1400);
}

const tpl = $('#result-template');

// The preview is rendered in a worker (js/preview-worker.js), so a file that
// makes the Markdown parser hang can't freeze the page. If the answer takes
// longer than PREVIEW_TIMEOUT_MS, the worker is replaced and the Markdown is
// shown as plain text. Only the preview changes, never the result.
const PREVIEW_TIMEOUT_MS = 3000;
const PREVIEW_LIMIT = 300000; // characters; Copy and Save always get everything
let previewWorker = null;
let previewNextId = 1;
const previewPending = new Map(); // id -> resolve(html | null)

function getPreviewWorker() {
  if (!previewWorker) {
    const w = new Worker(new URL('./preview-worker.js', import.meta.url), { type: 'module' });
    w.onmessage = ({ data }) => {
      const resolve = previewPending.get(data.id);
      if (!resolve) return;
      previewPending.delete(data.id);
      resolve(data.ok ? data.html : null);
    };
    w.onerror = () => resetPreviewWorker();
    previewWorker = w;
  }
  return previewWorker;
}

// Drops the worker; every request still waiting on it is answered "failed".
function resetPreviewWorker() {
  previewWorker?.terminate();
  previewWorker = null;
  const waiting = [...previewPending.values()];
  previewPending.clear();
  for (const resolve of waiting) resolve(null);
}

function markdownToHtml(md) {
  return new Promise((resolve) => {
    const id = previewNextId++;
    previewPending.set(id, resolve);
    getPreviewWorker().postMessage({ id, md });
  });
}

async function renderPreview(el, md) {
  const seq = el.dataset.seq = String(Number(el.dataset.seq || 0) + 1);
  const truncated = md.length > PREVIEW_LIMIT;
  const text = truncated ? md.slice(0, PREVIEW_LIMIT) : md;
  const loading = document.createElement('p');
  loading.className = 'preview-note';
  loading.textContent = 'Loading preview…';
  el.replaceChildren(loading);

  const timer = setTimeout(resetPreviewWorker, PREVIEW_TIMEOUT_MS);
  const html = await markdownToHtml(text);
  clearTimeout(timer);
  if (el.dataset.seq !== seq) return; // a newer render has started

  if (html != null) {
    const body = document.createElement('div');
    body.innerHTML = DOMPurify.sanitize(html);
    el.replaceChildren(body);
  } else {
    const note = document.createElement('p');
    note.className = 'preview-note';
    note.textContent = 'Preview isn\'t available for this file. The Markdown is fine: use Copy or Save.';
    const pre = document.createElement('pre');
    pre.textContent = text;
    pre.style.whiteSpace = 'pre-wrap';
    el.replaceChildren(note, pre);
  }
  if (truncated) {
    const note = document.createElement('p');
    note.className = 'preview-note';
    note.textContent = 'Preview shows the start only. Copy and Save include everything.';
    el.append(note);
  }
}

function renderResult(result, { open = false, prepend = false } = {}) {
  const node = tpl.content.firstElementChild.cloneNode(true);
  node.dataset.id = result.id;
  node.open = open;
  $('.name', node).textContent = result.name;
  const meta = [`${words(result.markdown).toLocaleString()} words`];
  if (result.picturesRead) meta.push(`${result.picturesRead} picture${result.picturesRead > 1 ? 's' : ''} read`);
  meta.push(new Date(result.created).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }));
  $('.meta', node).textContent = meta.join(' · ');

  const source = $('.source', node);
  const preview = $('.preview', node);
  let loaded = false;
  let previewDone = false;
  const showTab = (which) => {
    for (const b of node.querySelectorAll('.tab')) b.setAttribute('aria-selected', String(b.dataset.tab === which));
    source.hidden = which !== 'source';
    preview.hidden = which !== 'preview';
    if (which === 'preview' && !previewDone) {
      previewDone = true;
      renderPreview(preview, source.value);
    }
  };
  // Nothing is rendered until the card is opened: saved results can be many
  // and large, and rendering them all at startup froze the page.
  const fill = () => {
    if (loaded) return;
    loaded = true;
    source.value = result.markdown;
  };
  for (const b of node.querySelectorAll('.tab')) {
    b.addEventListener('click', () => { fill(); showTab(b.dataset.tab); });
  }
  node.addEventListener('toggle', () => {
    if (node.open && !loaded) { fill(); showTab('preview'); }
  });
  if (open) { fill(); showTab('preview'); }

  // Edits in the Markdown box are kept.
  let saveTimer;
  source.addEventListener('input', () => {
    result.markdown = source.value;
    previewDone = false;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => store.put(result), 400);
  });

  $('.copy', node).addEventListener('click', (e) => copy(result.markdown, e.currentTarget));
  $('.share', node).addEventListener('click', (e) => share(result, e.currentTarget));
  $('.download', node).addEventListener('click', () => download(`${baseName(result.name)}.md`, result.markdown));
  $('.delete', node).addEventListener('click', async () => {
    await store.remove(result.id);
    node.remove();
    updateEmpty();
  });
  if (!navigator.share) $('.share', node).hidden = true;

  if (prepend) els.results.prepend(node); else els.results.append(node);
  if (open) node.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function renderError(file, message, details) {
  const div = document.createElement('div');
  div.className = 'error card';
  div.setAttribute('role', 'alert');
  div.innerHTML = '<strong></strong><p></p><details><summary>Details</summary><pre></pre></details>'
    + '<button type="button" class="btn ghost">Dismiss</button>';
  div.querySelector('strong').textContent = file.name;
  div.querySelector('p').textContent = message;
  div.querySelector('pre').textContent = details || message;
  div.querySelector('button').addEventListener('click', () => { div.remove(); updateEmpty(); });
  els.results.prepend(div);
}

function updateEmpty() {
  const has = els.results.children.length > 0;
  els.empty.hidden = has;
  els.clearAll.hidden = !has;
}

els.clearAll.addEventListener('click', async () => {
  if (!confirm('Remove all converted files from this device?')) return;
  await store.clear();
  els.results.replaceChildren();
  updateEmpty();
});

// ---------- inputs: picker, drag & drop, paste, share sheet ----------
els.picker.addEventListener('change', () => handleFiles(els.picker.files));
for (const ev of ['dragenter', 'dragover']) {
  document.addEventListener(ev, (e) => { e.preventDefault(); els.drop.classList.add('over'); });
}
for (const ev of ['dragleave', 'drop']) {
  document.addEventListener(ev, (e) => { e.preventDefault(); els.drop.classList.remove('over'); });
}
document.addEventListener('drop', (e) => handleFiles(e.dataTransfer.files));
document.addEventListener('paste', (e) => {
  const files = [...(e.clipboardData?.files || [])];
  if (files.length) handleFiles(files);
});

async function takeSharedFiles() {
  const params = new URLSearchParams(location.search);
  if (!params.has('shared')) return;
  history.replaceState(null, '', location.pathname);
  try {
    const cache = await caches.open('shared-files');
    const keys = await cache.keys();
    const files = [];
    for (const req of keys) {
      const res = await cache.match(req);
      const name = decodeURIComponent(res.headers.get('x-filename') || 'shared-file');
      files.push(new File([await res.blob()], name, { type: res.headers.get('content-type') || '' }));
      await cache.delete(req);
    }
    if (files.length) handleFiles(files);
  } catch (e) {
    console.error('Could not read shared files', e);
  }
}

// ---------- start ----------
(async () => {
  try {
    for (const r of await store.all()) {
      try { renderResult(r); } catch (e) { console.warn('Could not show a saved result', e); }
    }
  } catch (e) {
    console.warn('History unavailable', e);
  }
  updateEmpty();
  takeSharedFiles();
})();

if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('./sw.js').catch((e) => console.warn('Offline mode unavailable', e));
}
