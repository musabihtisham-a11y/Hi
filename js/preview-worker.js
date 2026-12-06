// Web worker that turns Markdown into HTML for the preview, so a pathological
// file can't freeze the page. The page sanitises the HTML it gets back and
// gives up (terminating this worker) if an answer takes too long.
// Messages in:  {id, md}
// Messages out: {id, ok: true, html} | {id, ok: false}
import { marked } from '../vendor/lib/marked.esm.js';

// Phones give JavaScript a small stack; Markdown with hundreds of nested
// markers ("- - - - …", "> > > …") overflows the parser. The Markdown itself
// is fine, so retry with those runs flattened. Only the preview changes.
const NESTED_MARKERS = /^([ \t]*)((?:(?:[-+*>]|\d{1,9}[.)])[ \t]+){3,})/gm;

function flatten(md) {
  return md.replace(NESTED_MARKERS, (m, indent, run) => `${indent}${run.replace(/[-+*>]|(?<=\d)[.)]/g, (x) => '\\' + x)}`);
}

self.onmessage = ({ data: { id, md } }) => {
  for (const retry of [false, true]) {
    try {
      const text = retry ? flatten(md) : md;
      postMessage({ id, ok: true, html: marked.parse(text, { breaks: true }) });
      return;
    } catch (e) {
      console.warn('Preview failed, retrying', e);
    }
  }
  postMessage({ id, ok: false });
};
