const api = require('../../utils/api')
const file = require('../../utils/file')
const config = require('../../config')
const options = require('../../utils/options')
const { showError } = require('../../utils/messages')

Page({
  data: {
    fileName: '', fileID: '', paragraphCount: 0, visibleParagraphs: [],
    topSpacer: 0, bottomSpacer: 0, findText: '', replaceText: '', busy: false, dirty: false
  },
  onLoad(options = {}) {
    this._alive = true
    this._saved = true
    this.setData({ fileID: decodeURIComponent(options.fileID || ''), fileName: decodeURIComponent(options.fileName || 'Word 文档') })
    if (options.fileID) this.open()
  },
  onUnload() { this._alive = false },
  onBackPress() {
    if (!this.data.dirty || this._leaving) return false
    wx.showModal({
      title: '放弃未保存的修改？',
      content: '当前文档的文字修改尚未保存。',
      success: (result) => {
        if (!result.confirm) return
        this._leaving = true
        file.invoke('navigateBack', { delta: 1 }).catch(() => { this._leaving = false })
      }
    })
    return true
  },
  async open() {
    try {
      const result = await api.call('api', { action: 'documentOpen', fileID: this.data.fileID })
      this._paragraphs = result.paragraphs || []
      this._originalTexts = this._paragraphs.map((item) => item.text)
      this.renderWindow(0)
      this.setData({ paragraphCount: this._paragraphs.length, dirty: false })
    } catch (error) { showError(error) }
  },
  renderWindow(start) {
    const paragraphs = this._paragraphs || []
    const windowSize = 40
    const rowHeight = 180
    const first = Math.max(0, Math.min(start, Math.max(0, paragraphs.length - windowSize)))
    const last = Math.min(paragraphs.length, first + windowSize)
    this.setData({
      visibleParagraphs: paragraphs.slice(first, last),
      topSpacer: first * rowHeight,
      bottomSpacer: Math.max(0, paragraphs.length - last) * rowHeight
    })
  },
  onScroll(event) {
    const windowInfo = wx.getWindowInfo ? wx.getWindowInfo() : { windowWidth: 375 }
    const scrollRpx = (event.detail.scrollTop || 0) * 750 / (windowInfo.windowWidth || 375)
    const start = Math.max(0, Math.floor(scrollRpx / 180) - 8)
    this.renderWindow(start)
  },
  onInput(event) {
    const index = Number(event.currentTarget.dataset.index)
    if (!this._paragraphs || !this._paragraphs[index]) return
    this._paragraphs[index].text = event.detail.value
    this._saved = false
    this.setData({ dirty: true })
  },
  onFind(event) { this.setData({ findText: event.detail.value }) },
  onReplace(event) { this.setData({ replaceText: event.detail.value }) },
  async replaceAll() {
    const find = this.data.findText
    if (!find) return
    const matches = (this._paragraphs || []).reduce((count, item) => item.editable
      ? count + item.text.split(find).length - 1 : count, 0)
    if (!matches) return
    const answer = await file.invoke('showModal', {
      title: '确认替换',
      content: `将在 ${matches} 处替换文字。`,
      confirmText: '替换'
    })
    if (!answer.confirm) return
    for (const item of this._paragraphs) {
      if (item.editable) item.text = item.text.split(find).join(this.data.replaceText)
    }
    this._saved = false
    this.setData({ dirty: true })
    this.renderWindow(0)
  },
  edits() {
    return (this._paragraphs || []).filter((item) => item.editable && item.text !== this._originalTexts[item.index])
      .map((item) => ({ index: item.index, text: item.text }))
  },
  async saveDocx() {
    await this.save(false)
  },
  async savePdf() {
    await this.save(true)
  },
  async save(toPdf) {
    if (this.data.busy) return
    this.setData({ busy: true })
    try {
      const paragraphEdits = this.edits()
      if (paragraphEdits.length > config.MAX_EDIT_PARAGRAPHS) throw api.errorWithCode(1001, '')
      if (!toPdf) {
        const saved = await api.call('api', {
          action: 'documentSave', fileID: this.data.fileID,
          fileName: this.data.fileName, paragraphEdits
        })
        const downloaded = await file.downloadDocx(saved.fileID, saved.fileName)
        await file.shareDocx(downloaded, saved.fileName)
        this.setData({ fileID: saved.fileID, fileName: saved.fileName, dirty: false })
        this._originalTexts = this._paragraphs.map((item) => item.text)
        this._saved = true
      } else {
        const converted = await api.call('convert', {
          fileID: this.data.fileID, fileName: this.data.fileName,
          paragraphEdits,
          clientRequestId: `${Date.now()}-edit-${Math.random().toString(36).slice(2, 10)}`,
          ...options.convertParams(options.readOptions())
        })
        const pdf = await file.downloadPdf(converted.pdfFileID, converted.pdfName)
        await file.sharePdf(pdf, converted.pdfName)
        this.setData({ dirty: false })
        this._saved = true
      }
    } catch (error) { showError(error) }
    finally { if (this._alive) this.setData({ busy: false }) }
  }
})
