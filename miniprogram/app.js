const { ENV_ID } = require('./config');

App({
  globalData: {
    cloudReady: false,
    openid: '',
    privacyResolve: null,
    privacyListener: null,
    historyDirty: false
  },
  onLaunch() {
    // 未配置环境时仍允许浏览页面，不误连接到其他云环境。
    if (wx.cloud && ENV_ID && ENV_ID !== 'your-env-id') {
      try {
        wx.cloud.init({ env: ENV_ID, traceUser: true });
        this.globalData.cloudReady = true;
      } catch (_) {
        this.globalData.cloudReady = false;
      }
    }
    if (wx.onNeedPrivacyAuthorization) {
      wx.onNeedPrivacyAuthorization((resolve) => {
        if (this.globalData.privacyResolve) {
          this.globalData.privacyResolve({ event: 'disagree' });
        }
        this.globalData.privacyResolve = resolve;
        if (this.globalData.privacyListener) this.globalData.privacyListener();
      });
    }
  },
  onHide() {
    // 小程序进入后台时清理部分缓存，释放内存
    if (typeof require !== 'undefined') {
      try {
        const file = require('./utils/file');
        if (file && typeof file.clearOldCache === 'function') file.clearOldCache();
      } catch (_) { /* 清理失败不影响主流程 */ }
    }
  },
  finishPrivacy(result) {
    const resolve = this.globalData.privacyResolve;
    this.globalData.privacyResolve = null;
    if (resolve) resolve(result);
  }
});
