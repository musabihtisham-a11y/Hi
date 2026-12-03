# Doc to Markdown

A mobile-friendly web app that turns **PDFs, Word files (.docx) and pictures**
into Markdown, including the text inside charts, infographics and scanned
pages. It runs entirely on your device: nothing is uploaded, no account or
API key is needed, and it works offline after the first visit.

## Use it

Open the GitHub Pages site for this repo, tap **Choose files**, pick one or
more files, then **Copy**, **Share** or **Save .md**.

- **Add to home screen** (Safari: Share → Add to Home Screen; Chrome: ⋮ →
  Install app) to get an app icon and full-screen mode.
- On **Android**, once installed, the app appears in the share sheet: share a
  PDF or picture from Files, Gmail or WhatsApp straight into it.
- Results stay on the device (last 30) until you remove them, so switching
  apps doesn't lose them. The Markdown tab is editable.

### Options

| Option | Default | What it does |
|---|---|---|
| Read text in pictures | on | OCR for charts, infographics and screenshots in PDFs and Word files, and for scanned PDF pages. |
| Read every PDF page as a picture | off | Uses OCR instead of the PDF's own text. Turn it on when text comes out jumbled or missing. |
| Keep pictures from Word files | off | Embeds the images in the Markdown as data URIs. |

## How it works

| Part | Library | Notes |
|---|---|---|
| PDF and Word to Markdown | [MarkItDown](https://github.com/microsoft/markitdown) in [Pyodide](https://pyodide.org) (Python in WebAssembly), in a web worker | Same converter as `pip install markitdown`. |
| Finding pictures on PDF pages | [PDF.js](https://mozilla.github.io/pdf.js/) | Follows the page's drawing commands to locate each image, then crops it. Tiny images (icons, logos) and full-page backgrounds behind real text are skipped. Pages without a text layer are OCR'd whole. |
| Reading text in pictures | [Tesseract.js](https://tesseract.projectnaptha.com/) (English) | Low-confidence words and chart-edge noise are filtered out. |

OCR text is added under the page it came from as a quote block headed
"Text in picture (page N)".

Some of MarkItDown's dependencies need native code that has no browser build,
so `py/bootstrap.py` stands in for them:
- `magika` (file sniffing): the file extension is used instead.
- `pdfplumber`: MarkItDown falls back to pdfminer, as it does when pdfplumber
  fails. Form-style table detection in PDFs is therefore not available.
- `cryptography` (needed for encrypted PDFs): `py/aes_shim.py` is a
  pure-Python AES with the same API.

All libraries are copied into `vendor/` so the site needs no CDN.
`scripts/update-vendor.sh` re-downloads them; versions are pinned at its top.

## Limits

- First visit downloads about 15 MB (converter); the first file with pictures
  adds about 7 MB (text reader). Both are cached afterwards.
- OCR is English only, and slow on long scanned PDFs (a few seconds per page).
  The **Stop** button ends a long run.
- Infographic OCR gives the words, not the layout: numbers and labels come
  out as lines of text.
- Old `.doc` files and password-protected PDFs aren't supported.

## Run locally

Any static file server works, for example `python -m http.server`, then open
http://localhost:8000.
