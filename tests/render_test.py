import importlib.util
import json
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import Mock, patch
import uuid
import zipfile

SPEC = importlib.util.spec_from_file_location(
    "worker", Path(__file__).resolve().parents[1] / "converter-service" / "render.py")
worker = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(worker)
NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"


class SourceTests(unittest.TestCase):
    def package(self, parts):
        root = Path(__file__).resolve().parents[1] / ".qa" / "render-unit"
        root.mkdir(parents=True, exist_ok=True)
        target = root / (uuid.uuid4().hex + ".docx")
        self.addCleanup(target.unlink)
        with zipfile.ZipFile(target, "w") as archive:
            for name, value in parts.items():
                archive.writestr(name, value)
        return target

    def document(self, text):
        return f'<w:document xmlns:w="{NS}"><w:body>{text}</w:body></w:document>'

    def test_preserves_parity_and_reads_cached_page_hint(self):
        target = self.package({
            "word/document.xml": self.document('<w:sectPr><w:type w:val="oddPage"/></w:sectPr>'),
            "docProps/app.xml": "<Properties><Application>WPS Office</Application><Pages>3</Pages></Properties>",
        })
        info = worker.source_info(target)
        self.assertTrue(info["hasParitySections"])
        self.assertEqual(info["sourcePageCountHint"], 3)
        self.assertFalse(worker.export_options(info, "auto")["IsSkipEmptyPages"])
        self.assertFalse(worker.export_options(info, "preserve")["IsSkipEmptyPages"])
        self.assertTrue(worker.export_options(info, "skip-automatic")["IsSkipEmptyPages"])

    def test_only_used_styles_and_inheritance_are_checked(self):
        target = self.package({
            "word/document.xml": self.document('<w:p><w:pPr><w:pStyle w:val="Child"/></w:pPr></w:p>'),
            "word/styles.xml": f'''<w:styles xmlns:w="{NS}">
                <w:style w:styleId="Child"><w:basedOn w:val="Parent"/></w:style>
                <w:style w:styleId="Parent"><w:rPr><w:rFonts w:ascii="Arial"/></w:rPr></w:style>
                <w:style w:styleId="Unused"><w:rPr><w:rFonts w:ascii="Unused Font"/></w:rPr></w:style>
                </w:styles>''',
        })
        self.assertEqual(worker.source_info(target)["declaredFonts"], ["Arial"])

    def test_theme_assignments_take_precedence_over_literal_fallback(self):
        target = self.package({
            "word/document.xml": self.document(
                '<w:r><w:rPr><w:rFonts w:ascii="Wrong Font" w:asciiTheme="minorHAnsi"/></w:rPr></w:r>'),
            "word/theme/theme1.xml": '<theme><minorFont><latin typeface="Calibri"/></minorFont></theme>',
        })
        self.assertEqual(worker.source_info(target)["declaredFonts"], ["Calibri"])

    def test_bidi_theme_uses_the_ooxml_cstheme_attribute(self):
        target = self.package({
            "word/document.xml": self.document(
                '<w:r><w:rPr><w:rFonts w:cs="Wrong Font" w:cstheme="minorBidi"/></w:rPr></w:r>'),
            "word/theme/theme1.xml": '<theme><minorFont><cs typeface="Arial"/></minorFont></theme>',
        })
        self.assertEqual(worker.source_info(target)["declaredFonts"], ["Arial"])

    def test_unknown_default_fonts_are_not_invented(self):
        target = self.package({"word/document.xml": self.document('<w:p/>')})
        self.assertEqual(worker.source_info(target)["declaredFonts"], [])

    def test_font_table_is_not_used_as_a_list_of_required_fonts(self):
        target = self.package({
            "word/document.xml": self.document('<w:r><w:rPr><w:rFonts w:eastAsia="SimSun"/></w:rPr></w:r>'),
            "word/fontTable.xml": f'<w:fonts xmlns:w="{NS}"><w:font w:name="Not Used"/></w:fonts>',
        })
        info = worker.source_info(target)
        self.assertEqual(info["declaredFonts"], ["SimSun"])
        self.assertEqual(worker.missing_fonts(["SimSun", "Calibri"], ["\u5b8b\u4f53"]), ["Calibri"])
        options = worker.export_options(info, "auto")
        self.assertTrue(options["UseLosslessCompression"])
        self.assertFalse(options["ReduceImageResolution"])
        self.assertEqual(options["SelectPdfVersion"], 0)
        self.assertTrue(options["UseTaggedPDF"])
        self.assertTrue(options["ExportFormFields"])
        self.assertEqual(options["MaxImageResolution"], 300)
        self.assertEqual(options["Quality"], 95)
        self.assertFalse(options["PDFUACompliance"])

    def test_explicit_manual_page_breaks_are_not_rewritten(self):
        content = self.document('<w:p><w:r><w:br w:type="page"/></w:r></w:p>')
        target = self.package({"word/document.xml": content})
        original = target.read_bytes()
        worker.source_info(target)
        self.assertEqual(target.read_bytes(), original)

    def test_legacy_documents_keep_unknown_layout(self):
        info = worker.source_info(Path("input.doc"))
        self.assertTrue(info["legacyDocument"])
        self.assertFalse(worker.export_options(info, "auto")["IsSkipEmptyPages"])

    def test_non_word_zip_and_entity_xml_are_rejected(self):
        for parts in (
            {"word/document.xml": "<not-word/>"},
            {"word/document.xml": '<!DOCTYPE doc [<!ENTITY a "text">]>' + self.document("")},
            {"unrelated.txt": "not a document"},
        ):
            with self.assertRaises(worker.RenderError):
                worker.source_info(self.package(parts))

    def test_pgm_checks_pixels_including_image_only_pages_and_rejects_truncation(self):
        header = b"P5\n# test\n2 2\n255\n"
        self.assertTrue(worker.pgm_is_blank(header + b"\xff" * 4))
        self.assertFalse(worker.pgm_is_blank(header + b"\xff\x00\xff\xff"))
        for data in (b"", b"P5\n2", header, b"P5\n0 0\n255\n"):
            with self.assertRaises(ValueError):
                worker.pgm_is_blank(data)
    def test_pgm_trim_ignores_header_and_footer_bands(self):
        header = b"P5\n2 10\n255\n"
        pixels = bytearray(b"\xff" * 20)
        pixels[0] = 0
        pixels[19] = 0
        self.assertFalse(worker.pgm_is_blank(header + bytes(pixels)))
        self.assertTrue(worker.pgm_is_blank(header + bytes(pixels), 0.1))
        pixels[10] = 0
        self.assertFalse(worker.pgm_is_blank(header + bytes(pixels), 0.1))

    def test_metric_compatible_replacements_are_not_reported_missing(self):
        installed = ["Carlito", "Liberation Sans", "Liberation Serif", "Noto Sans CJK SC"]
        self.assertEqual(worker.missing_fonts(["Calibri", "Arial", "Times New Roman"], installed), [])
        self.assertEqual(worker.missing_fonts(["Cambria", "Courier New"], installed), ["Cambria", "Courier New"])
        self.assertEqual(worker.missing_fonts(["华文中宋"], ["STZhongsong"]), [])

    def test_gb2312_fangsong_requires_the_distinct_font_not_ordinary_fangsong(self):
        declared = ["FangSong_GB2312", "\u4eff\u5b8b_GB2312"]
        self.assertEqual(worker.missing_fonts(declared, ["FangSong", "\u4eff\u5b8b"]), declared)
        for installed in (["FangSong_GB2312"], ["\u4eff\u5b8b_GB2312"]):
            self.assertEqual(worker.missing_fonts(declared, installed), [])
        self.assertEqual(worker.font_key("@\u4eff\u5b8b_GB2312"), "fangsonggb2312")
        self.assertEqual(worker.missing_fonts(["FangSong", "\u4eff\u5b8b"], ["FangSong"]), [])

    def office(self):
        office = object.__new__(worker.Office)
        office.fonts = ["Arial", "SimSun"]
        office.desktop = Mock()
        office.uno = Mock()
        office.property_value = lambda **values: values
        office.version = "test"
        return office

    def test_strict_font_rejection_lists_all_missing_fonts_before_loading_or_exporting(self):
        target = self.package({"word/document.xml": self.document(
            '<w:r><w:rPr><w:rFonts w:ascii="Missing Latin" w:eastAsia="Missing CJK"/></w:rPr></w:r>')})
        before = target.read_bytes()
        office = self.office()
        with tempfile.TemporaryDirectory(dir=target.parent) as directory:
            job_dir = Path(directory)
            with self.assertRaises(worker.RenderError) as failure:
                office.convert(target, job_dir, "auto", True, time.monotonic() + 5)
            self.assertEqual(failure.exception.code, 6)
            self.assertEqual(json.loads((job_dir / "font-error.json").read_text()), {
                "code": 6, "missingFonts": ["Missing CJK", "Missing Latin"], "fontCheckComplete": True,
            })
            self.assertFalse((job_dir / "input.pdf").exists())
            self.assertFalse((job_dir / "quality.json").exists())
        office.desktop.loadComponentFromURL.assert_not_called()
        self.assertEqual(target.read_bytes(), before)

    def test_strict_unknown_fonts_and_legacy_documents_remain_code_6_without_invented_names(self):
        target = self.package({"word/document.xml": self.document("<w:p/>")})
        for source in (target, target.with_suffix(".doc")):
            office = self.office()
            with tempfile.TemporaryDirectory(dir=target.parent) as directory:
                job_dir = Path(directory)
                with self.assertRaises(worker.RenderError) as failure:
                    office.convert(source, job_dir, "auto", True, time.monotonic() + 5)
                self.assertEqual(failure.exception.code, 6)
                details = json.loads((job_dir / "font-error.json").read_text())
                self.assertEqual(details["missingFonts"], [])
                self.assertFalse(details["fontCheckComplete"])
                self.assertFalse((job_dir / "input.pdf").exists())
            office.desktop.loadComponentFromURL.assert_not_called()

    def test_unverified_embedded_font_is_still_listed_in_strict_rejection(self):
        target = self.package({
            "word/document.xml": self.document('<w:r><w:rPr><w:rFonts w:ascii="Embedded Missing"/></w:rPr></w:r>'),
            "word/fontTable.xml": f'<w:fonts xmlns:w="{NS}"><w:font w:name="Embedded Missing"><w:embedRegular/></w:font></w:fonts>',
        })
        with tempfile.TemporaryDirectory(dir=target.parent) as directory:
            job_dir = Path(directory)
            with self.assertRaises(worker.RenderError) as failure:
                self.office().convert(target, job_dir, "auto", True, time.monotonic() + 5)
            self.assertEqual(failure.exception.code, 6)
            self.assertEqual(json.loads((job_dir / "font-error.json").read_text())["missingFonts"],
                             ["Embedded Missing"])

    def test_diagnostic_write_failure_does_not_change_font_error_code(self):
        target = self.package({"word/document.xml": self.document(
            '<w:r><w:rPr><w:rFonts w:ascii="Missing"/></w:rPr></w:r>')})
        with patch.object(Path, "write_text", side_effect=OSError("unwritable diagnostics")):
            with self.assertRaises(worker.RenderError) as failure:
                self.office().convert(target, target.parent, "auto", True, time.monotonic() + 5)
        self.assertEqual(failure.exception.code, 6)

    def test_non_strict_mode_keeps_the_existing_font_warning_path(self):
        target = self.package({"word/document.xml": self.document(
            '<w:r><w:rPr><w:rFonts w:ascii="Missing"/></w:rPr></w:r>')})
        office = self.office()
        with tempfile.TemporaryDirectory(dir=target.parent) as directory:
            job_dir = Path(directory)
            report, _ = office.convert(target, job_dir, "auto", False, time.monotonic() + 5)
            self.assertEqual(report["missingFonts"], ["Missing"])
            office.desktop.loadComponentFromURL.return_value.storeToURL.assert_called_once()
            self.assertFalse((job_dir / "font-error.json").exists())

    def test_only_surplus_blank_pages_are_removed(self):
        # Word counted 3 pages and LibreOffice produced 4, one of them blank.
        self.assertEqual(worker.pages_to_remove(4, [2], 3, True), [2])
        # The author really had a blank page: the page count matches, so it stays.
        self.assertEqual(worker.pages_to_remove(3, [2], 3, True), [])
        # More blanks than surplus: keep the earlier ones, drop the trailing surplus.
        self.assertEqual(worker.pages_to_remove(5, [2, 5], 4, True), [5])
        # Without a Word page count only trailing blanks are dropped.
        self.assertEqual(worker.pages_to_remove(4, [2, 4], None, True), [4])
        self.assertEqual(worker.pages_to_remove(4, [2], None, True), [])
        self.assertEqual(worker.pages_to_remove(3, [1, 2, 3], None, True), [2, 3])
        self.assertEqual(worker.pages_to_remove(4, [2], 3, False), [])
        self.assertEqual(worker.pages_to_remove(1, [1], None, True), [])


if __name__ == "__main__":
    unittest.main()
