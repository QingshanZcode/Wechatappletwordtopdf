const MAX_BYTES = 10 * 1024 * 1024;
const MAX_PARAGRAPH_EDITS = 200;
const MAX_EDIT_TEXT = 5000;
function validateParagraphEdits(edits) {
  if (!Array.isArray(edits) || edits.length > MAX_PARAGRAPH_EDITS) return false;
  return edits.every((item) => item && Number.isSafeInteger(item.index) && item.index >= 0 &&
    typeof item.text === 'string' && item.text.length <= MAX_EDIT_TEXT &&
    !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(item.text));
}
const ENGINES = ['libreoffice', 'x2t'];
const OUTPUT_MODES = ['standard', 'image'];
// 用户在小程序里的选择优先；未选择时使用 CONVERTER_ENGINE，都没有则由转换服务决定。
function conversionOptions(event, env = {}) {
  const configured = String(env.CONVERTER_ENGINE || '').trim().toLowerCase();
  const engine = ENGINES.includes(event && event.engine) ? event.engine : ENGINES.includes(configured) ? configured : '';
  const outputMode = OUTPUT_MODES.includes(event && event.outputMode) ? event.outputMode : 'standard';
  return { engine, outputMode };
}
function validateInput(event, openid) {
  if (!openid) return { code: 1004, msg: '无法确认用户身份' };
  const { fileID, fileName } = event || {};
  if (typeof fileID !== 'string' || !fileID.startsWith('cloud://') ||
    typeof fileName !== 'string' || !fileName.trim() || fileName.length > 200 ||
    /[\x00-\x1f\x7f]/.test(fileName)) return { code: 1001, msg: '参数错误' };
  const ext = (fileName.split('.').pop() || '').toLowerCase();
  if (!['doc', 'docx'].includes(ext)) return { code: 1002, msg: '文件类型不支持' };
  const separator = fileID.indexOf('/', 8);
  const path = separator >= 0 ? fileID.slice(separator + 1) : '';
  const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = path.match(new RegExp(`^uploads/${escape(openid)}/([0-9]+)-[a-z0-9]{6}\\.(docx?)$`));
  if (!match || match[2] !== ext) return { code: 1004, msg: '无权访问该文件' };
  return { ext, pdfName: fileName.slice(0, -(ext.length + 1)) + '.pdf' };
}
const RASTER_MESSAGES = {
  raster_unavailable: '图片版 PDF 生成组件不可用，请改用标准 PDF',
  raster_too_many_pages: '文档超过 300 页，无法生成图片版 PDF，请使用标准 PDF',
  raster_too_large: '图片版 PDF 超过大小限制，请使用标准 PDF 或拆分文档',
  raster_timeout: '生成图片版 PDF 超时，请使用标准 PDF 或拆分文档',
  raster_failed: '图片版 PDF 生成失败，请使用标准 PDF'
};
function responseJson(error) {
  let value = error.response && error.response.data;
  try {
    if (Buffer.isBuffer(value) || value instanceof ArrayBuffer) {
      value = value.byteLength > 128 * 1024 ? null : JSON.parse(Buffer.from(value).toString('utf8'));
    } else if (typeof value === 'string') value = value.length <= 128 * 1024 ? JSON.parse(value) : null;
  } catch (_) { value = null; }
  return value && typeof value === 'object' ? value : null;
}
function serviceFailure(error) {
  const status = error.response && error.response.status;
  if ([422, 503, 504].includes(status)) {
    const body = responseJson(error);
    // 只展示白名单内的提示，不透传后端文本。
    if (body && body.code === 2007) {
      return { code: 2007, msg: RASTER_MESSAGES[body.reason] || RASTER_MESSAGES.raster_failed };
    }
  }
  if (['ECONNABORTED', 'ETIMEDOUT'].includes(error.code) || status === 504) return { code: 2001, msg: '转换服务超时' };
  if (status === 409) {
    // Axios uses arraybuffer for PDF responses, including JSON error bodies.
    let value = error.response.data;
    try {
      if (Buffer.isBuffer(value) || value instanceof ArrayBuffer) {
        if (value.byteLength > 128 * 1024) value = null;
        else value = JSON.parse(Buffer.from(value).toString('utf8'));
      } else if (typeof value === 'string') {
        value = value.length <= 128 * 1024 ? JSON.parse(value) : null;
      }
    } catch (_) { value = null; }
    const missingFonts = [...new Set((value && Array.isArray(value.missingFonts) ? value.missingFonts : [])
      .filter((font) => typeof font === 'string')
      .map((font) => font.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 96).trim())
      .filter(Boolean))].slice(0, 128);
    return {
      code: 2006, missingFonts,
      msg: missingFonts.length
        ? `服务端未安装以下字体：${missingFonts.join('、')}。请改用常见字体，或联系管理员补齐。`
        : '原文档字体缺失或无法确认，严格字体检查已停止转换'
    };
  }
  if (status === 400) {
    let value = error.response && error.response.data;
    try {
      if (Buffer.isBuffer(value) || value instanceof ArrayBuffer) value = JSON.parse(Buffer.from(value).toString('utf8'));
      else if (typeof value === 'string') value = JSON.parse(value);
    } catch (_) { value = null; }
    if (value && value.code === 1001) return { code: 1001, msg: '编辑内容无效' };
  }
  if ([400, 415, 422].includes(status)) return { code: 2002, msg: '文档可能已加密或损坏' };
  return { code: 2003, msg: '转换服务不可用' };
}
function parseQuality(headers = {}) {
  const encoded = headers['x-conversion-quality'];
  if (typeof encoded !== 'string' || encoded.length > 8192 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return null;
  try {
    const value = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
    if (!value || !['libreoffice', 'x2t'].includes(value.engine)) return null;
    const count = (number) => Number.isInteger(number) && number > 0 && number <= 10000 ? number : null;
    const string = (input, max) => typeof input === 'string' ? input.replace(/[\x00-\x1f\x7f]/g, '').slice(0, max) : '';
    const pdfPages = count(value.pdfPages);
    const known = new Set([
      'font_substitution', 'page_count_differs', 'blank_page_candidates',
      'embedded_fonts_unverified', 'legacy_document', 'complex_objects', 'inspection_incomplete'
    ]);
    return {
      engine: value.engine, engineVersion: string(value.engineVersion, 40),
      ...(['x2t', 'libreoffice'].includes(value.fallbackFrom) && value.fallbackFrom !== value.engine
        ? { fallbackFrom: value.fallbackFrom } : {}),
      sourceApplication: string(value.sourceApplication, 80),
      sourcePageCountHint: count(value.sourcePageCountHint), pdfPages,
      missingFonts: (Array.isArray(value.missingFonts) ? value.missingFonts : [])
        .map((font) => string(font, 64)).filter(Boolean).slice(0, 16),
      blankPageCandidates: (Array.isArray(value.blankPageCandidates) ? value.blankPageCandidates : [])
        .filter((page) => Number.isInteger(page) && page > 0 && pdfPages && page <= pdfPages).slice(0, 100),
      warnings: [...new Set((Array.isArray(value.warnings) ? value.warnings : []).filter((code) => known.has(code)))],
      automaticBlankPagesSkipped: value.automaticBlankPagesSkipped === true,
      inspectionComplete: value.inspectionComplete === true, fontCheckComplete: value.fontCheckComplete === true,
      ...(value.outputMode === 'image' ? {
        outputMode: 'image',
        imageDpi: Number.isInteger(value.imageDpi) && value.imageDpi >= 50 && value.imageDpi <= 600 ? value.imageDpi : null
      } : {}),
      ...(Number.isInteger(value.pageBreaksNormalized) && value.pageBreaksNormalized > 0
        ? { pageBreaksNormalized: Math.min(value.pageBreaksNormalized, 10000) } : {})
    };
  } catch (_) { return null; }
}
module.exports = { conversionOptions, MAX_BYTES, MAX_PARAGRAPH_EDITS, MAX_EDIT_TEXT, validateParagraphEdits, validateInput, serviceFailure, parseQuality };
