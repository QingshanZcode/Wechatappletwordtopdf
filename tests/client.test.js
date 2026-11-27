const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
function pageHarness(fileName, dependencies, wx = {}) {
  let definition;
  const app = { globalData: { cloudReady: true } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../miniprogram/pages', fileName, `${fileName}.js`), 'utf8'), {
    require: (name) => dependencies[name] || require(path.resolve(__dirname, '../miniprogram/pages', fileName, name)),
    Page: (value) => { definition = value; },
    wx, getApp: () => app, setTimeout, clearTimeout, Map, Set
  });
  const page = { ...definition, data: { ...definition.data } };
  page.setData = (value) => Object.assign(page.data, value);
  page.onLoad();
  return { page, app };
}
test('double taps start only one picker/upload/conversion', async () => {
  let picks = 0, uploads = 0, converts = 0;
  let resolvePicker;
  const { page } = pageHarness('index', {
    '../../utils/api': {
      getOpenid: async () => 'user',
      call: async (name) => {
        if (name === 'api') return { status: 'idle' };
        converts += 1;
        return { id: 'record', pdfName: 'a.pdf', pdfFileID: 'cloud://pdf', pdfSize: 100, duration: 500 };
      }
    },
    '../../utils/file': {
      isPC: () => false, pruneLocalPdfs() {},
      chooseWord: () => { picks += 1; return new Promise((resolve) => { resolvePicker = resolve; }); },
      uploadWord: async () => { uploads += 1; return { fileID: 'source' }; }
    }
  });
  const first = page.choose();
  await page.choose();
  resolvePicker({ name: 'a.docx', size: 100, path: 'temp', ext: 'docx' });
  await first;
  assert.equal(picks, 1);
  assert.equal(uploads, 1);
  assert.equal(converts, 1);
  assert.equal(page.data.status, 'done');
});

test('selected file hands off from picker lock to conversion flow', async () => {
  let uploads = 0;
  let converts = 0;
  const { page } = pageHarness('index', {
    '../../utils/api': {
      getOpenid: async () => 'user',
      call: async (name) => {
        if (name === 'api') return { status: 'idle' };
        assert.equal(name, 'convert');
        converts += 1;
        return { id: 'record', pdfName: 'a.pdf', pdfFileID: 'cloud://pdf', pdfSize: 100, duration: 500 };
      }
    },
    '../../utils/file': {
      isPC: () => false, pruneLocalPdfs() {},
      chooseWord: async () => ({ name: 'a.docx', size: 100, path: 'temp', ext: 'docx' }),
      uploadWord: async () => { uploads += 1; return { fileID: 'source' }; }
    }
  });
  await page.choose();
  assert.equal(uploads, 1);
  assert.equal(converts, 1);
  assert.equal(page.data.status, 'done');
  assert.equal(page._busy, false);
});
test('primary x2t conversion results are never shown as backup results on the result page', async (t) => {
  for (const fallbackFrom of [undefined, 'x2t', 'libreoffice']) {
    await t.test(`x2t output with fallbackFrom=${fallbackFrom}`, async () => {
      const { page } = pageHarness('index', {
        '../../utils/api': {
          getOpenid: async () => 'user',
          call: async (name) => name === 'api' ? { status: 'idle' } : {
            id: 'record', pdfName: 'a.pdf', pdfFileID: 'cloud://pdf', pdfSize: 100, duration: 500,
            quality: { engine: 'x2t', fallbackFrom, warnings: ['inspection_incomplete'] }
          }
        },
        '../../utils/file': {
          isPC: () => false, pruneLocalPdfs() {},
          uploadWord: async () => ({ fileID: 'source' })
        }
      });
      page._selected = { name: 'a.docx', size: 100, path: 'temp', ext: 'docx' };
      await page.convertSelected();
      assert.equal(page.data.status, 'done');
      assert.ok(page.data.result.qualityWarnings.every((warning) => !warning.text.includes('备用')));
      assert.equal(page.data.result.qualityWarnings[0].id, 'incomplete');
      page.onUnload();
    });
  }
});

test('resumed results use the actual output engine rather than the requested engine', () => {
  const { page } = pageHarness('index', {
    '../../utils/api': { call: async () => ({ status: 'idle' }) },
    '../../utils/file': { isPC: () => false, pruneLocalPdfs() {} }
  });
  for (const engine of ['x2t', 'libreoffice']) {
    page.applyConversionResult({
      id: 'record', pdfSize: 100, duration: 500,
      quality: { engine, fallbackFrom: 'x2t', warnings: [] }
    });
    assert.equal(page.data.status, 'done');
    const fallbacks = page.data.result.qualityWarnings.filter((warning) => warning.id === 'fallback');
    assert.equal(fallbacks.length, engine === 'libreoffice' ? 1 : 0);
  }
  page.onUnload();
});

test('conversion error leaves retryable state and clears busy flag', async () => {
  let calls = 0;
  const { page } = pageHarness('index', {
    '../../utils/api': {
      getOpenid: async () => 'user',
      call: async (name) => {
        if (name === 'api') return { status: 'idle' };
        calls += 1;
        throw { code: 2002 };
      }
    },
    '../../utils/file': {
      isPC: () => false, pruneLocalPdfs() {}, uploadWord: async () => ({ fileID: 'source' })
    }
  });
  page._selected = { name: '加密.docx', size: 100, path: 'temp', ext: 'docx' };
  await page.convertSelected();
  assert.equal(page.data.status, 'error');
  assert.equal(page._busy, false);
  assert.match(page.data.errorMessage, /加密或损坏/);
  await page.convertSelected();
  assert.equal(calls, 2);
});
test('strict font failure displays named fonts, including cancellation words, without a PDF result', async () => {
  const failure = require('../cloudfunctions/convert/validation').serviceFailure({
    response: { status: 409, data: Buffer.from(JSON.stringify({
      code: 6, missingFonts: ['华文黑体', '標楷體', 'Cancel Font', 'Abort Sans']
    })) }
  });
  const { page } = pageHarness('index', {
    '../../utils/api': {
      getOpenid: async () => 'user',
      call: async (name) => {
        if (name === 'api') return { status: 'idle' };
        throw require('../miniprogram/utils/api').errorWithCode(failure.code, failure.msg);
      }
    },
    '../../utils/file': {
      isPC: () => false, pruneLocalPdfs() {}, uploadWord: async () => ({ fileID: 'source' })
    }
  });
  page._selected = { name: '缺失字体.docx', size: 100, path: 'temp', ext: 'docx' };
  await page.convertSelected();
  assert.equal(page.data.status, 'error');
  assert.equal(page._busy, false);
  assert.equal(page.data.errorMessage, failure.msg);
  assert.equal(page.data.result, null);
});
test('unload aborts in-progress upload and prevents page updates', async () => {
  let finishUpload;
  let aborted = false;
  let conversions = 0;
  let deletes = 0;
  const { page } = pageHarness('index', {
    '../../utils/api': {
      getOpenid: async () => 'user',
      call: async (name) => {
        if (name === 'api') return { status: 'idle' };
        conversions += 1;
      }
    },
    '../../utils/file': {
      isPC: () => false, pruneLocalPdfs() {},
      uploadWord: (_path, _ext, _user, _progress, task) => {
        task({ abort: () => { aborted = true; } });
        return new Promise((resolve) => { finishUpload = resolve; });
      },
      invoke: async () => { deletes += 1; }
    }
  }, { cloud: {} });
  page._selected = { name: 'a.docx', size: 100, path: 'temp', ext: 'docx' };
  const converting = page.convertSelected();
  await new Promise((resolve) => setImmediate(resolve));
  page.onUnload();
  finishUpload({ fileID: 'source' });
  await converting;
  assert.equal(aborted, true);
  assert.equal(conversions, 0);
  assert.equal(deletes, 1);
});
test('late history response cannot overwrite a newer refresh', async () => {
  const pending = [];
  const { page } = pageHarness('history', {
    '../../utils/api': { call: () => new Promise((resolve) => pending.push(resolve)) }
  });
  page.setData({ configured: true });
  const older = page.load(true);
  const newer = page.load(true);
  pending[1]({ list: [{ _id: 'new', pdfSize: 100, createdAt: new Date(), expireAt: new Date(Date.now() + 86400000) }], hasMore: false });
  await newer;
  pending[0]({ list: [{ _id: 'old' }], hasMore: false });
  await older;
  assert.equal(page.data.list[0]._id, 'new');
  assert.equal(page.data.loading, false);
});
test('download cache uses separate paths for same-name PDFs and deduplicates downloads', async () => {
  const modulePath = require.resolve('../miniprogram/utils/file');
  delete require.cache[modulePath];
  const file = require(modulePath);
  const stored = new Set();
  let downloads = 0;
  const manager = {
    access: ({ path, success, fail }) => stored.has(path) ? success({}) : fail({}),
    mkdir: ({ dirPath, success }) => { stored.add(dirPath); success({}); },
    unlink: ({ filePath, success }) => { stored.delete(filePath); success({}); },
    copyFile: ({ destPath, success }) => { stored.add(destPath); success({}); }
  };
  global.wx = {
    env: { USER_DATA_PATH: '/user' },
    getFileSystemManager: () => manager,
    cloud: { downloadFile: ({ success }) => { downloads += 1; setImmediate(() => success({ tempFilePath: '/temp' })); } }
  };
  const [first, same] = await Promise.all([file.downloadPdf('cloud://a', '报告.pdf'), file.downloadPdf('cloud://a', '报告.pdf')]);
  const second = await file.downloadPdf('cloud://b', '报告.pdf');
  assert.equal(first, same);
  assert.notEqual(first, second);
  assert.equal(downloads, 2);
  assert.equal(await file.downloadPdf('cloud://a', '报告.pdf'), first);
  assert.equal(downloads, 2);
  await file.clearCached('cloud://a');
  assert.ok(!stored.has(first));
});
test('chosen engine and output mode are persisted and sent with the conversion', async () => {
  const storage = new Map();
  const previousWx = global.wx;
  global.wx = {
    getStorageSync: (key) => storage.get(key),
    setStorageSync: (key, value) => storage.set(key, value),
    removeStorageSync: (key) => storage.delete(key)
  };
  try {
    const calls = [];
    const { page } = pageHarness('index', {
      '../../utils/api': {
        getOpenid: async () => 'user',
        call: async (name, data) => {
          if (name === 'api') return { status: 'idle' };
          calls.push(data);
          return { id: 'r', pdfName: 'a.pdf', pdfFileID: 'cloud://pdf', pdfSize: 100, duration: 500,
            quality: { engine: 'libreoffice', pdfPages: 2, warnings: [], outputMode: 'image', imageDpi: 200 } };
        }
      },
      '../../utils/file': {
        isPC: () => false, pruneLocalPdfs() {},
        chooseWord: async () => ({ name: 'a.docx', size: 100, path: 'temp', ext: 'docx' }),
        uploadWord: async () => ({ fileID: 'source' })
      }
    }, global.wx);
    assert.equal(page.data.engine, '');
    assert.equal(page.data.outputMode, 'standard');
    const pick = (field, value) => page.selectOption({ currentTarget: { dataset: { field, value } } });
    pick('outputMode', 'image');
    pick('engine', 'libreoffice');
    pick('engine', 'word');
    pick('other', 'x2t');
    assert.equal(page.data.engine, '');
    pick('engine', 'libreoffice');
    assert.deepEqual(storage.get('convertOptions'), { engine: 'libreoffice', outputMode: 'image' });
    await page.choose();
    assert.equal(calls[0].engine, 'libreoffice');
    assert.equal(calls[0].outputMode, 'image');
    assert.equal(page.data.result.modeLabel, '图片版');
    assert.ok(page.data.result.qualityWarnings.some((item) => item.id === 'image'));
    page.reset();
    pick('outputMode', 'standard');
    pick('engine', '');
    await page.choose();
    assert.equal(Object.hasOwn(calls[1], 'engine'), false);
    assert.equal(Object.hasOwn(calls[1], 'outputMode'), false);
  } finally { global.wx = previousWx; }
});
test('conversion options fall back safely when storage is unavailable or tampered', () => {
  const options = require('../miniprogram/utils/options');
  const previousWx = global.wx;
  try {
    global.wx = { getStorageSync: () => { throw new Error('denied'); }, setStorageSync: () => { throw new Error('full'); } };
    assert.deepEqual(options.readOptions(), { engine: '', outputMode: 'standard' });
    assert.deepEqual(options.saveOptions({ engine: 'x2t', outputMode: 'image' }), { engine: 'x2t', outputMode: 'image' });
    global.wx = { getStorageSync: () => ({ engine: '<x>', outputMode: 'pdf/a' }) };
    assert.deepEqual(options.readOptions(), { engine: '', outputMode: 'standard' });
    assert.deepEqual(options.convertParams({ engine: 'x2t', outputMode: 'image' }), { engine: 'x2t', outputMode: 'image' });
    assert.deepEqual(options.convertParams(null), {});
  } finally { global.wx = previousWx; }
});
