"""Runs once inside Pyodide, before markitdown is imported.

markitdown's full install pulls in packages with native code (magika,
pdfplumber's pypdfium2/Pillow, cryptography) that have no browser build here.
We register small stand-ins so markitdown imports cleanly:

* magika: content sniffing. We pass the file extension instead, which is
  all markitdown needs for PDF and Word files.
* cryptography: pdfminer needs AES to open encrypted PDFs (many PDFs are
  encrypted even though they open without a password). aes_shim.py is a
  pure-Python AES with the same API.
* pdfplumber: markitdown tries it first and falls back to pdfminer on any
  error. pdfminer keeps a form-feed between pages, which the page uses to put
  OCR text next to the page it came from.
"""
import base64
import io
import re
import sys
import types


def _module(name, **attrs):
    mod = types.ModuleType(name)
    mod.__dict__.update(attrs)
    sys.modules[name] = mod
    return mod


class _NoGuess:
    status = "unavailable"


class _Magika:
    def identify_stream(self, stream):
        return _NoGuess()

    def identify_bytes(self, data):
        return _NoGuess()


_module("magika", Magika=_Magika)


def _plumber_open(*args, **kwargs):
    raise RuntimeError("pdfplumber is not available in the browser build")


_module("pdfplumber", open=_plumber_open)

import aes_shim  # noqa: E402

aes_shim.install()

from markitdown import MarkItDown, StreamInfo  # noqa: E402
from pptx_lite import PptxLiteConverter  # noqa: E402

_md = MarkItDown(enable_plugins=False)
# python-pptx (lxml, Pillow) has no browser build; this reads .pptx with the
# standard library and gives the same Markdown. Tried before the built-in one.
_md.register_converter(PptxLiteConverter(), priority=-1.0)


_images = []
_DATA_URI = re.compile(r"(!\[[^\]]*\]\()data:(image/[\w.+-]+);base64,([A-Za-z0-9+/=\s]+)(\))")


def _externalize(markdown):
    """Move base64 pictures (from Word) out of the Markdown into _images."""
    def swap(m):
        try:
            blob = base64.b64decode(m.group(3))
        except Exception:
            return m.group(0)
        _images.append((blob, m.group(2)))
        return f"{m.group(1)}md-image:{len(_images) - 1}{m.group(4)}"
    return _DATA_URI.sub(swap, markdown)


def convert(data, filename):
    """Convert file bytes to Markdown. `data` is a JS Uint8Array or bytes.

    Pictures are not inlined: the Markdown refers to them as md-image:N and
    the bytes stay here until get_image(N) asks for one.
    Returns {"markdown": str, "imageCount": int}.
    """
    global _images
    _images = []
    if hasattr(data, "to_py"):
        data = data.to_py()
    ext = "." + filename.rsplit(".", 1)[-1].lower() if "." in filename else None
    result = _md.convert_stream(
        io.BytesIO(bytes(data)),
        stream_info=StreamInfo(extension=ext, filename=filename),
        keep_data_uris=True,
        image_sink=_images,
    )
    markdown = _externalize(result.markdown)
    return {"markdown": markdown, "imageCount": len(_images)}


def get_image(n):
    """(bytes, content_type) of picture n from the last convert()."""
    blob, content_type = _images[int(n)]
    return blob, content_type


def clear_images():
    global _images
    _images = []
