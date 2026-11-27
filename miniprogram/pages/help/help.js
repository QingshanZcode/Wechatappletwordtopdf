const { invoke } = require('../../utils/file');
const { showError, text } = require('../../utils/messages');
Page({
  data: {
    opened: 'choose',
    faqs: [
      { id: 'choose', title: '为什么不能直接选择手机文件？', answer: '微信小程序只能从聊天记录中选择文件。请先把 Word 发给“文件传输助手”或任意聊天，再回到转换页选择该文件。电脑端模拟器与真机行为可能不同。' },
      { id: 'save', title: '如何把 PDF 保存到手机？', answer: '转换完成后点击“发送到聊天保存”，在聊天中打开 PDF 后保存。也可以预览 PDF，通过右上角菜单用其他应用打开或保存。电脑微信可直接点击“保存到电脑”。' },
      { id: 'layout', title: '转换后格式有偏差怎么办？', answer: 'WPS、Word 与服务端排版引擎可能产生不同的换行和分页。转换结果会提示未安装字体、页数差异和疑似空白页，空白页不会被擅自删除。字体缺失时需由管理员安装获授权的原字体。要求与原软件完全一致的文档，请用原软件导出 PDF。' },
      { id: 'password', title: '加密文档能转换吗？', answer: '暂不支持有打开密码的 Word 文档。请在 Word 中移除密码并另存为 .docx，再重新选择转换。请勿上传无权处理的文档。' },
      { id: 'limit', title: '文档大小和转换次数有限制吗？', answer: '支持 .doc、.docx，单文件不超过 10MB。每位用户每小时最多转换 20 次，同一时间只能转换一份文档。较大的文档可能需要更久。' },
      { id: 'expiry', title: '记录或下载链接为什么失效了？', answer: 'PDF 和记录保留 7 天，到期后不可访问并由定时任务删除。复制的下载链接有效期为 2 小时，任何持有链接的人都可能访问，请勿公开分享敏感文档链接。' }
    ]
  },
  toggleFaq(event) {
    const id = event.currentTarget.dataset.id;
    this.setData({ opened: this.data.opened === id ? '' : id });
  },
  async openPrivacy() {
    try { await invoke('openPrivacyContract'); }
    catch (_) { showError({ userMessage: text.privacyFailed }); }
  },
  onShareAppMessage() { return { title: text.title, path: '/pages/index/index' }; }
});
