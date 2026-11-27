const config = require('../config');
const api = require('./api');
const { text, isCancel } = require('./messages');
const cache = new Map();
const inFlight = new Map();

// LRU 缓存管理
function evictOldestCache() {
  if (cache.size >= config.MAX_CACHE_SIZE) {
    const oldest = cache.keys().next().value;
    if (oldest) cache.delete(oldest);
  }
}

function invoke(method, options = {}, context = wx) {
  return new Promise((resolve, reject) => {
    if (typeof context[method] !== 'function') {
      reject(Object.assign(new Error(text.unsupported), { userMessage: text.unsupported }));
      return;
    }
    context[method]({ ...options, success: resolve, fail: reject });
  });
}
function isPC() {
  try {
    const platform = wx.getDeviceInfo().platform;
    return platform === 'windows' || platform === 'mac';
  } catch (_) { return false; }
}
async function chooseWord() {
  try {
    const { tempFiles } = await invoke('chooseMessageFile', { count: 1, type: 'file', extension: config.ALLOW_EXT });
    const file = tempFiles && tempFiles[0];
    if (!file) throw Object.assign(new Error(text.chooseEmpty), { userMessage: text.chooseEmpty });
    const ext = (file.name.split('.').pop() || '').toLowerCase();
    if (!config.ALLOW_EXT.includes(ext)) throw api.errorWithCode(1002, 'Invalid extension');
    if (!Number.isFinite(file.size) || file.size <= 0) throw api.errorWithCode(1001, 'Empty file');
    if (file.size > config.MAX_FILE_SIZE) throw api.errorWithCode(1003, 'File too large');
    if (file.name.length > 200) {
      // 截短展示名，保留扩展名；存储路径从不使用用户文件名。
      const base = Array.from(file.name.slice(0, -ext.length - 1));
      let short = '';
      for (const character of base) {
        if ((short + character).length > 190) break;
        short += character;
      }
      file.name = `${short}.${ext}`;
    }
    return { ...file, ext };
  } catch (error) {
    if (isCancel(error)) return null;
    throw error;
  }
}
function uploadWord(tempFilePath, ext, openid, onProgress, onTask) {
  return new Promise((resolve, reject) => {
    if (!config.ALLOW_EXT.includes(ext) || !/^[a-zA-Z0-9_-]+$/.test(openid)) {
      reject(api.errorWithCode(1001, 'Invalid upload parameters'));
      return;
    }
    const random = Math.random().toString(36).slice(2, 8).padEnd(6, '0');
    const task = wx.cloud.uploadFile({
      cloudPath: `uploads/${openid}/${Date.now()}-${random}.${ext}`,
      filePath: tempFilePath,
      success: resolve,
      fail: reject
    });
    if (onTask) onTask(task);
    if (task && task.onProgressUpdate && onProgress) task.onProgressUpdate(({ progress }) => onProgress(progress));
  });
}
function safeName(name) {
  const base = String(name || '文档.pdf').replace(/\.pdf$/i, '').replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g, '_').replace(/^\.+/, '').trim();
  let truncated = '';
  for (const character of base || '文档') {
    if (truncated.length + character.length > config.MAX_FILENAME_LENGTH) break;
    truncated += character;
  }
  return `${truncated}.pdf`;
}
function safeDocxName(name) {
  const base = String(name || '编辑后的文档.docx').replace(/\.(docx?)$/i, '')
    .replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g, '_').replace(/^\.+/, '').trim() || '编辑后的文档';
  let truncated = '';
  for (const character of Array.from(base)) {
    if (truncated.length + character.length > config.MAX_FILENAME_LENGTH) break;
    truncated += character;
  }
  return `${truncated || '编辑后的文档'}.docx`;
}
function fileKey(value) {
  // 分目录保存，避免不同云文件同名时覆盖彼此；最终文件名保持可读。
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) hash = Math.imul(hash ^ value.charCodeAt(i), 16777619);
  return (hash >>> 0).toString(16);
}
async function downloadCachedFile(fileID, fileName, extension) {
  const fs = wx.getFileSystemManager();
  const cacheKey = extension === 'pdf' ? fileID : `${extension}:${fileID}`;
  if (cache.has(cacheKey)) {
    const localPath = cache.get(cacheKey);
    try { await invoke('access', { path: localPath }, fs); return localPath; } catch (_) { cache.delete(cacheKey); }
  }
  if (inFlight.has(cacheKey)) return inFlight.get(cacheKey);
  const request = (async () => {
    const { tempFilePath } = await invoke('downloadFile', { fileID }, wx.cloud);
    const dirPath = `${wx.env.USER_DATA_PATH}/qing-${extension}-${fileKey(fileID)}`;
    try { await invoke('access', { path: dirPath }, fs); }
    catch (_) { await invoke('mkdir', { dirPath, recursive: true }, fs); }
    const safeFileName = extension === 'docx' ? safeDocxName(fileName) : safeName(fileName);
    const destPath = `${dirPath}/${safeFileName}`;
    try { await invoke('unlink', { filePath: destPath }, fs); } catch (_) { /* 目标文件首次下载时不存在。 */ }
    await invoke('copyFile', { srcPath: tempFilePath, destPath }, fs);
    evictOldestCache();
    cache.set(cacheKey, destPath);
    return destPath;
  })().finally(() => { inFlight.delete(cacheKey); });
  inFlight.set(cacheKey, request);
  return request;
}
function downloadPdf(fileID, pdfName) { return downloadCachedFile(fileID, pdfName, 'pdf'); }
function downloadDocx(fileID, fileName) { return downloadCachedFile(fileID, fileName, 'docx'); }
async function clearCached(fileID) {
  const path = cache.get(fileID);
  cache.delete(fileID);
  if (!path) return;
  try { await invoke('unlink', { filePath: path }, wx.getFileSystemManager()); } catch (_) { /* 已失效的缓存无需报错。 */ }
}
async function pruneLocalPdfs() {
  // 本地副本同样不长期保留：进入小程序后清理超过七天的缓存目录。
  const fs = wx.getFileSystemManager();
  try {
    const { files } = await invoke('readdir', { dirPath: wx.env.USER_DATA_PATH }, fs);
    for (const name of files.filter((item) => /^qing-(?:pdf|docx)-[a-f0-9]+$/.test(item))) {
      const dirPath = `${wx.env.USER_DATA_PATH}/${name}`;
      const { stats } = await invoke('stat', { path: dirPath }, fs);
      if (Date.now() - Number(stats.lastModifiedTime) * 1000 > config.KEEP_DAYS * 86400000) {
        await invoke('rmdir', { dirPath, recursive: true }, fs);
      }
    }
  } catch (_) { /* 缓存清理失败不阻断选文件。 */ }
}
async function previewPdf(filePath) {
  return invoke('openDocument', { filePath, fileType: 'pdf', showMenu: true });
}
async function sharePdf(filePath, fileName) {
  return invoke('shareFileMessage', { filePath, fileName: safeName(fileName) });
}
async function shareDocx(filePath, fileName) {
  return invoke('shareFileMessage', { filePath, fileName: safeDocxName(fileName) });
}
async function saveToDisk(filePath) {
  if (!isPC()) throw Object.assign(new Error(text.pcOnly), { userMessage: text.pcOnly });
  return invoke('saveFileToDisk', { filePath });
}
async function copyLink(id) {
  const { url } = await api.call('api', { action: 'tempUrl', id });
  if (!url) throw Object.assign(new Error(text.noLink), { userMessage: text.noLink });
  await invoke('setClipboardData', { data: url });
  await invoke('showModal', { title: text.linkTitle, content: text.linkCopied, showCancel: false });
}
function clearOldCache() {
  // 保留最近使用的缓存，清理超出限制的旧缓存
  if (cache.size > config.MAX_CACHE_SIZE) {
    const entries = Array.from(cache.entries());
    const toRemove = entries.slice(0, Math.floor(config.MAX_CACHE_SIZE / 2));
    toRemove.forEach(([key]) => cache.delete(key));
  }
}
module.exports = { invoke, isPC, chooseWord, uploadWord, downloadPdf, downloadDocx, previewPdf, sharePdf, shareDocx, saveToDisk, copyLink, safeName, safeDocxName, clearCached, pruneLocalPdfs, clearOldCache };
