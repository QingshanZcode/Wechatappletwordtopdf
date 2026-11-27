const { invoke } = require('../../utils/file');
const { showError, text } = require('../../utils/messages');
Component({
  data: { visible: false },
  lifetimes: {
    attached() {
      this.listener = () => this.setData({ visible: true });
      const app = getApp();
      app.globalData.privacyListener = this.listener;
      if (app.globalData.privacyResolve) this.listener();
    },
    detached() {
      const app = getApp();
      if (app.globalData.privacyListener === this.listener) {
        app.globalData.privacyListener = null;
        app.finishPrivacy({ event: 'disagree' });
      }
    }
  },
  methods: {
    stopPropagation() {},
    async openContract() {
      try { await invoke('openPrivacyContract'); }
      catch (_) { showError({ userMessage: text.privacyFailed }); }
    },
    onAgree() {
      getApp().finishPrivacy({ buttonId: 'agree-btn', event: 'agree' });
      this.setData({ visible: false });
    },
    onReject() {
      getApp().finishPrivacy({ event: 'disagree' });
      this.setData({ visible: false });
    }
  }
});
