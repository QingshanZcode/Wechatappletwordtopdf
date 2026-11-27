const fs = require('fs/promises');
const path = require('path');
const { spawn } = require('child_process');
const { QueueError } = require('./queue');
const { killTree } = require('./office-pool');

function pythonPath() {
  return process.env.CONVERTER_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
}
// 运行辅助脚本并收集 stdout；超时或取消时结束整个进程树。
function runScript(script, args, { timeoutMs, signal }) {
  return new Promise((resolve, reject) => {
    const child = spawn(pythonPath(), [path.join(__dirname, script), ...args], {
      detached: process.platform !== 'win32', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore']
    });
    const chunks = [];
    let size = 0;
    let failure;
    const abort = () => {
      failure = new QueueError(499, 'Request closed');
      killTree(child);
    };
    const timer = setTimeout(() => {
      failure = Object.assign(new Error('timeout'), { timeout: true });
      killTree(child);
    }, timeoutMs);
    if (signal && signal.aborted) abort();
    else if (signal) signal.addEventListener('abort', abort, { once: true });
    child.stdout.on('data', (chunk) => {
      size += chunk.length;
      if (size <= 64 * 1024) chunks.push(chunk);
    });
    child.once('error', () => { failure = failure || Object.assign(new Error('spawn'), { unavailable: true }); });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', abort);
      if (failure) return reject(failure);
      let result = null;
      try { result = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (_) {}
      resolve({ code, result });
    });
  });
}
function count(value) {
  return Number.isInteger(value) && value >= 0 && value <= 10000 ? value : 0;
}
// 尽力而为：失败时返回原文件，从不阻断转换。只有请求被取消才抛错。
async function normalizeDocx({ inputPath, jobDir, signal, timeoutMs = 5000 }) {
  const outputPath = path.join(jobDir, 'normalized.docx');
  const original = { inputPath, pageBreaksNormalized: 0 };
  try {
    const { code, result } = await runScript('pagination.py', [inputPath, outputPath], { timeoutMs, signal });
    if (code !== 0 || !result || result.changed !== true) return original;
    const stat = await fs.stat(outputPath);
    if (!stat.isFile() || stat.size > 10 * 1024 * 1024) return original;
    return { inputPath: outputPath, pageBreaksNormalized: count(result.pageBreaksNormalized) };
  } catch (error) {
    if (error.status === 499) throw error;
    return original;
  }
}
const RASTER_FAILURES = {
  3: [503, '图片版 PDF 生成组件不可用', 'raster_unavailable'],
  5: [422, '文档超过 300 页，无法生成图片版 PDF，请使用标准 PDF', 'raster_too_many_pages'],
  7: [422, '图片版 PDF 超过大小限制，请使用标准 PDF 或拆分文档', 'raster_too_large'],
  8: [504, '生成图片版 PDF 超时，请使用标准 PDF 或拆分文档', 'raster_timeout']
};
// 用引擎生成的 PDF 逐页渲染为图片，再组装成新的 PDF，覆盖 jobDir/input.pdf。
async function rasterizePdf({ jobDir, signal, timeoutMs, maxBytes }) {
  const source = path.join(jobDir, 'input.pdf');
  const target = path.join(jobDir, 'image.pdf');
  let outcome;
  try {
    outcome = await runScript('rasterize.py', [source, target, String(timeoutMs), String(maxBytes)],
      { timeoutMs: timeoutMs + 1000, signal });
  } catch (error) {
    if (error.status === 499) throw error;
    const [status, message, reason] = RASTER_FAILURES[error.timeout ? 8 : 3];
    throw Object.assign(new QueueError(status, message), { reason, rasterFailure: true });
  }
  const { code, result } = outcome;
  if (code !== 0 || !result) {
    const [status, message, reason] = RASTER_FAILURES[code] || [422, '图片版 PDF 生成失败，请使用标准 PDF', 'raster_failed'];
    throw Object.assign(new QueueError(status, message), { reason, rasterFailure: true });
  }
  await fs.rename(target, source);
  return { pages: count(result.pages), dpi: count(result.dpi) };
}
module.exports = { normalizeDocx, rasterizePdf, RASTER_FAILURES };
