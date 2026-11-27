"""Unit tests for page break normalization, intentional blank pages and image PDF output.

Run with: python -m unittest tests/layout_test.py
"""
import importlib.util
from io import BytesIO
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import xml.etree.ElementTree as ET
import zipfile

SERVICE = Path(__file__).resolve().parents[1] / "converter-service"
NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
PAGE_BREAK = '<w:p><w:r><w:br w:type="page"/></w:r></w:p>'


def load(name, filename):
    spec = importlib.util.spec_from_file_location(name, SERVICE / filename)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


worker = load("worker", "render.py")
pagination = load("pagination", "pagination.py")
rasterize = load("rasterize", "rasterize.py")


def body_xml(content):
    return f'<w:document xmlns:w="{NS}"><w:body>{content}</w:body></w:document>'


def para(text="", marker=False, ppr=""):
    if marker:
        run = f"<w:r><w:lastRenderedPageBreak/><w:t>{text}</w:t></w:r>"
    else:
        run = f"<w:r><w:t>{text}</w:t></w:r>" if text else ""
    return f"<w:p>{ppr}{run}</w:p>"


def docx(document, styles=None):
    output = BytesIO()
    with zipfile.ZipFile(output, "w") as archive:
        archive.writestr("[Content_Types].xml", "<Types/>")
        archive.writestr("word/document.xml", document)
        if styles:
            archive.writestr("word/styles.xml", styles)
    return output.getvalue()


class IntentionalBlankPageTests(unittest.TestCase):
    def count(self, content):
        return worker.intentional_blank_pages(ET.fromstring(body_xml(content)))

    def test_only_breaks_with_an_empty_page_between_them_are_deliberate(self):
        self.assertEqual(self.count(para("A") + PAGE_BREAK + para("B")), 0)
        self.assertEqual(self.count(para("A") + PAGE_BREAK + PAGE_BREAK + para("B")), 1)
        self.assertEqual(self.count(para("A") + PAGE_BREAK), 1)
        self.assertEqual(self.count(para("A") + para("B", ppr="<w:pPr><w:pageBreakBefore/></w:pPr>")), 0)
        self.assertEqual(self.count(para("A") + para("B")), 0)

    def test_sections_count_unless_the_next_one_is_continuous(self):
        section = "<w:p><w:pPr><w:sectPr/></w:pPr></w:p>"
        continuous = '<w:sectPr><w:type w:val="continuous"/></w:sectPr>'
        self.assertEqual(self.count(para("A") + section + section + para("B") + "<w:sectPr/>"), 1)
        self.assertEqual(self.count(para("A") + section + section + para("B") + continuous), 0)

    def test_tables_count_as_content_and_breaks_inside_them_are_ignored(self):
        table = f"<w:tbl><w:tr><w:tc>{PAGE_BREAK}</w:tc></w:tr></w:tbl>"
        self.assertEqual(self.count(para("A") + PAGE_BREAK + table + PAGE_BREAK + para("B")), 0)

    def test_protected_blank_pages_survive_a_stale_page_hint(self):
        self.assertEqual(worker.pages_to_remove(5, [2, 5], 3, True, 1), [5])
        self.assertEqual(worker.pages_to_remove(5, [2, 5], 3, True, 2), [])
        self.assertEqual(worker.pages_to_remove(4, [2, 4], None, True, 1), [4])
        self.assertEqual(worker.pages_to_remove(4, [4], None, True, 1), [])
        self.assertEqual(worker.pages_to_remove(4, [4], None, True, -3), [4])


class PaginationTests(unittest.TestCase):
    def padded(self, count=3, heading=None):
        heading = heading or para("Heading", marker=True)
        return body_xml(para("Intro") + para() * count + heading + "<w:sectPr/>")

    def normalized(self, document, styles=None):
        result, summary = pagination.normalize(docx(document, styles))
        if result is None:
            return None, summary
        with zipfile.ZipFile(BytesIO(result)) as archive:
            return archive.read("word/document.xml").decode("utf-8"), summary

    def test_enter_padding_becomes_a_page_break_before_the_moved_paragraph(self):
        xml, summary = self.normalized(self.padded())
        self.assertEqual(summary, {"pageBreaksNormalized": 1, "paddingParagraphsRemoved": 3})
        self.assertTrue(xml.startswith('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'))
        body = ET.fromstring(xml).find(f"{{{NS}}}body")
        paragraphs = body.findall(f"{{{NS}}}p")
        self.assertEqual(len(paragraphs), 2)
        self.assertIsNotNone(paragraphs[1].find(f"{{{NS}}}pPr/{{{NS}}}pageBreakBefore"))

    def test_page_break_before_keeps_the_schema_order_after_the_style(self):
        heading = ('<w:p><w:pPr><w:pStyle w:val="Heading1"/><w:keepNext/><w:jc w:val="center"/></w:pPr>'
                   "<w:r><w:lastRenderedPageBreak/><w:t>H</w:t></w:r></w:p>")
        xml, _ = self.normalized(self.padded(heading=heading))
        properties = ET.fromstring(xml).find(f"{{{NS}}}body/{{{NS}}}p[2]/{{{NS}}}pPr")
        self.assertEqual([child.tag.split("}")[1] for child in properties],
                         ["pStyle", "keepNext", "pageBreakBefore", "jc"])

    def test_documents_that_need_no_change_are_left_alone(self):
        explicit = body_xml(para("Intro") + PAGE_BREAK + para() * 3 + para("H", marker=True))
        mid_paragraph = body_xml(para("Intro") + para() * 3
                                 + "<w:p><w:r><w:t>Tail</w:t><w:lastRenderedPageBreak/><w:t>x</w:t></w:r></w:p>")
        already = self.padded(heading=para("H", marker=True, ppr="<w:pPr><w:pageBreakBefore/></w:pPr>"))
        for document in (self.padded(count=1), body_xml(para("A") + para() * 4 + para("B")),
                         explicit, mid_paragraph, already, body_xml(para() * 3 + para("H", marker=True))):
            self.assertIsNone(self.normalized(document)[0])

    def test_numbered_and_bordered_empty_paragraphs_are_not_padding(self):
        numbered = para(ppr='<w:pPr><w:pStyle w:val="ListItem"/></w:pPr>')
        styles = (f'<w:styles xmlns:w="{NS}"><w:style w:styleId="List"><w:pPr><w:numPr><w:numId w:val="1"/>'
                  '</w:numPr></w:pPr></w:style><w:style w:styleId="ListItem"><w:basedOn w:val="List"/>'
                  "</w:style></w:styles>")
        document = body_xml(para("Intro") + para() + numbered + para() + para("H", marker=True))
        self.assertIsNone(self.normalized(document, styles)[0])
        # The same empty paragraph without a numbered style is ordinary padding.
        self.assertEqual(self.normalized(document)[1]["paddingParagraphsRemoved"], 3)
        bordered = para(ppr='<w:pPr><w:pBdr><w:top w:val="single"/></w:pBdr></w:pPr>')
        self.assertIsNone(self.normalized(body_xml(para("Intro") + para() + bordered + para()
                                                   + para("H", marker=True)))[0])

    def test_unsafe_or_damaged_packages_are_rejected(self):
        entity = '<!DOCTYPE x [<!ENTITY a "b">]>' + self.padded()
        missing = BytesIO()
        with zipfile.ZipFile(missing, "w") as archive:
            archive.writestr("[Content_Types].xml", "<Types/>")
        for data in (b"not a zip", docx(entity), docx("<w:document lastRenderedPageBreak"), missing.getvalue()):
            with self.assertRaises(pagination.InvalidDocument):
                pagination.normalize(data)

    def test_other_parts_and_namespaces_are_preserved(self):
        document = (f'<w:document xmlns:w="{NS}" '
                    'xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" '
                    'xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml" mc:Ignorable="w14">'
                    f'<w:body>{para("Intro")}{para() * 2}{para("H", marker=True)}<w:sectPr/></w:body></w:document>')
        data = docx(document)
        result, _ = pagination.normalize(data)
        with zipfile.ZipFile(BytesIO(result)) as archive, zipfile.ZipFile(BytesIO(data)) as original:
            self.assertEqual(archive.namelist(), original.namelist())
            self.assertEqual(archive.read("[Content_Types].xml"), original.read("[Content_Types].xml"))
            xml = archive.read("word/document.xml").decode("utf-8")
        self.assertIn('mc:Ignorable="w14"', xml)
        self.assertIn("xmlns:w14=", xml)


def tiny_jpeg(width, height, components=3):
    frame = bytes([8]) + height.to_bytes(2, "big") + width.to_bytes(2, "big") + bytes([components])
    frame += bytes(3 * components)
    app0 = b"\xff\xe0" + (16).to_bytes(2, "big") + b"JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00"
    return b"\xff\xd8" + app0 + b"\xff\xc0" + (len(frame) + 2).to_bytes(2, "big") + frame + b"\xff\xd9"


class RasterizeTests(unittest.TestCase):
    def test_dpi_steps_down_for_long_documents(self):
        self.assertEqual([rasterize.page_dpi(n) for n in (1, 20, 21, 60, 61, 150, 151)],
                         [200, 200, 150, 150, 120, 120, 96])

    def test_jpeg_frame_header_is_read_and_bad_data_rejected(self):
        self.assertEqual(rasterize.jpeg_info(tiny_jpeg(1654, 2339)), (1654, 2339, 3))
        self.assertEqual(rasterize.jpeg_info(tiny_jpeg(10, 20, 1)), (10, 20, 1))
        for data in (b"%PDF", tiny_jpeg(10, 20, 4), b"\xff\xd8\xff\xe0\x00\x01", b"\xff\xd8"):
            with self.assertRaises(ValueError):
                rasterize.jpeg_info(data)

    def test_written_pdf_has_one_image_page_per_jpeg_and_a_valid_xref(self):
        with tempfile.TemporaryDirectory() as work:
            work = Path(work)
            first, second = work / "a.jpg", work / "b.jpg"
            first.write_bytes(tiny_jpeg(1654, 2339))
            second.write_bytes(tiny_jpeg(2339, 1654, 1))
            target = work / "out.pdf"
            rasterize.write_pdf(target, [(first, 595.28, 841.89), (second, 841.89, 595.28)])
            data = target.read_bytes()
        self.assertTrue(data.startswith(b"%PDF-1.4"))
        self.assertIn(b"/Count 2", data)
        self.assertIn(b"/MediaBox [0 0 595.28 841.89]", data)
        self.assertIn(b"/MediaBox [0 0 841.89 595.28]", data)
        self.assertIn(b"/ColorSpace /DeviceGray", data)
        start = int(data.rsplit(b"startxref\n", 1)[1].split(b"\n", 1)[0])
        lines = data[start:].split(b"\n")
        self.assertEqual(lines[1], b"0 9")
        for number, line in enumerate(lines[3:11], 1):
            offset = int(line.split()[0])
            self.assertTrue(data[offset:].startswith(f"{number} 0 obj".encode()), number)

    def test_missing_poppler_reports_the_unavailable_code(self):
        with tempfile.TemporaryDirectory() as work, patch.dict(
                "os.environ", {"PDFINFO_PATH": str(Path(work) / "missing-pdfinfo")}):
            source = Path(work) / "in.pdf"
            source.write_bytes(b"%PDF-1.4")
            with self.assertRaises(rasterize.RasterError) as raised:
                rasterize.rasterize(source, Path(work) / "out.pdf", 5000, 1024 * 1024)
            self.assertEqual(raised.exception.code, 3)


if __name__ == "__main__":
    unittest.main()
