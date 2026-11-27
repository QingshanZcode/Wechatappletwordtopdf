const api = require('../../utils/api');
const file = require('../../utils/file');
const { formatSize, formatTime, remainDays } = require('../../utils/format');
const { text, showError, friendly } = require('../../utils/messages');
const { HISTORY_PAGE_SIZE } = require('../../config');
const ACTION_RPX = 128;
const OPEN_RATIO = 0.35;
const axisLock = 6;
Page({
  data: { list: [], loading: false, hasMore: false, loadError: '', configured: false, actions: [] },
  onLoad() {
    this._alive = true; this._generation = 0; this._page = 0;
    this._openIndex = -1; this._touch = null; this._dragEndedAt = 0;
    let width = 375;
    try {
      width = (typeof wx.getWindowInfo === 'function' ? wx.getWindowInfo() : wx.getSystemInfoSync()).windowWidth || 375;
    } catch (_) { /* 使用默认宽度 */ }
    this._unit = width / 750;
    const actions = [
      { key: 'share', label: text.shareAction },
      { key: 'link', label: text.linkAction }
    ];
    if (file.isPC()) actions.push({ key: 'save', label: text.saveAction });
    actions.push({ key: 'delete', label: text.deleteButton });
    this._actionWidth = actions.length * ACTION_RPX * this._unit;
    this.setData({ actions });
  },
  onShow() {
    this.setData({ configured: getApp().globalData.cloudReady });
    this.load(true);
  },
  onHide() { this.closeSwipe(); },
  onUnload() { this._alive = false; this._generation += 1; },
  async onPullDownRefresh() {
    try { await this.load(true); }
    finally { wx.stopPullDownRefresh(); }
  },
  onReachBottom() { if (this.data.hasMore && !this.data.loading) this.load(false); },
  reload() { this.load(true); },
  setOffset(index, offset, dragging) {
    if (index < 0 || index >= this.data.list.length) return;
    this.setData({ [`list[${index}].offset`]: offset, [`list[${index}].dragging`]: dragging });
  },
  closeSwipe() {
    const index = this._openIndex;
    this._openIndex = -1;
    if (index >= 0) this.setOffset(index, 0, false);
  },
  swipeStart(event) {
    const point = event.touches && event.touches[0];
    const index = Number(event.currentTarget.dataset.index);
    if (!point || !Number.isInteger(index)) return;
    // 同一时间只展开一行，其余行保持原位。
    if (this._openIndex >= 0 && this._openIndex !== index) this.closeSwipe();
    const row = this.data.list[index];
    this._touch = { index, x: point.clientX, y: point.clientY, base: row && row.offset || 0, axis: '' };
  },
  swipeMove(event) {
    const touch = this._touch;
    const point = event.touches && event.touches[0];
    if (!touch || !point || touch.axis === 'y') return;
    const dx = point.clientX - touch.x;
    const dy = point.clientY - touch.y;
    if (!touch.axis) {
      if (Math.abs(dx) < axisLock && Math.abs(dy) < axisLock) return;
      touch.axis = Math.abs(dx) > Math.abs(dy) * 1.2 ? 'x' : 'y';
      if (touch.axis === 'y') return;
    }
    // 越过边界时带一点阻尼，松手后回弹。
    let offset = touch.base + dx;
    if (offset > 0) offset = offset * 0.25;
    else if (offset < -this._actionWidth) offset = -this._actionWidth + (offset + this._actionWidth) * 0.25;
    touch.last = offset;
    this.setOffset(touch.index, offset, true);
  },
  swipeEnd() {
    const touch = this._touch;
    this._touch = null;
    if (!touch || touch.axis !== 'x') return;
    this._dragEndedAt = Date.now();
    const offset = touch.last === undefined ? touch.base : touch.last;
    const opening = touch.base < 0 ? offset < -this._actionWidth * (1 - OPEN_RATIO) : offset < -this._actionWidth * OPEN_RATIO;
    this.setOffset(touch.index, opening ? -this._actionWidth : 0, false);
    this._openIndex = opening ? touch.index : -1;
  },
  async load(reset) {
    if (!this.data.configured) return;
    if (!reset && this.data.loading) return;
    const generation = reset ? ++this._generation : this._generation;
    const page = reset ? 0 : this._page;
    this.setData({ loading: true, loadError: '' });
    try {
      const result = await api.call('api', { action: 'list', page, pageSize: HISTORY_PAGE_SIZE });
      if (!this._alive || generation !== this._generation) return;
      const decorated = result.list.map((item) => ({
        ...item, sizeLabel: formatSize(item.pdfSize), timeLabel: formatTime(item.createdAt),
        modeLabel: item.quality && item.quality.outputMode === 'image' ? '图片版' : '',
        days: remainDays(item.expireAt), offset: 0, dragging: false
      }));

      if (reset) {
        // 重置时直接使用新数据，无需去重
        this._openIndex = -1;
        this.setData({ list: decorated, hasMore: result.hasMore });
      } else {
        // 追加时只检查新数据与已有数据的重复，避免全量遍历
        const existingIds = new Set(this.data.list.map(item => item._id));
        const newItems = decorated.filter(item => !existingIds.has(item._id));
        this.setData({
          list: this.data.list.concat(newItems),
          hasMore: result.hasMore
        });
      }
      this._page = page + 1;
      getApp().globalData.historyDirty = false;
    } catch (error) {
      if (this._alive && generation === this._generation) this.setData({ loadError: friendly(error) });
    } finally {
      if (this._alive && generation === this._generation) this.setData({ loading: false });
    }
  },
  findRecord(event) { return this.data.list.find((item) => item._id === event.currentTarget.dataset.id); },
  async preview(event) {
    // 刚拖动完或行处于展开状态时，点击只用于收起，不触发预览。
    if (Date.now() - this._dragEndedAt < 350) return;
    if (this._openIndex >= 0) { this.closeSwipe(); return; }
    const record = this.findRecord(event);
    if (record) await this.perform('preview', record);
  },
  more(event) {
    const index = this.data.list.findIndex((item) => item._id === event.currentTarget.dataset.id);
    if (index < 0) return;
    if (this._openIndex === index) { this.closeSwipe(); return; }
    this.closeSwipe();
    this._openIndex = index;
    this.setOffset(index, -this._actionWidth, false);
  },
  async swipeAction(event) {
    if (this._actionBusy) return;
    const record = this.findRecord(event);
    const action = event.currentTarget.dataset.action;
    if (!record) return;
    this.closeSwipe();
    if (action !== 'delete') { await this.perform(action, record); return; }
    this._actionBusy = true;
    try { await this.remove(record); }
    catch (error) { showError(error); }
    finally { this._actionBusy = false; }
  },
  async perform(action, record, locked = false) {
    if (this._actionBusy && !locked) return;
    this._actionBusy = true;
    wx.showLoading({ title: action === 'link' ? text.fetchingLink : text.preparing, mask: true });
    try {
      if (action === 'link') {
        wx.hideLoading();
        await file.copyLink(record._id);
      } else {
        const path = await file.downloadPdf(record.pdfFileID, record.pdfName);
        wx.hideLoading();
        if (action === 'preview') {
          try {
            await file.previewPdf(path);
          } catch (error) {
            showError({ userMessage: '预览失败，请尝试发送到聊天或下载' });
          }
        } else if (action === 'share') await file.sharePdf(path, record.pdfName);
        else if (action === 'save') {
          await file.saveToDisk(path);
          wx.showToast({ title: text.saved, icon: 'success' });
        }
      }
    } catch (error) { showError(error); }
    finally { wx.hideLoading(); if (!locked) this._actionBusy = false; }
  },
  async remove(record) {
    const { confirm } = await file.invoke('showModal', {
      title: text.deleteTitle, content: text.deleteContent, confirmText: text.deleteButton, confirmColor: '#A22E3D'
    });
    if (!confirm) return;
    wx.showLoading({ title: text.deleting, mask: true });
    try {
      await api.call('api', { action: 'remove', id: record._id });
      await file.clearCached(record.pdfFileID);
      this.setData({ list: this.data.list.filter((item) => item._id !== record._id) });
      wx.hideLoading();
      wx.showToast({ title: text.deleted, icon: 'success' });
      // 删除后只从列表移除，避免重置分页导致用户已加载的数据丢失
    } catch (error) {
      wx.showToast({ title: text.deleteFailed || '删除失败，请重试', icon: 'none' });
    } finally { wx.hideLoading(); }
  },
  async goConvert() {
    try { await file.invoke('switchTab', { url: '/pages/index/index' }); }
    catch (error) { showError(error); }
  }
});
