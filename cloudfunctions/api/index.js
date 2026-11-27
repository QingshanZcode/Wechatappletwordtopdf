const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;
const records = db.collection('conversions');
const ok = (data) => ({ code: 0, data });
const fail = (code, msg) => ({ code, msg });
const validId = (id) => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id);
const validRequestId = (id) => typeof id === 'string' && /^[A-Za-z0-9_-]{16,80}$/.test(id);
const validOpenid = (openid) => typeof openid === 'string' && /^[a-zA-Z0-9_-]+$/.test(openid);
const validUpload = (fileID, openid, ext) => {
  if (typeof fileID !== 'string' || !fileID.startsWith('cloud://') || !validOpenid(openid)) return false;
  const value = fileID.slice(fileID.indexOf('/', 8) + 1);
  return new RegExp(`^uploads/${openid}/[0-9]+-[a-z0-9]{6}\\.${ext || 'docx?'}$`).test(value);
};
const converter = () => {
  const url = process.env.CONVERTER_URL;
  const token = process.env.CONVERTER_TOKEN;
  if (!url || !token) throw new Error('converter unavailable');
  return { url: url.replace(/\/convert\/?$/, ''), token };
};
// convert 云函数最长执行 60 秒；超过该时间仍是 processing，说明函数已被强制结束、
// 没来得及写回结果。必须判定为失败，否则前端会永远轮询一个已经死掉的任务。
const STALE_PROCESSING_MS = 75000;
const isStale = (record) => {
  const created = new Date(record.createdAt).getTime();
  return Number.isFinite(created) && Date.now() - created > STALE_PROCESSING_MS;
};
function belongsToPdf(fileID, openid) {
  if (typeof fileID !== 'string' || !fileID.startsWith('cloud://')) return false;
  if (!validOpenid(openid)) return false;
  const path = fileID.slice(fileID.indexOf('/', 8) + 1);
  return path.startsWith(`pdfs/${openid}/`) && /^pdfs\/[a-zA-Z0-9_-]+\/[0-9]+-[a-f0-9]{6}\.pdf$/.test(path);
}
async function ownRecord(id, openid) {
  if (!validId(id)) return null;
  // 先以 openid 限定查询，不把他人的记录读入函数内存。
  const { data } = await records.where({ _id: id, _openid: openid }).limit(1).get();
  return data[0] || null;
}
async function deleteFiles(fileList) {
  if (!fileList.length) return;
  const result = await cloud.deleteFile({ fileList });
  if (!result.fileList || result.fileList.some((item) => item.status !== 0 && !/not.?exist|not.?found|不存在/i.test(item.errMsg || ''))) {
    throw new Error('Storage deletion failed');
  }
}
exports.main = async (event = {}) => {
  const { OPENID } = cloud.getWXContext();
  if (!OPENID) return fail(1004, '无法确认用户身份');
  try {
    switch (event.action) {
      case 'openid': return ok({ openid: OPENID });
      case 'active': {
        const { data } = await records.where({
          _openid: OPENID, status: 'processing',
          createdAt: _.gt(new Date(Date.now() - STALE_PROCESSING_MS))
        }).orderBy('createdAt', 'desc').limit(1).get();
        const record = data[0];
        return ok(record ? {
          status: 'processing', requestId: record.requestId || '',
          id: record._id, fileName: record.fileName, pdfName: record.pdfName
        } : { status: 'idle' });
      }
      case 'conversionStatus': {
        if (!validRequestId(event.requestId)) return fail(1001, '请求标识无效');
        const { data } = await records.where({
          _openid: OPENID, requestId: event.requestId
        }).limit(1).get();
        const record = data[0];
        if (!record) return ok({ status: 'pending', requestId: event.requestId });
        if (record.status === 'processing' && isStale(record)) {
          const msg = '转换超时，云函数未能完成';
          // 仅在仍为 processing 时改写，避免覆盖刚好写回的成功结果。
          await records.where({ _id: record._id, status: 'processing' }).update({ data: {
            status: 'failed', errCode: 2001, errMsg: msg, expireAt: new Date(Date.now() + 86400000)
          } });
          return ok({ status: 'failed', requestId: record.requestId, code: 2001, msg });
        }
        if (record.status === 'processing') {
          return ok({
            status: 'processing', stage: record.stage || 'downloading', requestId: record.requestId,
            id: record._id, fileName: record.fileName, pdfName: record.pdfName
          });
        }
        if (record.status === 'success' && record.pdfFileID && new Date(record.expireAt).getTime() > Date.now()) {
          return ok({
            status: 'success', requestId: record.requestId, id: record._id,
            pdfName: record.pdfName, pdfFileID: record.pdfFileID,
            pdfSize: record.pdfSize, duration: record.duration, quality: record.quality || null
          });
        }
        return ok({
          status: 'failed', requestId: record.requestId,
          code: record.errCode || 2003, msg: record.errMsg || '转换失败，请稍后重试'
        });
      }
      case 'list': {
        const page = event.page === undefined ? 0 : event.page;
        const pageSize = event.pageSize === undefined ? 20 : event.pageSize;
        if (!Number.isSafeInteger(page) || page < 0 || page > 10000 ||
          !Number.isSafeInteger(pageSize) || pageSize < 1) return fail(1001, '分页参数错误');
        const size = Math.min(pageSize, 50);
        const { data } = await records.where({
          _openid: OPENID, status: 'success', expireAt: _.gt(new Date())
        }).orderBy('createdAt', 'desc').skip(page * size).limit(size + 1)
          .field({ sourceFileID: false, errMsg: false }).get();
        return ok({ list: data.slice(0, size), hasMore: data.length > size });
      }
      case 'remove': {
        const record = await ownRecord(event.id, OPENID);
        if (!record) return fail(3001, '记录不存在');
        if (!validOpenid(OPENID)) return fail(1004, '用户身份校验失败');
        if (record.pdfFileID && !belongsToPdf(record.pdfFileID, OPENID)) return fail(1004, '文件归属校验失败');
        if (record.sourceFileID) {
          const path = String(record.sourceFileID).slice(String(record.sourceFileID).indexOf('/', 8) + 1);
          if (!path.startsWith(`uploads/${OPENID}/`) || path.includes('/../')) return fail(1004, '文件归属校验失败');
        }
        // 文件删除失败时保留记录，以便用户重试和定时清理兜底。
        await deleteFiles([record.pdfFileID, record.sourceFileID].filter(Boolean));
        await records.where({ _id: record._id, _openid: OPENID }).remove();
        return ok({ id: record._id });
      }
      case 'tempUrl': {
        const record = await ownRecord(event.id, OPENID);
        if (!record || record.status !== 'success' || new Date(record.expireAt).getTime() <= Date.now()) {
          return fail(3001, '记录不存在或已到期');
        }
        if (!belongsToPdf(record.pdfFileID, OPENID)) return fail(1004, '文件归属校验失败');
        const { fileList } = await cloud.getTempFileURL({ fileList: [{ fileID: record.pdfFileID, maxAge: 7200 }] });
        const item = fileList && fileList[0];
        if (!item || item.status !== 0 || !item.tempFileURL) return fail(2003, '下载链接暂时不可用');
        return ok({ url: item.tempFileURL, pdfName: record.pdfName, expiresIn: 7200 });
      }
      case 'documentOpen': {
        const fileID = event.fileID;
        if (!validUpload(fileID, OPENID)) return fail(1004, '文件归属校验失败');
        const content = (await cloud.downloadFile({ fileID })).fileContent;
        const service = converter();
        const response = await require('axios').post(`${service.url}/docx/outline`, content, {
          headers: {
            'Content-Type': 'application/octet-stream', 'X-Convert-Token': service.token,
            'X-File-Ext': String(fileID).toLowerCase().endsWith('.doc') ? 'doc' : 'docx'
          },
          responseType: 'json', timeout: 15000
        });
        return ok(response.data);
      }
      case 'documentSave': {
        const fileID = event.fileID;
        const edits = event.paragraphEdits;
        if (!validUpload(fileID, OPENID)) return fail(1004, '文件归属校验失败');
        if (!Array.isArray(edits) || edits.length > 200 ||
          edits.some((item) => !item || !Number.isSafeInteger(item.index) || item.index < 0 ||
            typeof item.text !== 'string' || item.text.length > 5000 ||
            /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(item.text))) return fail(1001, '编辑内容无效');
        const content = (await cloud.downloadFile({ fileID })).fileContent;
        const service = converter();
        const response = await require('axios').post(`${service.url}/docx/apply`, {
          paragraphs: edits, fileExt: String(fileID).toLowerCase().endsWith('.doc') ? 'doc' : 'docx',
          base64: Buffer.from(content).toString('base64')
        }, { headers: { 'Content-Type': 'application/json', 'X-Convert-Token': service.token }, responseType: 'arraybuffer', timeout: 15000 });
        const ext = 'docx';
        const cloudPath = `uploads/${OPENID}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
        const saved = await cloud.uploadFile({ cloudPath, fileContent: Buffer.from(response.data) });
        return ok({ fileID: saved.fileID, fileName: String(event.fileName || '编辑后的文档').replace(/\.[^.]+$/, '') + '.docx' });
      }
      default: return fail(1001, '未知操作');
    }
  } catch (error) {
    console.error('api_failed', { action: event.action, code: error.code || 'unknown' });
    return fail(5000, '操作失败，请稍后重试');
  }
};
