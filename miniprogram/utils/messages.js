const errors = {
  1001: '请求信息不完整，请重新选择文档。',
  1002: '请选择 .doc 或 .docx 格式的 Word 文档。',
  1003: '文档超过 10MB，请压缩图片或拆分文档后重试。',
  1004: '无法访问这份文档，请重新选择。',
  1005: '已有文档正在转换，或已达到每小时 20 次上限，请稍后再试。',
  1006: '文档仍在后台转换，请稍候。',
  2001: '转换超时，请稍后重试，或拆分较大的文档。',
  2002: '文档可能已加密或损坏，请用 Word 打开并另存后重试。',
  2003: '转换服务暂时不可用，请稍后重试。',
  2004: '后台仍在处理这份文档，请稍后点击“重试”查看结果。',
  2005: '转换任务没有成功提交，请重新转换。',
  2006: '服务端缺少或无法确认原文档字体，严格字体检查已停止转换。请联系管理员补充获授权的字体，或在原软件中另存为 .docx 后重试。',
  2007: '图片版 PDF 生成失败，请改用标准 PDF 转换。',
  3001: '记录不存在或已经到期，请刷新列表。',
  4001: '请先在 config.js 配置云环境，并部署云函数。',
  5000: '处理失败，请稍后重试。'
};
const text = {
  network: '网络异常，请稍后重试',
  converting: '正在转换，通常需要 5~20 秒',
  slow: '文档较大或服务正在启动，请稍候',
  backgroundConverting: '网络暂时不稳定，文档仍在后台转换',
  keepOpen: '请保持小程序打开，完成后即可查看',
  stages: {
    resuming: '正在查询转换进度',
    pending: '正在提交转换任务',
    downloading: '正在读取文档',
    converting: '正在转换为 PDF',
    saving: '正在保存 PDF'
  },
  linkCopied: '链接已复制，2小时内有效，可在浏览器中下载',
  saved: 'PDF 已保存到电脑',
  deleted: '记录已删除',
  deleteTitle: '删除这份 PDF？',
  deleteContent: '云端 PDF 和转换记录将一并删除，无法恢复。',
  unsupported: '当前微信版本不支持此操作，请更新微信后重试。',
  privacyFailed: '暂时无法打开隐私指引，请在小程序设置中查看。',
  privacyDenied: '需要同意隐私保护指引后才能选择文档。',
  chooseEmpty: '没有获取到文档，请重新选择。',
  pcOnly: '请在电脑微信中保存；手机端可发送到聊天后保存。',
  fileGone: '本地文档已失效，请重新选择。',
  noLink: '下载链接暂时不可用，请稍后重试。',
  loadFailed: '记录加载失败，请点击重试。',
  linkTitle: '链接已复制',
  preparing: '准备 PDF',
  fetchingLink: '获取链接',
  deleting: '正在删除',
  deleteButton: '删除',
  deleteFailed: '删除失败，请重试',
  shareAction: '发送',
  linkAction: '链接',
  saveAction: '保存',
  shareChoice: '发送到聊天',
  linkChoice: '复制下载链接',
  saveChoice: '保存到电脑',
  title: '青Word转PDF · Word 一键转 PDF'
};
function isCancel(error) {
  if (error && error.code === 2006) return false;
  return /cancel|取消|abort/i.test(error && (error.errMsg || error.message || '') || '');
}
function friendly(error) {
  if (error && [2006, 2007].includes(error.code) && typeof error.msg === 'string' && error.msg.trim()) return error.msg;
  if (error && errors[error.code]) return errors[error.code];
  if (/privacy|authorize|auth deny/i.test(error && (error.errMsg || error.message || '') || '')) return text.privacyDenied;
  return error && (error.userMessage || error.msg) || text.network;
}
function showError(error) {
  if (!isCancel(error)) wx.showToast({ title: friendly(error), icon: 'none', duration: 3000 });
}
module.exports = { errors, text, isCancel, friendly, showError };
