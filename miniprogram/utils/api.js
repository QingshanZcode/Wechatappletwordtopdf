const { text } = require('./messages');
let openidPromise;
function errorWithCode(code, msg) {
  const error = new Error(msg);
  error.code = code;
  error.msg = msg;
  return error;
}
async function call(name, data = {}) {
  if (!getApp().globalData.cloudReady) throw errorWithCode(4001, 'Cloud environment not configured');
  let response;
  try {
    response = await wx.cloud.callFunction({ name, data });
  } catch (error) {
    console.error('Cloud function call failed:', name, error);
    const message = String(error && (error.errMsg || error.message) || '');
    const transient = /timeout|timed out|network|socket|ECONN|ETIMEDOUT|abort|system error|request failed|server error|系统错误|网络异常/i.test(message);
    const failure = errorWithCode(-1, text.network);
    failure.transient = transient;
    failure.raw = error;
    throw failure;
  }
  const result = response.result;
  if (!result || typeof result.code !== 'number') {
    const failure = errorWithCode(5000, text.network);
    failure.transient = name === 'convert';
    throw failure;
  }
  if (result.code !== 0) {
    const failure = errorWithCode(result.code, result.msg);
    // convert 可能已经在云端登记了任务，但响应在返回途中丢失。
    // 保留 requestId 由页面继续查询，避免用户重复上传同一份文档。
    failure.transient = result.code === 5000 &&
      (name === 'convert' || (name === 'api' && data.action === 'conversionStatus'));
    throw failure;
  }
  return result.data;
}
async function getOpenid() {
  const app = getApp();
  if (app.globalData.openid) return app.globalData.openid;
  // 不信任旧环境的本地身份缓存，身份始终由当前环境的云函数确认。
  if (!openidPromise) {
    openidPromise = call('api', { action: 'openid' }).then(({ openid }) => {
      if (!openid) throw errorWithCode(5000, text.network);
      app.globalData.openid = openid;
      try { wx.setStorageSync('openid', openid); } catch (_) { /* 缓存失败不影响转换。 */ }
      return openid;
    }).finally(() => { openidPromise = null; });
  }
  return openidPromise;
}
module.exports = { call, getOpenid, errorWithCode };
