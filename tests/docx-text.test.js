const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const { outline, apply } = require('../converter-service/docx-text')

const fixture = (name) => fs.readFile(path.join(__dirname, 'fixtures', name))

test('docx outline extracts body paragraphs while excluding table paragraphs', async () => {
  const result = await outline(await fixture('nested-tables.docx'))
  assert.ok(result.paragraphs.length > 0)
  assert.ok(result.paragraphs.every((paragraph) => paragraph.editable && !/table/i.test(paragraph.reason)))
  assert.equal(result.truncated, false)
})

test('docx apply edits text and returns a readable zip package', async () => {
  const original = await fixture('chinese-long.docx')
  const before = await outline(original)
  assert.ok(before.paragraphs.length > 0)
  const output = await apply(original, [{ index: 0, text: '中文修改后文本 ' }])
  const after = await outline(output)
  assert.equal(after.paragraphs[0].text, '中文修改后文本 ')
  assert.equal(after.paragraphs.length, before.paragraphs.length)
})

test('docx editing rejects malformed archives and attempts to edit read-only content', async () => {
  await assert.rejects(outline(Buffer.from('not-a-zip')), { status: 422 })
  const result = await outline(await fixture('wrapped-image.docx'))
  const readOnly = result.paragraphs.find((paragraph) => !paragraph.editable)
  if (readOnly) {
    await assert.rejects(apply(await fixture('wrapped-image.docx'), [{ index: readOnly.index, text: 'blocked' }]), { status: 1001 })
  }
})
