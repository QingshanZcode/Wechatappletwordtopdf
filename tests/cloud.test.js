const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const validation = require('../cloudfunctions/convert/validation');
function harness(options = {}) {
  const tables = { conversions: new Map(), conversion_limits: new Map() };
  let counter = 0, posts = 0;
  const requests = [];
  const deleted = [], uploaded = [];
  const command = { gt: (value) => ({ gt: value }) };
  function collection(name) {
    const table = tables[name];
    return {
      doc: (id) => ({
        get: async () => ({ data: table.get(id) || null }),
        set: async ({ data }) => { table.set(id, { ...data, _id: id }); },
        update: async ({ data }) => { if (!table.has(id)) throw new Error('missing'); Object.assign(table.get(id), data); }
      }),
      add: async ({ data }) => { const _id = 'id' + (++counter); table.set(_id, { ...data, _id }); return { _id }; },
      where: (query) => {
        const matches = () => [...table.values()].filter((row) =>
          Object.entries(query).every(([key, value]) => value && value.gt ? row[key] > value.gt : row[key] === value));
        return {
          count: async () => ({ total: matches().length }),
          limit: (count) => ({ get: async () => ({ data: matches().slice(0, count) }) })
        };
      }
    };
  }
  let chain = Promise.resolve();
  const db = {
    collection, command, serverDate: () => new Date(),
    runTransaction: (callback) => {
      const current = chain.then(() => callback({ collection }));
      chain = current.catch(() => {});
      return current;
    }
  };
  const cloud = {
    DYNAMIC_CURRENT_ENV: 'env', init() {}, database: () => db, getWXContext: () => ({ OPENID: 'user123' }),
    downloadFile: async () => ({ fileContent: options.content || Buffer.from('word') }),
    uploadFile: async ({ cloudPath }) => {
      uploaded.push(cloudPath);
      return { fileID: 'cloud://env.bucket/' + cloudPath };
    },
    deleteFile: async ({ fileList }) => {
      deleted.push(...fileList);
      if (options.deleteFails) throw new Error('storage offline');
      return { fileList: fileList.map((fileID) => ({ fileID, status: 0 })) };
    }
  };
  const axios = { post: async (url, content, config) => {
    posts += 1;
    requests.push({ url, content, config });
    if (options.post) return options.post(url, content, config, posts);
    return { data: Buffer.from('%PDF-1.7 output') };
  } };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../cloudfunctions/convert/index.js'), 'utf8'), {
    require: (name) => name === 'wx-server-sdk' ? cloud : name === 'axios' ? axios : name === './validation' ? validation : require(name),
    module, exports: module.exports, process: { env: {
      CONVERTER_URL: 'https://converter.example/convert',
      CONVERTER_TOKEN: 'test-fixture-token-not-production-123456',
      ...(options.env || {})
    } },
    Buffer, URL, Date, console: { error() {}, warn() {} }
  });
  return { main: module.exports.main, tables, deleted, uploaded, requests, posts: () => posts };
}
const input = (suffix = 'abc123') => ({
  fileID: `cloud://env.bucket/uploads/user123/1720000000-${suffix}.docx`, fileName: '中文 表格😀.docx'
});
test('first conversion creates quota document, stores PDF and erases source reference', async () => {
  const h = harness();
  const result = await h.main(input());
  assert.equal(result.code, 0);
  assert.equal(result.data.pdfName, '中文 表格😀.pdf');
  const row = h.tables.conversions.get(result.data.id);
  assert.equal(row.status, 'success');
  assert.equal(row._openid, 'user123');
  assert.equal(row.sourceFileID, '');
  assert.ok(h.deleted.includes(input().fileID));
  assert.equal([...h.tables.conversion_limits.values()][0].leaseUntil, 0);
});
test('conversion failure keeps safe failure record and removes source', async () => {
  const h = harness({ post: () => { throw { response: { status: 422 } }; } });
  assert.equal((await h.main(input())).code, 2002);
  const row = [...h.tables.conversions.values()][0];
  assert.equal(row.status, 'failed');
  assert.equal(row.sourceFileID, '');
  assert.match(row.errMsg, /加密或损坏/);
});
test('failed source deletion retains file reference for scheduled cleanup', async () => {
  const h = harness({ deleteFails: true });
  const result = await h.main(input());
  assert.equal(result.code, 0);
  assert.equal(h.tables.conversions.get(result.data.id).sourceFileID, input().fileID);
});
test('quality report is stored with the PDF and returned to the client', async () => {
  const report = {
    engine: 'libreoffice', pdfPages: 4, sourcePageCountHint: 3,
    missingFonts: ['宋体'], blankPageCandidates: [], warnings: ['font_substitution', 'page_count_differs'],
    inspectionComplete: true, fontCheckComplete: true
  };
  const h = harness({ post: async () => ({
    data: Buffer.from('%PDF-1.7'),
    headers: { 'x-conversion-quality': Buffer.from(JSON.stringify(report)).toString('base64') }
  }) });
  const result = await h.main(input());
  assert.equal(result.code, 0);
  assert.equal(result.data.quality.pdfPages, 4);
  assert.deepEqual(h.tables.conversions.get(result.data.id).quality, result.data.quality);
});
test('strict font rejection is not reported as document corruption', async () => {
  const h = harness({ post: () => { throw { response: { status: 409 } }; } });
  assert.equal((await h.main(input())).code, 2006);
  assert.equal([...h.tables.conversions.values()][0].errCode, 2006);
});
test('strict rejection preserves font names in the result, saved failure and repeated request without uploading', async () => {
  const missingFonts = ['华文黑体', '標楷體'];
  const h = harness({ post: () => {
    throw { response: { status: 409, data: Buffer.from(JSON.stringify({ code: 6, missingFonts })) } };
  } });
  const event = { ...input(), clientRequestId: 'font-rejection-request-123' };
  const result = await h.main(event);
  assert.equal(result.code, 2006);
  assert.deepEqual(result.missingFonts, missingFonts);
  assert.equal(result.msg, '服务端未安装以下字体：华文黑体、標楷體。请改用常见字体，或联系管理员补齐。');
  const row = [...h.tables.conversions.values()][0];
  assert.equal(row.status, 'failed');
  assert.equal(row.errCode, 2006);
  assert.equal(row.errMsg, result.msg);
  assert.deepEqual(row.missingFonts, missingFonts);
  assert.equal(row.pdfFileID, '');
  assert.equal(row.sourceFileID, '');
  assert.equal(h.uploaded.length, 0);
  assert.deepEqual(await h.main(event), result);
  assert.equal(h.posts(), 1);
});
test('foreign source rejected before cloud download, conversion and deletion', async () => {
  const h = harness();
  assert.equal((await h.main({ ...input(), fileID: input().fileID.replace('user123', 'someone') })).code, 1004);
  assert.equal(h.posts(), 0);
  assert.equal(h.deleted.length, 0);
});
test('converter engine environment is forwarded only when recognized', async () => {
  const selected = harness({ env: { CONVERTER_ENGINE: 'x2t' } });
  assert.equal((await selected.main(input())).code, 0);
  assert.equal(selected.requests[0].config.headers['X-Convert-Engine'], 'x2t');
  const ignored = harness({ env: { CONVERTER_ENGINE: 'unknown' } });
  assert.equal((await ignored.main({ ...input(), engine: 'x2t' })).code, 0);
  assert.equal(ignored.requests[0].config.headers['X-Convert-Engine'], 'x2t');
  const chosen = harness({ env: { CONVERTER_ENGINE: 'x2t' } });
  assert.equal((await chosen.main({ ...input(), engine: 'libreoffice' })).code, 0);
  assert.equal(chosen.requests[0].config.headers['X-Convert-Engine'], 'libreoffice');
  const bogus = harness({ env: { CONVERTER_ENGINE: 'x2t' } });
  assert.equal((await bogus.main({ ...input(), engine: 'word' })).code, 0);
  assert.equal(bogus.requests[0].config.headers['X-Convert-Engine'], 'x2t');
  const invalid = harness({ env: { CONVERTER_ENGINE: 'unknown' } });
  assert.equal((await invalid.main(input())).code, 0);
  assert.equal(Object.hasOwn(invalid.requests[0].config.headers, 'X-Convert-Engine'), false);
  const padded = harness({ env: { CONVERTER_ENGINE: ' x2t  ' } });
  assert.equal((await padded.main(input())).code, 0);
  assert.equal(padded.requests[0].config.headers['X-Convert-Engine'], 'x2t');
});
test('image output mode is forwarded only when requested', async () => {
  const image = harness();
  assert.equal((await image.main({ ...input(), outputMode: 'image' })).code, 0);
  assert.equal(image.requests[0].config.headers['X-Output-Mode'], 'image');
  for (const outputMode of [undefined, 'standard', 'IMAGE', { mode: 'image' }]) {
    const standard = harness();
    assert.equal((await standard.main({ ...input(), outputMode })).code, 0);
    assert.equal(Object.hasOwn(standard.requests[0].config.headers, 'X-Output-Mode'), false);
  }
});
test('image PDF failures use a dedicated code and whitelisted message', async () => {
  for (const [status, reason, pattern] of [
    [422, 'raster_too_many_pages', /300 页/], [504, 'raster_timeout', /超时/],
    [503, 'raster_unavailable', /不可用/], [422, '<script>', /图片版 PDF 生成失败/]
  ]) {
    const h = harness({ post: () => {
      throw { response: { status, data: Buffer.from(JSON.stringify({ code: 2007, reason, msg: 'internal detail' })) } };
    } });
    const result = await h.main({ ...input(), outputMode: 'image' });
    assert.equal(result.code, 2007);
    assert.match(result.msg, pattern);
    assert.doesNotMatch(result.msg, /internal detail|script/);
    assert.equal([...h.tables.conversions.values()][0].errCode, 2007);
  }
  const plain = harness({ post: () => { throw { response: { status: 504, data: Buffer.from('not json') } }; } });
  assert.equal((await plain.main(input())).code, 2001);
});
test('paragraph edits are applied before PDF conversion and convert as docx', async () => {
  const editedDocx = Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4]);
  const h = harness({
    post: async (url, content, config, count) => {
      if (count === 1) {
        assert.match(url, /\/docx\/apply$/);
        assert.equal(config.headers['Content-Type'], 'application/json');
        const payload = JSON.parse(JSON.stringify(content));
        assert.equal(payload.fileExt, 'docx');
        assert.equal(Buffer.from(payload.base64, 'base64').toString(), 'word');
        return { data: editedDocx };
      }
      assert.match(url, /\/convert$/);
      assert.equal(config.headers['X-File-Ext'], 'docx');
      assert.deepEqual(content, editedDocx);
      return { data: Buffer.from('%PDF-1.7') };
    }
  });
  const result = await h.main({ ...input(), paragraphEdits: [{ index: 0, text: '改好了' }] });
  assert.equal(result.code, 0);
  assert.equal(h.posts(), 2);
});
test('21st attempt rejected even after conversion history was deleted', async () => {
  const h = harness();
  for (let i = 0; i < 20; i += 1) assert.equal((await h.main(input(i.toString(36).padStart(6, '0')))).code, 0);
  h.tables.conversions.clear();
  assert.equal((await h.main(input('next21'))).code, 1005);
  assert.equal(h.posts(), 20);
});
test('concurrent same-user conversion rejected without deleting active source', async () => {
  let finish;
  const h = harness({ post: () => new Promise((resolve) => { finish = resolve; }) });
  const active = h.main(input());
  for (let i = 0; i < 20 && !finish; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await h.main(input())).code, 1005);
  assert.equal(h.deleted.length, 0);
  finish({ data: Buffer.from('%PDF-1.7') });
  assert.equal((await active).code, 0);
});
