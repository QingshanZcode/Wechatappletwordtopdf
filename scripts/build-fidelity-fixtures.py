"""Author fidelity drafts; only Word may establish their saved page baselines.

Run with a Python environment containing python-docx and Pillow. This script
never overwrites tests/fixtures or derives expectations from LibreOffice.
"""

import argparse
from copy import deepcopy
from io import BytesIO
import json
from pathlib import Path

from docx import Document
from docx.enum.section import WD_ORIENT, WD_SECTION_START
from docx.enum.table import WD_CELL_VERTICAL_ALIGNMENT
from docx.enum.text import WD_ALIGN_PARAGRAPH, WD_LINE_SPACING
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.opc.constants import RELATIONSHIP_TYPE as RT
from docx.opc.packuri import PackURI
from docx.opc.part import Part
from docx.shared import Cm, Pt, RGBColor
from lxml import etree
from PIL import Image, ImageDraw


ROOT = Path(__file__).resolve().parents[1]
CHINESE = (
    "\u6863\u6848\u6574\u7406\u9700\u8981\u4fdd\u7559\u539f\u59cb\u8bb0\u5f55\u7684\u987a\u5e8f\u548c\u5b8c\u6574\u6027\u3002"
    "\u6bcf\u4e00\u4efd\u6587\u4ef6\u90fd\u5e94\u6807\u660e\u6765\u6e90\u3001\u65e5\u671f\u4e0e\u8d23\u4efb\u4eba\uff0c"
    "\u4ee5\u4fbf\u540e\u7eed\u68c0\u7d22\u3001\u6838\u5bf9\u548c\u4ea4\u63a5\u3002"
    "\u6574\u7406\u4eba\u5458\u5148\u6838\u5bf9\u76ee\u5f55\uff0c\u518d\u9010\u9879\u786e\u8ba4\u9644\u4ef6\u3002"
    "\u5bf9\u4e8e\u5b58\u5728\u7591\u95ee\u7684\u5185\u5bb9\uff0c\u5e94\u8bb0\u5f55\u95ee\u9898\u5e76\u4fdd\u7559\u539f\u4ef6\uff0c"
    "\u4e0d\u5f97\u81ea\u884c\u5220\u9664\u6216\u66ff\u6362\u3002"
)
ENGLISH = (
    "The archive team records the source, date and owner of each item. "
    "A reviewer checks the inventory against the original records before transfer. "
    "Unresolved questions stay with the record so another reviewer can reproduce "
    "the decision. Measurements such as 12.50 mm and reference IDs such as QA-1042 "
    "must remain readable alongside Chinese text."
)


def fonts(properties):
    element = properties.find(qn("w:rFonts"))
    if element is None:
        element = OxmlElement("w:rFonts")
        properties.insert(0, element)
    element.attrib.clear()
    for role, name in (("ascii", "Arial"), ("hAnsi", "Arial"),
                       ("eastAsia", "SimSun"), ("cs", "Arial")):
        element.set(qn("w:" + role), name)


def base(title):
    document = Document()
    section = document.sections[0]
    section.page_width, section.page_height = Cm(21), Cm(29.7)
    section.top_margin = section.bottom_margin = Cm(2.5)
    section.left_margin = section.right_margin = Cm(2.5)
    section.header_distance = section.footer_distance = Cm(1.25)
    for style in document.styles:
        if style.type == 1 or style.type == 2:
            fonts(style.element.get_or_add_rPr())
            style.font.color.rgb = RGBColor(0, 0, 0)
    normal = document.styles["Normal"]
    normal.font.size = Pt(11)
    normal.paragraph_format.line_spacing_rule = WD_LINE_SPACING.EXACTLY
    normal.paragraph_format.line_spacing = Pt(18)
    normal.paragraph_format.space_after = Pt(6)
    normal.paragraph_format.widow_control = True
    for name, size in (("Title", 18), ("Heading 1", 14), ("Heading 2", 12)):
        style = document.styles[name]
        style.font.size = Pt(size)
        style.paragraph_format.line_spacing = Pt(22)
        style.paragraph_format.space_after = Pt(10)
        properties = style.element.get_or_add_pPr()
        for border in list(properties.findall(qn("w:pBdr"))):
            properties.remove(border)
    defaults = document.styles.element.find(qn("w:docDefaults"))
    if defaults is not None:
        for rpr in defaults.iter(qn("w:rPr")):
            fonts(rpr)
    document.add_paragraph(title, "Title")
    document.core_properties.author = "Converter regression suite"
    document.core_properties.title = title
    return document


def prose(document, count, bilingual=False, repeat=1):
    for index in range(count):
        paragraph = document.add_paragraph(CHINESE * repeat)
        paragraph.paragraph_format.first_line_indent = Pt(22)
        if bilingual:
            paragraph.add_run(" " + ENGLISH)
        if index % 7 == 6:
            document.add_paragraph("\u8bb0\u5f55\u590d\u6838", "Heading 2")


def field(paragraph, name):
    run = paragraph.add_run()
    element = OxmlElement("w:fldSimple")
    element.set(qn("w:instr"), name)
    result = OxmlElement("w:r")
    text = OxmlElement("w:t")
    text.text = "1"
    result.append(text)
    element.append(result)
    run._r.addnext(element)


def table_widths(table, widths):
    for column, width in zip(table.columns, widths):
        column.width = width
    for row in table.rows:
        for cell, width in zip(row.cells, widths):
            cell.width = width


def table_style(table):
    table.autofit = False
    properties = table._tbl.tblPr
    borders = OxmlElement("w:tblBorders")
    for side in ("top", "left", "bottom", "right", "insideH", "insideV"):
        border = OxmlElement("w:" + side)
        for key, value in (("val", "single"), ("sz", "4"), ("color", "D9D9D9")):
            border.set(qn("w:" + key), value)
        borders.append(border)
    properties.append(borders)
    margins = OxmlElement("w:tblCellMar")
    for side in ("top", "left", "bottom", "right"):
        margin = OxmlElement("w:" + side)
        margin.set(qn("w:w"), "100")
        margin.set(qn("w:type"), "dxa")
        margins.append(margin)
    properties.append(margins)
    for row_index, row in enumerate(table.rows):
        for cell in row.cells:
            cell.vertical_alignment = WD_CELL_VERTICAL_ALIGNMENT.CENTER
            if row_index == 0:
                shading = OxmlElement("w:shd")
                shading.set(qn("w:fill"), "E8E8E8")
                cell._tc.get_or_add_tcPr().append(shading)
            for paragraph in cell.paragraphs:
                paragraph.paragraph_format.space_after = Pt(3)
                paragraph.paragraph_format.space_before = Pt(3)
    repeat = OxmlElement("w:tblHeader")
    table.rows[0]._tr.get_or_add_trPr().append(repeat)


def picture():
    image = Image.new("RGB", (640, 400), "#f3f3f3")
    draw = ImageDraw.Draw(image)
    draw.rectangle((40, 40, 600, 360), outline="#404040", width=3)
    for index, height in enumerate((100, 170, 240, 200)):
        x = 85 + index * 125
        draw.rectangle((x, 340 - height, x + 70, 340), fill=("#346b73", "#70824c", "#a55760", "#777777")[index])
    stream = BytesIO()
    image.save(stream, format="PNG")
    stream.seek(0)
    return stream


def wrapped_picture(document):
    paragraph = document.add_paragraph()
    shape = paragraph.add_run().add_picture(picture(), width=Cm(6.4))
    inline = shape._inline
    anchor = OxmlElement("wp:anchor")
    for key, value in (("distT", "91440"), ("distB", "91440"), ("distL", "91440"),
                       ("distR", "91440"), ("simplePos", "0"), ("relativeHeight", "1"),
                       ("behindDoc", "0"), ("locked", "0"), ("layoutInCell", "1"),
                       ("allowOverlap", "0")):
        anchor.set(key, value)
    position = OxmlElement("wp:simplePos")
    position.set("x", "0")
    position.set("y", "0")
    anchor.append(position)
    for axis, relative, alignment in (("H", "column", "right"), ("V", "paragraph", "top")):
        position = OxmlElement("wp:position" + axis)
        position.set("relativeFrom", relative)
        align = OxmlElement("wp:align")
        align.text = alignment
        position.append(align)
        anchor.append(position)
    anchor.append(deepcopy(inline.find(qn("wp:extent"))))
    effect = OxmlElement("wp:effectExtent")
    for key in ("l", "t", "r", "b"):
        effect.set(key, "0")
    anchor.append(effect)
    wrap = OxmlElement("wp:wrapSquare")
    wrap.set("wrapText", "bothSides")
    anchor.append(wrap)
    for name in ("wp:docPr", "wp:cNvGraphicFramePr", "a:graphic"):
        child = inline.find(qn(name))
        if child is not None:
            anchor.append(deepcopy(child))
    inline.getparent().replace(inline, anchor)
    paragraph.add_run(CHINESE * 2)


def add_footnotes(document):
    notes = OxmlElement("w:footnotes")
    for identity, kind in ((-1, "separator"), (0, "continuationSeparator")):
        note = OxmlElement("w:footnote")
        note.set(qn("w:id"), str(identity))
        note.set(qn("w:type"), kind)
        paragraph = OxmlElement("w:p")
        run = OxmlElement("w:r")
        run.append(OxmlElement("w:" + kind))
        paragraph.append(run)
        note.append(paragraph)
        notes.append(note)
    for identity in range(1, 5):
        paragraph = document.add_paragraph(CHINESE * 2)
        run = paragraph.add_run()
        run.font.superscript = True
        reference = OxmlElement("w:footnoteReference")
        reference.set(qn("w:id"), str(identity))
        run._r.append(reference)
        note = OxmlElement("w:footnote")
        note.set(qn("w:id"), str(identity))
        paragraph = OxmlElement("w:p")
        run = OxmlElement("w:r")
        properties = OxmlElement("w:rPr")
        fonts(properties)
        size = OxmlElement("w:sz")
        size.set(qn("w:val"), "20")
        properties.append(size)
        run.append(properties)
        run.append(OxmlElement("w:footnoteRef"))
        text = OxmlElement("w:t")
        text.text = " " + "\u6ce8\u91ca\u8bf4\u660e " + str(identity) + " " + CHINESE
        run.append(text)
        paragraph.append(run)
        note.append(paragraph)
        notes.append(note)
    part = Part(PackURI("/word/footnotes.xml"),
                "application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml",
                etree.tostring(notes, xml_declaration=True, encoding="UTF-8", standalone=True),
                document.part.package)
    document.part.relate_to(part, RT.FOOTNOTES)


def build(out):
    out.mkdir(parents=True, exist_ok=True)
    cases = []

    def save(name, document, coverage):
        document.save(out / (name + ".docx"))
        cases.append({"file": name + ".docx", "coverage": coverage})

    document = base("\u4e2d\u6587\u6863\u6848\u6574\u7406\u8bb0\u5f55")
    prose(document, 26, repeat=2)
    save("chinese-long", document, ["chinese-long"])

    document = base("\u4e2d\u82f1\u6587\u8d44\u6599\u4ea4\u63a5\u8bb0\u5f55")
    prose(document, 13, bilingual=True)
    save("bilingual", document, ["bilingual"])

    document = base("\u5206\u7ea7\u6863\u6848\u76ee\u5f55")
    table = document.add_table(rows=7, cols=2)
    table_widths(table, (Cm(3), Cm(13)))
    table.cell(0, 0).text, table.cell(0, 1).text = "Group", "Record details"
    for index in range(1, 7):
        table.cell(index, 0).text = "Group " + str(index)
        cell = table.cell(index, 1)
        cell.text = "\u8d44\u6599\u76ee\u5f55 " + str(index)
        nested = cell.add_table(rows=3, cols=2)
        table_widths(nested, (Cm(2), Cm(10.5)))
        nested.cell(0, 0).text, nested.cell(0, 1).text = "ID", "Description"
        for row in range(1, 3):
            nested.cell(row, 0).text = str(index * 10 + row)
            nested.cell(row, 1).text = CHINESE[:55]
        table_style(nested)
    table_style(table)
    document.add_paragraph("\u76ee\u5f55\u5df2\u9010\u9879\u6838\u5bf9\uff0c\u5f85\u4ea4\u63a5\u65f6\u786e\u8ba4\u9644\u4ef6\u3002")
    save("nested-tables", document, ["nested-tables"])

    document = base("\u5e93\u623f\u76d8\u70b9\u56fe\u6587\u8bb0\u5f55")
    wrapped_picture(document)
    prose(document, 10, bilingual=True)
    save("wrapped-image", document, ["wrapped-image", "bilingual"])

    document = base("\u53cc\u680f\u6863\u6848\u901a\u62a5")
    columns = document.sections[0]._sectPr.find(qn("w:cols"))
    columns.set(qn("w:num"), "2")
    columns.set(qn("w:space"), "720")
    prose(document, 16)
    save("columns", document, ["columns"])

    document = base("\u6863\u6848\u590d\u6838\u62a5\u544a")
    section = document.sections[0]
    section.header.paragraphs[0].text = "\u6863\u6848\u590d\u6838  Records review"
    footer = section.footer.paragraphs[0]
    footer.alignment = WD_ALIGN_PARAGRAPH.CENTER
    footer.add_run("Page ")
    field(footer, "PAGE")
    footer.add_run(" of ")
    field(footer, "NUMPAGES")
    prose(document, 20)
    save("headers-footers", document, ["headers-footers"])

    document = base("\u6863\u6848\u6765\u6e90\u4e0e\u6ce8\u91ca")
    add_footnotes(document)
    prose(document, 13)
    save("footnotes", document, ["footnotes"])

    document = base("\u53cc\u9762\u6863\u6848\u4ea4\u63a5\u624b\u518c")
    document.settings.odd_and_even_pages_header_footer = True
    section = document.sections[0]
    section.header.paragraphs[0].text = "ODD PAGE  \u4ea4\u63a5\u624b\u518c"
    section.even_page_header.paragraphs[0].text = "EVEN PAGE  \u6863\u6848\u590d\u6838"
    field(section.footer.paragraphs[0], "PAGE")
    field(section.even_page_footer.paragraphs[0], "PAGE")
    for index in range(3):
        if index:
            document.add_page_break()
        document.add_paragraph("\u4ea4\u63a5\u9636\u6bb5 " + str(index + 1), "Heading 1")
        prose(document, 4)
    save("odd-even", document, ["odd-even", "headers-footers"])

    document = base("\u6863\u6848\u6e05\u5355\u8de8\u9875\u8bb0\u5f55")
    table = document.add_table(rows=37, cols=3)
    for cell, text in zip(table.rows[0].cells, ("ID", "Record", "Status")):
        cell.text = text
    for index in range(1, 37):
        table.cell(index, 0).text = str(index)
        table.cell(index, 1).text = CHINESE[:70]
        table.cell(index, 2).text = "Reviewed"
    table_widths(table, (Cm(1.5), Cm(11.5), Cm(3)))
    table_style(table)
    document.add_paragraph("\u6e05\u5355\u5171\u5305\u542b\u4e09\u5341\u516d\u9879\u8bb0\u5f55\uff0c\u5747\u5df2\u5b8c\u6210\u6838\u5bf9\u3002")
    save("table-pagination", document, ["table-pagination"])

    document = base("\u6863\u6848\u6574\u7406\u4e0e\u5e93\u623f\u5e03\u5c40")
    prose(document, 5)
    section = document.add_section(WD_SECTION_START.NEW_PAGE)
    section.page_width, section.page_height = Cm(29.7), Cm(21)
    section.orientation = WD_ORIENT.LANDSCAPE
    document.add_paragraph("\u5e93\u623f\u5e03\u5c40", "Heading 1")
    paragraph = document.add_paragraph()
    paragraph.paragraph_format.line_spacing_rule = WD_LINE_SPACING.SINGLE
    paragraph.add_run().add_picture(picture(), width=Cm(16))
    document.add_paragraph(CHINESE)
    save("landscape-sections", document, ["landscape-sections"])

    (out / "candidates.json").write_text(json.dumps(cases, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"drafts": len(cases), "output": str(out), "baseline": "not yet established"}))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, default=ROOT / ".qa" / "fidelity-drafts")
    build(parser.parse_args().out.resolve())
