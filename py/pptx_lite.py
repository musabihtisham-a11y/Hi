"""PowerPoint (.pptx) to Markdown with the standard library only.

markitdown's own PptxConverter needs python-pptx, which needs lxml and Pillow:
compiled packages with no browser build here. This converter reads the .pptx
zip directly and produces the same Markdown as markitdown's: a
"<!-- Slide number: N -->" marker per slide, the title as "# ", text boxes,
tables, charts as tables, pictures with alt text, groups, and speaker notes.
Shapes are ordered top-to-bottom, then left-to-right, as markitdown does.
"""
import base64
import html
import urllib.parse
import posixpath
import re
import zipfile
import xml.etree.ElementTree as ET
from typing import Any, BinaryIO

from markitdown import DocumentConverter, DocumentConverterResult, StreamInfo
from markitdown.converters import HtmlConverter

NS = {
    "p": "http://schemas.openxmlformats.org/presentationml/2006/main",
    "a": "http://schemas.openxmlformats.org/drawingml/2006/main",
    "r": "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
    "c": "http://schemas.openxmlformats.org/drawingml/2006/chart",
    "rel": "http://schemas.openxmlformats.org/package/2006/relationships",
    "asvg": "http://schemas.microsoft.com/office/drawing/2016/SVG/main",
    "mc": "http://schemas.openxmlformats.org/markup-compatibility/2006",
}
# "Strict" Office Open XML uses different namespace URIs for the same markup.
STRICT_NS = [
    (b"http://purl.oclc.org/ooxml/presentationml/main", NS["p"].encode()),
    (b"http://purl.oclc.org/ooxml/drawingml/main", NS["a"].encode()),
    (b"http://purl.oclc.org/ooxml/officeDocument/relationships", NS["r"].encode()),
    (b"http://purl.oclc.org/ooxml/drawingml/chart", NS["c"].encode()),
]
R_ID = "{%s}id" % NS["r"]
R_EMBED = "{%s}embed" % NS["r"]
TAG = lambda prefix, name: "{%s}%s" % (NS[prefix], name)  # noqa: E731

IMAGE_TYPES = {
    ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
    ".bmp": "image/bmp", ".tif": "image/tiff", ".tiff": "image/tiff", ".svg": "image/svg+xml",
    ".emf": "image/x-emf", ".wmf": "image/x-wmf", ".webp": "image/webp",
}


class _Package:
    def __init__(self, stream):
        self.zip = zipfile.ZipFile(stream)
        self.names = set(self.zip.namelist())

    def _name(self, path):
        if path is None:
            return None
        path = path.lstrip("/")
        if path in self.names:
            return path
        decoded = urllib.parse.unquote(path)
        if decoded in self.names:
            return decoded
        lower = {n.lower(): n for n in self.names}
        return lower.get(decoded.lower())

    def xml(self, path):
        name = self._name(path)
        if name is None:
            return None
        data = self.zip.read(name)
        for strict, transitional in STRICT_NS:
            data = data.replace(strict, transitional)
        return ET.fromstring(data)

    def blob(self, path):
        name = self._name(path)
        return self.zip.read(name) if name else None

    def rels(self, part):
        """{rId: (type, absolute target path)} for a part."""
        folder, name = posixpath.split(part.lstrip("/"))
        root = self.xml(posixpath.join(folder, "_rels", name + ".rels"))
        out = {}
        if root is None:
            return out
        for rel in root.findall("rel:Relationship", NS):
            if rel.get("TargetMode") == "External":
                continue
            target = rel.get("Target", "")
            # Targets are usually relative to the part's folder, but some
            # exporters write absolute paths ("/ppt/slides/slide1.xml").
            target = target.lstrip("/") if target.startswith("/") else posixpath.join(folder, target)
            out[rel.get("Id")] = (rel.get("Type", "").rsplit("/", 1)[-1], posixpath.normpath(target))
        return out

    def related(self, part, rel_type):
        return [t for (kind, t) in self.rels(part).values() if kind == rel_type]


def _text_of(tx_body):
    """Paragraphs joined by newlines, as python-pptx's text_frame.text."""
    if tx_body is None:
        return ""
    paragraphs = []
    for p in tx_body.findall("a:p", NS):
        parts = []
        for node in p:
            if node.tag in (TAG("a", "r"), TAG("a", "fld")):
                parts.append("".join(t.text or "" for t in node.findall("a:t", NS)))
            elif node.tag == TAG("a", "br"):
                parts.append("\n")
        paragraphs.append("".join(parts))
    return "\n".join(paragraphs)


def _placeholder(shape):
    nv = next((c for c in shape if c.tag.startswith("{%s}nv" % NS["p"])), None)
    ph = nv.find("p:nvPr/p:ph", NS) if nv is not None else None
    if ph is None:
        return None
    return ph.get("type", "body"), ph.get("idx", "0")


SHAPE_TAGS = {TAG("p", "sp"), TAG("p", "pic"), TAG("p", "graphicFrame"), TAG("p", "grpSp")}


def _shapes(parent):
    """Shape children, unwrapping mc:AlternateContent (prefer the fallback)."""
    out = []
    for child in parent:
        if child.tag in SHAPE_TAGS:
            out.append(child)
        elif child.tag == "{%s}AlternateContent" % NS["mc"]:
            branch = child.find("mc:Fallback", NS)
            if branch is None or not len(branch):
                branch = child.find("mc:Choice", NS)
            if branch is not None:
                out.extend(_shapes(branch))
    return out


def _own_offset(shape):
    for path in ("p:spPr/a:xfrm/a:off", "p:grpSpPr/a:xfrm/a:off", "p:xfrm/a:off"):
        off = shape.find(path, NS)
        if off is not None:
            return int(off.get("x", 0)), int(off.get("y", 0))
    return None


class _Slide:
    def __init__(self, pkg, path):
        self.pkg, self.path = pkg, path
        self.root = pkg.xml(path)
        self.rels = pkg.rels(path)
        layouts = pkg.related(path, "slideLayout")
        self.layout = layouts[0] if layouts else None
        masters = pkg.related(self.layout, "slideMaster") if self.layout else []
        self.inherit_from = [p for p in (self.layout, masters[0] if masters else None) if p]

    def offset(self, shape):
        """(left, top) in EMU, inheriting placeholder positions like python-pptx."""
        own = _own_offset(shape)
        if own is not None:
            return own
        ph = _placeholder(shape)
        if ph is None:
            return None
        ph_type, ph_idx = ph
        for part in self.inherit_from:
            root = self.pkg.xml(part)
            if root is None:
                continue
            for cand in root.iter(TAG("p", "sp")):
                cph = _placeholder(cand)
                if cph is None:
                    continue
                same = cph[1] == ph_idx if ph_idx != "0" else cph[0] == ph_type
                if same or cph[0] == ph_type and ph_type in ("title", "ctrTitle"):
                    off = _own_offset(cand)
                    if off is not None:
                        return off
        return None


def _sort_key(slide):
    def key(shape):
        off = slide.offset(shape)
        left, top = off if off else (0, 0)
        return (top or float("-inf"), left or float("-inf"))
    return key


class PptxLiteConverter(DocumentConverter):
    def __init__(self):
        super().__init__()
        self._html = HtmlConverter()

    def accepts(self, file_stream: BinaryIO, stream_info: StreamInfo, **kwargs: Any) -> bool:
        ext = (stream_info.extension or "").lower()
        mime = (stream_info.mimetype or "").lower()
        return ext == ".pptx" or mime.startswith("application/vnd.openxmlformats-officedocument.presentationml")

    def convert(self, file_stream: BinaryIO, stream_info: StreamInfo, **kwargs: Any) -> DocumentConverterResult:
        pkg = _Package(file_stream)
        main = pkg.related("", "officeDocument")
        pres_path = main[0] if main else "ppt/presentation.xml"
        pres = pkg.xml(pres_path)
        if pres is None:
            raise ValueError("Not a PowerPoint file (no presentation part found)")
        pres_rels = pkg.rels(pres_path)
        slide_paths = [pres_rels[s.get(R_ID)][1] for s in pres.findall("p:sldIdLst/p:sldId", NS)
                       if s.get(R_ID) in pres_rels]

        md = ""
        for num, path in enumerate(slide_paths, 1):
            try:
                slide = _Slide(pkg, path)
            except Exception:
                slide = None
            if slide is None or slide.root is None:
                md += f"\n\n<!-- Slide number: {num} -->\n[slide could not be read]"
                continue
            md += f"\n\n<!-- Slide number: {num} -->\n"
            tree = slide.root.find("p:cSld/p:spTree", NS)
            shapes = _shapes(tree) if tree is not None else []
            title = next((s for s in (tree.iter(TAG("p", "sp")) if tree is not None else [])
                          if (_placeholder(s) or ("",))[0] in ("title", "ctrTitle")), None)

            def emit(shape):
                nonlocal md
                tag = shape.tag
                if tag == TAG("p", "pic"):
                    md += self._picture(slide, shape, **kwargs)
                elif tag == TAG("p", "graphicFrame"):
                    tbl = shape.find("a:graphic/a:graphicData/a:tbl", NS)
                    chart = shape.find("a:graphic/a:graphicData/c:chart", NS)
                    if tbl is not None:
                        md += self._table(tbl, **kwargs)
                    elif chart is not None:
                        md += self._chart(slide, chart)
                elif tag == TAG("p", "sp"):
                    body = shape.find("p:txBody", NS)
                    if body is not None:
                        text = _text_of(body)
                        md += ("# " + text.lstrip() + "\n") if shape is title else (text + "\n")
                elif tag == TAG("p", "grpSp"):
                    kids = _shapes(shape)
                    for kid in sorted(kids, key=_sort_key(slide)):
                        emit(kid)

            for shape in sorted(shapes, key=_sort_key(slide)):
                try:
                    emit(shape)
                except Exception:  # one odd shape shouldn't lose the slide
                    md += "\n[unreadable shape]\n"
            md = md.strip()

            notes = pkg.related(path, "notesSlide")
            if notes:
                md += "\n\n### Notes:\n"
                root = pkg.xml(notes[0])
                if root is not None:
                    for sp in root.iter(TAG("p", "sp")):
                        if (_placeholder(sp) or ("",))[0] == "body":
                            md += _text_of(sp.find("p:txBody", NS))
                            break
                md = md.strip()

        return DocumentConverterResult(markdown=md.strip())

    def _picture(self, slide, pic, **kwargs):
        c_nv = pic.find("p:nvPicPr/p:cNvPr", NS)
        name = c_nv.get("name", "") if c_nv is not None else ""
        alt = (c_nv.get("descr", "") if c_nv is not None else "") or name
        alt = re.sub(r"\s+", " ", re.sub(r"[\r\n\[\]]", " ", alt)).strip()

        blob = content_type = None
        blip = pic.find("p:blipFill/a:blip", NS)
        if blip is not None:
            rid = blip.get(R_EMBED)
            svg = blip.find(".//asvg:svgBlip", NS)
            if not rid and svg is not None:
                rid = svg.get(R_EMBED)
            if rid in slide.rels:
                target = slide.rels[rid][1]
                blob = slide.pkg.blob(target)
                content_type = IMAGE_TYPES.get(posixpath.splitext(target)[1].lower(), "image/png")

        sink = kwargs.get("image_sink")
        if isinstance(sink, list) and blob is not None:
            sink.append((blob, content_type))
            return f"\n![{alt}](md-image:{len(sink) - 1})\n"
        if kwargs.get("keep_data_uris") and blob is not None:
            b64 = base64.b64encode(blob).decode()
            return f"\n![{alt}](data:{content_type};base64,{b64})\n"
        return "\n![" + alt + "](" + re.sub(r"\W", "", name) + ".jpg)\n"

    def _table(self, tbl, **kwargs):
        out = "<html><body><table>"
        for i, tr in enumerate(tbl.findall("a:tr", NS)):
            out += "<tr>"
            for tc in tr.findall("a:tc", NS):
                cell = html.escape(_text_of(tc.find("a:txBody", NS)))
                out += f"<th>{cell}</th>" if i == 0 else f"<td>{cell}</td>"
            out += "</tr>"
        out += "</table></body></html>"
        return self._html.convert_string(out, **kwargs).markdown.strip() + "\n"

    def _chart(self, slide, chart_ref):
        try:
            rid = chart_ref.get(R_ID)
            root = slide.pkg.xml(slide.rels[rid][1])
            chart = root.find("c:chart", NS)
            md = "\n\n### Chart"
            title = chart.find("c:title", NS)
            if title is not None:
                text = _text_of(title.find("c:tx/c:rich", NS))
                md += f": {text}"
            md += "\n\n"
            plot_area = chart.find("c:plotArea", NS)
            plots = [p for p in plot_area if p.tag.endswith("Chart")]
            if not plots:
                raise ValueError("no plot")

            def points(ref):
                pts = {}
                if ref is None:
                    return pts
                for pt in ref.iter(TAG("c", "pt")):
                    v = pt.find("c:v", NS)
                    pts[int(pt.get("idx", 0))] = v.text if v is not None else None
                return pts

            first = plots[0].find("c:ser", NS)
            cats = points(first.find("c:cat", NS) if first is not None else None)
            if not cats:
                raise ValueError("unsupported plot type")
            count = max(cats) + 1
            categories = [cats.get(i, "") for i in range(count)]

            series = [s for p in plots for s in p.findall("c:ser", NS)]
            names, values = [], []
            for s in series:
                tx = s.find("c:tx", NS)
                names.append("".join(v.text or "" for v in tx.iter(TAG("c", "v"))) if tx is not None else "")
                vals = points(s.find("c:val", NS))
                values.append([float(vals[i]) if vals.get(i) not in (None, "") else None for i in range(count)])

            rows = [["Category"] + names]
            for i, cat in enumerate(categories):
                rows.append([cat] + [v[i] for v in values])
            lines = ["| " + " | ".join(map(str, r)) + " |" for r in rows]
            sep = "|" + "|".join(["---"] * len(rows[0])) + "|"
            return md + "\n".join([lines[0], sep] + lines[1:])
        except Exception:
            return "\n\n[unsupported chart]\n\n"
