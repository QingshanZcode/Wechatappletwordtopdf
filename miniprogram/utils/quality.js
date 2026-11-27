const ENGINE_LABELS = { x2t: 'ONLYOFFICE', libreoffice: 'LibreOffice' };
function qualityPresentation(quality) {
  if (!quality || !['libreoffice', 'x2t'].includes(quality.engine)) return { pageLabel: '', qualityWarnings: [] };
  const image = quality.outputMode === 'image';
  const pages = Number.isInteger(quality.pdfPages) && quality.pdfPages > 0 ? quality.pdfPages : 0;
  const warnings = new Set(Array.isArray(quality.warnings) ? quality.warnings : []);
  const qualityWarnings = [];
  if (quality.engine === 'libreoffice' && quality.fallbackFrom === 'x2t') {
    qualityWarnings.push({ id: 'fallback', text: 'ONLYOFFICE 未能完成转换，本次已由 LibreOffice 备用引擎生成，请预览核对版式。' });
  }
  if (image) {
    qualityWarnings.push({ id: 'image', text: '本文件为图片版 PDF：每页以图片保存，文字无法选中、搜索或复制。' });
  }
  if (warnings.has('font_substitution')) {
    const fonts = Array.isArray(quality.missingFonts) ? quality.missingFonts : [];
    const names = fonts.join('、');
    qualityWarnings.push({
      id: 'fonts',
      text: names
        ? `服务端未安装以下字体：${names}。请改用常见字体，或联系管理员补齐。`
        : '服务端未安装文档中的部分字体。请改用常见字体，或联系管理员补齐。'
    });
  }
  if (warnings.has('page_count_differs')) {
    qualityWarnings.push({
      id: 'pages',
      text: `PDF 为 ${pages} 页，文档上次保存的页数为 ${quality.sourcePageCountHint} 页。保存页数可能过时，请核对实际版式。`
    });
  }
  if (warnings.has('blank_page_candidates')) {
    const blank = Array.isArray(quality.blankPageCandidates) ? quality.blankPageCandidates : [];
    qualityWarnings.push({
      id: 'blank',
      text: `第 ${blank.slice(0, 10).join('、')}${blank.length > 10 ? ' 等' : ''} 页可能为空白，已保留。请确认是否为手动分页或分节所需。`
    });
  }
  if (warnings.has('embedded_fonts_unverified')) {
    qualityWarnings.push({ id: 'embedded', text: '文档包含服务端无法确认的嵌入字体，请检查字体效果和分页。' });
  }
  if (warnings.has('complex_objects')) {
    qualityWarnings.push({ id: 'objects', text: '文档包含嵌入对象或特殊图形，请重点核对相关页面。' });
  }
  if (warnings.has('legacy_document')) {
    qualityWarnings.push({ id: 'legacy', text: '.doc 文档无法完整检查原始字体；格式异常时请在原编辑软件中另存为 .docx 后重试。' });
  } else if (warnings.has('inspection_incomplete')) {
    qualityWarnings.push({ id: 'incomplete', text: '部分版式检查未完成，请预览确认页数、字体和空白页。' });
  }
  if (quality.engine === 'x2t' && quality.fallbackFrom === 'libreoffice') {
    qualityWarnings.push({ id: 'switched', text: 'LibreOffice 暂时不可用，本次已改由 ONLYOFFICE 生成，请预览核对版式。' });
  }
  return {
    pageLabel: pages ? `${pages} 页` : '', qualityWarnings,
    modeLabel: image ? '图片版' : '', engineLabel: ENGINE_LABELS[quality.engine]
  };
}
module.exports = { qualityPresentation };
