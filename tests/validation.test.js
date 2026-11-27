const test = require('node:test');
const assert = require('node:assert/strict');
const { validateInput, validateParagraphEdits, serviceFailure } = require('../cloudfunctions/convert/validation');
const { formatSize, formatTime, remainDays } = require('../miniprogram/utils/format');
const file = require('../miniprogram/utils/file');
const { isCancel } = require('../miniprogram/utils/messages');
const { MAX_FILENAME_LENGTH } = require('../miniprogram/config');
const own = 'cloud://environment.bucket/uploads/user123/1720000000-abc123.docx';
test('conversion ownership requires exact user directory and generated filename', () => {
  assert.equal(validateInput({ fileID: own, fileName: '中文 报告.docx' }, 'user123').pdfName, '中文 报告.pdf');
  for (const id of [
    own.replace('user123/', 'other/'), own.replace('uploads/', 'pdfs/'),
    own + '/extra', own.replace('1720000000-abc123.docx', '../user123/1720000000-abc123.docx'),
    'cloud://environment.bucket/x/uploads/user123/1720000000-abc123.docx'
  ]) assert.equal(validateInput({ fileID: id, fileName: 'test.docx' }, 'user123').code, 1004);
});
test('unsupported files, malformed parameters, extension mismatch and empty identity', () => {
  assert.equal(validateInput({ fileID: own, fileName: 'a.txt' }, 'user123').code, 1002);
  assert.equal(validateInput({ fileID: own, fileName: 'a.doc' }, 'user123').code, 1004);
  assert.equal(validateInput({ fileID: own, fileName: 'a'.repeat(201) }, 'user123').code, 1001);
  assert.equal(validateInput({ fileID: own, fileName: 'a\0.docx' }, 'user123').code, 1001);
  assert.equal(validateInput({ fileID: own, fileName: 'a.docx' }, '').code, 1004);
  assert.equal(validateInput({ fileID: own, fileName: 'a.DOCX' }, 'user123').ext, 'docx');
});
test('paragraph edit validation bounds count, index, text, and control characters', () => {
  assert.equal(validateParagraphEdits([{ index: 0, text: '可编辑\n含\t换行和制表符' }]), true);
  assert.equal(validateParagraphEdits([{ index: -1, text: 'x' }]), false);
  assert.equal(validateParagraphEdits([{ index: Number.MAX_SAFE_INTEGER + 1, text: 'x' }]), false);
  assert.equal(validateParagraphEdits([{ index: 0, text: 'bad\u0001' }]), false);
  assert.equal(validateParagraphEdits([{ index: 0, text: 'x'.repeat(5001) }]), false);
  assert.equal(validateParagraphEdits(Array.from({ length: 201 }, (_, index) => ({ index, text: '' }))), false);
});
test('HTTP failures map to friendly conversion codes', () => {
  assert.equal(serviceFailure({ code: 'ECONNABORTED' }).code, 2001);
  for (const status of [415, 422]) assert.equal(serviceFailure({ response: { status } }).code, 2002);
  for (const status of [401, 503]) assert.equal(serviceFailure({ response: { status } }).code, 2003);
  assert.equal(serviceFailure({ response: { status: 504 } }).code, 2001);
});
test('safe filenames preserve Unicode without splitting emoji or escaping cache directories', () => {
  assert.equal(file.safeName('中文 😀 文档.pdf'), '中文 😀 文档.pdf');
  assert.equal(file.safeName('../a:b\\c.pdf'), '_a_b_c.pdf');
  const long = file.safeName('😀'.repeat(100) + '.pdf');
  assert.equal(Array.from(long).length, Math.floor(MAX_FILENAME_LENGTH / 2) + 4);
  assert.ok(!long.includes('\ufffd'));
  const mixed = file.safeName('a' + '😀'.repeat(100));
  assert.ok(mixed.length <= MAX_FILENAME_LENGTH + 4);
  assert.ok(!/[\uD800-\uDBFF]\.pdf$/.test(mixed), 'does not split a surrogate pair');
  assert.equal(file.safeName('.pdf'), '文档.pdf');
});
test('display formatters handle empty and invalid values', () => {
  assert.equal(formatSize(10485760), '10.00 MB');
  assert.equal(formatSize(NaN), '0 B');
  assert.equal(formatTime('invalid'), '--');
  assert.equal(formatTime(new Date(2026, 9, 1, 9, 5)), '2026-10-01 09:05');
  assert.equal(remainDays(new Date(Date.now() - 1)), 0);
  assert.equal(isCancel({ errMsg: 'chooseMessageFile:fail cancel' }), true);
});
test('file picker cancellation is quiet and 11MB fails before upload', async () => {
  global.wx = { chooseMessageFile: (options) => options.fail({ errMsg: 'chooseMessageFile:fail cancel' }) };
  assert.equal(await file.chooseWord(), null);
  wx.chooseMessageFile = (options) => options.success({ tempFiles: [{ name: '中文.docx', path: 'temp', size: 11 * 1024 * 1024 }] });
  await assert.rejects(file.chooseWord(), { code: 1003 });
  wx.chooseMessageFile = (options) => options.success({ tempFiles: [{ name: '报告.DOCX', path: 'temp', size: 100 }] });
  assert.equal((await file.chooseWord()).ext, 'docx');
});
