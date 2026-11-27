"""Real worker acceptance test; requires Python UNO, soffice and Poppler.

Run with the converter's Python runtime, not with an unrelated Python install.
All fixtures and output stay in .qa/render-smoke. No source file is rewritten.
"""

import hashlib
import json
import os
from pathlib import Path
import signal
import struct
import subprocess
import sys
import uuid
import zipfile
import zlib

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / ".qa" / "render-smoke" / uuid.uuid4().hex
W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
SECT = '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:bottom="1440" w:left="1440" w:right="1440"/></w:sectPr>'
FONT = "Arial"


def paragraph(text, font=FONT):
    return f'<w:p><w:r><w:rPr><w:rFonts w:ascii="{font}" w:hAnsi="{font}" w:eastAsia="SimSun"/><w:sz w:val="24"/></w:rPr><w:t>{text}</w:t></w:r></w:p>'


def fixture(name, body, pages, section=SECT):
    directory = OUT / name
    directory.mkdir(parents=True, exist_ok=True)
    target = directory / "input.docx"
    document = f'<w:document xmlns:w="{W}" xmlns:r="{R}" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"><w:body>{body}{section}</w:body></w:document>'
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
    image = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 32, 32, 8, 2, 0, 0, 0))
    image += chunk(b"IDAT", zlib.compress((b"\x00" + b"\xD0\x30\x40" * 32) * 32)) + chunk(b"IEND", b"")
    parts = {
        "[Content_Types].xml": '''<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
            <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
            <Default Extension="xml" ContentType="application/xml"/>
            <Default Extension="png" ContentType="image/png"/>
            <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
            <Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>
            </Types>''',
        "_rels/.rels": f'''<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
            <Relationship Id="rDoc" Type="{R}/officeDocument" Target="word/document.xml"/>
            <Relationship Id="rApp" Type="{R}/extended-properties" Target="docProps/app.xml"/>
            </Relationships>''',
        "docProps/app.xml": f'<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>Word layout test</Application><Pages>{pages}</Pages></Properties>',
        "word/document.xml": document,
        "word/_rels/document.xml.rels": f'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rPic" Type="{R}/image" Target="media/pixel.png"/></Relationships>',
        "word/media/pixel.png": image,
    }
    with zipfile.ZipFile(target, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for filename, content in parts.items():
            archive.writestr(filename, content)
    return target


def execute(target, strict=False, policy="auto", expected=0):
    before = hashlib.sha256(target.read_bytes()).hexdigest()
    args = [
        os.environ.get("CONVERTER_PYTHON", sys.executable), str(ROOT / "converter-service" / "render.py"),
        "--input", str(target), "--job-dir", str(target.parent),
        "--profile", str(target.parent / ("profile-strict" if strict else "profile")),
        "--timeout-ms", "45000", "--blank-page-policy", policy,
    ]
    print("Rendering " + target.parent.name + (" (strict)" if strict else ""), flush=True)
    if strict:
        args.append("--require-exact-fonts")
    process = subprocess.Popen(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                               start_new_session=os.name != "nt",
                               creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)
    try:
        code = process.wait(timeout=50)
    except subprocess.TimeoutExpired:
        # Windows' LibreOffice Python launcher owns a second interpreter.
        # Stop the entire test process tree, not just that launcher.
        if os.name == "nt":
            subprocess.run(["taskkill", "/PID", str(process.pid), "/T", "/F"],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                           timeout=5, creationflags=subprocess.CREATE_NO_WINDOW)
        else:
            os.killpg(process.pid, signal.SIGKILL)
        process.wait(timeout=5)
        raise AssertionError("Worker timed out: " + target.parent.name) from None
    assert code == expected, (target.parent.name, code)
    assert before == hashlib.sha256(target.read_bytes()).hexdigest(), "Source was modified"
    if expected:
        return None
    report = json.loads((target.parent / "quality.json").read_text())
    print(json.dumps({"fixture": target.parent.name, "pages": report["pdfPages"],
                      "blank": report["blankPageCandidates"]}), flush=True)
    assert report["inspectionComplete"], report
    assert (target.parent / "input.pdf").read_bytes().startswith(b"%PDF")
    subprocess.run([
        os.environ.get("PDFTOPPM_PATH", "pdftoppm"), "-png", "-scale-to", "1000",
        str(target.parent / "input.pdf"), str(target.parent / "page"),
    ], check=True, capture_output=True, timeout=15)
    return report


def main():
    page_break = '<w:p><w:r><w:br w:type="page"/></w:r></w:p>'
    borders = '<w:tblBorders>' + "".join(
        f'<w:{side} w:val="single" w:sz="4" w:color="D9D9D9"/>'
        for side in ("top", "left", "bottom", "right", "insideH", "insideV")) + '</w:tblBorders>'
    table = '<w:tbl><w:tblPr><w:tblW w:w="8500" w:type="dxa"/>' + borders + '</w:tblPr><w:tblGrid><w:gridCol w:w="4250"/><w:gridCol w:w="4250"/></w:tblGrid>'
    for left, right in (("Item", "Value"), ("\u4e2d\u6587\u8868\u683c", "123.45"), ("Second row", "987.65")):
        table += '<w:tr>' + "".join(
            '<w:tc><w:tcPr><w:tcW w:w="4250" w:type="dxa"/></w:tcPr>' + paragraph(text) + '</w:tc>'
            for text in (left, right)) + '</w:tr>'
    table += '</w:tbl>'
    math = '<w:p><m:oMath><m:r><m:t>x = 1 + 2</m:t></m:r></m:oMath></w:p>'
    rich = fixture("rich", paragraph("Word PDF layout acceptance") + paragraph("\u4e2d\u6587\u6362\u884c\u548c\u8868\u683c\u6d4b\u8bd5") + table + math + page_break + paragraph("SECOND PAGE CONTENT"), 2)
    report = execute(rich)
    assert report["pdfPages"] == 2 and report["blankPageCandidates"] == [], report

    manual = fixture("manual-blank", paragraph("FIRST PAGE") + page_break + page_break + paragraph("THIRD PAGE"), 3)
    report = execute(manual)
    assert report["pdfPages"] == 3 and report["blankPageCandidates"] == [2], report

    parity_break = '<w:p><w:pPr>' + SECT + '</w:pPr></w:p>'
    odd_section = SECT.replace('<w:sectPr>', '<w:sectPr><w:type w:val="oddPage"/>')
    parity = fixture("parity", paragraph("FIRST SECTION") + parity_break + paragraph("ODD PAGE SECTION"), 3, odd_section)
    report = execute(parity)
    assert report["pdfPages"] >= 2, report
    assert not report["automaticBlankPagesSkipped"], report

    drawing = '''<w:p><w:r><w:drawing>
      <wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">
        <wp:extent cx="1828800" cy="1828800"/><wp:docPr id="1" name="Image-only page"/>
        <a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
          <a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">
            <pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
              <pic:nvPicPr><pic:cNvPr id="1" name="pixel.png"/><pic:cNvPicPr/></pic:nvPicPr>
              <pic:blipFill><a:blip r:embed="rPic"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>
              <pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1828800" cy="1828800"/></a:xfrm>
                <a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>
            </pic:pic>
          </a:graphicData>
        </a:graphic>
      </wp:inline></w:drawing></w:r></w:p>'''
    image_only = fixture("image-only", drawing, 1)
    report = execute(image_only)
    assert report["pdfPages"] == 1 and report["blankPageCandidates"] == [], report

    missing = fixture("missing-font", paragraph("UNKNOWN FONT", "UnavailableFixtureFont"), 1)
    report = execute(missing)
    assert "UnavailableFixtureFont" in report["missingFonts"], report
    execute(missing, strict=True, expected=6)
    print(json.dumps({"fixtures": 5, "sourceUnchanged": True, "strictFontRejected": True,
                      "manualBlankPreserved": True, "output": str(OUT)}, indent=2))


if __name__ == "__main__":
    main()
