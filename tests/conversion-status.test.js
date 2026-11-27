const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { errors, text } = require('../miniprogram/utils/messages');
const fastConfig = {
  SLOW_CONVERSION_MS: 60000, CONVERSION_POLL_INTERVAL_MS: 1,
  CONVERSION_POLL_TIMEOUT_MS: 2000, CONVERSION_MISSING_GRACE_MS: 20
};
function indexPage(api, file = {}) {
  let definition;
  const app = { globalData: { cloudReady: true } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../miniprogram/pages/index/index.js'), 'utf8'), {
    require: (name) => ({
      '../../utils/api': { errorWithCode: (code, msg) => Object.assign(new Error(msg), { code, msg }), ...api },
      '../../utils/file': { isPC: () => false, pruneLocalPdfs() {}, uploadWord: async () => ({ fileID: 'source' }), ...file },
      '../../config': fastConfig
    })[name] || require(path.resolve(__dirname, '../miniprogram/pages/index', name)),
    Page: (value) => { definition = value; },
    wx: {}, getApp: () => app, setTimeout, clearTimeout
  });
  const page = { ...definition, data: { ...definition.data } };
  const history = [];
  page.setData = (value) => { history.push({ ...value }); Object.assign(page.data, value); };
  page.onLoad();
  return { page, history };
}
const selected = { name: 'a.docx', size: 100, path: 'temp', ext: 'docx' };

test('lost convert response with no cloud record stops polling and allows a fresh retry', async () => {
  let statusCalls = 0;
  const { page } = indexPage({
    getOpenid: async () => 'user',
    call: async (name, data) => {
      if (name === 'convert') throw Object.assign(new Error('timeout'), { code: -1, transient: true });
      if (data.action === 'active') return { status: 'idle' };
      statusCalls += 1;
      return { status: 'pending' };
    }
  });
  page._selected = selected;
  await page.convertSelected();
  assert.equal(page.data.status, 'error');
  assert.equal(page.data.pending, false);
  assert.equal(page.data.errorMessage, errors[2005]);
  assert.equal(page._pendingRequestId, '');
  assert.equal(page._busy, false);
  assert.ok(statusCalls > 0);
});

test('cloud stages drive the conversion progress while convert is running', async () => {
  const stages = ['downloading', 'converting', 'saving'];
  let finish;
  const { page, history } = indexPage({
    getOpenid: async () => 'user',
    call: (name, data) => {
      if (name === 'convert') return new Promise((resolve) => { finish = resolve; });
      if (data.action === 'active') return Promise.resolve({ status: 'idle' });
      const stage = stages.shift() || 'saving';
      if (!stages.length) setTimeout(() => finish({ id: 'r', pdfName: 'a.pdf', pdfFileID: 'cloud://pdf', pdfSize: 10, duration: 900 }), 5);
      return Promise.resolve({ status: 'processing', stage });
    }
  });
  page._selected = selected;
  await page.convertSelected();
  const texts = history.map((item) => item.convertingText).filter(Boolean);
  assert.ok(texts.includes(text.stages.converting));
  assert.ok(texts.includes(text.stages.saving));
  const percents = history.map((item) => item.convertProgress).filter((value) => typeof value === 'number' && value > 0);
  assert.deepEqual(percents, [...percents].sort((a, b) => a - b), 'progress never moves backwards');
  assert.equal(page.data.status, 'done');
  assert.equal(page._stageTimer, null);
});

function apiFunction(record) {
  const updates = [];
  const query = (where) => ({
    orderBy: () => query(where),
    limit: () => ({ get: async () => ({ data: record ? [record] : [] }) }),
    update: async ({ data }) => {
      updates.push({ where, data });
      if (record && record._id === where._id && record.status === where.status) Object.assign(record, data);
    }
  });
  const db = { command: { gt: (value) => ({ gt: value }) }, collection: () => ({ where: query }) };
  const cloud = { DYNAMIC_CURRENT_ENV: 'env', init() {}, database: () => db, getWXContext: () => ({ OPENID: 'user123' }) };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../cloudfunctions/api/index.js'), 'utf8'), {
    require: (name) => name === 'wx-server-sdk' ? cloud : require(name),
    module, exports: module.exports, Date, console: { error() {} }
  });
  return { main: module.exports.main, updates };
}
const requestId = 'abcdefghijklmnop1234';

test('processing record older than the convert timeout is reported and stored as failed', async () => {
  const record = { _id: 'r1', requestId, status: 'processing', stage: 'converting', createdAt: new Date(Date.now() - 120000) };
  const h = apiFunction(record);
  const result = await h.main({ action: 'conversionStatus', requestId });
  assert.equal(result.data.status, 'failed');
  assert.equal(result.data.code, 2001);
  assert.equal(record.status, 'failed');
  assert.equal(JSON.stringify(h.updates[0].where), JSON.stringify({ _id: 'r1', status: 'processing' }));
});

test('fresh processing record exposes its stage', async () => {
  const h = apiFunction({ _id: 'r1', requestId, status: 'processing', stage: 'saving', createdAt: new Date() });
  const result = await h.main({ action: 'conversionStatus', requestId });
  assert.equal(result.data.status, 'processing');
  assert.equal(result.data.stage, 'saving');
  assert.equal(h.updates.length, 0);
});
test('background completion returns the same quality report as direct conversion', async () => {
  const quality = { engine: 'libreoffice', pdfPages: 4, warnings: ['page_count_differs'] };
  const h = apiFunction({
    _id: 'r1', requestId, status: 'success', createdAt: new Date(),
    expireAt: new Date(Date.now() + 86400000), pdfFileID: 'cloud://pdf', quality
  });
  const result = await h.main({ action: 'conversionStatus', requestId });
  assert.equal(result.data.status, 'success');
  assert.equal(result.data.quality.pdfPages, 4);
});
