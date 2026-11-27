"""Rebuild a PDF from page images so every viewer shows the identical layout.

Usage: rasterize.py <input.pdf> <output.pdf> <timeout-ms> <max-bytes>
Prints {"pages", "dpi", "bytes"} on success.
Exit codes: 3 = Poppler unavailable, 4 = unreadable PDF, 5 = too many pages,
7 = output too large, 8 = timeout.
"""

import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time

MAX_PAGES = 300
JPEG_QUALITY = 82


class RasterError(Exception):
    def __init__(self, code):
        self.code = code


def page_dpi(count):
    # Keep the PDF small enough for chat sharing while text stays readable.
    if count <= 20:
        return 200
    if count <= 60:
        return 150
    if count <= 150:
        return 120
    return 96


def jpeg_info(data):
    """(width, height, components) from the SOF segment of a baseline/progressive JPEG."""
    if data[:2] != b"\xff\xd8":
        raise ValueError("Not a JPEG")
    position = 2
    while position + 4 <= len(data):
        if data[position] != 0xFF:
            raise ValueError("Invalid JPEG marker")
        marker = data[position + 1]
        if marker == 0xFF:
            position += 1
            continue
        if marker in (0x01,) or 0xD0 <= marker <= 0xD7:
            position += 2
            continue
        length = int.from_bytes(data[position + 2:position + 4], "big")
        if length < 2:
            raise ValueError("Invalid JPEG segment")
        if 0xC0 <= marker <= 0xCF and marker not in (0xC4, 0xC8, 0xCC):
            if position + 10 > len(data):
                raise ValueError("Truncated JPEG")
            height = int.from_bytes(data[position + 5:position + 7], "big")
            width = int.from_bytes(data[position + 7:position + 9], "big")
            components = data[position + 9]
            if width <= 0 or height <= 0 or components not in (1, 3):
                raise ValueError("Unsupported JPEG")
            return width, height, components
        position += 2 + length
    raise ValueError("JPEG has no frame header")


def write_pdf(target, pages):
    """pages: [(jpeg_path, width_pt, height_pt)]. Streams images to keep memory flat."""
    offsets = []
    count = len(pages)
    with open(target, "wb") as output:
        def obj(number, body, stream=None):
            offsets.append((number, output.tell()))
            output.write(f"{number} 0 obj\n".encode("ascii"))
            output.write(body)
            if stream is not None:
                output.write(b"\nstream\n")
                with open(stream, "rb") as source:
                    shutil.copyfileobj(source, output, 1024 * 1024)
                output.write(b"\nendstream")
            output.write(b"\nendobj\n")

        output.write(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
        kids = " ".join(f"{3 + index * 3} 0 R" for index in range(count))
        obj(1, b"<< /Type /Catalog /Pages 2 0 R >>")
        obj(2, f"<< /Type /Pages /Kids [{kids}] /Count {count} >>".encode("ascii"))
        for index, (image, width_pt, height_pt) in enumerate(pages):
            page, content, picture = 3 + index * 3, 4 + index * 3, 5 + index * 3
            data = Path(image).read_bytes()[:65536]
            width, height, components = jpeg_info(data)
            size = os.path.getsize(image)
            width_text, height_text = f"{width_pt:.2f}", f"{height_pt:.2f}"
            obj(page, (f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {width_text} {height_text}] "
                       f"/Resources << /XObject << /Im0 {picture} 0 R >> >> /Contents {content} 0 R >>").encode("ascii"))
            drawing = f"q {width_text} 0 0 {height_text} 0 0 cm /Im0 Do Q".encode("ascii")
            obj(content, b"<< /Length " + str(len(drawing)).encode("ascii") + b" >>\nstream\n" + drawing + b"\nendstream")
            colorspace = "/DeviceRGB" if components == 3 else "/DeviceGray"
            obj(picture, (f"<< /Type /XObject /Subtype /Image /Width {width} /Height {height} "
                          f"/ColorSpace {colorspace} /BitsPerComponent 8 /Filter /DCTDecode "
                          f"/Length {size} >>").encode("ascii"), stream=image)
        start = output.tell()
        total = 3 + count * 3
        output.write(f"xref\n0 {total}\n0000000000 65535 f \n".encode("ascii"))
        for _, offset in sorted(offsets):
            output.write(f"{offset:010d} 00000 n \n".encode("ascii"))
        output.write(f"trailer\n<< /Size {total} /Root 1 0 R >>\nstartxref\n{start}\n%%EOF\n".encode("ascii"))


def run(command, deadline, env):
    timeout = deadline - time.monotonic()
    if timeout <= 0:
        raise RasterError(8)
    try:
        return subprocess.run(command, capture_output=True, timeout=timeout, env=env)
    except subprocess.TimeoutExpired:
        raise RasterError(8) from None
    except OSError:
        raise RasterError(3) from None


def page_count(pdf, deadline, env):
    done = run([os.environ.get("PDFINFO_PATH", "pdfinfo"), str(pdf)], deadline, env)
    match = re.search(rb"^Pages:\s+(\d+)\s*$", done.stdout, re.MULTILINE)
    if done.returncode != 0 or not match:
        raise RasterError(4)
    count = int(match[1])
    if count <= 0:
        raise RasterError(4)
    if count > MAX_PAGES:
        raise RasterError(5)
    return count


def page_sizes(pdf, count, deadline, env):
    """{page: (width_pt, height_pt)} as displayed, i.e. after /Rotate. Empty on any doubt."""
    done = run([os.environ.get("PDFINFO_PATH", "pdfinfo"), "-f", "1", "-l", str(count), str(pdf)], deadline, env)
    if done.returncode != 0:
        return {}
    sizes, rotations = {}, {}
    for match in re.finditer(rb"^Page\s+(\d+)\s+size:\s+([\d.]+)\s+x\s+([\d.]+)", done.stdout, re.MULTILINE):
        sizes[int(match[1])] = (float(match[2]), float(match[3]))
    for match in re.finditer(rb"^Page\s+(\d+)\s+rot:\s+(\d+)", done.stdout, re.MULTILINE):
        rotations[int(match[1])] = int(match[2]) % 360
    return {page: (height, width) if rotations.get(page) in (90, 270) else (width, height)
            for page, (width, height) in sizes.items()}


def workers():
    try:
        available = len(os.sched_getaffinity(0))
    except (AttributeError, OSError):
        available = os.cpu_count() or 1
    return max(1, min(2, available))


def rasterize(source, target, timeout_ms, max_bytes):
    deadline = time.monotonic() + timeout_ms / 1000
    env = {**os.environ, "LC_ALL": "C", "LANG": "C"}
    count = page_count(source, deadline, env)
    dpi = page_dpi(count)
    with tempfile.TemporaryDirectory(dir=Path(target).parent, prefix="raster-") as work:
        work = Path(work)
        parts = workers()
        size = -(-count // parts)
        processes = []
        try:
            for first in range(1, count + 1, size):
                last = min(count, first + size - 1)
                command = [os.environ.get("PDFTOPPM_PATH", "pdftoppm"), "-jpeg",
                           "-jpegopt", f"quality={JPEG_QUALITY},optimize=y", "-r", str(dpi),
                           "-f", str(first), "-l", str(last), str(source), str(work / "page")]
                try:
                    processes.append(subprocess.Popen(command, stdout=subprocess.DEVNULL,
                                                      stderr=subprocess.DEVNULL, env=env))
                except OSError:
                    raise RasterError(3) from None
            for process in processes:
                timeout = deadline - time.monotonic()
                if timeout <= 0:
                    raise RasterError(8)
                try:
                    if process.wait(timeout=timeout) != 0:
                        raise RasterError(4)
                except subprocess.TimeoutExpired:
                    raise RasterError(8) from None
        finally:
            for process in processes:
                if process.poll() is None:
                    process.kill()
                    process.wait()
        images = sorted(work.glob("page-*.jpg"), key=lambda item: int(item.stem.rsplit("-", 1)[-1]))
        if len(images) != count:
            raise RasterError(4)
        total = sum(item.stat().st_size for item in images)
        if total + count * 400 + 1024 > max_bytes:
            raise RasterError(7)
        sizes = page_sizes(source, count, deadline, env)
        pages = []
        for number, image in enumerate(images, 1):
            width, height, _ = jpeg_info(image.read_bytes()[:65536])
            # Pixel size at a known resolution is the fallback; pdfinfo gives the exact size.
            size = (width * 72 / dpi, height * 72 / dpi)
            exact = sizes.get(number)
            if exact and all(abs(a - b) <= 2 for a, b in zip(exact, size)):
                size = exact
            pages.append((image, size[0], size[1]))
        if time.monotonic() >= deadline:
            raise RasterError(8)
        partial = Path(target).with_name(Path(target).name + ".part")
        try:
            write_pdf(partial, pages)
            if partial.stat().st_size > max_bytes:
                raise RasterError(7)
            os.replace(partial, target)
        finally:
            try:
                partial.unlink()
            except OSError:
                pass
    return {"pages": count, "dpi": dpi, "bytes": Path(target).stat().st_size}


def main():
    if len(sys.argv) != 5:
        return 2
    try:
        result = rasterize(Path(sys.argv[1]), Path(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4]))
    except RasterError as error:
        print("raster_failed", file=sys.stderr)
        return error.code
    except (OSError, ValueError):
        print("raster_failed", file=sys.stderr)
        return 4
    print(json.dumps(result), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
