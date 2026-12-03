#!/usr/bin/env bash
# Re-downloads every third-party file the app needs into ./vendor.
# Everything is self-hosted so the page works offline and needs no CDN.
# Needs: node/npm and python/pip. Run from anywhere: scripts/update-vendor.sh
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
V="$ROOT/vendor"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

PYODIDE=314.0.8
TESSERACT=7.0.0
PDFJS=6.5.438
MARKED=18.4.0
DOMPURIFY=3.5.1
MARKITDOWN=0.1.7

(cd "$TMP" && npm init -y >/dev/null && npm i --silent \
  "pyodide@$PYODIDE" "tesseract.js@$TESSERACT" "pdfjs-dist@$PDFJS" \
  "marked@$MARKED" "dompurify@$DOMPURIFY" @tesseract.js-data/eng)
N="$TMP/node_modules"

rm -rf "$V" && mkdir -p "$V"/{pyodide,wheels,pdfjs,tesseract,tesseract-core,tessdata,lib}

cp "$N"/pyodide/{pyodide.mjs,pyodide.asm.mjs,pyodide.asm.wasm,python_stdlib.zip,pyodide-lock.json} "$V/pyodide/"

cp "$N"/pdfjs-dist/build/{pdf.min.mjs,pdf.worker.min.mjs} "$V/pdfjs/"
cp -r "$N"/pdfjs-dist/{cmaps,standard_fonts,wasm} "$V/pdfjs/"

cp "$N"/tesseract.js/dist/{tesseract.min.js,worker.min.js} "$V/tesseract/"
cp "$N"/tesseract.js-core/tesseract-core{,-simd,-relaxedsimd}-lstm.wasm.js "$V/tesseract-core/"
cp "$N"/@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz "$V/tessdata/"

cp "$N"/marked/lib/marked.esm.js "$V/lib/marked.esm.js"
cp "$N"/dompurify/dist/purify.es.mjs "$V/lib/purify.es.mjs"

# Pure-Python wheels: markitdown plus what its PDF and Word converters need.
# pdfplumber, magika and cryptography need native code that Pyodide's npm
# build lacks; py/bootstrap.py stands in for them.
pip download -q --no-deps --only-binary=:all: --platform any \
  --python-version 3.13 --implementation py -d "$V/wheels" \
  "markitdown==$MARKITDOWN" pdfminer.six beautifulsoup4 soupsieve \
  typing_extensions markdownify six defusedxml mammoth cobble \
  requests urllib3 idna certifi charset-normalizer
(cd "$V/wheels" && ls *.whl > index.txt)

echo "vendor/ updated: $(du -sh "$V" | cut -f1)"
