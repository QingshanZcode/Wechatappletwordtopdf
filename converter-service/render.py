"""Isolated, read-only Word rendering and bounded layout diagnostics."""

import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
import uuid
import xml.etree.ElementTree as ET
import zipfile


MAX_XML = 8 * 1024 * 1024
MAX_UNPACKED = 64 * 1024 * 1024
WORD_NAMESPACES = (
    "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
    "http://purl.oclc.org/ooxml/wordprocessingml/main",
)
FONT_ALIASES = {
    "\u5b8b\u4f53": "simsun", "\u65b0\u5b8b\u4f53": "nsimsun",
    "\u9ed1\u4f53": "simhei", "\u6977\u4f53": "kaiti", "\u6977\u4f53_gb2312": "kaiti",
    "\u4eff\u5b8b": "fangsong", "\u4eff\u5b8bgb2312": "fangsonggb2312",
    "\u5fae\u8f6f\u96c5\u9ed1": "microsoftyahei",
    "\u5fae\u8f6f\u96c5\u9ed1light": "microsoftyaheilight",
    "\u7b49\u7ebf": "dengxian", "\u7b49\u7ebflight": "dengxianlight",
    "\u96b6\u4e66": "lisu", "\u5e7c\u5706": "youyuan",
    "\u534e\u6587\u5b8b\u4f53": "stsong", "\u534e\u6587\u4e2d\u5b8b": "stzhongsong",
    "\u534e\u6587\u4eff\u5b8b": "stfangsong", "\u534e\u6587\u6977\u4f53": "stkaiti",
    "\u534e\u6587\u9ed1\u4f53": "stheiti", "\u534e\u6587\u7ec6\u9ed1": "stxihei",
    "\u5fae\u8edf\u6b63\u9ed1\u9ad4": "microsoftjhenghei",
    "\u65b0\u7d30\u660e\u9ad4": "pmingliu", "\u7d30\u660e\u9ad4": "mingliu",
    "\u6a19\u6977\u9ad4": "dfkaisb",
}
# Document font -> font that has the same glyph advance widths, so the original
# line breaks and pagination are preserved even though the family is replaced.
METRIC_COMPATIBLE = {
    "calibri": ("carlito",), "cambria": ("caladea",),
    "arial": ("liberationsans", "arimo"), "helvetica": ("liberationsans", "arimo"),
    "arialnarrow": ("liberationsansnarrow",),
    "timesnewroman": ("liberationserif", "tinos"), "times": ("liberationserif", "tinos"),
    "couriernew": ("liberationmono", "cousine"), "courier": ("liberationmono", "cousine"),
}


class RenderError(Exception):
    def __init__(self, code):
        self.code = code


def font_key(name):
    value = re.sub(r"[\s_-]+", "", name.lstrip("@")).casefold()
    return FONT_ALIASES.get(value, value)


def local_name(tag):
    return tag.rsplit("}", 1)[-1]


def attr(element, name, default=""):
    for key, value in element.attrib.items():
        if local_name(key) == name:
            return value
    return default


def read_xml(archive, name):
    try:
        info = archive.getinfo(name)
    except KeyError:
        return None
    if info.file_size > MAX_XML or info.flag_bits & 1:
        raise RenderError(4)
    data = archive.read(info)
    if b"<!DOCTYPE" in data.upper() or b"<!ENTITY" in data.upper():
        raise RenderError(4)
    try:
        return ET.fromstring(data)
    except ET.ParseError:
        raise RenderError(4) from None


def source_info(input_path):
    info = {
        "sourceApplication": "", "sourcePageCountHint": None,
        "declaredFonts": [], "embeddedFonts": [], "hasParitySections": False,
        "complexObjects": False, "legacyDocument": input_path.suffix.lower() == ".doc",
        "intentionalBlankPages": 0,
    }
    if info["legacyDocument"]:
        return info
    try:
        with zipfile.ZipFile(input_path) as archive:
            entries = archive.infolist()
            if len(entries) > 2048 or sum(part.file_size for part in entries) > MAX_UNPACKED:
                raise RenderError(4)
            document = read_xml(archive, "word/document.xml")
            if document is None or not any(document.tag == f"{{{ns}}}document" for ns in WORD_NAMESPACES):
                raise RenderError(4)
            app = read_xml(archive, "docProps/app.xml")
            if app is not None:
                for element in app:
                    if local_name(element.tag) == "Application":
                        info["sourceApplication"] = (element.text or "")[:80]
                    if local_name(element.tag) == "Pages":
                        value = (element.text or "").strip()
                        if value.isdigit() and 0 < int(value) <= 10000:
                            info["sourcePageCountHint"] = int(value)

            theme_fonts = {}
            theme = read_xml(archive, "word/theme/theme1.xml")
            if theme is not None:
                for group in theme.iter():
                    kind = local_name(group.tag)
                    if kind not in ("majorFont", "minorFont"):
                        continue
                    fonts = {local_name(node.tag): attr(node, "typeface") for node in group}
                    scripts = {attr(node, "script"): attr(node, "typeface") for node in group
                               if local_name(node.tag) == "font"}
                    for suffix, family in (("Ascii", fonts.get("latin")), ("HAnsi", fonts.get("latin")),
                                           ("EastAsia", fonts.get("ea") or scripts.get("Hans")),
                                           ("Bidi", fonts.get("cs"))):
                        theme_fonts[kind[:5] + suffix] = family or ""

            fonts = set()
            used_styles = set()
            def collect(tree):
                for element in tree.iter():
                    name = local_name(element.tag)
                    if name == "rFonts":
                        for role in ("ascii", "hAnsi", "eastAsia", "cs"):
                            # A theme assignment takes precedence over its literal fallback.
                            theme_attr = "cstheme" if role == "cs" else role + "Theme"
                            family = theme_fonts.get(attr(element, theme_attr)) or attr(element, role)
                            if family and len(family) <= 96 and not any(ord(c) < 32 for c in family):
                                fonts.add(family)
                    elif name in ("pStyle", "rStyle", "tblStyle", "basedOn"):
                        used_styles.add(attr(element, "val"))

            collect(document)
            info["intentionalBlankPages"] = intentional_blank_pages(document)
            for element in document.iter():
                name = local_name(element.tag)
                if name == "type" and attr(element, "val") in ("oddPage", "evenPage"):
                    info["hasParitySections"] = True
                if name in ("object", "OLEObject", "altChunk", "relIds"):
                    info["complexObjects"] = True
            # Include headers, footers, notes and the inheritance of referenced styles,
            # but not every unused font in Word's font table.
            for part in entries:
                if re.fullmatch(r"word/(header\d+|footer\d+|footnotes|endnotes|numbering)\.xml", part.filename):
                    tree = read_xml(archive, part.filename)
                    if tree is not None:
                        collect(tree)
            styles = read_xml(archive, "word/styles.xml")
            if styles is not None:
                pending = {}
                for element in styles:
                    if local_name(element.tag) == "docDefaults":
                        collect(element)
                    elif local_name(element.tag) == "style":
                        identity = attr(element, "styleId")
                        pending[identity] = element
                        if attr(element, "default") in ("1", "true"):
                            used_styles.add(identity)
                while True:
                    selected = set(pending).intersection(used_styles)
                    if not selected:
                        break
                    for identity in selected:
                        collect(pending.pop(identity))
            font_table = read_xml(archive, "word/fontTable.xml")
            if font_table is not None:
                for element in font_table:
                    if any(local_name(child.tag).startswith("embed") for child in element):
                        info["embeddedFonts"].append(attr(element, "name")[:96])
            info["declaredFonts"] = sorted(fonts)[:128]
    except (zipfile.BadZipFile, RuntimeError, OSError):
        raise RenderError(4) from None
    return info


def intentional_blank_pages(document):
    """Pages the author left empty on purpose: a page start with nothing on the page before it.

    Only explicit page breaks and new-page section breaks count. pageBreakBefore never
    creates one here, so the count stays low and LibreOffice's own extra pages stay removable.
    """
    body = next((element for element in document if local_name(element.tag) == "body"), None)
    if body is None:
        return 0
    sections = [element for element in body.iter() if local_name(element.tag) == "sectPr"]
    state = {"content": False, "blank": 0, "breaks": 0, "section": 0}

    def new_page():
        if not state["content"]:
            state["blank"] += 1
        state["content"] = False
        state["breaks"] += 1

    def walk(element):
        for child in element:
            name = local_name(child.tag)
            if name in ("tbl", "drawing", "pict", "object", "txbxContent"):
                # Word ignores page breaks inside tables and text boxes.
                state["content"] = True
            elif name == "pPr":
                if state["content"] and any(
                        local_name(item.tag) == "pageBreakBefore" and attr(item, "val", "1") not in ("0", "false")
                        for item in child):
                    new_page()
            elif name == "br" and attr(child, "type") == "page":
                new_page()
            elif name == "t" and (child.text or "").strip():
                state["content"] = True
            elif name == "p":
                walk(child)
                properties = next((item for item in child if local_name(item.tag) == "pPr"), None)
                if properties is not None and any(local_name(item.tag) == "sectPr" for item in properties):
                    # The next section's own w:type says how that section starts.
                    state["section"] += 1
                    following = sections[state["section"]] if state["section"] < len(sections) else None
                    kind = next((attr(item, "val") for item in following if local_name(item.tag) == "type"),
                                "") if following is not None else ""
                    if kind != "continuous":
                        new_page()
            elif name != "sectPr":
                walk(child)

    walk(body)
    if state["breaks"] and not state["content"]:
        # A document ending with a break shows a final empty page in Word.
        state["blank"] += 1
    return min(state["blank"], 100)


def missing_fonts(declared, available):
    installed = {font_key(name) for name in available}
    return [name for name in declared
            if font_key(name) not in installed
            and not installed.intersection(METRIC_COMPATIBLE.get(font_key(name), ()))]


def export_options(source, policy):
    # Unknown legacy layout and deliberate odd/even section padding stay intact.
    skip = policy == "skip-automatic" or (
        policy == "auto" and not source["hasParitySections"] and not source["legacyDocument"]
    )
    return {
        "UseLosslessCompression": True, "ReduceImageResolution": False,
        "EmbedStandardFonts": True, "ExportBookmarks": True,
        "ExportNotes": False, "ExportNotesInMargin": False,
        "IsSkipEmptyPages": skip, "ViewPDFAfterExport": False,
        "SelectPdfVersion": 0,
        "UseTaggedPDF": True,
        "ExportFormFields": True,
        "MaxImageResolution": 300,
        "Quality": 95,
        "PDFUACompliance": False,
    }


def pgm_is_blank(data, trim=0.0):
    # Parse Poppler's binary PGM rather than guessing blankness from extracted text.
    # trim ignores that fraction of rows at the top and bottom (header/footer band).
    position = 0
    tokens = []
    while len(tokens) < 4:
        while position < len(data) and data[position] in b" \t\r\n":
            position += 1
        if position >= len(data):
            raise ValueError("Truncated PGM")
        if position < len(data) and data[position] == ord("#"):
            end = data.find(b"\n", position)
            if end < 0:
                raise ValueError("Invalid PGM")
            position = end + 1
            continue
        start = position
        while position < len(data) and data[position] not in b" \t\r\n":
            position += 1
        tokens.append(data[start:position])
    if tokens[0] != b"P5" or tokens[3] != b"255":
        raise ValueError("Unsupported PGM")
    width, height = int(tokens[1]), int(tokens[2])
    if width <= 0 or height <= 0 or width * height > 192 * 192:
        raise ValueError("Invalid PGM size")
    if data[position:position + 2] == b"\r\n":
        position += 2
    else:
        position += 1
    pixels = data[position:]
    if len(pixels) != width * height:
        raise ValueError("Invalid PGM pixels")
    rows = int(height * trim)
    return all(value >= 250 for value in pixels[rows * width:(height - rows) * width])


def pages_to_remove(count, body_blank, hint, allow, protected=0):
    """Blank pages that LibreOffice added on its own, never pages Word really had.

    protected is the number of blank pages the author created with explicit breaks;
    at least that many blank pages always stay, even when the cached page count is stale.
    """
    if not allow or count < 2 or not body_blank:
        return []
    blank = sorted(set(body_blank))
    removable = min(len(blank) - max(0, protected), count - 1)
    if removable <= 0:
        return []
    if hint:
        # Word's cached page count is the layout the author saw: only the surplus goes.
        surplus = min(count - hint, removable)
        return sorted(blank[-surplus:]) if surplus > 0 else []
    trailing = []
    page = count
    while page in blank and len(trailing) < removable:
        trailing.append(page)
        page -= 1
    return sorted(trailing)


def remove_pages(pdf_path, pages, count, deadline):
    """Drop pages with qpdf; keeps the original PDF on any failure."""
    if not pages:
        return False
    keep = [number for number in range(1, count + 1) if number not in pages]
    ranges = []
    for number in keep:
        if ranges and ranges[-1][1] == number - 1:
            ranges[-1][1] = number
        else:
            ranges.append([number, number])
    spec = ",".join(str(a) if a == b else f"{a}-{b}" for a, b in ranges)
    trimmed = pdf_path.with_name("trimmed.pdf")
    env = {**os.environ, "LC_ALL": "C", "LANG": "C"}
    try:
        timeout = min(5, deadline - time.monotonic())
        if timeout <= 0:
            return False
        done = subprocess.run(
            [os.environ.get("QPDF_PATH", "qpdf"), str(pdf_path), "--pages", ".", spec, "--", str(trimmed)],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=timeout, env=env)
        if done.returncode not in (0, 3) or not trimmed.is_file():
            return False
        output = subprocess.run(
            [os.environ.get("PDFINFO_PATH", "pdfinfo"), str(trimmed)],
            capture_output=True, check=True, timeout=2, env=env).stdout.decode("utf-8", errors="replace")
        match = re.search(r"^Pages:\s+(\d+)\s*$", output, re.MULTILINE)
        if not match or int(match[1]) != len(keep):
            return False
        os.replace(trimmed, pdf_path)
        return True
    except (OSError, subprocess.SubprocessError):
        return False
    finally:
        try:
            trimmed.unlink()
        except OSError:
            pass


def inspect_pdf(pdf_path, deadline):
    result = {"pdfPages": None, "blankPageCandidates": [], "inspectionComplete": False, "bodyBlankPages": []}
    env = {**os.environ, "LC_ALL": "C", "LANG": "C"}
    try:
        timeout = min(2, deadline - time.monotonic())
        if timeout <= 0:
            return result
        output = subprocess.run(
            [os.environ.get("PDFINFO_PATH", "pdfinfo"), str(pdf_path)],
            capture_output=True, check=True, timeout=timeout, env=env,
        ).stdout.decode("utf-8", errors="replace")
        match = re.search(r"^Pages:\s+(\d+)\s*$", output, re.MULTILINE)
        if not match:
            return result
        count = int(match[1])
        result["pdfPages"] = count
        timeout = min(5, deadline - time.monotonic())
        if not 0 < count <= 100 or timeout <= 0:
            return result
        prefix = pdf_path.parent / "blank-check"
        subprocess.run(
            [os.environ.get("PDFTOPPM_PATH", "pdftoppm"), "-gray", "-scale-to", "192",
             str(pdf_path), str(prefix)],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True, timeout=timeout, env=env,
        )
        pages = list(pdf_path.parent.glob("blank-check-*.pgm"))
        if len(pages) != count:
            return result
        blank = []
        body_blank = []
        for page in pages:
            if page.stat().st_size > 40000:
                return result
            data = page.read_bytes()
            number = int(page.stem.rsplit("-", 1)[-1])
            if pgm_is_blank(data):
                blank.append(number)
            if pgm_is_blank(data, 0.08):
                body_blank.append(number)
        result["blankPageCandidates"] = sorted(blank)
        result["bodyBlankPages"] = sorted(body_blank)
        result["inspectionComplete"] = True
    except (OSError, ValueError, subprocess.SubprocessError):
        pass
    return result


def load_uno():
    try:
        import uno
        from com.sun.star.beans import PropertyValue
    except ImportError:
        raise RenderError(3) from None
    return uno, PropertyValue


class Office:
    """One LibreOffice process driven over a UNO pipe; reusable across documents."""

    def __init__(self, profile):
        self.uno, self.property_value = load_uno()
        self.profile = Path(profile).resolve()
        self.process = None
        self.manager = None
        self.remote = None
        self.desktop = None
        self.fonts = []
        self.version = ""

    def props(self, values):
        return tuple(self.property_value(Name=name, Value=value) for name, value in values.items())

    def alive(self):
        return self.process is not None and self.process.poll() is None and self.desktop is not None

    def start(self, deadline):
        self.stop()
        pipe = "pdf_" + uuid.uuid4().hex
        command = [
            os.environ.get("SOFFICE_PATH", "soffice"), "--headless", "--nologo", "--norestore",
            "--nodefault", "--nolockcheck", "-env:UserInstallation=" + self.profile.as_uri(),
            "--accept=pipe,name=" + pipe + ";urp;StarOffice.ServiceManager",
        ]
        creationflags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
        try:
            self.process = subprocess.Popen(command, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                            creationflags=creationflags)
        except OSError:
            raise RenderError(3) from None
        try:
            context = self.uno.getComponentContext()
            resolver = context.ServiceManager.createInstanceWithContext(
                "com.sun.star.bridge.UnoUrlResolver", context)
            connection_deadline = min(deadline, time.monotonic() + 25)
            remote = None
            while time.monotonic() < connection_deadline:
                if self.process.poll() is not None:
                    raise RenderError(3)
                try:
                    remote = resolver.resolve("uno:pipe,name=" + pipe + ";urp;StarOffice.ComponentContext")
                    break
                except Exception:
                    time.sleep(0.1)
            if remote is None:
                raise RenderError(3)
            self.remote = remote
            self.manager = remote.ServiceManager
            self.desktop = self.manager.createInstanceWithContext("com.sun.star.frame.Desktop", remote)
            toolkit = self.manager.createInstanceWithContext("com.sun.star.awt.Toolkit", remote)
            descriptors = toolkit.createScreenCompatibleDevice(1, 1).getFontDescriptors()
            self.fonts = [item.Name for item in descriptors]
            self.version = ""
            try:
                provider = self.manager.createInstanceWithContext(
                    "com.sun.star.configuration.ConfigurationProvider", remote)
                product = provider.createInstanceWithArguments(
                    "com.sun.star.configuration.ConfigurationAccess",
                    self.props({"nodepath": "/org.openoffice.Setup/Product"}))
                self.version = str(product.getByName("ooSetupVersionAboutBox"))[:40]
            except Exception:
                pass
        except RenderError:
            self.stop()
            raise
        except Exception:
            self.stop()
            raise RenderError(3) from None

    def warm(self):
        """Load Writer and the PDF filter once so the first real document is fast."""
        target = self.profile / "warmup.pdf"
        document = None
        try:
            document = self.desktop.loadComponentFromURL("private:factory/swriter", "_blank", 0,
                                                         self.props({"Hidden": True}))
            document.getText().setString("warm-up 预热")
            document.storeToURL(target.as_uri(), self.props({"FilterName": "writer_pdf_Export", "Overwrite": True}))
        except Exception:
            pass
        finally:
            if document is not None:
                try:
                    document.close(True)
                except Exception:
                    pass
            try:
                target.unlink()
            except OSError:
                pass

    def stop(self):
        if self.desktop is not None:
            try:
                self.desktop.terminate()
            except Exception:
                pass
        self.desktop = self.manager = self.remote = None
        if self.process is not None:
            try:
                self.process.wait(timeout=2)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait()
            self.process = None

    def convert(self, input_path, job_dir, policy, require_exact_fonts, deadline):
        """Write job_dir/input.pdf and return the quality report without PDF inspection."""
        source = source_info(input_path)
        missing = missing_fonts(source["declaredFonts"], self.fonts)
        embedded = {font_key(name) for name in source["embeddedFonts"]}
        # An embedded font may be subsetted, unsupported or license restricted.
        # Strict mode cannot certify it merely because the package contains a font part.
        font_check_complete = not source["legacyDocument"] and 0 < len(source["declaredFonts"]) < 128
        if require_exact_fonts and (missing or not font_check_complete):
            # Both CLI and pooled workers keep rejection details in the isolated job directory.
            try:
                (job_dir / "font-error.json").write_text(json.dumps({
                    "code": 6, "missingFonts": missing, "fontCheckComplete": font_check_complete,
                }, ensure_ascii=True), encoding="utf-8")
            except OSError:
                # A diagnostic write failure must not turn a font rejection into code 4.
                pass
            raise RenderError(6)
        document = None
        try:
            document = self.desktop.loadComponentFromURL(input_path.as_uri(), "_blank", 0, self.props({
                "Hidden": True, "ReadOnly": True,
                "MacroExecutionMode": self.uno.getConstantByName("com.sun.star.document.MacroExecMode.NEVER_EXECUTE"),
                "UpdateDocMode": self.uno.getConstantByName("com.sun.star.document.UpdateDocMode.NO_UPDATE"),
            }))
            if document is None or not document.supportsService("com.sun.star.text.TextDocument"):
                raise RenderError(4)
            # Do not refresh fields/TOCs, rewrite compatibility flags, resize pages or
            # edit trailing paragraphs. Word's cached content and page settings matter.
            options = export_options(source, policy)
            pdf_path = job_dir / "input.pdf"
            document.storeToURL(pdf_path.as_uri(), self.props({
                "FilterName": "writer_pdf_Export", "Overwrite": True,
                "FilterData": self.props(options),
            }))
        finally:
            if document is not None:
                try:
                    document.close(True)
                except Exception:
                    pass
        report = {
            "engine": "libreoffice", "engineVersion": self.version,
            "sourceApplication": source["sourceApplication"],
            "sourcePageCountHint": source["sourcePageCountHint"],
            "missingFonts": [name for name in missing if font_key(name) not in embedded][:32],
            "embeddedFontsUnverified": any(font_key(name) in embedded for name in missing),
            "fontCheckComplete": font_check_complete,
            "automaticBlankPagesSkipped": options["IsSkipEmptyPages"],
            "legacyDocument": source["legacyDocument"], "complexObjects": source["complexObjects"],
        }
        return report, source


def finalize(report, source, job_dir, policy, deadline):
    """Inspect the PDF, remove blank pages LibreOffice invented, write quality.json."""
    pdf_path = job_dir / "input.pdf"
    report.update(inspect_pdf(pdf_path, deadline - 0.5))
    body_blank = report.pop("bodyBlankPages", [])
    if report["inspectionComplete"] and policy != "preserve" and not source["hasParitySections"]:
        count = report["pdfPages"]
        removed = pages_to_remove(count, body_blank, source["sourcePageCountHint"], True,
                                  source.get("intentionalBlankPages", 0))
        if removed and remove_pages(pdf_path, removed, count, deadline - 0.2):
            report["pdfPages"] = count - len(removed)
            report["blankPageCandidates"] = [
                page - sum(1 for gone in removed if gone < page)
                for page in report["blankPageCandidates"] if page not in removed]
            report["automaticBlankPagesSkipped"] = True
            report["removedBlankPages"] = len(removed)
    (job_dir / "quality.json").write_text(json.dumps(report, ensure_ascii=True), encoding="utf-8")


def render(args):
    """One-shot conversion with a private LibreOffice (CLI mode)."""
    input_path = Path(args.input).resolve()
    job_dir = Path(args.job_dir).resolve()
    deadline = time.monotonic() + args.timeout_ms / 1000
    office = Office(args.profile)
    try:
        office.start(deadline)
        report, source = office.convert(input_path, job_dir, args.blank_page_policy,
                                        args.require_exact_fonts, deadline)
    except RenderError:
        raise
    except Exception:
        raise RenderError(4) from None
    finally:
        office.stop()
    finalize(report, source, job_dir, args.blank_page_policy, deadline)


def serve(args):
    """Persistent worker: keeps LibreOffice warm and answers JSON lines on stdin."""
    office = Office(args.profile)
    try:
        office.start(time.monotonic() + 40)
        office.warm()
    except RenderError as error:
        print("render_failed", file=sys.stderr)
        return error.code
    print(json.dumps({"event": "ready"}), flush=True)
    try:
        for line in sys.stdin:
            request = None
            try:
                request = json.loads(line)
                job_dir = Path(request["jobDir"]).resolve()
                deadline = time.monotonic() + int(request["timeoutMs"]) / 1000
                policy = request.get("blankPagePolicy", "auto")
                code = 0
                if not office.alive():
                    office.start(deadline)
                    office.warm()
                report, source = office.convert(Path(request["input"]).resolve(), job_dir, policy,
                                                bool(request.get("requireExactFonts")), deadline)
                finalize(report, source, job_dir, policy, deadline)
            except RenderError as error:
                code = error.code
            except Exception:
                # A dead engine is retryable; an exception from a live engine means a bad document.
                code = 4 if office.alive() else 3
            print(json.dumps({"id": request.get("id") if isinstance(request, dict) else None, "code": code}),
                  flush=True)
    finally:
        office.stop()
    return 0


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--input")
    parser.add_argument("--job-dir")
    parser.add_argument("--profile", required=True)
    parser.add_argument("--timeout-ms", type=int, default=45000)
    parser.add_argument("--blank-page-policy", choices=("auto", "preserve", "skip-automatic"), default="auto")
    parser.add_argument("--require-exact-fonts", action="store_true")
    parser.add_argument("--serve", action="store_true")
    args = parser.parse_args()
    if args.serve:
        return serve(args)
    if not args.input or not args.job_dir:
        parser.error("--input and --job-dir are required")
    try:
        render(args)
    except RenderError as error:
        # Never log document content, font paths, passwords or UNO exception text.
        print("render_failed", file=sys.stderr)
        return error.code
    return 0


if __name__ == "__main__":
    sys.exit(main())
