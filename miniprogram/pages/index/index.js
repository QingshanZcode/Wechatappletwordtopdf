const api = require('../../utils/api');
const file = require('../../utils/file');
const { formatSize } = require('../../utils/format');
const { qualityPresentation } = require('../../utils/quality');
const { text, friendly, isCancel, showError } = require('../../utils/messages');
const options = require('../../utils/options');
const config = require('../../config');
const {
  SLOW_CONVERSION_MS, CONVERSION_POLL_INTERVAL_MS, CONVERSION_POLL_TIMEOUT_MS, CONVERSION_MISSING_GRACE_MS
} = config;
// 各阶段对应的进度；阶段由云端写入记录，前端只负责展示。
const STAGE_PROGRESS = { resuming: 10, pending: 10, downloading: 20, converting: 35, saving: 90 };

Page({
  data: {
    status: 'idle', choosing: false, progress: 0,
    selectedName: '', selectedSize: '', result: null, errorMessage: '',
    convertingText: text.stages.pending, convertTip: text.keepOpen, convertProgress: 0,
    pc: false, actionBusy: false, configured: false,
    pending: false,
    engines: options.ENGINES, modes: options.MODES,
    engine: options.DEFAULTS.engine, outputMode: options.DEFAULTS.outputMode
  },
  onLoad() {
    this._alive = true;
    this.setData({ pc: file.isPC(), configured: getApp().globalData.cloudReady, ...options.readOptions() });
    file.pruneLocalPdfs();
    this.resumePendingConversion();
  },
  onUnload() {
    this._alive = false;
    clearTimeout(this._slowTimer);
    clearTimeout(this._pollTimer);
    clearTimeout(this._stageTimer);
    // 只在上传阶段中断时取消任务，转换已提交后由云函数处理
    if (this._uploadTask && this._uploadTask.abort && this.data.status === 'uploading') {
      this._uploadTask.abort();
    }
  },
  createRequestId() {
    const random = Math.random().toString(36).slice(2);
    return `${Date.now().toString(36)}-${random}-${Math.random().toString(36).slice(2)}`;
  },
  savePendingConversion(requestId, fileName) {
    try { wx.setStorageSync('pendingConversion', { requestId, fileName, savedAt: Date.now() }); } catch (_) {}
  },
  readPendingConversion() {
    try {
      const value = wx.getStorageSync('pendingConversion');
      return value && value.requestId ? value : null;
    } catch (_) { return null; }
  },
  clearPendingConversion() {
    try { wx.removeStorageSync('pendingConversion'); } catch (_) {}
  },
  showStage(stage, extra = {}) {
    if (!this._alive) return;
    let progress = STAGE_PROGRESS[stage] || STAGE_PROGRESS.pending;
    if (stage === 'converting') {
      // 转换引擎不提供百分比，阶段内按已用时长推进，封顶 85%，等云端进入保存阶段再前进。
      if (!this._convertingSince) this._convertingSince = Date.now();
      progress = Math.min(85, progress + Math.floor((Date.now() - this._convertingSince) / 1000) * 2);
    }
    this.setData({
      status: 'converting', convertingText: text.stages[stage] || text.stages.pending,
      convertProgress: Math.max(progress, this.data.convertProgress), ...extra
    });
  },
  // convert 调用期间并行查询云端阶段，返回停止函数。
  watchStages(requestId) {
    let stopped = false;
    const tick = async () => {
      if (stopped || !this._alive) return;
      try {
        const state = await api.call('api', { action: 'conversionStatus', requestId });
        if (!stopped && state.status === 'processing') this.showStage(state.stage);
      } catch (_) { /* 进度查询失败不影响转换主流程。 */ }
      if (!stopped && this._alive) this._stageTimer = setTimeout(tick, CONVERSION_POLL_INTERVAL_MS);
    };
    this._stageTimer = setTimeout(tick, CONVERSION_POLL_INTERVAL_MS);
    return () => { stopped = true; clearTimeout(this._stageTimer); this._stageTimer = null; };
  },
  async waitForConversion(requestId, fileName) {
    const started = Date.now();
    const deadline = started + CONVERSION_POLL_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (!this._alive) {
        const error = api.errorWithCode(2004, text.backgroundConverting);
        error.pending = true;
        throw error;
      }
      await new Promise((resolve) => {
        this._pollTimer = setTimeout(resolve, CONVERSION_POLL_INTERVAL_MS);
      });
      this._pollTimer = null;
      try {
        const state = await api.call('api', { action: 'conversionStatus', requestId });
        if (state.status === 'success') return state;
        if (state.status === 'failed') {
          throw api.errorWithCode(state.code || 2003, state.msg || '');
        }
        // 一直查不到记录：convert 请求没有到达云端或在登记前就失败了，继续等不会有结果。
        if (state.status === 'pending' && Date.now() - started > CONVERSION_MISSING_GRACE_MS) {
          throw api.errorWithCode(2005, '');
        }
        this.showStage(state.status === 'processing' ? state.stage : 'pending', {
          selectedName: fileName || state.fileName || this.data.selectedName
        });
      } catch (error) {
        if (error && error.transient) continue;
        throw error;
      }
    }
    const error = api.errorWithCode(2004, text.backgroundConverting);
    error.pending = true;
    throw error;
  },
  applyConversionResult(result) {
    this.clearPendingConversion();
    this._pendingRequestId = '';
    getApp().globalData.historyDirty = true;
    if (this._alive) {
      this.setData({
        status: 'done',
        pending: false,
        result: {
          ...result, ...qualityPresentation(result.quality), sizeLabel: formatSize(result.pdfSize),
          seconds: (result.duration / 1000).toFixed(1)
        }
      });
    }
  },
  async resumePendingConversion() {
    if (!this._alive || !getApp().globalData.cloudReady || this._resuming) return;
    this._resuming = true;
    let resumeLocked = false;
    try {
      let pending = this.readPendingConversion();
      if (!pending) {
        try {
          const active = await api.call('api', { action: 'active' });
          // The user may have started a new selection while the startup probe
          // was in flight. Do not replace that request with a stale active task.
          if (this._busy || this._pendingRequestId || this.data.status !== 'idle') return;
          if (active.status === 'processing' && active.requestId) {
            pending = { requestId: active.requestId, fileName: active.fileName };
            this.savePendingConversion(pending.requestId, pending.fileName || '');
          }
        } catch (_) { return; }
      }
      if (!pending || !pending.requestId) return;
      // Only lock the page after confirming that a background task exists.
      this._busy = true;
      resumeLocked = true;
      this._pendingRequestId = pending.requestId;
      this._convertingSince = 0;
      this.setData({
        status: 'converting', selectedName: pending.fileName || '正在处理的文档',
        convertingText: text.stages.resuming, convertTip: text.keepOpen, convertProgress: 0,
        result: null, errorMessage: '', pending: true
      });
      const result = await this.waitForConversion(pending.requestId, pending.fileName);
      this.applyConversionResult(result);
    } catch (error) {
      if (!this._alive) return;
      this.setData({
        status: 'error',
        pending: Boolean(error && error.pending),
        errorMessage: friendly(error)
      });
      if (!error || !error.pending) {
        this.clearPendingConversion();
        this._pendingRequestId = '';
      }
    } finally {
      this._resuming = false;
      if (resumeLocked) this._busy = false;
    }
  },
  // 引擎和输出方式只影响下一次转换，转换进行中不允许修改。
  selectOption(event) {
    if (this._busy || this.data.status !== 'idle') return;
    const { field, value } = event.currentTarget.dataset;
    if (!['engine', 'outputMode'].includes(field)) return;
    const next = { engine: this.data.engine, outputMode: this.data.outputMode, [field]: value || '' };
    this.setData(options.saveOptions(next));
  },
  async choose() {
    if (this._busy || this.data.choosing) return;
    if (this._pendingRequestId || this.readPendingConversion()) {
      await this.resumePendingConversion();
      return;
    }
    this._busy = true;
    this.setData({ choosing: true });
    try {
      if (!getApp().globalData.cloudReady) throw api.errorWithCode(4001, '');
      const selected = await file.chooseWord();
      if (!selected || !this._alive) return;
      this._selected = selected;
      // 选择器阶段的忙碌锁交给转换流程，避免 convertSelected 把内部调用当成重复点击。
      this._busy = false;
      await this.convertSelected();
    } catch (error) { showError(error); }
    finally {
      this._busy = false;
      if (this._alive) this.setData({ choosing: false });
    }
  },
  async openEditor() {
    if (this._busy) return
    try {
      const selected = await file.chooseWord()
      if (!selected) return
      const openid = await api.getOpenid()
      const uploaded = await file.uploadWord(selected.path, selected.ext, openid)
      await file.invoke('navigateTo', { url: `/pages/edit/edit?fileID=${encodeURIComponent(uploaded.fileID)}&fileName=${encodeURIComponent(selected.name)}` })
    } catch (error) { showError(error) }
  },
  async convertSelected() {
    if (this._busy || !this._selected) return;
    this._busy = true;
    const selected = this._selected;
    let sourceID = '';
    let submitted = false;
    const requestId = this._pendingRequestId || this.createRequestId();
    this._pendingRequestId = requestId;
    this.savePendingConversion(requestId, selected.name);
    this.setData({
      status: 'uploading', progress: 0, result: null, errorMessage: '',
      selectedName: selected.name, selectedSize: formatSize(selected.size), pending: true,
      convertingText: text.stages.pending, convertTip: text.keepOpen, convertProgress: 0
    });
    this._convertingSince = 0;
    let stopWatching = () => {};
    try {
      const openid = await api.getOpenid();
      if (!this._alive) return;
      const response = await file.uploadWord(selected.path, selected.ext, openid,
        (progress) => { if (this._alive) this.setData({ progress }); },
        (task) => { this._uploadTask = task; });
      sourceID = response.fileID;
      this._uploadTask = null;
      if (!this._alive) return;
      this.setData({ progress: 100 });
      this.showStage('pending');
      this._slowTimer = setTimeout(() => {
        if (this._alive && this.data.convertTip === text.keepOpen) this.setData({ convertTip: text.slow });
      }, SLOW_CONVERSION_MS);
      submitted = true;
      stopWatching = this.watchStages(requestId);
      let result;
      try {
        result = await api.call('convert', {
          fileID: sourceID, fileName: selected.name, clientRequestId: requestId,
          ...options.convertParams({ engine: this.data.engine, outputMode: this.data.outputMode })
        });
      } catch (error) {
        // 1006 = 云端已有同一请求在处理；transient = 响应在途中丢失。两者都改为轮询结果。
        if (!error || (error.code !== 1006 && !error.transient)) throw error;
        stopWatching();
        if (this._alive) this.setData({ pending: true, convertTip: text.backgroundConverting });
        result = await this.waitForConversion(requestId, selected.name);
      }
      stopWatching();
      this.applyConversionResult(result);
    } catch (error) {
      // 网络中断时保留请求 ID，后台完成后可恢复；其他错误才结束本次任务。
      if (this._alive) {
        this.setData({
          status: isCancel(error) ? 'idle' : 'error',
          pending: Boolean(error && (error.pending || (error.transient && submitted))),
          errorMessage: friendly(error)
        });
      }
      if (!error || (!error.pending && !error.transient)) {
        this.clearPendingConversion();
        this._pendingRequestId = '';
      }
    } finally {
      stopWatching();
      clearTimeout(this._slowTimer);
      this._uploadTask = null;
      this._busy = false;
      if (!submitted) {
        this.clearPendingConversion();
        this._pendingRequestId = '';
        if (this._alive) this.setData({ pending: false });
      }
      if (sourceID && !submitted) {
        try { await file.invoke('deleteFile', { fileList: [sourceID] }, wx.cloud); } catch (_) { /* 清理任务兜底处理已登记的源文件。 */ }
      }
    }
  },
  async retry() {
    if (this._busy) return;
    if (this._pendingRequestId || this.readPendingConversion()) {
      await this.resumePendingConversion();
      return;
    }
    // 小程序重启后恢复的任务失败时没有本地文件可重传，直接让用户重新选择。
    if (!this._selected) {
      await this.choose();
      return;
    }
    try {
      await file.invoke('access', { path: this._selected.path }, wx.getFileSystemManager());
      await this.convertSelected();
    } catch (_) { showError({ userMessage: text.fileGone }); }
  },
  // 放弃当前（可能卡住的）后台任务并重新选择文档。后台若仍完成，结果会出现在历史记录里。
  async restart() {
    if (this._busy) return;
    this._selected = null;
    this.clearPendingConversion();
    this._pendingRequestId = '';
    this.setData({ pending: false });
    await this.choose();
  },
  reset() {
    if (this._busy) return;
    this._selected = null;
    this.clearPendingConversion();
    this._pendingRequestId = '';
    this.setData({ status: 'idle', result: null, errorMessage: '', progress: 0, pending: false });
  },
  async resultAction(event) {
    if (this.data.actionBusy || !this.data.result) return;
    const action = event.currentTarget.dataset.action;
    const result = this.data.result;
    this.setData({ actionBusy: true });
    wx.showLoading({ title: action === 'link' ? text.fetchingLink : text.preparing, mask: true });
    try {
      if (action === 'link') {
        wx.hideLoading();
        await file.copyLink(result.id);
      } else {
        const path = await file.downloadPdf(result.pdfFileID, result.pdfName);
        wx.hideLoading();
        if (action === 'preview') {
          try {
            await file.previewPdf(path);
          } catch (error) {
            showError({ userMessage: '预览失败，请尝试发送到聊天或下载' });
          }
        } else if (action === 'share') await file.sharePdf(path, result.pdfName);
        else if (action === 'save') {
          await file.saveToDisk(path);
          wx.showToast({ title: text.saved, icon: 'success' });
        }
      }
    } catch (error) { showError(error); }
    finally {
      wx.hideLoading();
      if (this._alive) this.setData({ actionBusy: false });
    }
  },
  onShareAppMessage() { return { title: text.title, path: '/pages/index/index' }; },
  onShareTimeline() { return { title: text.title }; }
});
