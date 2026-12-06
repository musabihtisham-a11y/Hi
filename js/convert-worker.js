// Web worker that runs markitdown in Pyodide, so the page stays responsive.
// Messages in:  {id, type: 'convert', name, bytes}
// Messages out: {type: 'progress', text, fraction} | {id, ok, markdown | error}
import { loadPyodide } from '../vendor/pyodide/pyodide.mjs';

const base = new URL('../', import.meta.url);
const progress = (text, fraction) => postMessage({ type: 'progress', text, fraction });

async function boot() {
  progress('Starting Python…', 0.05);
  const pyodide = await loadPyodide({ indexURL: new URL('vendor/pyodide/', base).href });

  const sitePackages = pyodide.runPython('import site; site.getsitepackages()[0]');
  const wheelDir = new URL('vendor/wheels/', base);
  const names = (await (await fetch(new URL('index.txt', wheelDir))).text())
    .split('\n').map((s) => s.trim()).filter(Boolean);
  let done = 0;
  await Promise.all(names.map(async (name) => {
    const buf = await (await fetch(new URL(name, wheelDir))).arrayBuffer();
    pyodide.unpackArchive(buf, 'wheel', { extractDir: sitePackages });
    progress('Installing markitdown…', 0.4 + 0.4 * (++done / names.length));
  }));

  progress('Loading markitdown…', 0.85);
  for (const file of ['aes_shim.py', 'pptx_lite.py', 'bootstrap.py']) {
    const src = await (await fetch(new URL('py/' + file, base))).text();
    pyodide.FS.writeFile('/home/pyodide/' + (file === 'bootstrap.py' ? 'mdboot.py' : file), src);
  }
  pyodide.runPython('import sys; sys.path.insert(0, "/home/pyodide")');
  const convert = pyodide.pyimport('mdboot').convert;
  progress('Ready', 1);
  return convert;
}

const ready = boot();
ready.catch((e) => postMessage({ type: 'fatal', error: String(e) }));

onmessage = async ({ data }) => {
  if (data.type !== 'convert') return;
  try {
    const convert = await ready;
    const markdown = convert(data.bytes, data.name);
    postMessage({ id: data.id, ok: true, markdown });
  } catch (e) {
    const msg = String(e?.message || e);
    // Python tracebacks are long; keep the exception line(s).
    const lines = msg.trim().split('\n');
    const at = lines.findLastIndex((l) => /^[\w.]+(Error|Exception)\b/.test(l));
    const short = (at >= 0 ? lines.slice(at).join('\n') : lines.pop()).slice(0, 1500);
    postMessage({ id: data.id, ok: false, error: short });
  }
};
