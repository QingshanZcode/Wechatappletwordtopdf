const fs = require('fs/promises');
const path = require('path');

function safeText(value, max) {
  return typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, '').slice(0, max) : '';
}
function pageCount(value) {
  return Number.isInteger(value) && value > 0 && value <= 10000 ? value : null;
}
function normalizeQuality(value) {
  if (!value || !['libreoffice', 'x2t'].includes(value.engine)) return null;
  const pdfPages = pageCount(value.pdfPages);
  const sourcePageCountHint = pageCount(value.sourcePageCountHint);
  const missingFonts = [...new Set((Array.isArray(value.missingFonts) ? value.missingFonts : [])
    .map((font) => safeText(font, 64)).filter(Boolean))].slice(0, 16);
  const blankPageCandidates = [...new Set((Array.isArray(value.blankPageCandidates) ? value.blankPageCandidates : [])
    .filter((page) => Number.isInteger(page) && page > 0 && pdfPages && page <= pdfPages))].sort((a, b) => a - b).slice(0, 100);
  const warnings = [];
  if (missingFonts.length) warnings.push('font_substitution');
  if (sourcePageCountHint && pdfPages && sourcePageCountHint !== pdfPages) warnings.push('page_count_differs');
  if (blankPageCandidates.length) warnings.push('blank_page_candidates');
  if (value.embeddedFontsUnverified === true) warnings.push('embedded_fonts_unverified');
  if (value.legacyDocument === true) warnings.push('legacy_document');
  if (value.complexObjects === true) warnings.push('complex_objects');
  if (value.inspectionComplete !== true || value.fontCheckComplete !== true) warnings.push('inspection_incomplete');
  return {
    engine: value.engine, engineVersion: safeText(value.engineVersion, 40),
    ...(['x2t', 'libreoffice'].includes(value.fallbackFrom) && value.fallbackFrom !== value.engine
      ? { fallbackFrom: value.fallbackFrom } : {}),
    sourceApplication: safeText(value.sourceApplication, 80),
    sourcePageCountHint, pdfPages, missingFonts, blankPageCandidates, warnings,
    automaticBlankPagesSkipped: value.automaticBlankPagesSkipped === true,
    inspectionComplete: value.inspectionComplete === true,
    fontCheckComplete: value.fontCheckComplete === true,
    ...(value.outputMode === 'image' ? {
      outputMode: 'image',
      imageDpi: Number.isInteger(value.imageDpi) && value.imageDpi >= 50 && value.imageDpi <= 600 ? value.imageDpi : null
    } : {}),
    ...(Number.isInteger(value.pageBreaksNormalized) && value.pageBreaksNormalized > 0
      ? { pageBreaksNormalized: Math.min(value.pageBreaksNormalized, 10000) } : {})
  };
}
async function readQuality(jobDir) {
  try {
    const target = path.join(jobDir, 'quality.json');
    if ((await fs.stat(target)).size > 64 * 1024) return null;
    return normalizeQuality(JSON.parse(await fs.readFile(target, 'utf8')));
  } catch (_) { return null; }
}
async function readFontError(jobDir) {
  try {
    const target = path.join(jobDir, 'font-error.json');
    if ((await fs.stat(target)).size > 128 * 1024) return null;
    const value = JSON.parse(await fs.readFile(target, 'utf8'));
    if (!value || value.code !== 6) return null;
    return {
      missingFonts: [...new Set((Array.isArray(value.missingFonts) ? value.missingFonts : [])
        .map((font) => safeText(font, 96).trim()).filter(Boolean))].slice(0, 128),
      fontCheckComplete: value.fontCheckComplete === true
    };
  } catch (_) { return null; }
}
module.exports = { normalizeQuality, readQuality, readFontError };
