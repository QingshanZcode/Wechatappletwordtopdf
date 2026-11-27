/*
 * 把本机常用的中英文字体复制到 converter-service/fonts/，随部署包一起打进镜像。
 * 用法：node scripts/collect-fonts.js [--tiers latin,cjk,cjk-extra] [--source DIR] [--dry-run]
 *   latin      Office 常用英文字体（Arial / Times New Roman / Calibri / Cambria / Consolas ...）
 *   cjk        常用中文字体（宋体 / 黑体 / 楷体 / 仿宋 / 微软雅黑）
 *   cjk-extra  更多中文字体（等线 / 隶书 / 幼圆 / 华文系列 / 方正舒体姚体）
 * 默认 latin,cjk。字体文件体积大，只复制所选档位。新增文件自动登记到 NOTICE.txt。
 * 采集不授予许可；仅限学习/个人使用，不得再分发镜像或部署包，云端使用须另行核实授权。
 */
const fs = require('fs');
const path = require('path');

const TIERS = {
  latin: [
    /^arial(bd|bi|i|n|nb|nbi|ni)?\.ttf$/i, /^ariblk\.ttf$/i,
    /^times(bd|bi|i)?\.ttf$/i, /^cour(bd|bi|i)?\.ttf$/i,
    /^calibri(b|i|l|z|li)?\.ttf$/i, /^cambria(b|i|z)?\.tt[fc]$/i,
    /^consola(b|i|z)?\.ttf$/i, /^georgia(b|i|z)?\.ttf$/i, /^verdana(b|i|z)?\.ttf$/i,
    /^tahoma(bd)?\.ttf$/i, /^segoeui(b|i|l|z|sl)?\.ttf$/i,
    /^trebuc(bd|bi|it)?\.ttf$/i, /^comic(bd|i|z)?\.ttf$/i, /^impact\.ttf$/i,
    /^pala(b|i|bi)?\.ttf$/i, /^constan(b|i|z)?\.ttf$/i, /^corbel(b|i|l|z|li)?\.ttf$/i,
    /^candara(b|i|l|z|li)?\.ttf$/i, /^gara(bd|it)?\.ttf$/i, /^bookos(b|i|bi)?\.ttf$/i,
    /^century\.ttf$/i, /^framd(it)?\.ttf$/i,
    /^lucon\.ttf$/i, /^symbol\.ttf$/i, /^wingding\.ttf$/i, /^webdings\.ttf$/i
  ],
  cjk: [
    /^simsun\.ttc$/i, /^simhei\.ttf$/i, /^simkai\.ttf$/i, /^simfang\.ttf$/i,
    /^(?:fangsong_gb2312|\u4eff\u5b8b_gb2312)\.ttf$/i,
    /^msyh\.ttc$/i, /^msyhbd\.ttc$/i
  ],
  'cjk-extra': [
    /^deng(b|l)?\.ttf$/i, /^msyhl\.ttc$/i, /^simli\.ttf$/i, /^simyou\.ttf$/i,
    /^st(fangso|kaiti|song|xihei|zhongs)\.ttf$/i, /^fzstk\.ttf$/i, /^fzytk\.ttf$/i,
    /^stheiti(?:[ _-]?(?:light|medium))?\.tt[fc]$/i,
    /^msjh(bd|l)?\.ttc$/i, /^mingliu(b)?\.ttc$/i, /^kaiu\.ttf$/i,
    /^msgothic\.ttc$/i, /^malgun(bd|sl)?\.ttf$/i
  ]
};

function option(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

function collectFonts({ source, target, tiers, dryRun = false }) {
  for (const tier of tiers) {
    if (!Object.hasOwn(TIERS, tier)) throw new Error('Unknown tier: ' + tier);
  }
  if (!fs.existsSync(source)) throw new Error('Font source not found: ' + source);
  const notice = path.join(target, 'NOTICE.txt');
  // Never create a deployable font directory without the existing license notice.
  if (!dryRun) fs.readFileSync(notice, 'utf8');
  const available = fs.readdirSync(source, { withFileTypes: true }).filter((item) => item.isFile()).map((item) => item.name);
  const patterns = tiers.flatMap((tier) => TIERS[tier]);
  const selected = available.filter((name) => patterns.some((pattern) => pattern.test(name))).sort();
  let total = 0;
  const copiedFiles = [];
  for (const name of selected) {
    const from = path.join(source, name);
    const to = path.join(target, name);
    const size = fs.statSync(from).size;
    total += size;
    if (dryRun) continue;
    const unchanged = fs.existsSync(to) && fs.statSync(to).size === size
      && fs.readFileSync(from).equals(fs.readFileSync(to));
    if (unchanged) continue;
    // Register before copying so no newly copied font is left without provenance.
    fs.appendFileSync(notice, '\nCollected font: ' + JSON.stringify(name)
      + '\nSource: ' + JSON.stringify(path.resolve(from))
      + '\nLicense: unverified; treat as proprietary. The supplied product/vendor'
      + ' license applies; this collector grants no cloud/server-use or redistribution rights.'
      + '\nStudy / personal use only; do not redistribute the image or deployment package.\n');
    fs.copyFileSync(from, to);
    copiedFiles.push(name);
  }
  return { selected, bytes: total, copiedFiles };
}

function main() {
  const source = option('--source', process.env.FONT_SOURCE || 'C:\\Windows\\Fonts');
  const target = path.join(__dirname, '..', 'converter-service', 'fonts');
  const tiers = option('--tiers', 'latin,cjk').split(',').map((item) => item.trim()).filter(Boolean);
  const dryRun = process.argv.includes('--dry-run');
  let result;
  try {
    result = collectFonts({ source, target, tiers, dryRun });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
    return;
  }
  const { selected, bytes, copiedFiles } = result;
  console.log(`${dryRun ? 'Would collect' : 'Collected'} ${selected.length} font files (` +
    `${(bytes / 1048576).toFixed(1)} MB, ${copiedFiles.length} newly copied) from tiers: ${tiers.join(', ')}`);
  if (copiedFiles.length) console.log('New / updated files: ' + copiedFiles.join(', '));
}

if (require.main === module) main();

module.exports = { collectFonts, TIERS };
