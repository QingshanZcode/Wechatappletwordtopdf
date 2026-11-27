const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const { createApp, tokenMatches, validMagic } = require('../converter-service/server');
const { ConversionQueue, QueueError } = require('../converter-service/queue');
const TOKEN = 'unit-test-only-token-not-for-production';
const word = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]);
async function waitForJobsToClear(root) {
  for (let attempt = 0; attempt < 100 && (await fs.readdir(root)).length; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.deepEqual(await fs.readdir(root), []);
}
test('constant time token comparison and magic validation', () => {
  assert.equal(tokenMatches(TOKEN, TOKEN), true);
  assert.equal(tokenMatches('wrong', TOKEN), false);
  assert.equal(tokenMatches('', ''), false);
  assert.equal(validMagic(word, 'docx'), true);
  assert.equal(validMagic(Buffer.from('text'), 'docx'), false);
});
test('queue caps concurrency and queue length and releases exactly once', async () => {
  const queue = new ConversionQueue(1, 1, 1000);
  const first = await queue.acquire();
  const waiting = queue.acquire();
  await assert.rejects(queue.acquire(), { status: 503 });
  first(); first();
  const second = await waiting;
  assert.equal(queue.active, 1);
  second();
  assert.equal(queue.active, 0);
});
test('queue cancellation and waiting deadline do not consume slots', async () => {
  const queue = new ConversionQueue(1, 2, 20);
  const release = await queue.acquire();
  const controller = new AbortController();
  const waiting = queue.acquire(controller.signal);
  controller.abort();
  await assert.rejects(waiting, { status: 499 });
  await assert.rejects(queue.acquire(), { status: 503 });
  assert.equal(queue.pending.length, 0);
  release();
});
test('HTTP auth, extension, magic, PDF output and failure cleanup', async (t) => {
  const tempRoot = path.resolve('.qa/http-jobs');
  await fs.mkdir(tempRoot, { recursive: true });
  let executions = 0;
  const app = createApp({
    token: TOKEN, tempRoot, defaultEngine: 'libreoffice',
    execute: async ({ jobDir }) => {
      executions += 1;
      if (executions === 2) throw Object.assign(new Error('超时'), { status: 504 });
      await fs.writeFile(path.join(jobDir, 'input.pdf'), '%PDF-1.7\nmock-output');
      await fs.writeFile(path.join(jobDir, 'quality.json'), JSON.stringify({
        engine: 'libreoffice', pdfPages: 3, sourcePageCountHint: 2,
        missingFonts: ['宋体'], blankPageCandidates: [2], inspectionComplete: true, fontCheckComplete: true
      }));
    }
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = (headers = {}, body = word) => fetch(`${base}/convert`, {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-File-Ext': 'docx', 'X-Convert-Token': TOKEN, ...headers }, body
  });
  assert.equal((await fetch(base + '/health')).status, 200);
  assert.equal((await request({ 'X-Convert-Token': 'wrong' })).status, 401);
  assert.equal((await request({ 'X-File-Ext': 'txt' })).status, 400);
  assert.equal((await request({}, Buffer.from('txt renamed docx'))).status, 415);
  const response = await request();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/pdf');
  const quality = JSON.parse(Buffer.from(response.headers.get('x-conversion-quality'), 'base64').toString('utf8'));
  assert.equal(quality.pdfPages, 3);
  assert.deepEqual(quality.warnings, ['font_substitution', 'page_count_differs', 'blank_page_candidates']);
  assert.ok((await response.text()).startsWith('%PDF'));
  assert.equal((await request()).status, 504);
  // HTTP 响应可能早于 finally，等一次事件循环再检查目录。
  for (let i = 0; i < 20 && (await fs.readdir(tempRoot)).length; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(await fs.readdir(tempRoot), []);
});
test('invalid blank page policy fails at startup', () => {
  assert.throws(() => createApp({ token: TOKEN, blankPagePolicy: 'delete-all' }), /BLANK_PAGE_POLICY/);
});
test('strict font failures return 409 with every font name, never a PDF, and release the queue', async (t) => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'font-http-'));
  t.after(() => fs.rm(tempRoot, { recursive: true, force: true }));
  const previous = process.env.REQUIRE_EXACT_FONTS;
  process.env.REQUIRE_EXACT_FONTS = 'true';
  t.after(() => {
    if (previous === undefined) delete process.env.REQUIRE_EXACT_FONTS;
    else process.env.REQUIRE_EXACT_FONTS = previous;
  });
  const queue = new ConversionQueue(1, 1, 1000);
  const missingFonts = ['STHeiti', 'PMingLiU', 'MingLiU', 'DFKai-SB'];
  let executions = 0;
  const app = createApp({
    token: TOKEN, tempRoot, queue, defaultEngine: 'libreoffice',
    execute: async ({ jobDir, requireExactFonts }) => {
      assert.equal(requireExactFonts, true);
      executions += 1;
      if (executions === 1) {
        await fs.writeFile(path.join(jobDir, 'font-error.json'),
          JSON.stringify({ code: 6, missingFonts, fontCheckComplete: true }));
      }
      throw new QueueError(409, '原文档字体缺失或无法确认，严格字体检查已停止转换');
    }
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const request = () => fetch(`http://127.0.0.1:${server.address().port}/convert`, {
    method: 'POST', headers: {
      'Content-Type': 'application/octet-stream', 'X-File-Ext': 'docx', 'X-Convert-Token': TOKEN
    }, body: word
  });
  const response = await request();
  assert.equal(response.status, 409);
  assert.match(response.headers.get('content-type'), /application\/json/);
  assert.equal(response.headers.get('x-conversion-quality'), null);
  assert.deepEqual(await response.json(), {
    code: 6, missingFonts, fontCheckComplete: true,
    msg: '服务端未安装以下字体：STHeiti、PMingLiU、MingLiU、DFKai-SB。请改用常见字体，或联系管理员补齐。'
  });
  const unknown = await request();
  assert.equal(unknown.status, 409);
  assert.deepEqual(await unknown.json(), {
    code: 6, missingFonts: [], fontCheckComplete: false,
    msg: '原文档字体缺失或无法确认，严格字体检查已停止转换'
  });
  for (let i = 0; i < 20 && queue.active; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(queue.active, 0);
  assert.deepEqual(await fs.readdir(tempRoot), []);
});

test('engine selection uses x2t, ignores unknown engines, and falls back on x2t unavailability', async (t) => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'engine-http-'));
  t.after(() => fs.rm(tempRoot, { recursive: true, force: true }));
  const previousBase = process.env.ONLYOFFICE_SOURCE_BASE_URL;
  const calls = [];
  const app = createApp({
    token: TOKEN, tempRoot, defaultEngine: 'libreoffice',
    execute: async ({ jobDir }) => {
      calls.push('libreoffice');
      await fs.writeFile(path.join(jobDir, 'input.pdf'), '%PDF-1.7\nlo');
      await fs.writeFile(path.join(jobDir, 'quality.json'), JSON.stringify({
        engine: 'libreoffice', inspectionComplete: true, fontCheckComplete: true
      }));
    },
    executeX2t: async ({ jobDir }) => {
      calls.push('x2t');
      if (calls.length === 1) throw new QueueError(503, '转换引擎不可用');
      await fs.writeFile(path.join(jobDir, 'input.pdf'), '%PDF-1.7\nx2t');
    }
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  process.env.ONLYOFFICE_SOURCE_BASE_URL = `https://127.0.0.1:${server.address().port}`;
  t.after(() => {
    if (previousBase === undefined) delete process.env.ONLYOFFICE_SOURCE_BASE_URL;
    else process.env.ONLYOFFICE_SOURCE_BASE_URL = previousBase;
  });
  const request = (headers = {}) => fetch(`http://127.0.0.1:${server.address().port}/convert`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream', 'X-File-Ext': 'docx', 'X-Convert-Token': TOKEN, ...headers },
    body: word
  });
  const fallback = await request({ 'X-Convert-Engine': 'x2t' });
  assert.equal(fallback.status, 200);
  const fallbackQuality = JSON.parse(Buffer.from(fallback.headers.get('x-conversion-quality'), 'base64').toString('utf8'));
  assert.equal(fallbackQuality.fallbackFrom, 'x2t');
  assert.deepEqual(calls, ['x2t', 'libreoffice']);
  calls.length = 0;
  assert.equal((await request({ 'X-Convert-Engine': 'unknown' })).status, 200);
  assert.deepEqual(calls, ['libreoffice']);
  await waitForJobsToClear(tempRoot);
});

test('x2t timeouts do not fall back to LibreOffice', async (t) => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'engine-timeout-'));
  t.after(() => fs.rm(tempRoot, { recursive: true, force: true }));
  const previousBase = process.env.ONLYOFFICE_SOURCE_BASE_URL;
  process.env.ONLYOFFICE_SOURCE_BASE_URL = 'https://converter.example';
  t.after(() => {
    if (previousBase === undefined) delete process.env.ONLYOFFICE_SOURCE_BASE_URL;
    else process.env.ONLYOFFICE_SOURCE_BASE_URL = previousBase;
  });
  let loCalls = 0;
  const app = createApp({
    token: TOKEN, tempRoot, defaultEngine: 'libreoffice',
    execute: async () => { loCalls += 1; },
    executeX2t: async () => { throw new QueueError(504, '转换超时'); }
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/convert`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream', 'X-File-Ext': 'docx',
      'X-Convert-Token': TOKEN, 'X-Convert-Engine': 'x2t'
    },
    body: word
  });
  assert.equal(response.status, 504);
  assert.equal(loCalls, 0);
  await waitForJobsToClear(tempRoot);
});

test('disabled x2t requests use the default engine without calling its executor', async (t) => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'engine-disabled-'));
  t.after(() => fs.rm(tempRoot, { recursive: true, force: true }));
  let x2tCalls = 0;
  const app = createApp({
    token: TOKEN, tempRoot, enabledEngines: 'libreoffice',
    execute: async ({ jobDir }) => fs.writeFile(path.join(jobDir, 'input.pdf'), '%PDF-1.7\nlo'),
    executeX2t: async () => { x2tCalls += 1; }
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/convert`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream', 'X-File-Ext': 'docx',
      'X-Convert-Token': TOKEN, 'X-Convert-Engine': 'x2t'
    },
    body: word
  });
  assert.equal(response.status, 200);
  assert.equal(x2tCalls, 0);
  await waitForJobsToClear(tempRoot);
});

test('LibreOffice unavailability can fall back to x2t within the request budget', async (t) => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'engine-reverse-fallback-'));
  t.after(() => fs.rm(tempRoot, { recursive: true, force: true }));
  const previousBase = process.env.ONLYOFFICE_SOURCE_BASE_URL;
  process.env.ONLYOFFICE_SOURCE_BASE_URL = 'https://converter.example';
  t.after(() => {
    if (previousBase === undefined) delete process.env.ONLYOFFICE_SOURCE_BASE_URL;
    else process.env.ONLYOFFICE_SOURCE_BASE_URL = previousBase;
  });
  let x2tCalls = 0;
  const app = createApp({
    token: TOKEN, tempRoot, defaultEngine: 'libreoffice',
    execute: async () => { throw new QueueError(503, 'LibreOffice unavailable'); },
    executeX2t: async ({ jobDir }) => {
      x2tCalls += 1;
      await fs.writeFile(path.join(jobDir, 'input.pdf'), '%PDF-1.7\nx2t');
      await fs.writeFile(path.join(jobDir, 'quality.json'), JSON.stringify({
        engine: 'x2t', inspectionComplete: false, fontCheckComplete: false
      }));
    }
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/convert`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream', 'X-File-Ext': 'docx',
      'X-Convert-Token': TOKEN
    },
    body: word
  });
  assert.equal(response.status, 200);
  assert.equal(x2tCalls, 1);
  const report = JSON.parse(Buffer.from(response.headers.get('x-conversion-quality'), 'base64').toString('utf8'));
  assert.equal(report.engine, 'x2t');
  await waitForJobsToClear(tempRoot);
});

test('x2t failure followed by strict-font rejection logs both engines without losing font error semantics', async (t) => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'engine-font-diagnostic-'));
  t.after(() => fs.rm(tempRoot, { recursive: true, force: true }));
  const previousBase = process.env.ONLYOFFICE_SOURCE_BASE_URL;
  process.env.ONLYOFFICE_SOURCE_BASE_URL = 'https://converter.example';
  t.after(() => {
    if (previousBase === undefined) delete process.env.ONLYOFFICE_SOURCE_BASE_URL;
    else process.env.ONLYOFFICE_SOURCE_BASE_URL = previousBase;
  });
  const logs = [];
  const app = createApp({
    token: TOKEN, tempRoot, defaultEngine: 'libreoffice', requireExactFonts: true,
    log: (entry) => logs.push(entry),
    executeX2t: async () => {
      throw Object.assign(new QueueError(503, 'private URL and token must not be logged'), {
        reason: 'onlyoffice_invalid_token', onlyofficeCode: -8
      });
    },
    execute: async ({ jobDir, requireExactFonts }) => {
      assert.equal(requireExactFonts, true);
      await fs.writeFile(path.join(jobDir, 'font-error.json'),
        JSON.stringify({ code: 6, missingFonts: ['STHeiti'], fontCheckComplete: true }));
      throw new QueueError(409, 'strict fonts refused');
    }
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/convert`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream', 'X-File-Ext': 'docx',
      'X-Convert-Token': TOKEN, 'X-Convert-Engine': 'x2t'
    },
    body: word
  });
  assert.equal(response.status, 409);
  assert.deepEqual((await response.json()).missingFonts, ['STHeiti']);
  await waitForJobsToClear(tempRoot);
  assert.equal(logs[0].event, 'engine_attempt_failed');
  assert.equal(logs[0].engine, 'x2t');
  assert.equal(logs[0].reason, 'onlyoffice_invalid_token');
  assert.equal(logs[0].onlyofficeCode, -8);
  const completed = logs.find((entry) => entry.event === 'conversion_finished');
  assert.equal(completed.code, 409);
  assert.equal(completed.engine, 'libreoffice');
  assert.equal(completed.requestedEngine, 'x2t');
  assert.equal(completed.fallbackFrom, 'x2t');
  const text = JSON.stringify(logs);
  for (const secret of [TOKEN, tempRoot, 'STHeiti', 'converter.example', 'private URL']) {
    assert.equal(text.includes(secret), false, `Must not log ${secret}`);
  }
});

test('x2t-only diagnostic mode never replaces an OnlyOffice failure with LibreOffice font errors', async (t) => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'engine-onlyoffice-only-'));
  t.after(() => fs.rm(tempRoot, { recursive: true, force: true }));
  const previousBase = process.env.ONLYOFFICE_SOURCE_BASE_URL;
  process.env.ONLYOFFICE_SOURCE_BASE_URL = 'https://converter.example';
  t.after(() => {
    if (previousBase === undefined) delete process.env.ONLYOFFICE_SOURCE_BASE_URL;
    else process.env.ONLYOFFICE_SOURCE_BASE_URL = previousBase;
  });
  let loCalls = 0;
  const logs = [];
  const app = createApp({
    token: TOKEN, tempRoot, enabledEngines: 'x2t', defaultEngine: 'x2t',
    log: (entry) => logs.push(entry),
    execute: async () => { loCalls += 1; throw new QueueError(409, 'font rejection'); },
    executeX2t: async () => {
      throw Object.assign(new QueueError(503, 'OnlyOffice unavailable'), {
        reason: 'onlyoffice_source_download_failed', onlyofficeCode: -4
      });
    }
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/convert`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream', 'X-File-Ext': 'docx',
      'X-Convert-Token': TOKEN, 'X-Convert-Engine': 'x2t'
    },
    body: word
  });
  assert.equal(response.status, 503);
  assert.equal(loCalls, 0);
  await waitForJobsToClear(tempRoot);
  assert.equal(logs[0].onlyofficeCode, -4);
  assert.equal(logs[0].sourceDownloads, 0);
  const completed = logs.find((entry) => entry.event === 'conversion_finished');
  assert.equal(completed.engine, 'x2t');
  assert.equal(completed.code, 503);
  assert.equal(completed.fallbackFrom, undefined);
});

async function primaryEngineHarness(t, options) {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'x2t-primary-'));
  const previousBase = process.env.ONLYOFFICE_SOURCE_BASE_URL;
  const previousDefault = process.env.DEFAULT_ENGINE;
  process.env.ONLYOFFICE_SOURCE_BASE_URL = 'https://converter.example';
  delete process.env.DEFAULT_ENGINE;
  const logs = [];
  const queue = new ConversionQueue(1, 2, 1000);
  const x2tQueue = new ConversionQueue(1, 2, 1000);
  const app = createApp({
    token: TOKEN, tempRoot, queue, x2tQueue, log: (entry) => logs.push(entry),
    ...options
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await waitForJobsToClear(tempRoot);
    await fs.rm(tempRoot, { recursive: true, force: true });
    if (previousBase === undefined) delete process.env.ONLYOFFICE_SOURCE_BASE_URL;
    else process.env.ONLYOFFICE_SOURCE_BASE_URL = previousBase;
    if (previousDefault === undefined) delete process.env.DEFAULT_ENGINE;
    else process.env.DEFAULT_ENGINE = previousDefault;
  });
  const request = (engine, signal) => fetch(`http://127.0.0.1:${server.address().port}/convert`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream', 'X-File-Ext': 'docx', 'X-Convert-Token': TOKEN,
      ...(engine ? { 'X-Convert-Engine': engine } : {})
    },
    body: word, signal
  });
  return { request, logs, queue, x2tQueue, tempRoot };
}

test('the default primary engine is x2t while explicit LibreOffice selection stays available', async (t) => {
  const calls = [];
  const h = await primaryEngineHarness(t, {
    executeX2t: async ({ jobDir }) => {
      calls.push('x2t');
      await fs.writeFile(path.join(jobDir, 'input.pdf'), '%PDF-1.7\nprimary');
      await fs.writeFile(path.join(jobDir, 'quality.json'), JSON.stringify({ engine: 'x2t' }));
    },
    execute: async ({ jobDir }) => {
      calls.push('libreoffice');
      await fs.writeFile(path.join(jobDir, 'input.pdf'), '%PDF-1.7\nbackup');
    }
  });
  for (const engine of [undefined, 'unknown']) {
    const response = await h.request(engine);
    assert.equal(response.status, 200);
    const report = JSON.parse(Buffer.from(response.headers.get('x-conversion-quality'), 'base64').toString('utf8'));
    assert.equal(report.engine, 'x2t');
    assert.equal(report.fallbackFrom, undefined);
    await response.arrayBuffer();
    await waitForJobsToClear(h.tempRoot);
  }
  const response = await h.request('libreoffice');
  assert.equal(response.status, 200);
  await response.arrayBuffer();
  await waitForJobsToClear(h.tempRoot);
  assert.deepEqual(calls, ['x2t', 'x2t', 'libreoffice']);
});

test('x2t as DEFAULT_ENGINE falls back once to LibreOffice on service or conversion failure', async (t) => {
  for (const failure of [
    new QueueError(503, 'service unavailable'),
    Object.assign(new QueueError(422, 'conversion failed'), { reason: 'onlyoffice_conversion_failed', onlyofficeCode: -3 })
  ]) {
    await t.test(`fallback for ${failure.status}`, async (subtest) => {
      const calls = [];
      const h = await primaryEngineHarness(subtest, {
        defaultEngine: 'x2t',
        executeX2t: async ({ jobDir }) => {
          calls.push('x2t');
          await fs.writeFile(path.join(jobDir, 'quality.json'), JSON.stringify({ engine: 'x2t' }));
          await fs.writeFile(path.join(jobDir, 'input.pdf'), '%PDF-1.7\nstale-output');
          throw failure;
        },
        execute: async ({ jobDir }) => {
          calls.push('libreoffice');
          for (const name of ['input.pdf', 'quality.json']) {
            await assert.rejects(fs.access(path.join(jobDir, name)), { code: 'ENOENT' });
          }
          await fs.writeFile(path.join(jobDir, 'input.pdf'), '%PDF-1.7\nbackup-output');
          await fs.writeFile(path.join(jobDir, 'quality.json'),
            JSON.stringify({ engine: 'libreoffice', inspectionComplete: true, fontCheckComplete: true }));
        }
      });
      const response = await h.request();
      assert.equal(response.status, 200);
      assert.match(await response.text(), /backup-output/);
      const report = JSON.parse(Buffer.from(response.headers.get('x-conversion-quality'), 'base64').toString('utf8'));
      assert.equal(report.engine, 'libreoffice');
      assert.equal(report.fallbackFrom, 'x2t');
      await waitForJobsToClear(h.tempRoot);
      assert.equal(h.queue.active, 0);
      assert.equal(h.x2tQueue.active, 0);
      assert.deepEqual(calls, ['x2t', 'libreoffice']);
      const finished = h.logs.find((entry) => entry.event === 'conversion_finished');
      assert.equal(finished.fallbackFrom, 'x2t');
    });
  }
});

test('an invalid PDF returned by the primary engine is regenerated by LibreOffice', async (t) => {
  let loCalls = 0;
  const h = await primaryEngineHarness(t, {
    executeX2t: async ({ jobDir }) => fs.writeFile(path.join(jobDir, 'input.pdf'), '<html>invalid output</html>'),
    execute: async ({ jobDir }) => {
      loCalls += 1;
      await fs.writeFile(path.join(jobDir, 'input.pdf'), '%PDF-1.7\nbackup');
    }
  });
  const response = await h.request();
  assert.equal(response.status, 200);
  assert.match(await response.text(), /^%PDF/);
  assert.equal(loCalls, 1);
  await waitForJobsToClear(h.tempRoot);
  assert.equal(h.logs[0].reason, 'onlyoffice_invalid_pdf');
});

test('primary x2t does not retry password, invalid-input, or timeout errors', async (t) => {
  for (const failure of [
    Object.assign(new QueueError(422, 'password required'), { reason: 'onlyoffice_password_required' }),
    Object.assign(new QueueError(422, 'invalid input'), { reason: 'onlyoffice_invalid_input' }),
    new QueueError(504, 'timeout')
  ]) {
    await t.test(failure.message, async (subtest) => {
      let loCalls = 0;
      const h = await primaryEngineHarness(subtest, {
        executeX2t: async () => { throw failure; },
        execute: async () => { loCalls += 1; }
      });
      const response = await h.request();
      assert.equal(response.status, failure.status);
      await response.text();
      assert.equal(loCalls, 0);
      await waitForJobsToClear(h.tempRoot);
    });
  }
});

test('client cancellation releases the primary-engine queue without starting a fallback', async (t) => {
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  let loCalls = 0;
  const h = await primaryEngineHarness(t, {
    executeX2t: ({ signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new QueueError(499, 'Request closed')), { once: true });
      entered();
    }),
    execute: async () => { loCalls += 1; }
  });
  const controller = new AbortController();
  const pending = h.request(undefined, controller.signal);
  const rejected = assert.rejects(pending, (error) => error.name === 'AbortError');
  await started;
  controller.abort();
  await rejected;
  await waitForJobsToClear(h.tempRoot);
  assert.equal(loCalls, 0);
  assert.equal(h.x2tQueue.active, 0);
  assert.equal(h.queue.active, 0);
});

test('when both primary and backup engines fail, the fallback is not retried in a loop', async (t) => {
  const calls = [];
  const h = await primaryEngineHarness(t, {
    executeX2t: async () => { calls.push('x2t'); throw new QueueError(503, 'primary unavailable'); },
    execute: async () => { calls.push('libreoffice'); throw new QueueError(503, 'backup unavailable'); }
  });
  const response = await h.request();
  assert.equal(response.status, 503);
  await response.text();
  await waitForJobsToClear(h.tempRoot);
  assert.deepEqual(calls, ['x2t', 'libreoffice']);
  assert.equal(h.queue.active, 0);
  assert.equal(h.x2tQueue.active, 0);
});

async function layoutHarness(t, options) {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'layout-'));
  const logs = [];
  const app = createApp({ token: TOKEN, tempRoot, defaultEngine: 'libreoffice', log: (entry) => logs.push(entry), ...options });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await waitForJobsToClear(tempRoot);
    await fs.rm(tempRoot, { recursive: true, force: true });
  });
  const request = (headers = {}) => fetch(`http://127.0.0.1:${server.address().port}/convert`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream', 'X-File-Ext': 'docx', 'X-Convert-Token': TOKEN, ...headers },
    body: word
  });
  const report = (response) => JSON.parse(Buffer.from(response.headers.get('x-conversion-quality'), 'base64').toString('utf8'));
  return { request, report, logs, tempRoot };
}
const writeLibreOfficeOutput = async ({ jobDir }) => {
  await fs.writeFile(path.join(jobDir, 'input.pdf'), '%PDF-1.7\nvector');
  await fs.writeFile(path.join(jobDir, 'quality.json'), JSON.stringify({
    engine: 'libreoffice', pdfPages: 2, inspectionComplete: true, fontCheckComplete: true
  }));
};

test('normalized page breaks feed the engine while the original upload stays untouched', async (t) => {
  let engineInput = '';
  const h = await layoutHarness(t, {
    normalizePageBreaks: true,
    normalizeDocx: async ({ inputPath, jobDir }) => {
      const output = path.join(jobDir, 'normalized.docx');
      await fs.writeFile(output, Buffer.concat([await fs.readFile(inputPath), Buffer.from('normalized')]));
      return { inputPath: output, pageBreaksNormalized: 3 };
    },
    execute: async (job) => {
      engineInput = path.basename(job.inputPath);
      assert.match((await fs.readFile(job.inputPath)).toString('latin1'), /normalized$/);
      assert.deepEqual(await fs.readFile(path.join(job.jobDir, 'input.docx')), word);
      await writeLibreOfficeOutput(job);
    }
  });
  const response = await h.request();
  assert.equal(response.status, 200);
  assert.equal(engineInput, 'normalized.docx');
  assert.equal(h.report(response).pageBreaksNormalized, 3);
  assert.equal(Object.hasOwn(h.report(response), 'outputMode'), false);
  await response.arrayBuffer();
});

test('page break normalization can be disabled and is skipped for legacy .doc input', async (t) => {
  let normalizations = 0;
  const h = await layoutHarness(t, {
    normalizePageBreaks: false,
    normalizeDocx: async () => { normalizations += 1; throw new Error('must not run'); },
    execute: writeLibreOfficeOutput
  });
  const response = await h.request();
  assert.equal(response.status, 200);
  assert.equal(Object.hasOwn(h.report(response), 'pageBreaksNormalized'), false);
  await response.arrayBuffer();
  assert.equal(normalizations, 0);
});

test('image mode rasterizes the engine PDF with a reduced engine budget and reports the mode', async (t) => {
  let engineTimeout = 0;
  let rasterTimeout = 0;
  const h = await layoutHarness(t, {
    normalizePageBreaks: false,
    execute: async (job) => { engineTimeout = job.timeoutMs; await writeLibreOfficeOutput(job); },
    rasterizePdf: async ({ jobDir, timeoutMs, maxBytes }) => {
      rasterTimeout = timeoutMs;
      assert.ok(maxBytes > 0);
      assert.match(await fs.readFile(path.join(jobDir, 'input.pdf'), 'utf8'), /vector/);
      await fs.writeFile(path.join(jobDir, 'input.pdf'), '%PDF-1.4\nimage-pages');
      return { pages: 2, dpi: 200 };
    }
  });
  const response = await h.request({ 'X-Output-Mode': 'image' });
  assert.equal(response.status, 200);
  const report = h.report(response);
  assert.equal(report.outputMode, 'image');
  assert.equal(report.imageDpi, 200);
  assert.equal(report.engine, 'libreoffice');
  assert.match(await response.text(), /image-pages/);
  assert.ok(engineTimeout <= 38000 && engineTimeout >= 30000, `engine timeout ${engineTimeout}`);
  assert.ok(rasterTimeout <= 30000 && rasterTimeout > 3000, `raster timeout ${rasterTimeout}`);
  await waitForJobsToClear(h.tempRoot);
  assert.equal(h.logs.find((entry) => entry.event === 'conversion_finished').outputMode, 'image');
});

test('standard mode never rasterizes and unknown output modes are treated as standard', async (t) => {
  let rasterized = 0;
  const h = await layoutHarness(t, {
    normalizePageBreaks: false,
    execute: async (job) => { assert.equal(job.timeoutMs > 38000, true); await writeLibreOfficeOutput(job); },
    rasterizePdf: async () => { rasterized += 1; return { pages: 1, dpi: 200 }; }
  });
  for (const headers of [{}, { 'X-Output-Mode': 'standard' }, { 'X-Output-Mode': 'svg' }]) {
    const response = await h.request(headers);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /vector/);
  }
  assert.equal(rasterized, 0);
});

test('image rasterization failures return code 2007 without a PDF', async (t) => {
  const { QueueError: Failure } = require('../converter-service/queue');
  for (const [status, reason] of [[422, 'raster_too_many_pages'], [504, 'raster_timeout'], [503, 'raster_unavailable']]) {
    await t.test(reason, async (subtest) => {
      const h = await layoutHarness(subtest, {
        normalizePageBreaks: false,
        execute: writeLibreOfficeOutput,
        rasterizePdf: async () => { throw Object.assign(new Failure(status, '图片版失败'), { reason, rasterFailure: true }); }
      });
      const response = await h.request({ 'X-Output-Mode': 'image' });
      assert.equal(response.status, status);
      assert.equal(response.headers.get('content-type').includes('pdf'), false);
      const body = await response.json();
      assert.equal(body.code, 2007);
      assert.equal(body.reason, reason);
    });
  }
});

test('LibreOffice-to-x2t fallback is recorded in the quality report', async (t) => {
  const previousBase = process.env.ONLYOFFICE_SOURCE_BASE_URL;
  process.env.ONLYOFFICE_SOURCE_BASE_URL = 'https://converter.example';
  t.after(() => {
    if (previousBase === undefined) delete process.env.ONLYOFFICE_SOURCE_BASE_URL;
    else process.env.ONLYOFFICE_SOURCE_BASE_URL = previousBase;
  });
  const h = await layoutHarness(t, {
    normalizePageBreaks: false,
    execute: async () => { throw new QueueError(503, 'LibreOffice unavailable'); },
    executeX2t: async ({ jobDir }) => {
      await fs.writeFile(path.join(jobDir, 'input.pdf'), '%PDF-1.7\nx2t');
      await fs.writeFile(path.join(jobDir, 'quality.json'), JSON.stringify({ engine: 'x2t', inspectionComplete: false }));
    }
  });
  const response = await h.request();
  assert.equal(response.status, 200);
  assert.equal(h.report(response).engine, 'x2t');
  assert.equal(h.report(response).fallbackFrom, 'libreoffice');
  await response.arrayBuffer();
  await waitForJobsToClear(h.tempRoot);
  assert.equal(h.logs.find((entry) => entry.event === 'conversion_finished').fallbackFrom, 'libreoffice');
});
