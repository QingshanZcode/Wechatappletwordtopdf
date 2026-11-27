const cloud = require('wx-server-sdk');
const axios = require('axios');
const crypto = require('crypto');
const { MAX_BYTES, validateInput, validateParagraphEdits, serviceFailure, parseQuality, conversionOptions } = require('./validation');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database({ throwOnNotFound: false });
const records = db.collection('conversions');
const DAY = 86400000;
const LEASE_DURATION_MS = 65000;
const TRANSACTION_MAX_RETRIES = 3;
const fail = (code, msg, missingFonts) => ({
  code, msg, ...(code === 2006 && Array.isArray(missingFonts) ? { missingFonts } : {})
});
const raised = (result) => Object.assign(new Error(result.msg), result);
const REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{16,80}$/;

function missingDocument(error) {
  return /not.?exist|not.?found|does not exist|不存在/i.test(typeof error === 'string' ? error : error.message || error.errMsg || '') || [-502005, 'DATABASE_DOCUMENT_NOT_EXIST'].includes(error.code);
}
async function findRequest(openid, requestId) {
  if (!requestId) return null;
  const { data } = await records.where({ _openid: openid, requestId }).limit(1).get();
  return data[0] || null;
}
function existingResult(record) {
  if (record.status === 'success') {
    return { code: 0, data: {
      id: record._id, pdfName: record.pdfName, pdfFileID: record.pdfFileID,
      pdfSize: record.pdfSize, duration: record.duration, quality: record.quality || null
    } };
  }
  if (record.status === 'processing') return fail(1006, '转换仍在后台进行中');
  return fail(record.errCode || 2003, record.errMsg || '转换失败，请稍后重试', record.missingFonts);
}
async function acquire(openid, leaseToken) {
  const id = crypto.createHash('sha256').update(openid).digest('hex');
  let lastError;
  // 事务冲突时重试，提升高并发下的成功率
  for (let attempt = 0; attempt < TRANSACTION_MAX_RETRIES; attempt++) {
    try {
      await db.runTransaction(async (transaction) => {
        const doc = transaction.collection('conversion_limits').doc(id);
        let current;
        try { current = (await doc.get()).data; }
        catch (error) { if (!missingDocument(error)) throw error; }
        const now = Date.now();
        const attempts = (current && current.attempts || []).filter((time) => time > now - 3600000);
        if (attempts.length >= 20 || current && current.leaseUntil > now) throw raised(fail(1005, '操作过于频繁'));
        await doc.set({ data: {
          _openid: openid, attempts: attempts.concat(now),
          leaseToken, leaseUntil: now + LEASE_DURATION_MS, expireAt: new Date(now + 2 * DAY)
        } });
      });
      return id;
    } catch (error) {
      lastError = error;
      if (error.code === 1005) throw error;
      if (attempt < TRANSACTION_MAX_RETRIES - 1) await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
    }
  }
  throw lastError;
}
async function release(id, leaseToken) {
  try {
    await db.runTransaction(async (transaction) => {
      const doc = transaction.collection('conversion_limits').doc(id);
      const { data } = await doc.get();
      if (data && data.leaseToken === leaseToken) await doc.update({ data: { leaseUntil: 0, leaseToken: '' } });
    });
  } catch (_) { console.error('lease_release_failed'); }
}
async function eraseSource(fileID) {
  try {
    const { fileList } = await cloud.deleteFile({ fileList: [fileID] });
    return !!(fileList && fileList[0] && (fileList[0].status === 0 || /not.?exist|not.?found|不存在/i.test(fileList[0].errMsg || '')));
  } catch (_) { return false; }
}
async function eraseUnclaimedSource(fileID, openid) {
  try {
    const { total } = await records.where({
      _openid: openid, sourceFileID: fileID, status: 'processing',
      createdAt: db.command.gt(new Date(Date.now() - 5 * 60000))
    }).count();
    if (!total) await eraseSource(fileID);
  } catch (_) { console.error('unclaimed_source_cleanup_failed'); }
}
// 写入当前阶段供前端轮询展示真实进度；写入失败不影响转换本身。
async function markStage(recordId, stage) {
  try { await records.doc(recordId).update({ data: { stage } }); }
  catch (_) { console.warn('stage_update_failed', { recordId, stage }); }
}
function converterConfig() {
  const value = process.env.CONVERTER_URL;
  const token = process.env.CONVERTER_TOKEN;
  if (!value || !token || token.length < 32) throw raised(fail(2003, '转换服务尚未正确配置'));
  let url;
  try { url = new URL(value); } catch (_) { throw raised(fail(2003, '转换服务配置错误')); }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw raised(fail(2003, '转换服务必须使用 HTTPS'));
  return { url: url.toString(), token };
}
exports.main = async (event = {}) => {
  const { OPENID } = cloud.getWXContext();
  const checked = validateInput(event, OPENID);
  if (checked.code) return checked;
  if (event.paragraphEdits !== undefined && !validateParagraphEdits(event.paragraphEdits)) return fail(1001, '编辑内容无效');
  const requestId = event.clientRequestId || '';
  if (requestId && !REQUEST_ID_PATTERN.test(requestId)) return fail(1001, '请求标识无效');
  if (requestId) {
    try {
      const existing = await findRequest(OPENID, requestId);
      if (existing) return existingResult(existing);
    } catch (error) {
      console.error('request_lookup_failed', { code: error.code || 'unknown' });
      return fail(5000, '处理失败，请稍后重试');
    }
  }
  const started = Date.now();
  const leaseToken = crypto.randomBytes(12).toString('hex');
  let lockId;
  let recordId;
  let sourceSize = 0;
  let pdfFileID = '';
  let succeeded = false;
  let rejectedCode = 0;
  try {
    const service = converterConfig();
    lockId = await acquire(OPENID, leaseToken);
    // 在下载前登记源文件；即使进程硬超时，也能由清理任务找回残留文件。
    const created = await records.add({ data: {
      _openid: OPENID, fileName: event.fileName, pdfName: checked.pdfName,
      sourceFileID: event.fileID, pdfFileID: '', sourceSize: 0, pdfSize: 0,
      status: 'processing', stage: 'downloading', errCode: 0, errMsg: '', duration: 0,
      requestId,
      createdAt: db.serverDate(), expireAt: new Date(started + 7 * DAY)
    } });
    recordId = created._id;
    let content;
    try { content = (await cloud.downloadFile({ fileID: event.fileID })).fileContent; }
    catch (_) { throw raised(fail(1004, '无法读取源文档，请重新选择')); }
    sourceSize = content && content.length || 0;
    if (sourceSize > MAX_BYTES) throw raised(fail(1003, '文件超过 10MB'));
    if (!sourceSize) throw raised(fail(2002, '文档为空或已损坏'));
    await markStage(recordId, 'converting');
    let convertContent = content;
    let convertExt = checked.ext;
    if (Array.isArray(event.paragraphEdits) && event.paragraphEdits.length > 0) {
      const elapsed = Date.now() - started;
      const editBudget = Math.min(15000, 52000 - elapsed - 5000);
      if (editBudget < 1000) throw raised(fail(2001, '转换服务超时'));
      try {
        const applyUrl = service.url.replace(/\/convert\/?$/, '/docx/apply');
        const edited = await axios.post(applyUrl, {
          paragraphs: event.paragraphEdits, fileExt: checked.ext,
          base64: Buffer.from(content).toString('base64')
        }, {
          headers: { 'Content-Type': 'application/json', 'X-Convert-Token': service.token },
          responseType: 'arraybuffer', timeout: editBudget, maxRedirects: 0,
          maxBodyLength: 20 * 1024 * 1024, maxContentLength: MAX_BYTES
        });
        convertContent = Buffer.from(edited.data);
        if (convertContent.length > MAX_BYTES || convertContent.subarray(0, 4).toString('hex') !== '504b0304') {
          throw raised(fail(2002, '编辑结果不是有效 Word 文档'));
        }
        convertExt = 'docx';
      } catch (error) {
        if (error.code === 2001) throw error;
        throw raised(serviceFailure(error));
      }
    }
    let converted;
    try {
      // 动态计算转换超时预算，保留上传、入库和清理时间
      const elapsed = Date.now() - started;
      const budget = Math.min(45000, 52000 - elapsed);
      if (budget < 5000) throw raised(fail(2001, '转换服务超时'));
      const { engine, outputMode } = conversionOptions(event, process.env);
      converted = await axios.post(service.url, convertContent, {
        headers: {
          'Content-Type': 'application/octet-stream', 'X-File-Ext': convertExt,
          'X-Convert-Token': service.token, ...(engine ? { 'X-Convert-Engine': engine } : {}),
          ...(outputMode === 'image' ? { 'X-Output-Mode': 'image' } : {})
        },
        responseType: 'arraybuffer', timeout: budget, maxRedirects: 0,
        maxBodyLength: 50 * 1024 * 1024, maxContentLength: 50 * 1024 * 1024
      });
    } catch (error) {
      if (error.code === 2001) throw error;
      throw raised(serviceFailure(error));
    }
    const pdf = Buffer.from(converted.data);
    if (pdf.subarray(0, 4).toString() !== '%PDF') throw raised(fail(2002, '转换结果不是有效 PDF'));
    const quality = parseQuality(converted.headers);
    await markStage(recordId, 'saving');
    const path = `pdfs/${OPENID}/${Date.now()}-${crypto.randomBytes(3).toString('hex')}.pdf`;
    pdfFileID = (await cloud.uploadFile({ cloudPath: path, fileContent: pdf })).fileID;
    const duration = Date.now() - started;
    await records.doc(recordId).update({ data: {
      status: 'success', pdfFileID, sourceSize, pdfSize: pdf.length, duration, quality,
      expireAt: new Date(Date.now() + 7 * DAY)
    } });
    succeeded = true;
    return { code: 0, data: {
      id: recordId, pdfName: checked.pdfName, pdfFileID, pdfSize: pdf.length, duration, quality
    } };
  } catch (error) {
    const result = typeof error.code === 'number' && error.code >= 1001
      ? fail(error.code, error.msg || error.message, error.missingFonts) : fail(5000, '处理失败，请稍后重试');
    rejectedCode = result.code;
    console.error('convert_failed', { recordId, code: result.code, duration: Date.now() - started });
    if (recordId) {
      try {
        await records.doc(recordId).update({ data: {
          status: 'failed', errCode: result.code, errMsg: result.msg, sourceSize, pdfFileID,
          ...(result.code === 2006 ? { missingFonts: result.missingFonts || [] } : {}),
          duration: Date.now() - started, expireAt: new Date(Date.now() + DAY)
        } });
      } catch (_) { console.error('failure_record_update_failed', { recordId }); }
    }
    if (pdfFileID && !succeeded) {
      try { await cloud.deleteFile({ fileList: [pdfFileID] }); } catch (_) { /* 保留在记录中供清理任务重试。 */ }
    }
    return result;
  } finally {
    // 转换成功后删除源文件，释放云存储空间
    if (lockId) {
      const erased = await eraseSource(event.fileID);
      if (erased && recordId) {
        try { await records.doc(recordId).update({ data: { sourceFileID: '' } }); }
        catch (_) { console.error('source_reference_update_failed', { recordId }); }
      } else if (!erased) {
        console.warn('source_cleanup_pending', { recordId, fileID: event.fileID });
      }
      await release(lockId, leaseToken);
    // 限流拒绝时不删源文件，避免删除其他正在处理的请求的文件
    } else if (!recordId && rejectedCode !== 1005) await eraseUnclaimedSource(event.fileID, OPENID);
  }
};
