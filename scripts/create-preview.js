const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
// 仅供布局验收：渲染真实 WXML/WXSS，不模拟云服务成功，不编入小程序。
function evaluate(expression, scope) {
  try { return Function(...Object.keys(scope), `return (${expression})`)(...Object.values(scope)); }
  catch (_) { return ''; }
}
function parse(source) {
  const rootNode = { tag: 'root', children: [] };
  const stack = [rootNode];
  const token = /<\/?[\w-]+(?:[^>"']|"[^"]*"|'[^']*')*>|[^<]+/g;
  for (const match of source.matchAll(token)) {
    const item = match[0];
    if (!item.startsWith('<')) stack.at(-1).children.push({ text: item });
    else if (item.startsWith('</')) stack.pop();
    else {
      const tag = item.match(/^<([\w-]+)/)[1];
      const attrs = {};
      for (const attribute of item.matchAll(/([\w:-]+)="([^"]*)"/g)) attrs[attribute[1]] = attribute[2];
      if (/\bwx:else\b/.test(item)) attrs['wx:else'] = '';
      const node = { tag, attrs, children: [] };
      stack.at(-1).children.push(node);
      if (!item.endsWith('/>')) stack.push(node);
    }
  }
  return rootNode;
}
const escape = (value) => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
function interpolate(value, scope) {
  return value.replace(/\{\{([\s\S]*?)\}\}/g, (_, expression) => escape(evaluate(expression, scope)));
}
function renderChildren(nodes, scope) {
  let branch = false;
  return nodes.map((node) => {
    if (node.text !== undefined) return interpolate(node.text, scope);
    const attrs = node.attrs || {};
    const check = (key) => Boolean(evaluate((attrs[key] || '').replace(/^\{\{|\}\}$/g, ''), scope));
    if ('wx:if' in attrs) {
      branch = check('wx:if');
      if (!branch) return '';
    } else if ('wx:elif' in attrs) {
      if (branch) return '';
      branch = check('wx:elif');
      if (!branch) return '';
    } else if ('wx:else' in attrs) {
      if (branch) return '';
      branch = true;
    } else if (node.tag !== 'block') branch = false;
    if ('wx:for' in attrs) {
      const list = evaluate(attrs['wx:for'].replace(/^\{\{|\}\}$/g, ''), scope) || [];
      const copy = { ...node, attrs: { ...attrs } };
      delete copy.attrs['wx:for'];
      return list.map((item, index) => renderNode(copy, { ...scope, item, index })).join('');
    }
    return renderNode(node, scope);
  }).join('');
}
function renderNode(node, scope) {
  if (node.tag === 'privacy-popup') return '';
  if (['root', 'block'].includes(node.tag)) return renderChildren(node.children, scope);
  const tag = node.tag === 'view' ? 'div' : node.tag === 'text' ? 'span' : node.tag === 'image' ? 'img' : node.tag;
  if (tag === 'progress') return `<div class="mock-progress"><div style="width:${scope.progress}%"></div></div>`;
  const attrs = Object.entries(node.attrs).filter(([key]) =>
    ['class', 'id', 'style', 'src', 'role', 'aria-role', 'aria-label', 'aria-hidden', 'aria-valuemin', 'aria-valuemax', 'aria-valuenow'].includes(key))
    .map(([key, value]) => {
      const rendered = interpolate(value, scope);
      if (key === 'src' && rendered.startsWith('/assets/')) return ` src="../../miniprogram${rendered}"`;
      return ` ${key === 'aria-role' ? 'role' : key}="${rendered}"`;
    }).join('');
  if (tag === 'img') return `<img${attrs} alt="">`;
  return `<${tag}${attrs}>${renderChildren(node.children, scope)}</${tag}>`;
}
function pageData(page) {
  let data;
  global.Page = (definition) => { data = definition.data; };
  require(path.join(root, `miniprogram/pages/${page}/${page}.js`));
  return data;
}
function build() {
  const out = path.join(root, '.qa/preview');
  fs.mkdirSync(out, { recursive: true });
  const globalCss = fs.readFileSync(path.join(root, 'miniprogram/app.wxss'), 'utf8');
  const samples = [];
  const index = pageData('index');
  for (const status of ['idle', 'uploading', 'converting', 'done', 'error']) {
    samples.push({ page: 'index', key: status, data: {
      ...index, status, configured: true, progress: 68, convertProgress: 10,
      selectedName: '年度工作总结与项目进展报告.docx', selectedSize: '2.34 MB',
      result: { pdfName: '年度工作总结与项目进展报告.pdf', sizeLabel: '1.26 MB', seconds: '8.2', qualityWarnings: [] },
      errorMessage: '文档可能已加密或损坏，请用 Word 打开并另存后重试。'
    } });
  }
  for (const progress of [0, 35, 90, 100]) {
    samples.push({ page: 'index', key: `progress-${progress}`, data: {
      ...index, status: 'converting', configured: true, convertProgress: progress,
      selectedName: progress === 35 ? `${'VeryLongDocumentFilename'.repeat(6)}.docx` : '课程调查报告以及课程心得.docx',
      selectedSize: progress === 90 ? '' : '27.8 KB',
      convertingText: progress >= 90 ? '正在保存 PDF' : '正在转换为 PDF'
    } });
  }
  const history = pageData('history');
  const { qualityPresentation } = require('../miniprogram/utils/quality');
  samples.push({ page: 'index', key: 'quality', data: {
    ...index, status: 'done', configured: true,
    result: {
      pdfName: '版式检查测试.pdf', sizeLabel: '1.26 MB', seconds: '8.2',
      ...qualityPresentation({
        engine: 'libreoffice', pdfPages: 12, sourcePageCountHint: 10,
        missingFonts: ['宋体', 'Calibri', 'LongFontNameWithoutSpacesForLayoutTesting'.repeat(2)],
        blankPageCandidates: [4, 8], warnings: ['font_substitution', 'page_count_differs', 'blank_page_candidates']
      })
    }
  } });
  samples.push({ page: 'history', key: 'history', data: {
    ...history, configured: true, list: [
      { _id: '1', pdfName: '年度工作总结与项目进展报告.pdf', sizeLabel: '1.26 MB', timeLabel: '2026-10-01 09:42', days: 7 },
      { _id: '2', pdfName: '项目合作协议 最终版.pdf', sizeLabel: '482.5 KB', timeLabel: '2026-09-30 16:20', days: 6 },
      { _id: '3', pdfName: '中文表格与图片测试 😀.pdf', sizeLabel: '3.10 MB', timeLabel: '2026-09-29 11:06', days: 5 }
    ]
  } });
  samples.push({ page: 'history', key: 'empty', data: { ...history, configured: true } });
  samples.push({ page: 'help', key: 'help', data: pageData('help') });
  for (const { page, key, data } of samples) {
    const source = fs.readFileSync(path.join(root, `miniprogram/pages/${page}/${page}.wxml`), 'utf8');
    const pageCss = fs.readFileSync(path.join(root, `miniprogram/pages/${page}/${page}.wxss`), 'utf8');
    for (const width of [320, 375, 430, 768]) {
      const css = (globalCss + pageCss).replace(/^page\s*\{/m, '.mini-page {')
        .replace(/\bview\b/g, 'div').replace(/\btext\b(?=[\s,.>{])/g, 'span')
        .replace(/([0-9.]+)rpx/g, (_, n) => `${Number(n) * Math.min(width, 480) / 750}px`);
      const body = renderNode(parse(source), data);
      const html = `<!doctype html><html lang="zh-CN"><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>青Word转PDF 布局预览</title><style>
        html,body{margin:0;background:#F5F7F8} .mini-page{max-width:480px;margin:auto;min-height:100vh;padding-bottom:58px}
        button{border:0;font-family:inherit;cursor:pointer;width:100%} ${css}
        .mini-page > .page{min-height:calc(100vh - 106px)}
        .mock-progress{height:6px;background:#E8F0F1;border-radius:6px}.mock-progress div{height:6px;background:#13C2C2;border-radius:6px}
        .native-nav{position:sticky;top:0;z-index:10;height:48px;background:white;display:flex;align-items:center;justify-content:center;font-size:16px;font-weight:600}
        .native-tabs{position:fixed;bottom:0;left:50%;transform:translateX(-50%);width:100%;max-width:480px;height:58px;background:white;display:flex;border-top:1px solid #E5EAED;z-index:10}
        .native-tabs div{flex:1;display:flex;align-items:center;justify-content:center;flex-direction:column;font-size:11px;color:#66727B}
        .native-tabs img{width:27px;height:27px}.native-tabs .active{color:#087F83}
      </style><body><div class="mini-page"><div class="native-nav">青Word转PDF</div>${body}<div class="native-tabs">${['index','history','help'].map((p, i) => `<div class="${page === p ? 'active' : ''}"><img src="../../miniprogram/assets/${['convert','history','help'][i]}${page === p ? '-active' : ''}.png"><span>${['转换','记录','帮助'][i]}</span></div>`).join('')}</div></div></body></html>`;
      fs.writeFileSync(path.join(out, `${key}-${width}.html`), html);
    }
  }
  console.log(`Generated ${samples.length * 4} layout QA previews (not a runnable mini program).`);
}
build();
