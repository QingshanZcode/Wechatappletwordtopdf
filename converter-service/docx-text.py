"""Bounded OOXML paragraph text extraction and replacement."""

import base64
from io import BytesIO
import json
import os
import sys
import zipfile
import xml.etree.ElementTree as ET

MAX_XML = 8 * 1024 * 1024
MAX_UNPACKED = 64 * 1024 * 1024
MAX_ENTRIES = 2048
W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
M = "http://schemas.openxmlformats.org/officeDocument/2006/math"
XML = "http://www.w3.org/XML/1998/namespace"


class InvalidDocument(Exception):
    pass


def parse_document(data):
    try:
        archive = zipfile.ZipFile(BytesIO(data))
        entries = archive.infolist()
        names = [entry.filename for entry in entries]
        if (len(entries) > MAX_ENTRIES or len(names) != len(set(names)) or
                sum(entry.file_size for entry in entries) > MAX_UNPACKED or
                any(entry.flag_bits & 1 for entry in entries)):
            raise InvalidDocument()
        part = archive.getinfo("word/document.xml")
        if part.file_size > MAX_XML:
            raise InvalidDocument()
        xml = archive.read(part)
        upper = xml.upper()
        if b"<!DOCTYPE" in upper or b"<!ENTITY" in upper:
            raise InvalidDocument()
        namespace_map = {}
        for _, pair in ET.iterparse(BytesIO(xml), events=("start-ns",)):
            prefix, uri = pair
            if prefix and prefix not in namespace_map:
                namespace_map[prefix] = uri
        for prefix, uri in namespace_map.items():
            try:
                ET.register_namespace(prefix, uri)
            except ValueError:
                pass
        root = ET.fromstring(xml)
        body = root.find(f".//{{{W}}}body")
        if body is None:
            raise InvalidDocument()
        return archive, entries, root, body
    except (KeyError, OSError, RuntimeError, ValueError, zipfile.BadZipFile, ET.ParseError):
        raise InvalidDocument() from None


def main_paragraphs(body):
    def walk(element):
        for child in element:
            if child.tag == f"{{{W}}}p":
                yield child
            elif child.tag not in (f"{{{W}}}tbl", f"{{{W}}}txbxContent"):
                yield from walk(child)

    return list(walk(body))


def visible_text(paragraph):
    chunks = []

    def walk(element):
        for child in element:
            if child.tag == f"{{{W}}}txbxContent":
                continue
            if child.tag == f"{{{W}}}t":
                chunks.append(child.text or "")
            elif child.tag in (f"{{{W}}}tab", f"{{{W}}}ptab"):
                chunks.append("\t")
            elif child.tag in (f"{{{W}}}br", f"{{{W}}}cr"):
                chunks.append("\n")
            else:
                walk(child)

    walk(paragraph)
    return "".join(chunks)


def paragraph_text_nodes(paragraph):
    result = []

    def walk(element):
        for child in element:
            if child.tag == f"{{{W}}}txbxContent":
                continue
            if child.tag == f"{{{W}}}t":
                result.append(child)
            else:
                walk(child)

    walk(paragraph)
    return result


def unsupported_reason(paragraph):
    blocked = {
        f"{{{W}}}fldChar": "含域代码，暂不支持编辑",
        f"{{{W}}}instrText": "含域代码，暂不支持编辑",
        f"{{{W}}}drawing": "含图表或图片，暂不支持编辑",
        f"{{{W}}}object": "含嵌入对象，暂不支持编辑",
        f"{{{W}}}pict": "含图表或图片，暂不支持编辑",
        f"{{{M}}}oMath": "含公式，暂不支持编辑",
        f"{{{M}}}oMathPara": "含公式，暂不支持编辑",
    }
    for element in paragraph.iter():
        if element.tag in blocked:
            return blocked[element.tag]
    return ""


def describe(body):
    result = []
    for index, paragraph in enumerate(main_paragraphs(body)):
        reason = unsupported_reason(paragraph)
        result.append({
            "index": index,
            "text": visible_text(paragraph),
            "editable": not reason,
            "reason": reason,
        })
    return result


def apply_edits(data, edits):
    archive, entries, root, body = parse_document(data)
    paragraphs = describe(body)
    by_index = {item["index"]: item for item in paragraphs if item["editable"]}
    targets = main_paragraphs(body)
    for edit in edits:
        paragraph = by_index.get(edit["index"])
        if paragraph is None:
            raise ValueError("编辑段落无效")
        node = targets[edit["index"]]
        texts = paragraph_text_nodes(node)
        if texts:
            texts[0].text = edit["text"]
            for element in texts[1:]:
                element.text = ""
            if edit["text"][:1].isspace() or edit["text"][-1:].isspace():
                texts[0].set(f"{{{XML}}}space", "preserve")
            else:
                texts[0].attrib.pop(f"{{{XML}}}space", None)
        else:
            run = ET.SubElement(node, f"{{{W}}}r")
            text = ET.SubElement(run, f"{{{W}}}t")
            text.text = edit["text"]
            if edit["text"][:1].isspace() or edit["text"][-1:].isspace():
                text.set(f"{{{XML}}}space", "preserve")

    replacement = ET.tostring(root, encoding="utf-8", xml_declaration=True)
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
        check.read("word/document.xml")
    return result


def run():
    operation = sys.argv[1]
    data = sys.stdin.buffer.read()
    if len(data) > 10 * 1024 * 1024:
        raise InvalidDocument()
    if operation == "outline":
        _, _, _, body = parse_document(data)
        result = {"paragraphs": describe(body), "truncated": False}
        sys.stdout.buffer.write(json.dumps(result, ensure_ascii=False).encode("utf-8"))
        return
    edits = json.loads(os.environ.get("DOCX_EDITS", "[]"))
    result = apply_edits(data, edits)
    sys.stdout.buffer.write(result)


if __name__ == "__main__":
    try:
        run()
    except ValueError as error:
        if str(error) == "编辑段落无效":
            sys.stderr.write("invalid_edit")
            sys.exit(10)
        sys.stderr.write("invalid_document")
        sys.exit(4)
    except (InvalidDocument, json.JSONDecodeError):
        sys.stderr.write("invalid_document")
        sys.exit(4)
