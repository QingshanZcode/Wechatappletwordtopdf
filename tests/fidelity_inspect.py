"""Read saved OOXML metadata and fixture structures with standard parsers."""

import json
from pathlib import Path
import sys
import xml.etree.ElementTree as ET
import zipfile


W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
WP = "{http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing}"
APP = "{http://schemas.openxmlformats.org/officeDocument/2006/extended-properties}"


def inspect(target):
    with zipfile.ZipFile(target) as archive:
        document = ET.fromstring(archive.read("word/document.xml"))
        app = ET.fromstring(archive.read("docProps/app.xml"))
        settings = ET.fromstring(archive.read("word/settings.xml"))
        pages = app.find(APP + "Pages")
        if pages is None or not (pages.text or "").strip().isdigit() or int(pages.text) < 1:
            raise ValueError("Missing positive saved Pages in " + target.name)
        text = "".join(element.text or "" for element in document.iter(W + "t"))
        features = []
        if sum("\u4e00" <= char <= "\u9fff" for char in text) > 4000:
            features.append("chinese-long")
        if any("\u4e00" <= char <= "\u9fff" for char in text) and sum(
                char.isascii() and char.isalpha() for char in text) > 500:
            features.append("bilingual")
        if any(table.find(".//" + W + "tbl") is not None for table in document.iter(W + "tbl")):
            features.append("nested-tables")
        if any(anchor.find(WP + "wrapSquare") is not None for anchor in document.iter(WP + "anchor")):
            features.append("wrapped-image")
        if any(int(cols.get(W + "num", "1")) > 1 for cols in document.iter(W + "cols")):
            features.append("columns")
        headers = list(document.iter(W + "headerReference"))
        footers = list(document.iter(W + "footerReference"))
        if headers and footers:
            features.append("headers-footers")
        if list(document.iter(W + "footnoteReference")) and "word/footnotes.xml" in archive.namelist():
            notes = ET.fromstring(archive.read("word/footnotes.xml"))
            references = {element.get(W + "id") for element in document.iter(W + "footnoteReference")}
            identities = {element.get(W + "id") for element in notes.iter(W + "footnote")}
            if not references.issubset(identities) or not {"-1", "0"}.issubset(identities):
                raise ValueError("Unresolved footnote references or separators")
            features.append("footnotes")
        if settings.find(W + "evenAndOddHeaders") is not None and all(
                any(element.get(W + "type") == kind for element in headers)
                for kind in ("default", "even")):
            features.append("odd-even")
        if any(len(table.findall(W + "tr")) >= 30 for table in document.iter(W + "tbl")) and list(
                document.iter(W + "tblHeader")):
            features.append("table-pagination")
        sizes = {(size.get(W + "w"), size.get(W + "h")) for size in document.iter(W + "pgSz")}
        if len(sizes) > 1:
            features.append("landscape-sections")
        return {
            "file": target.name, "pages": int(pages.text),
            "application": app.findtext(APP + "Application", ""),
            "features": features,
            "manualPageBreaks": sum(element.get(W + "type") == "page" for element in document.iter(W + "br")),
        }


if __name__ == "__main__":
    print(json.dumps([inspect(Path(target)) for target in sys.argv[1:]], ensure_ascii=True))
