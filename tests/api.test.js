const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

function harness() {
  const calls = []
  const downloads = []
  const uploads = []
  const cloud = {
    DYNAMIC_CURRENT_ENV: 'env',
    init() {},
    getWXContext: () => ({ OPENID: 'user123' }),
    database: () => ({
      command: { gt: (value) => ({ gt: value }) },
      collection: () => ({ where: () => ({ limit: () => ({ get: async () => ({ data: [] }) }) }) })
    }),
    downloadFile: async ({ fileID }) => {
      downloads.push(fileID)
      return { fileContent: Buffer.from('word bytes') }
    },
    uploadFile: async (item) => {
      uploads.push(item)
      return { fileID: `cloud://env.bucket/${item.cloudPath}` }
    }
  }
  const axios = { post: async (...args) => {
    calls.push(args)
    return args[0].endsWith('/outline')
      ? { data: { paragraphs: [{ index: 0, text: 'Hello', editable: true, reason: '' }], truncated: false } }
      : { data: Buffer.from([0x50, 0x4b, 0x03, 0x04, 1]) }
  } }
  const module = { exports: {} }
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../cloudfunctions/api/index.js'), 'utf8'), {
    require: (name) => name === 'wx-server-sdk' ? cloud : name === 'axios' ? axios : require(name),
    module, exports: module.exports,
    process: { env: { CONVERTER_URL: 'https://converter.example/convert', CONVERTER_TOKEN: 'test-fixture-token-not-production-123456' } },
    Buffer, URL, Date, console: { error() {} }
  })
  return { main: module.exports.main, calls, downloads, uploads }
}

const owned = 'cloud://env.bucket/uploads/user123/1720000000-abc123.docx'

test('documentOpen enforces ownership and calls the outline endpoint', async () => {
  const h = harness()
  const result = await h.main({ action: 'documentOpen', fileID: owned })
  assert.equal(result.code, 0)
  assert.equal(result.data.paragraphs[0].text, 'Hello')
  assert.match(h.calls[0][0], /\/docx\/outline$/)
  assert.equal(h.calls[0][2].headers['X-File-Ext'], 'docx')
  assert.deepEqual(h.downloads, [owned])
  const foreign = await h.main({ action: 'documentOpen', fileID: owned.replace('user123', 'other') })
  assert.equal(foreign.code, 1004)
  assert.equal(h.calls.length, 1)
})

test('documentSave validates edits and uploads a new owned docx', async () => {
  const h = harness()
  const bad = await h.main({ action: 'documentSave', fileID: owned, paragraphEdits: [{ index: -1, text: 'x' }] })
  assert.equal(bad.code, 1001)
  assert.equal(h.downloads.length, 0)
  const result = await h.main({
    action: 'documentSave', fileID: owned, fileName: 'report.docx',
    paragraphEdits: [{ index: 0, text: 'Updated' }]
  })
  assert.equal(result.code, 0)
  assert.match(result.data.fileID, /^cloud:\/\/env\.bucket\/uploads\/user123\//)
  assert.equal(result.data.fileName, 'report.docx')
  assert.match(h.calls[0][0], /\/docx\/apply$/)
  assert.equal(JSON.parse(JSON.stringify(h.calls[0][1])).fileExt, 'docx')
  assert.equal(h.uploads.length, 1)
})
