"""Convert a legacy Word document to DOCX in an isolated LibreOffice profile."""

import os
from pathlib import Path
import subprocess
import sys


def main():
    source = Path(sys.argv[1]).resolve()
    output_dir = Path(sys.argv[2]).resolve()
    profile = Path(sys.argv[3]).resolve()
    output_dir.mkdir(parents=True, exist_ok=True)
    profile.mkdir(parents=True, exist_ok=True)
    office = os.environ.get("LIBREOFFICE_PATH", "soffice")
    command = [
        office, "--headless", f"-env:UserInstallation={profile.as_uri()}",
        "--convert-to", "docx", "--outdir", str(output_dir), str(source),
    ]
    try:
        result = subprocess.run(command, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=14, check=False)
    except (OSError, subprocess.TimeoutExpired):
        return 3
    target = output_dir / f"{source.stem}.docx"
    if result.returncode != 0 or not target.is_file():
        return 4
    with target.open("rb") as document:
        if document.read(4) != b"PK\x03\x04":
            return 4
    return 0


if __name__ == "__main__":
    sys.exit(main())
