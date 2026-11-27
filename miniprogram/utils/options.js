// 用户可选的转换引擎与输出方式，选择保存在本地，下次打开沿用。
const config = require('../config');
const STORAGE_KEY = 'convertOptions';
const ENGINES = [
  { value: '', label: '自动推荐', desc: '优先 ONLYOFFICE，失败时自动改用 LibreOffice' },
  { value: 'x2t', label: 'ONLYOFFICE', desc: '版式更接近 Word，适合复杂排版' },
  { value: 'libreoffice', label: 'LibreOffice', desc: '兼容性好，适合旧版 .doc' }
];
const MODES = [
  { value: 'standard', label: '标准 PDF', desc: '保留文字，可选中、搜索，体积小' },
  { value: 'image', label: '图片版 PDF', desc: '每页转为图片，外观固定；文字不可选中，体积较大' }
];
const DEFAULTS = { engine: '', outputMode: 'standard' };
function normalize(value) {
  const engine = value && ENGINES.some((item) => item.value === value.engine) ? value.engine : DEFAULTS.engine;
  const outputMode = value && MODES.some((item) => item.value === value.outputMode) ? value.outputMode : DEFAULTS.outputMode;
  return { engine, outputMode };
}
function readOptions() {
  try { return normalize(wx.getStorageSync(STORAGE_KEY)); } catch (_) { return { ...DEFAULTS }; }
}
function saveOptions(value) {
  const options = normalize(value);
  try { wx.setStorageSync(STORAGE_KEY, options); } catch (_) { /* 存储失败只影响下次默认值。 */ }
  return options;
}
// 生成 convert 云函数参数；用户未指定引擎时沿用 config.PREFER_ENGINE。
function convertParams(value) {
  const options = normalize(value);
  const engine = options.engine || config.PREFER_ENGINE;
  return {
    ...(['x2t', 'libreoffice'].includes(engine) ? { engine } : {}),
    ...(options.outputMode === 'image' ? { outputMode: 'image' } : {})
  };
}
module.exports = { ENGINES, MODES, DEFAULTS, normalize, readOptions, saveOptions, convertParams };
