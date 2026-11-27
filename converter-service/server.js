/*
 * 本地容器验收：
 * docker build -t converter .
 * docker run --memory=2g --cpus=1 -p 8080:80 -e CONVERTER_TOKEN=<至少32位随机密钥> converter
 * curl -X POST --data-binary @test.docx -H "Content-Type: application/octet-stream"
 *   -H "X-File-Ext: docx" -H "X-Convert-Token: <相同密钥>"
 *   http://localhost:8080/convert -o out.pdf
 * 临时目录隔离不是针对恶意文档的完整安全沙箱。生产环境应限制容器资源、
 * 禁止特权运行、定期更新镜像，不向转换容器授予云数据库权限。
 */
const express = require('express');
const crypto = require('crypto');
const fsSync = require('fs');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { ConversionQueue, QueueError } = require('./queue');
const { OfficePool, killTree } = require('./office-pool');
const { readQuality, readFontError } = require('./quality');
const { convert: runX2t, DIAGNOSTIC_REASONS } = require('./x2t-engine');
const docxText = require('./docx-text');
const layoutTools = require('./layout-tools');
const MAX_INPUT = 10 * 1024 * 1024;
const MAX_OUTPUT = 50 * 1024 * 1024;
const docMagic = Buffer.from([0xd0, 0xcf, 0x11, 0xe0]);
const docxMagic = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

function tokenMatches(given, expected) {
  if (typeof given !== 'string' || typeof expected !== 'string' || !expected) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function validMagic(buffer, ext) {
  return Buffer.isBuffer(buffer) && buffer.subarray(0, 4).equals(ext === 'doc' ? docMagic : docxMagic);
}
function runLibreOffice({ inputPath, jobDir, profileDir, signal, timeoutMs, blankPagePolicy, requireExactFonts }) {
  return new Promise((resolve, reject) => {
    const args = [
      path.join(__dirname, 'render.py'), '--input', inputPath, '--job-dir', jobDir,
      '--profile', profileDir, '--timeout-ms', String(timeoutMs),
      '--blank-page-policy', blankPagePolicy || 'auto'
    ];
    if (requireExactFonts) args.push('--require-exact-fonts');
    const child = spawn(process.env.CONVERTER_PYTHON || (process.platform === 'win32' ? 'python' : 'python3'), args,
      { detached: process.platform !== 'win32', windowsHide: true, stdio: 'ignore' });
    let failure;
    const abort = () => {
      failure = new QueueError(499, 'Request closed');
      killTree(child);
    };
    const timer = setTimeout(() => {
      failure = new QueueError(504, '转换超时');
      killTree(child);
    }, timeoutMs);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    child.once('error', () => { failure = new QueueError(503, '转换引擎不可用'); });
    // 等 close 后再清目录和归还并发名额，避免子进程尚未退出。
    child.once('close', (code) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      if (failure) reject(failure);
      else if (code === 3) reject(new QueueError(503, '转换引擎不可用'));
      else if (code === 6) reject(new QueueError(409, '原文档字体缺失或无法确认，严格字体检查已停止转换'));
      else if (code !== 0) reject(new QueueError(422, '文档可能已加密或损坏'));
      else resolve();
    });
  });
}
function positiveInteger(value, fallback, max) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 && number <= max ? number : fallback;
}
async function readPdf(jobDir) {
  const target = path.join(jobDir, 'input.pdf');
  let stat;
  try { stat = await fs.stat(target); }
  catch (_) {
    throw Object.assign(new QueueError(422, '转换结果无效'), { reason: 'conversion_output_invalid' });
  }
  if (stat.size > MAX_OUTPUT) throw new QueueError(422, '转换结果超过大小限制');
  if (!stat.isFile()) {
    throw Object.assign(new QueueError(422, '转换结果无效'), { reason: 'conversion_output_invalid' });
  }
  let pdf;
  try { pdf = await fs.readFile(target); }
  catch (_) {
    throw Object.assign(new QueueError(422, '转换结果无效'), { reason: 'conversion_output_invalid' });
  }
  if (pdf.subarray(0, 4).toString() !== '%PDF') {
    throw Object.assign(new QueueError(422, '转换结果无效'), { reason: 'conversion_output_invalid' });
  }
  return pdf;
}
// 把服务端附加信息合并进引擎写出的质量报告；没有报告时保持没有。
async function annotateQuality(jobDir, fields) {
  const reportPath = path.join(jobDir, 'quality.json');
  try {
    const report = JSON.parse(await fs.readFile(reportPath, 'utf8'));
    await fs.writeFile(reportPath, JSON.stringify({ ...report, ...fields }), { mode: 0o600 });
  } catch (_) {}
}
async function clearEngineOutput(jobDir) {
  // 回退不得复用失败引擎留下的 PDF、质量报告或字体诊断。
  for (const name of ['input.pdf', 'quality.json', 'font-error.json']) {
    await fs.rm(path.join(jobDir, name), { force: true });
  }
}
function registerOnlyOfficeSource(sources, inputPath, size, timeoutMs) {
  const invalidConfig = (message, reason = 'onlyoffice_invalid_config') => Object.assign(new QueueError(503, message), { reason });
  if (!process.env.ONLYOFFICE_SOURCE_BASE_URL) {
    throw invalidConfig('OnlyOffice 源文件地址尚未配置', 'onlyoffice_source_url_missing');
  }
  let sourceBase
  try { sourceBase = new URL(process.env.ONLYOFFICE_SOURCE_BASE_URL) }
  catch (_) { throw invalidConfig('OnlyOffice 源文件地址配置错误') }
  if (sourceBase.protocol !== 'https:' || sourceBase.username || sourceBase.password || sourceBase.hash) {
    throw invalidConfig('OnlyOffice 源文件地址必须使用 HTTPS')
  }
  const ticket = crypto.randomBytes(32).toString('hex')
  const ext = path.extname(inputPath).slice(1).toLowerCase()
  sources.set(ticket, { inputPath, size, ext, downloads: 0, expiresAt: Date.now() + timeoutMs + 15000 })
  return {
    ticket,
    url: new URL(`/internal/onlyoffice/source/${ticket}`, sourceBase).toString()
  }
}
function convertLegacyToDocx(inputPath, jobDir, signal) {
  return new Promise((resolve, reject) => {
    const outputDir = path.join(jobDir, 'legacy-docx');
    const profileDir = path.join(jobDir, 'legacy-profile');
    const python = process.env.CONVERTER_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
    const script = path.join(__dirname, 'legacy-to-docx.py');
    const child = spawn(python, [script, inputPath, outputDir, profileDir], {
      detached: process.platform !== 'win32', windowsHide: true, stdio: 'ignore'
    });
    let failure;
    const abort = () => {
      failure = new QueueError(499, 'Request closed');
      killTree(child);
    };
    const timer = setTimeout(() => {
      failure = new QueueError(504, '文档编辑超时');
      killTree(child);
    }, 15000);
    if (signal && signal.aborted) abort();
    else if (signal) signal.addEventListener('abort', abort, { once: true });
    child.once('error', () => { failure = new QueueError(503, '文档转换服务不可用'); });
    child.once('close', async (code) => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', abort);
      if (failure) return reject(failure);
      if (code === 3) return reject(new QueueError(503, '文档转换服务不可用'));
      if (code !== 0) return reject(new QueueError(422, '旧版 Word 文档无法读取'));
      const outputPath = path.join(outputDir, `${path.basename(inputPath, path.extname(inputPath))}.docx`);
      try {
        const stat = await fs.stat(outputPath);
        const buffer = await fs.readFile(outputPath);
        if (!stat.isFile() || stat.size > MAX_INPUT || !validMagic(buffer, 'docx')) {
          throw new Error('invalid docx output');
        }
        resolve(outputPath);
      } catch (_) { reject(new QueueError(422, '旧版 Word 文档无法转换')); }
    });
  });
}
function createApp(options = {}) {
  const log = options.log || ((entry) => console.log(JSON.stringify(entry)));
  const expectedToken = options.token || process.env.CONVERTER_TOKEN;
  if (!expectedToken || expectedToken.length < 32) throw new Error('CONVERTER_TOKEN must contain at least 32 characters');
  const queue = options.queue || new ConversionQueue(positiveInteger(process.env.MAX_CONCURRENCY, 2, 8), 10, 20000);
  const execute = options.execute || runLibreOffice;
  const executeX2t = options.executeX2t || runX2t;
  const normalizeDocx = options.normalizeDocx || layoutTools.normalizeDocx;
  const rasterizePdf = options.rasterizePdf || layoutTools.rasterizePdf;
  const normalizePageBreaks = options.normalizePageBreaks === undefined
    ? process.env.NORMALIZE_PAGE_BREAKS !== 'false' : options.normalizePageBreaks;
  const configuredDefaultEngine = String(options.defaultEngine || process.env.DEFAULT_ENGINE || 'x2t').trim().toLowerCase();
  const enabledEngines = new Set(String(options.enabledEngines || process.env.ENABLED_ENGINES || 'libreoffice,x2t')
    .split(',').map((value) => value.trim()).filter((value) => ['libreoffice', 'x2t'].includes(value)));
  const defaultEngine = enabledEngines.has(configuredDefaultEngine) ? configuredDefaultEngine
    : enabledEngines.has('libreoffice') ? 'libreoffice' : enabledEngines.values().next().value || 'libreoffice';
  const x2tQueue = options.x2tQueue || new ConversionQueue(
    positiveInteger(process.env.MAX_CONCURRENCY_X2T, positiveInteger(process.env.MAX_CONCURRENCY, 2, 8), 8), 10, 20000
  );
  const editQueue = options.editQueue || new ConversionQueue(positiveInteger(process.env.MAX_EDIT_CONCURRENCY, 2, 8), 10, 10000);
  const blankPagePolicy = options.blankPagePolicy || process.env.BLANK_PAGE_POLICY || 'auto';
  if (!['auto', 'preserve', 'skip-automatic'].includes(blankPagePolicy)) throw new Error('Invalid BLANK_PAGE_POLICY');
  const requireExactFonts = options.requireExactFonts === undefined
    ? process.env.REQUIRE_EXACT_FONTS === 'true' : options.requireExactFonts;
  const root = options.tempRoot || path.join(os.tmpdir(), 'jobs');
  const app = express();
  const onlyOfficeSources = new Map();
  app.disable('x-powered-by');
  app.get('/internal/onlyoffice/source/:ticket', (req, res) => {
    if (!/^[a-f0-9]{64}$/.test(req.params.ticket)) return res.status(404).end()
    const source = onlyOfficeSources.get(req.params.ticket);
    if (!source || source.expiresAt <= Date.now()) {
      onlyOfficeSources.delete(req.params.ticket);
      return res.status(404).end();
    }
    res.set({
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(source.size),
      'Content-Disposition': `attachment; filename="document.${source.ext}"`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff'
    });
    const stream = fsSync.createReadStream(source.inputPath);
    res.once('finish', () => { source.downloads += 1; });
    stream.once('error', () => { if (!res.headersSent) res.status(404).end(); else res.destroy(); });
    stream.pipe(res);
  });
  app.get('/health', (_req, res) => res.type('text/plain').send('ok'));
  app.get('/', (_req, res) => res.type('text/plain').send('ok'));
  app.post('/convert', (req, res, next) => {
    if (!tokenMatches(req.get('X-Convert-Token'), expectedToken)) return res.status(401).json({ msg: '无权访问' });
    if (!['doc', 'docx'].includes(req.get('X-File-Ext'))) return res.status(400).json({ msg: '只支持 Word 文档' });
    if (!req.is('application/octet-stream')) return res.status(415).json({ msg: '请发送原始文档字节流' });
    next();
  }, express.raw({ type: 'application/octet-stream', limit: '12mb', inflate: false }), async (req, res) => {
    const uuid = crypto.randomUUID();
    const started = Date.now();
    const controller = new AbortController();
    const onClose = () => { if (!res.writableEnded) controller.abort(); };
    req.on('aborted', onClose);
    res.on('close', onClose);
    const jobDir = path.join(root, uuid);
    const profileDir = path.join(jobDir, 'profile');
    let release;
    let created = false;
    let result = 500;
    let engine = 'libreoffice';
    let requestedEngine = 'default';
    let outputMode = 'standard';
    let fallbackFrom = '';
    let lastDiagnostic = {};
    let sourceTicket = '';
    let pdf;
    const size = req.body && req.body.length || 0;
    try {
      if (!size || size > MAX_INPUT) throw new QueueError(size ? 413 : 415, size ? '文档超过 10MB' : '文档为空');
      const ext = req.get('X-File-Ext');
      if (!validMagic(req.body, ext)) throw new QueueError(415, '文档格式不正确');
      const requested = String(req.get('X-Convert-Engine') || '').trim().toLowerCase();
      requestedEngine = ['libreoffice', 'x2t'].includes(requested) ? requested : 'default';
      engine = enabledEngines.has(requested) ? requested : defaultEngine;
      outputMode = String(req.get('X-Output-Mode') || '').trim().toLowerCase() === 'image' ? 'image' : 'standard';
      const selectedQueue = engine === 'x2t' ? x2tQueue : queue;
      release = await selectedQueue.acquire(controller.signal);
      if (controller.signal.aborted) throw new QueueError(499, 'Request closed');
      await fs.mkdir(jobDir, { recursive: true, mode: 0o700 });
      created = true;
      const originalPath = path.join(jobDir, `input.${ext}`);
      await fs.writeFile(originalPath, req.body, { mode: 0o600 });
      // 两个引擎都使用分页规范化后的副本；原文件保持不变，规范化失败时直接用原文件。
      let inputPath = originalPath;
      let sourceSize = size;
      let pageBreaksNormalized = 0;
      if (ext === 'docx' && normalizePageBreaks) {
        const normalized = await normalizeDocx({ inputPath: originalPath, jobDir, signal: controller.signal });
        if (normalized.inputPath !== originalPath) {
          inputPath = normalized.inputPath;
          sourceSize = (await fs.stat(inputPath)).size;
          pageBreaksNormalized = normalized.pageBreaksNormalized;
        }
      }
      // 云函数最多等待约 45 秒；图片版需要给逐页渲染留出时间。
      const engineBudget = outputMode === 'image' ? 38000 : 45000;
      const elapsed = Date.now() - started;
      const conversionTimeout = Math.max(5000, engineBudget - elapsed);
      try {
        if (engine === 'x2t') {
          const source = registerOnlyOfficeSource(onlyOfficeSources, inputPath, sourceSize, conversionTimeout)
          sourceTicket = source.ticket
          await executeX2t({
            inputPath, inputUrl: source.url, jobDir, signal: controller.signal,
            timeoutMs: conversionTimeout, engine
          });
        } else {
          await execute({
            inputPath, jobDir, profileDir, signal: controller.signal,
            timeoutMs: conversionTimeout, blankPagePolicy, requireExactFonts, engine
          });
        }
        try { pdf = await readPdf(jobDir); }
        catch (error) {
          if (engine === 'x2t' && error.reason === 'conversion_output_invalid') error.reason = 'onlyoffice_invalid_pdf';
          throw error;
        }
      } catch (error) {
        const diagnostic = {
          reason: DIAGNOSTIC_REASONS.has(error.reason) ? error.reason
            : engine === 'x2t' ? 'onlyoffice_unknown_error' : 'engine_failed',
          ...(Number.isInteger(error.onlyofficeCode) ? { onlyofficeCode: error.onlyofficeCode } : {}),
          ...(Number.isInteger(error.upstreamStatus) ? { upstreamStatus: error.upstreamStatus } : {}),
          ...(engine === 'x2t' ? { sourceDownloads: onlyOfficeSources.get(sourceTicket)?.downloads || 0 } : {})
        };
        lastDiagnostic = diagnostic;
        // 记录原引擎失败原因，避免降级后的字体错误掩盖 JWT 或网络问题；不输出响应正文和 URL。
        log({ event: 'engine_attempt_failed', uuid, engine, requestedEngine, code: error.status || 500,
          ...diagnostic, duration: Date.now() - started });
        const remainingMs = engineBudget - (Date.now() - started);
        const canRetryX2t = error.status === 503 || error.status === 422 &&
          ['onlyoffice_conversion_failed', 'onlyoffice_invalid_pdf'].includes(error.reason);
        if (engine === 'x2t' && canRetryX2t &&
          remainingMs > 8000 && enabledEngines.has('libreoffice')) {
          release();
          release = null;
          onlyOfficeSources.delete(sourceTicket);
          await clearEngineOutput(jobDir);
          release = await queue.acquire(controller.signal);
          const fallbackRemainingMs = engineBudget - (Date.now() - started);
          if (fallbackRemainingMs <= 8000) throw new QueueError(503, '转换引擎不可用');
          fallbackFrom = 'x2t';
          engine = 'libreoffice';
          await execute({
            inputPath, jobDir, profileDir, signal: controller.signal,
            timeoutMs: fallbackRemainingMs,
            blankPagePolicy, requireExactFonts, engine: 'libreoffice'
          });
          pdf = await readPdf(jobDir);
        } else if (engine === 'libreoffice' && error.status === 503 &&
          remainingMs > 8000 && enabledEngines.has('x2t')) {
          release();
          release = null;
          await clearEngineOutput(jobDir);
          release = await x2tQueue.acquire(controller.signal);
          const fallbackRemainingMs = engineBudget - (Date.now() - started);
          if (fallbackRemainingMs <= 8000) throw new QueueError(503, '转换引擎不可用');
          fallbackFrom = 'libreoffice';
          engine = 'x2t';
          const source = registerOnlyOfficeSource(onlyOfficeSources, inputPath, sourceSize, fallbackRemainingMs);
          sourceTicket = source.ticket;
          await executeX2t({
            inputPath, inputUrl: source.url, jobDir, signal: controller.signal,
            timeoutMs: fallbackRemainingMs, engine
          });
          pdf = await readPdf(jobDir);
          lastDiagnostic = {};
        } else throw error;
      }
      const annotations = {
        ...(fallbackFrom ? { fallbackFrom } : {}),
        ...(pageBreaksNormalized ? { pageBreaksNormalized } : {})
      };
      if (outputMode === 'image') {
        // 图片版：把选定引擎生成的 PDF 逐页渲染成图片，版式与标准 PDF 相同，但任何阅读器都显示一致。
        const rasterMs = 44000 - (Date.now() - started);
        if (rasterMs < 3000) {
          throw Object.assign(new QueueError(504, '生成图片版 PDF 超时，请使用标准 PDF 或拆分文档'),
            { reason: 'raster_timeout', rasterFailure: true });
        }
        const raster = await rasterizePdf({ jobDir, signal: controller.signal, timeoutMs: Math.min(30000, rasterMs), maxBytes: MAX_OUTPUT });
        pdf = await readPdf(jobDir);
        Object.assign(annotations, { outputMode: 'image', imageDpi: raster.dpi, pdfPages: raster.pages || undefined });
      }
      if (Object.keys(annotations).length) await annotateQuality(jobDir, annotations);
      const quality = await readQuality(jobDir);
      if (controller.signal.aborted) throw new QueueError(499, 'Request closed');
      result = 200;
      if (quality) res.set('X-Conversion-Quality', Buffer.from(JSON.stringify(quality)).toString('base64'));
      res.set({
        'Content-Type': 'application/pdf', 'Content-Disposition': 'attachment; filename="converted.pdf"',
        'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'
      }).send(pdf);
    } catch (error) {
      result = error.status || 500;
      if (engine === 'x2t' && DIAGNOSTIC_REASONS.has(error.reason)) {
        lastDiagnostic = {
          reason: error.reason,
          ...(Number.isInteger(error.onlyofficeCode) ? { onlyofficeCode: error.onlyofficeCode } : {}),
          ...(Number.isInteger(error.upstreamStatus) ? { upstreamStatus: error.upstreamStatus } : {}),
          sourceDownloads: onlyOfficeSources.get(sourceTicket)?.downloads || 0
        };
      }
      if (result !== 499 && !res.headersSent && !controller.signal.aborted) {
        const body = { msg: error.status ? error.message : '转换失败，请稍后重试' };
        if (error.rasterFailure) {
          body.code = 2007;
          body.reason = error.reason;
        }
        if (result === 409) {
          const details = await readFontError(jobDir);
          body.code = 6;
          body.missingFonts = details ? details.missingFonts : [];
          body.fontCheckComplete = details ? details.fontCheckComplete : false;
          if (body.missingFonts.length) {
            body.msg = `服务端未安装以下字体：${body.missingFonts.join('、')}。请改用常见字体，或联系管理员补齐。`;
          }
        }
        res.status(result).json(body);
      }
    } finally {
      req.removeListener('aborted', onClose);
      res.removeListener('close', onClose);
      if (sourceTicket) onlyOfficeSources.delete(sourceTicket);
      if (created) {
        try { await fs.rm(jobDir, { recursive: true, force: true }); }
        catch (_) { console.error(JSON.stringify({ uuid, result: 'cleanup_failed' })); }
      }
      if (release) release();
      log({ event: 'conversion_finished', uuid, requestedEngine, engine, outputMode, code: result,
        ...(fallbackFrom ? { fallbackFrom } : {}), ...(result === 200 ? {} : lastDiagnostic),
        duration: Date.now() - started });
    }
  });
  app.post('/docx/outline', (req, res, next) => {
    if (!tokenMatches(req.get('X-Convert-Token'), expectedToken)) return res.status(401).json({ msg: '无权访问' });
    if (!req.is('application/octet-stream')) return res.status(415).json({ msg: '请发送原始文档字节流' });
    next();
  }, express.raw({ type: 'application/octet-stream', limit: '12mb', inflate: false }), async (req, res) => {
    let release;
    let jobDir;
    try {
      const ext = String(req.get('X-File-Ext') || 'docx').toLowerCase();
      if (!['doc', 'docx'].includes(ext)) throw new QueueError(415, '只支持 Word 文档');
      if (!req.body || !req.body.length || req.body.length > MAX_INPUT) throw new QueueError(req.body && req.body.length ? 413 : 415, '文档大小无效');
      if (!validMagic(req.body, ext)) throw new QueueError(415, '文档格式不正确');
      release = await editQueue.acquire();
      jobDir = path.join(root, `edit-${crypto.randomUUID()}`);
      await fs.mkdir(jobDir, { recursive: true, mode: 0o700 });
      const inputPath = path.join(jobDir, `source.${ext}`);
      await fs.writeFile(inputPath, req.body, { mode: 0o600 });
      const docxPath = ext === 'doc' ? await convertLegacyToDocx(inputPath, jobDir) : inputPath;
      const result = await docxText.outline(await fs.readFile(docxPath));
      res.type('application/json').send(result)
    } catch (error) {
      const status = error.status === 1001 ? 400 : error.status || 422;
      res.status(status).json({ ...(error.status === 1001 ? { code: 1001 } : {}), msg: error.message || '文档解析失败' })
    } finally {
      if (jobDir) await fs.rm(jobDir, { recursive: true, force: true }).catch(() => {});
      if (release) release();
    }
  })
  app.post('/docx/apply', (req, res, next) => {
    if (!tokenMatches(req.get('X-Convert-Token'), expectedToken)) return res.status(401).json({ msg: '无权访问' })
    next()
  }, express.json({ limit: '20mb', strict: true }), async (req, res) => {
    if (!tokenMatches(req.get('X-Convert-Token'), expectedToken)) return res.status(401).json({ msg: '无权访问' })
    let release
    try {
      const value = req.body || {}
      const edits = Array.isArray(value.paragraphs) ? value.paragraphs : []
      if (edits.length > 200 || edits.some((item) => !item || !Number.isSafeInteger(item.index) || item.index < 0 ||
        typeof item.text !== 'string' || item.text.length > 5000 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(item.text))) {
        throw new QueueError(1001, '编辑参数无效')
      }
      const ext = String(value.fileExt || 'docx').toLowerCase();
      if (!['doc', 'docx'].includes(ext)) throw new QueueError(1001, '文件格式无效');
      if (typeof value.base64 !== 'string' || value.base64.length > Math.ceil(MAX_INPUT / 3) * 4 + 4 ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(value.base64)) throw new QueueError(1001, '文档数据无效');
      const raw = Buffer.from(value.base64, 'base64');
      if (!raw.length || raw.length > MAX_INPUT) throw new QueueError(413, '文档大小无效')
      if (!validMagic(raw, ext)) throw new QueueError(415, '文档格式不正确');
      release = await editQueue.acquire();
      const jobDir = path.join(root, `edit-${crypto.randomUUID()}`);
      await fs.mkdir(jobDir, { recursive: true, mode: 0o700 });
      try {
        const inputPath = path.join(jobDir, `source.${ext}`);
        await fs.writeFile(inputPath, raw, { mode: 0o600 });
        const docxPath = ext === 'doc' ? await convertLegacyToDocx(inputPath, jobDir) : inputPath;
        const output = await docxText.apply(await fs.readFile(docxPath), edits);
        if (output.length > MAX_INPUT) throw new QueueError(413, '编辑后的文档超过大小限制');
        res.type('application/vnd.openxmlformats-officedocument.wordprocessingml.document').send(output);
      } finally {
        await fs.rm(jobDir, { recursive: true, force: true }).catch(() => {});
      }
    } catch (error) {
      const status = error.status === 1001 ? 400 : error.status || 422;
      res.status(status).json({ ...(error.status === 1001 ? { code: 1001 } : {}), msg: error.message || '文档编辑失败' })
    } finally {
      if (release) release()
    }
  })
  app.use((error, _req, res, _next) => {
    const status = error.type === 'entity.too.large' ? 413 : error.status || 500;
    res.status(status).json({ msg: status === 413 ? '文档超过大小限制' : '请求内容无效' });
  });
  return app;
}
if (require.main === module) {
  const concurrency = positiveInteger(process.env.MAX_CONCURRENCY, 2, 8);
  const pool = new OfficePool({ size: concurrency, recycleAfter: positiveInteger(process.env.RECYCLE_AFTER, 40, 1000) });
  const app = createApp({ execute: pool.execute, queue: new ConversionQueue(concurrency, 10, 20000) });
  const port = positiveInteger(process.env.PORT, 80, 65535);
  const server = app.listen(port, '0.0.0.0', () => {
    console.log('converter_ready');
    pool.start();
  });
  server.requestTimeout = 55000;
  server.headersTimeout = 15000;
  process.once('SIGTERM', () => {
    pool.close();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 55000).unref();
  });
}
module.exports = { createApp, runLibreOffice, validMagic, tokenMatches };
