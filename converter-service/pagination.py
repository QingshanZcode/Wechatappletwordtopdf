"""Bounded page-break normalization for .docx before rendering.

Word records where its own layout started each page (w:lastRenderedPageBreak).
When an author pushed a heading to the next page with repeated Enter presses,
other engines lay the blank lines out with different metrics and the heading
lands on the wrong page. Such headings get an explicit pageBreakBefore and the
blank padding that only filled the previous page is dropped. Explicit breaks,
section breaks and every other part of the package are copied unchanged.

Usage: pagination.py <input.docx> <output.docx>
Prints a JSON summary. Exit 0 = output written (or unchanged), 4 = invalid document.
"""

from io import BytesIO
import json
import re
import sys
import zipfile
import xml.etree.ElementTree as ET

MAX_XML = 8 * 1024 * 1024
MAX_UNPACKED = 64 * 1024 * 1024
MAX_ENTRIES = 2048
MIN_PADDING = 2
W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
# Elements a padding paragraph may contain: run/paragraph properties and markers
# that draw nothing. Bookmarks are excluded because removing them breaks links.
INERT_PARAGRAPH = {"pPr", "proofErr", "lastRenderedPageBreak"}
INERT_RUN = {"rPr", "lastRenderedPageBreak"}
# Run content that is visible ink or that starts a new line/page before the marker.
VISIBLE = {"t", "tab", "ptab", "sym", "drawing", "pict", "object", "br", "cr",
           "fldChar", "instrText", "noBreakHyphen", "softHyphen", "footnoteReference",
           "endnoteReference", "AlternateContent"}


class InvalidDocument(Exception):
    pass


def tag(name):
    return f"{{{W}}}{name}"


def local(name):
    return name.rsplit("}", 1)[-1]


def read_part(archive, name):
    try:
        info = archive.getinfo(name)
    except KeyError:
        return None
    if info.file_size > MAX_XML or info.flag_bits & 1:
        raise InvalidDocument()
    data = archive.read(info)
    upper = data.upper()
    if b"<!DOCTYPE" in upper or b"<!ENTITY" in upper:
        raise InvalidDocument()
    return data


def numbered_styles(styles_xml):
    """Paragraph styles that carry numbering: an "empty" paragraph still shows a number."""
    if styles_xml is None:
        return set()
    try:
        root = ET.fromstring(styles_xml)
    except ET.ParseError:
        return set()
    based, numbered = {}, set()
    for style in root.iter(tag("style")):
        identity = style.get(tag("styleId"), "")
        parent = style.find(tag("basedOn"))
        if parent is not None:
            based[identity] = parent.get(tag("val"), "")
        if style.find(f"{tag('pPr')}/{tag('numPr')}") is not None:
            numbered.add(identity)
    changed = True
    while changed:
        changed = False
        for identity, parent in based.items():
            if parent in numbered and identity not in numbered:
                numbered.add(identity)
                changed = True
    return numbered


def is_padding(paragraph, numbered):
    """True for a paragraph that draws nothing and does not affect page structure."""
    if paragraph.tag != tag("p"):
        return False
    for child in paragraph:
        name = local(child.tag)
        if name == "r":
            if any(local(item.tag) not in INERT_RUN for item in child):
                return False
        elif name not in INERT_PARAGRAPH:
            return False
    properties = paragraph.find(tag("pPr"))
    if properties is not None:
        for name in ("sectPr", "numPr", "pageBreakBefore", "pBdr", "shd", "framePr"):
            if properties.find(tag(name)) is not None:
                return False
        style = properties.find(tag("pStyle"))
        if style is not None and style.get(tag("val"), "") in numbered:
            return False
    return True


def has_marker(paragraph):
    return any(local(item.tag) == "lastRenderedPageBreak" for item in paragraph.iter())


def starts_on_new_page(paragraph):
    """Word started a page at this paragraph: the marker precedes all of its content."""
    for child in paragraph:
        name = local(child.tag)
        if name == "pPr":
            continue
        if name in ("r", "hyperlink", "smartTag", "ins", "fldSimple"):
            for item in child.iter():
                kind = local(item.tag)
                if kind == "lastRenderedPageBreak":
                    return True
                if kind in VISIBLE:
                    return False
        elif name not in ("proofErr", "bookmarkStart", "bookmarkEnd", "permStart", "permEnd"):
            return False
    return False


def breaks_page(element):
    """Element already ends its page explicitly; padding after it is a deliberate blank page."""
    if element.tag == tag("p"):
        properties = element.find(tag("pPr"))
        if properties is not None and properties.find(tag("sectPr")) is not None:
            return True
    return any(local(item.tag) == "br" and item.get(tag("type")) == "page" for item in element.iter())


def set_page_break_before(paragraph):
    properties = paragraph.find(tag("pPr"))
    if properties is None:
        properties = ET.Element(tag("pPr"))
        paragraph.insert(0, properties)
    # CT_PPrBase order: pStyle, keepNext, keepLines, pageBreakBefore, ...
    position = 0
    for index, child in enumerate(properties):
        if local(child.tag) in ("pStyle", "keepNext", "keepLines"):
            position = index + 1
    properties.insert(position, ET.Element(tag("pageBreakBefore")))


def normalize_body(body, numbered):
    summary = {"pageBreaksNormalized": 0, "paddingParagraphsRemoved": 0}
    index = 0
    while index < len(body):
        element = body[index]
        properties = element.find(tag("pPr")) if element.tag == tag("p") else None
        if (element.tag != tag("p") or not starts_on_new_page(element) or
                (properties is not None and properties.find(tag("pageBreakBefore")) is not None)):
            index += 1
            continue
        start = index
        while start > 0 and is_padding(body[start - 1], numbered):
            start -= 1
        padding = body[start:index]
        before = body[start - 1] if start > 0 else None
        if (len(padding) < MIN_PADDING or before is None or before.tag != tag("p") or
                breaks_page(before) or any(has_marker(item) for item in padding)):
            index += 1
            continue
        set_page_break_before(element)
        for item in padding:
            body.remove(item)
        summary["pageBreaksNormalized"] += 1
        summary["paddingParagraphsRemoved"] += len(padding)
        index = start + 1
    return summary


def serialize(root, original):
    """Serialize with the original root start tag so unused mc:Ignorable prefixes stay declared."""
    output = ET.tostring(root, encoding="utf-8", xml_declaration=False)
    if re.search(rb"<ns\d+:|xmlns:ns\d+=", output):
        raise InvalidDocument()
    old = re.search(rb"<([A-Za-z_][\w.-]*:)?document\b[^>]*>", original)
    new = re.match(rb"<([A-Za-z_][\w.-]*:)?document\b[^>]*>", output)
    if not old or not new or old.group(1) != new.group(1):
        raise InvalidDocument()
    # ElementTree hoists declarations from nested elements to the root; keep those too.
    pattern = rb'\sxmlns:([\w.-]+)="[^"]*"'
    declared = set(re.findall(pattern, old.group(0)))
    hoisted = b"".join(match.group(0) for match in re.finditer(pattern, new.group(0))
                       if match.group(1) not in declared)
    start = old.group(0)
    start = start[:-2] + hoisted + b"/>" if start.endswith(b"/>") else start[:-1] + hoisted + b">"
    declaration = b'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n'
    return declaration + start + output[new.end():]


def normalize(data):
    """Return (bytes or None when unchanged, summary)."""
    try:
        archive = zipfile.ZipFile(BytesIO(data))
        entries = archive.infolist()
        names = [entry.filename for entry in entries]
        if (len(entries) > MAX_ENTRIES or len(names) != len(set(names)) or
                sum(entry.file_size for entry in entries) > MAX_UNPACKED or
                any(entry.flag_bits & 1 for entry in entries)):
            raise InvalidDocument()
        xml = read_part(archive, "word/document.xml")
        if xml is None:
            raise InvalidDocument()
        summary = {"pageBreaksNormalized": 0, "paddingParagraphsRemoved": 0}
        if b"lastRenderedPageBreak" not in xml:
            return None, summary
        for _, (prefix, uri) in ET.iterparse(BytesIO(xml), events=("start-ns",)):
            if prefix:
                try:
                    ET.register_namespace(prefix, uri)
                except ValueError:
                    pass
        root = ET.fromstring(xml)
        body = root.find(tag("body"))
        if root.tag != tag("document") or body is None:
            return None, summary
        summary = normalize_body(body, numbered_styles(read_part(archive, "word/styles.xml")))
        if not summary["pageBreaksNormalized"]:
            return None, summary
        replacement = serialize(root, xml)
        if len(replacement) > MAX_XML:
            raise InvalidDocument()
        output = BytesIO()
        with zipfile.ZipFile(output, "w") as target:
            for entry in entries:
                content = replacement if entry.filename == "word/document.xml" else archive.read(entry)
                target.writestr(entry, content)
        result = output.getvalue()
        with zipfile.ZipFile(BytesIO(result)) as check:
            if check.testzip() is not None:
                raise InvalidDocument()
            ET.fromstring(check.read("word/document.xml"))
        return result, summary
    except (KeyError, OSError, RuntimeError, ValueError, zipfile.BadZipFile, ET.ParseError):
        raise InvalidDocument() from None


def main():
    if len(sys.argv) != 3:
        return 2
    with open(sys.argv[1], "rb") as source:
        data = source.read(10 * 1024 * 1024 + 1)
    if len(data) > 10 * 1024 * 1024:
        return 4
    try:
        result, summary = normalize(data)
    except InvalidDocument:
        print("invalid_document", file=sys.stderr)
        return 4
    if result is not None:
        with open(sys.argv[2], "wb") as target:
            target.write(result)
    print(json.dumps({**summary, "changed": result is not None}), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
