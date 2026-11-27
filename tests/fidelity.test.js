const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const { OfficePool } = require('../converter-service/office-pool');
const { readQuality, readFontError } = require('../converter-service/quality');

const execute = promisify(execFile);
const root = path.resolve(__dirname, '..');
const fixtures = path.join(__dirname, 'fixtures');
const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const requiredCoverage = [
  'chinese-long', 'bilingual', 'nested-tables', 'wrapped-image', 'columns',
  'headers-footers', 'footnotes', 'odd-even', 'table-pagination', 'landscape-sections'
];

test('Word pagination fidelity through the real persistent UNO worker', { timeout: 600000 }, async (t) => {
  const manifest = JSON.parse(await fs.readFile(path.join(fixtures, 'manifest.json'), 'utf8'));
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.baseline.application, 'Microsoft Word');
  assert.ok(manifest.fixtures.length >= 8 && manifest.fixtures.length <= 10);
  const names = manifest.fixtures.map((item) => item.file);
  assert.equal(new Set(names).size, names.length);
  assert.deepEqual((await fs.readdir(fixtures)).filter((name) => name.endsWith('.docx')).sort(), [...names].sort());
  for (const item of manifest.fixtures) {
    assert.equal(path.basename(item.file), item.file);
    assert.match(item.file, /^[a-z0-9-]+\.docx$/);
    assert.ok(Number.isInteger(item.pages) && item.pages > 0);
    assert.match(item.sha256, /^[a-f0-9]{64}$/);
    assert.match(item.referencePdfSha256, /^[a-f0-9]{64}$/);
    assert.equal(sha256(await fs.readFile(path.join(fixtures, item.file))), item.sha256,
      `${item.file}: saved Word baseline changed; recapture deliberately, never from converter output`);
  }

  const python = process.env.CONVERTER_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  const pdfinfo = process.env.PDFINFO_PATH || 'pdfinfo';
  const options = { windowsHide: true, encoding: 'utf8', timeout: 15000, maxBuffer: 1024 * 1024 };
  try {
    await execute(python, ['-c', 'import uno'], options);
    await execute(pdfinfo, ['-v'], options);
    await execute(process.env.PDFTOPPM_PATH || 'pdftoppm', ['-v'], options);
    await execute(process.env.SOFFICE_PATH || 'soffice', ['--version'], options);
  } catch (error) {
    assert.fail(`Fidelity tests require UNO Python, LibreOffice and Poppler (no silent skip). `
      + `Set CONVERTER_PYTHON/SOFFICE_PATH/PDFINFO_PATH/PDFTOPPM_PATH. ${error.message}`);
  }
  const inspected = JSON.parse((await execute(python, [
    path.join(__dirname, 'fidelity_inspect.py'), ...names.map((name) => path.join(fixtures, name))
  ], options)).stdout);
  const coverage = new Set();
  for (const item of manifest.fixtures) {
    const source = inspected.find((value) => value.file === item.file);
    assert.ok(source, item.file);
    assert.equal(source.pages, item.pages, `${item.file}: saved app.xml Pages must match independent Word baseline`);
    assert.match(source.application, /Microsoft.*Word/i);
    for (const feature of item.coverage) {
      assert.ok(source.features.includes(feature), `${item.file}: missing actual OOXML structure ${feature}`);
      coverage.add(feature);
    }
    if (item.coverage.includes('chinese-long') || item.coverage.includes('bilingual')) {
      assert.equal(source.manualPageBreaks, 0, `${item.file}: prose must exercise natural pagination`);
      assert.ok(source.pages > 1, `${item.file}: prose must overflow a page`);
    }
  }
  for (const feature of requiredCoverage) assert.ok(coverage.has(feature), `Missing fixture coverage: ${feature}`);

  const qa = path.join(root, '.qa');
  await fs.mkdir(qa, { recursive: true });
  const output = await fs.mkdtemp(path.join(qa, 'fidelity-'));
  t.diagnostic(`Outputs retained for diagnosis: ${output}`);
  const children = [];
  const pool = new OfficePool({
    size: 1, python, root: path.join(output, 'workers'),
    spawnWorker: (profile) => {
      const child = spawn(python, [
        path.join(root, 'converter-service', 'render.py'), '--serve', '--profile', profile
      ], { detached: process.platform !== 'win32', windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      let stderr = '';
      child.stderr.on('data', (chunk) => { stderr = (stderr + chunk.toString()).slice(-4096); });
      const closed = new Promise((resolve) => {
        child.once('close', resolve);
        child.once('error', resolve);
      });
      children.push({ closed, stderr: () => stderr });
      return child;
    }
  });
  t.after(async () => {
    await pool.close();
    let timer;
    try {
      await Promise.race([
        Promise.all(children.map((child) => child.closed)),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('UNO worker failed to exit')), 10000); })
      ]);
    } finally { clearTimeout(timer); }
  });

  for (const item of manifest.fixtures) {
    await t.test(item.file, { timeout: 120000 }, async (caseTest) => {
      const inputPath = path.join(fixtures, item.file);
      const before = sha256(await fs.readFile(inputPath));
      caseTest.after(async () => {
        assert.equal(sha256(await fs.readFile(inputPath)), before, 'Conversion must not mutate fixture baselines');
      });
      const jobDir = path.join(output, path.basename(item.file, '.docx'));
      await fs.mkdir(jobDir);
      try {
        await pool.execute({ inputPath, jobDir, timeoutMs: 90000, blankPagePolicy: 'auto', requireExactFonts: true });
      } catch (error) {
        caseTest.diagnostic(JSON.stringify({
          fontError: await readFontError(jobDir), stderr: children.map((child) => child.stderr())
        }));
        throw error;
      }
      const pdf = path.join(jobDir, 'input.pdf');
      assert.equal((await fs.readFile(pdf)).subarray(0, 5).toString(), '%PDF-');
      const result = await execute(pdfinfo, [pdf], options);
      const count = /^Pages:\s+(\d+)\s*$/m.exec(result.stdout);
      assert.ok(count, `pdfinfo did not report pages: ${result.stdout}`);
      const actualPages = Number(count[1]);
      const expectedPages = inspected.find((source) => source.file === item.file).pages;
      const quality = await readQuality(jobDir);
      caseTest.diagnostic(JSON.stringify({ expectedPages, actualPages, quality }));
      assert.equal(actualPages, expectedPages, 'PDF pages must equal saved docProps/app.xml Pages exactly (tolerance 0)');
      assert.ok(quality, 'quality.json must exist and normalize successfully');
      assert.equal(quality.sourcePageCountHint, expectedPages);
      assert.equal(quality.pdfPages, actualPages);
      assert.equal(quality.inspectionComplete, true);
      assert.equal(quality.fontCheckComplete, true);
      assert.deepEqual(quality.warnings, [], 'No quality warnings are allowed');
    });
  }
});
