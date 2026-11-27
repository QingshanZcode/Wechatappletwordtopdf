const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const { normalizeQuality, readFontError } = require('../converter-service/quality');
const { parseQuality, serviceFailure } = require('../cloudfunctions/convert/validation');
const { qualityPresentation } = require('../miniprogram/utils/quality');
const { friendly, isCancel } = require('../miniprogram/utils/messages');

const sample = {
  engine: 'libreoffice', engineVersion: '7.4.7', sourceApplication: 'WPS Office',
  pdfPages: 4, sourcePageCountHint: 3, missingFonts: ['宋体', 'Calibri'],
  blankPageCandidates: [3], inspectionComplete: true, fontCheckComplete: true
};
const headers = (report) => ({ 'x-conversion-quality': Buffer.from(JSON.stringify(report)).toString('base64') });

test('quality diagnostics survive the HTTP header and cloud validation', () => {
  const report = normalizeQuality(sample);
  assert.deepEqual(report.warnings, ['font_substitution', 'page_count_differs', 'blank_page_candidates']);
  assert.deepEqual(parseQuality(headers(report)), report);
  const display = qualityPresentation(report);
  assert.equal(display.pageLabel, '4 页');
  assert.equal(display.qualityWarnings.length, 3);
  assert.match(display.qualityWarnings[1].text, /保存页数可能过时/);
  assert.match(display.qualityWarnings[2].text, /已保留/);
});

test('OnlyOffice quality reports and fallback source survive the cloud boundary', () => {
  const report = {
    engine: 'x2t', engineVersion: '8.3.1', fallbackFrom: null,
    missingFonts: [], blankPageCandidates: [], warnings: ['inspection_incomplete'],
    inspectionComplete: false, fontCheckComplete: false
  };
  assert.equal(parseQuality(headers(report)).engine, 'x2t');
  const fallback = parseQuality(headers({ ...report, engine: 'libreoffice', fallbackFrom: 'x2t' }));
  assert.equal(fallback.fallbackFrom, 'x2t');
});

test('the primary x2t engine is not described as a backup and LibreOffice fallback is disclosed', () => {
  const primary = normalizeQuality({
    engine: 'x2t', inspectionComplete: true, fontCheckComplete: true,
    missingFonts: [], blankPageCandidates: []
  });
  assert.deepEqual(qualityPresentation(primary).qualityWarnings, []);
  const fallback = normalizeQuality({
    engine: 'libreoffice', fallbackFrom: 'x2t',
    inspectionComplete: true, fontCheckComplete: true
  });
  assert.deepEqual(qualityPresentation(fallback).qualityWarnings, [
    { id: 'fallback', text: 'ONLYOFFICE 未能完成转换，本次已由 LibreOffice 备用引擎生成，请预览核对版式。' }
  ]);
  const incomplete = normalizeQuality({ engine: 'x2t', inspectionComplete: false, fontCheckComplete: false });
  assert.equal(qualityPresentation(incomplete).qualityWarnings[0].id, 'incomplete');
});

test('fallback wording requires LibreOffice output and an actual x2t fallback marker', () => {
  for (const engine of ['x2t', 'libreoffice']) {
    for (const fallbackFrom of [undefined, null, 'x2t', 'libreoffice', 'unknown']) {
      const quality = { engine, fallbackFrom, warnings: ['inspection_incomplete'] };
      const display = qualityPresentation(quality);
      const fallback = display.qualityWarnings.find((warning) => warning.id === 'fallback');
      assert.equal(Boolean(fallback), engine === 'libreoffice' && fallbackFrom === 'x2t');
      assert.ok(display.qualityWarnings.some((warning) => warning.id === 'incomplete'));
      if (engine === 'x2t') assert.ok(display.qualityWarnings.every((warning) => !warning.text.includes('备用')));
    }
  }
});

test('a real x2t quality report stays primary after normalization and cloud parsing', () => {
  const report = parseQuality(headers(normalizeQuality({
    engine: 'x2t', missingFonts: [], blankPageCandidates: [],
    inspectionComplete: false, fontCheckComplete: false
  })));
  assert.deepEqual(qualityPresentation(report).qualityWarnings, [
    { id: 'incomplete', text: '部分版式检查未完成，请预览确认页数、字体和空白页。' }
  ]);
});

test('quality input is bounded and strips unsafe text, page numbers and warning codes', () => {
  const report = normalizeQuality({
    ...sample, missingFonts: ['a\nb', 'a\nb', ...Array(100).fill('x'.repeat(100))],
    blankPageCandidates: [0, -1, 2, 2, 500, '3'], pdfPages: 4, sourcePageCountHint: -1
  });
  assert.deepEqual(report.blankPageCandidates, [2]);
  assert.equal(report.sourcePageCountHint, null);
  assert.equal(report.missingFonts[0], 'ab');
  assert.ok(report.missingFonts.every((font) => font.length <= 64));
  assert.deepEqual(parseQuality(headers({ ...report, warnings: ['arbitrary', 'font_substitution'] })).warnings, ['font_substitution']);
  assert.equal(parseQuality({ 'x-conversion-quality': 'bad!' }), null);
  assert.equal(parseQuality({ 'x-conversion-quality': 'a'.repeat(8193) }), null);
  assert.equal(parseQuality(headers({ engine: 'untrusted' })), null);
});

test('equal pages are not a fidelity guarantee and missing diagnostics remain backwards compatible', () => {
  const report = normalizeQuality({
    ...sample, sourcePageCountHint: 4, missingFonts: [], blankPageCandidates: []
  });
  assert.deepEqual(report.warnings, []);
  assert.deepEqual(qualityPresentation(report).qualityWarnings, []);
  assert.deepEqual(qualityPresentation(null), { pageLabel: '', qualityWarnings: [] });
  assert.equal(normalizeQuality(null), null);
  assert.equal(parseQuality(), null);
  assert.equal(serviceFailure({ response: { status: 409 } }).code, 2006);
});

test('large diagnostics fit the transport header budget with multibyte font names', () => {
  const report = normalizeQuality({
    ...sample, pdfPages: 100, missingFonts: Array.from({ length: 50 }, (_, index) => '字'.repeat(100) + index),
    blankPageCandidates: Array.from({ length: 100 }, (_, index) => index + 1)
  });
  assert.ok(headers(report)['x-conversion-quality'].length <= 8192);
});

test('strict font error JSON is decoded from Axios buffers, arraybuffers, strings and objects', () => {
  const value = { code: 6, missingFonts: ['华文黑体', '標楷體'] };
  const json = JSON.stringify(value);
  const bytes = Buffer.from(json);
  const arraybuffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  for (const data of [bytes, arraybuffer, json, value]) {
    const result = serviceFailure({ response: { status: 409, data } });
    assert.deepEqual(result, {
      code: 2006, missingFonts: value.missingFonts,
      msg: '服务端未安装以下字体：华文黑体、標楷體。请改用常见字体，或联系管理员补齐。'
    });
    assert.equal(friendly(result), result.msg);
  }
});

test('font rejection payloads are bounded and sanitized, with honest fallbacks for unknown fonts', () => {
  for (const data of [undefined, null, '{invalid json', Buffer.alloc(128 * 1024 + 1), []]) {
    const result = serviceFailure({ response: { status: 409, data } });
    assert.equal(result.code, 2006);
    assert.deepEqual(result.missingFonts, []);
    assert.match(result.msg, /无法确认/);
  }
  const result = serviceFailure({ response: { status: 409, data: {
    msg: 'Do not display arbitrary backend text',
    missingFonts: [' Arial\n', 'Arial', null, 123, '', ...Array.from({ length: 200 }, (_, index) => `Font ${index}`)]
  } } });
  assert.equal(result.missingFonts[0], 'Arial');
  assert.equal(result.missingFonts.length, 128);
  assert.ok(!result.msg.includes('arbitrary'));
  assert.equal(serviceFailure({ response: { status: 422, data: { missingFonts: ['Arial'] } } }).code, 2002);
});

test('font presentation lists more than three names and retains the generic strict message when no names are available', () => {
  const missingFonts = ['STHeiti', 'PMingLiU', 'MingLiU', 'DFKai-SB'];
  const display = qualityPresentation(normalizeQuality({ ...sample, missingFonts }));
  assert.equal(display.qualityWarnings[0].text,
    '服务端未安装以下字体：STHeiti、PMingLiU、MingLiU、DFKai-SB。请改用常见字体，或联系管理员补齐。');
  assert.match(friendly({ code: 2006 }), /严格字体检查已停止转换/);
  assert.match(friendly({ code: 2002, msg: 'untrusted override' }), /加密或损坏/);
});

test('font names containing cancellation words do not hide strict errors or change actual cancellation handling', () => {
  const message = '服务端未安装以下字体：Cancel Font、Abort Sans。请改用常见字体，或联系管理员补齐。';
  const failure = require('../miniprogram/utils/api').errorWithCode(2006, message);
  assert.equal(isCancel(failure), false);
  assert.equal(friendly(failure), message);
  assert.equal(isCancel({ errMsg: 'chooseMessageFile:fail cancel' }), true);
  assert.equal(isCancel(new Error('uploadFile:fail abort')), true);
});

test('font rejection diagnostics reject malformed, oversized and unrelated data without changing quality limits', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'font-errors-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const target = path.join(root, 'font-error.json');
  assert.equal(await readFontError(root), null);
  for (const data of ['{invalid', JSON.stringify({ code: 4, missingFonts: ['Arial'] }), ' '.repeat(128 * 1024 + 1)]) {
    await fs.writeFile(target, data);
    assert.equal(await readFontError(root), null);
  }
  const names = Array.from({ length: 128 }, (_, index) => '字'.repeat(90) + index);
  await fs.writeFile(target, JSON.stringify({ code: 6, missingFonts: names, fontCheckComplete: true }));
  assert.deepEqual(await readFontError(root), { missingFonts: names, fontCheckComplete: true });
});

test('image mode, LibreOffice-to-x2t fallback and page break normalization survive the report path', () => {
  const report = normalizeQuality({
    engine: 'x2t', fallbackFrom: 'libreoffice', outputMode: 'image', imageDpi: 150, pageBreaksNormalized: 2,
    pdfPages: 3, inspectionComplete: true, fontCheckComplete: true, missingFonts: [], blankPageCandidates: []
  });
  assert.equal(report.fallbackFrom, 'libreoffice');
  assert.equal(report.outputMode, 'image');
  assert.equal(report.imageDpi, 150);
  assert.equal(report.pageBreaksNormalized, 2);
  const parsed = parseQuality({ 'x-conversion-quality': Buffer.from(JSON.stringify(report)).toString('base64') });
  assert.deepEqual(parsed, report);
  const display = qualityPresentation(parsed);
  assert.equal(display.modeLabel, '图片版');
  assert.deepEqual(display.qualityWarnings.map((item) => item.id), ['image', 'switched']);
  assert.ok(display.qualityWarnings.every((warning) => !warning.text.includes('备用')));
  const standard = normalizeQuality({ engine: 'x2t', fallbackFrom: 'x2t', outputMode: 'vector', imageDpi: 9999, pageBreaksNormalized: -1 });
  for (const key of ['fallbackFrom', 'outputMode', 'imageDpi', 'pageBreaksNormalized']) assert.equal(Object.hasOwn(standard, key), false);
  assert.equal(normalizeQuality({ engine: 'libreoffice', outputMode: 'image', imageDpi: 9999 }).imageDpi, null);
  assert.equal(qualityPresentation(standard).modeLabel, '');
});
