const test = require('node:test')
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const { outline } = require('../converter-service/docx-text')

const windowsOffice = 'D:/LibreOffice/program/soffice.com'
const office = process.env.LIBREOFFICE_PATH ||
  (process.platform === 'win32' && require('node:fs').existsSync(windowsOffice) ? windowsOffice : 'soffice')
const available = process.platform === 'win32'
  ? require('node:fs').existsSync(office)
  : spawnSync('which', [office], { encoding: 'utf8' }).status === 0

test('legacy DOC is converted to a readable DOCX in an isolated profile', { skip: !available }, async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'legacy-docx-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const source = path.join(__dirname, 'fixtures', 'chinese-long.docx')
  const profile = path.join(dir, 'source-profile')
  const generated = spawnSync(office, [
    '--headless', `-env:UserInstallation=${new URL(`file:///${profile.replace(/\\/g, '/')}`).toString()}`,
    '--convert-to', 'doc', '--outdir', dir, source
  ], { windowsHide: true, timeout: 30000, encoding: 'utf8' })
  assert.equal(generated.status, 0, generated.stderr)
  const legacyPath = path.join(dir, 'chinese-long.doc')
  assert.ok((await fs.stat(legacyPath)).isFile())

  const outputDir = path.join(dir, 'converted')
  const outputProfile = path.join(dir, 'output-profile')
  const python = process.env.CONVERTER_PYTHON || (process.platform === 'win32' ? 'python' : 'python3')
  const script = path.join(__dirname, '../converter-service/legacy-to-docx.py')
  const converted = spawnSync(python, [script, legacyPath, outputDir, outputProfile], {
    windowsHide: true, timeout: 30000, encoding: 'utf8',
    env: { ...process.env, LIBREOFFICE_PATH: office }
  })
  assert.equal(converted.status, 0, converted.stderr)
  const docxPath = path.join(outputDir, 'chinese-long.docx')
  const result = await outline(await fs.readFile(docxPath))
  assert.ok(result.paragraphs.length > 0)
})
