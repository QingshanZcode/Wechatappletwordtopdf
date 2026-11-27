const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });
const db = cloud.database();
const _ = db.command;
const records = db.collection('conversions');
const DAY = 86400000;
function ownedPath(fileID, openid, kind) {
  if (typeof fileID !== 'string' || !fileID.startsWith('cloud://') || !openid) return false;
  const path = fileID.slice(fileID.indexOf('/', 8) + 1);
  return path.startsWith(`${kind}/${openid}/`) && !path.includes('/../');
}
async function deleteBatch(batch) {
  const valid = batch.filter((item) =>
    (!item.pdfFileID || ownedPath(item.pdfFileID, item._openid, 'pdfs')) &&
    (!item.sourceFileID || ownedPath(item.sourceFileID, item._openid, 'uploads')));
  const files = [...new Set(valid.flatMap((item) => [item.pdfFileID, item.sourceFileID]).filter(Boolean))];
  const deleted = new Set();
  for (let i = 0; i < files.length; i += 50) {
    const result = await cloud.deleteFile({ fileList: files.slice(i, i + 50) });
    for (const file of result.fileList || []) {
      if (file.status === 0 || /not.?exist|not.?found|不存在/i.test(file.errMsg || '')) deleted.add(file.fileID);
    }
  }
  const ids = valid.filter((item) => [item.pdfFileID, item.sourceFileID].filter(Boolean).every((id) => deleted.has(id))).map((item) => item._id);
  if (ids.length) await records.where({ _id: _.in(ids) }).remove();
  return ids.length;
}
exports.main = async () => {
  // 定时维护函数禁止小程序调用，不能让客户端触发全库删除。
  if (cloud.getWXContext().OPENID) return { code: 1004, msg: '仅允许定时维护任务调用' };
  const started = Date.now();
  const now = new Date();
  let removed = 0;
  let sources = 0;
  let deferred = false;
  try {
    const expired = _.or([
      { expireAt: _.lte(now) },
      { status: 'failed', createdAt: _.lt(new Date(Date.now() - DAY)) },
      { status: 'processing', createdAt: _.lt(new Date(Date.now() - 5 * 60000)) }
    ]);
    while (Date.now() - started < 14000) {
      const { data } = await records.where(expired).limit(100).get();
      if (!data.length) break;
      const count = await deleteBatch(data);
      removed += count;
      if (count < data.length) { deferred = true; break; }
    }
    // 未到期的成功记录也可能残留源文件，定时重试，不能提前删其 PDF。
    if (Date.now() - started < 14000) {
      const { data } = await records.where({
        status: 'success', sourceFileID: _.neq(''), createdAt: _.lt(new Date(Date.now() - 5 * 60000))
      }).limit(100).get();
      for (const record of data) {
        if (Date.now() - started > 16000) { deferred = true; break; }
        if (!ownedPath(record.sourceFileID, record._openid, 'uploads')) continue;
        const result = await cloud.deleteFile({ fileList: [record.sourceFileID] });
        const item = result.fileList && result.fileList[0];
        if (item && (item.status === 0 || /not.?exist|not.?found|不存在/i.test(item.errMsg || ''))) {
          await records.doc(record._id).update({ data: { sourceFileID: '' } });
          sources += 1;
        }
      }
    }
    // 查询条件重复写入 remove，避免清理期间新租约续期后被误删。
    const quotas = db.collection('conversion_limits');
    const { data: stale } = await quotas.where({ expireAt: _.lt(now) }).limit(100).get();
    if (stale.length) await quotas.where({ _id: _.in(stale.map((item) => item._id)), expireAt: _.lt(now) }).remove();
    deferred = deferred || Date.now() - started >= 14000;
    console.log('cleanup_complete', { removed, sources, deferred });
    return { code: 0, data: { removed, sources, deferred } };
  } catch (error) {
    console.error('cleanup_failed', { removed, code: error.code || 'unknown' });
    return { code: 5000, msg: '清理未完成，保留记录以供下次重试' };
  }
};
