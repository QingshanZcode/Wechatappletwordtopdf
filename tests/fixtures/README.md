# Pagination fidelity fixtures

These ten synthetic documents cover Chinese prose, bilingual prose, nested
tables, square-wrapped anchored images, columns, headers and footers, true
footnotes, different odd/even headers, repeating table headers, and mixed
portrait/landscape sections. Prose fixtures paginate naturally, without manual
page breaks.

The saved DOCX files are immutable Microsoft Word baselines, not LibreOffice
golden outputs. `manifest.json` records the Word version/build, capture time,
DOCX hashes, expected pages, and hashes of independently exported Word PDFs.
The reference PDFs for this capture stay in `.qa/fidelity-word-reference-v4/`; they are not needed
by tests. Saved `docProps/app.xml` Pages must also agree with the manifest.

## Run

`npm test` includes `tests/fidelity.test.js`. It uses the production persistent
UNO worker with strict fonts, separately counts the actual PDF with `pdfinfo`,
and asserts exact page equality and zero normalized `quality.js` warnings.
Missing dependencies fail the test; there is no mock, tolerance, silent skip,
or automatic baseline update. Per-run PDFs and reports stay in isolated
`.qa/fidelity-*` directories for diagnosis.

Use the converter's Python (with `import uno` support), LibreOffice, and
Poppler. On Windows, for example:

```powershell
$env:CONVERTER_PYTHON = "D:\LibreOffice\program\python.exe"
$env:SOFFICE_PATH = "D:\LibreOffice\program\soffice.exe"
# Set PDFINFO_PATH/PDFTOPPM_PATH if Poppler is not already on PATH.
npm.cmd test
```

On Linux, install the service's Dockerfile dependencies and fonts, then use
`CONVERTER_PYTHON=/usr/bin/python3`. A plain Python virtual environment without
UNO is not sufficient. Run again inside the production Linux environment
before deployment: a passing Windows run does not certify a different
LibreOffice version or font installation.

## Deliberate recapture

1. Run `scripts/build-fidelity-fixtures.py` with Python containing python-docx
   and Pillow. It writes drafts only, under `.qa/fidelity-drafts/`.
2. On a machine with licensed Microsoft Word, run
   `scripts/save-fidelity-word-baselines.ps1`. Use a new `-FixtureDir`; the
   script refuses to overwrite existing baselines. Word repaginates, saves
   DOCX metadata, exports reference PDFs, and checks their page counts.
3. Review all Word and converter pages and the resulting manifest before
   intentionally replacing baselines. Never accept converter output as the
   source of expected pages or remove failing samples to make a run green.

Equal page counts and no diagnostic warnings do not prove identical line
breaks, object positions, or visual layout. This is a pagination regression
guard for these synthetic samples, not the separate 20-real-document review.
