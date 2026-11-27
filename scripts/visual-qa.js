const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { chromium } = require('C:/Users/le/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright');
async function main() {
  const browser = await chromium.launch({ headless: true, channel: 'msedge' });
  const root = path.resolve('.qa/preview');
  const screenshots = path.resolve('.qa/screenshots');
  fs.mkdirSync(screenshots, { recursive: true });
  const results = [];
  try {
    for (const name of fs.readdirSync(root).filter((file) => file.endsWith('.html'))) {
      const width = Number(name.match(/-(\d+)\.html/)[1]);
      const page = await browser.newPage({ viewport: { width, height: width >= 768 ? 1000 : 844 } });
      await page.goto(pathToFileURL(path.join(root, name)).href);
      const measured = await page.evaluate(() => {
        const overflows = [...document.querySelectorAll('button,.file-name,.faq-question,.section-title,.tip,.brand-title,.brand-caption,.progress-caption,.stage-track,.privacy-note')]
          .filter((el) => el.clientWidth && el.scrollWidth > el.clientWidth + 2 && !el.classList.contains('ellipsis'))
          .map((el) => ({ text: el.textContent, width: el.clientWidth, scroll: el.scrollWidth }));
        const progressbar = document.querySelector('[role="progressbar"]');
        let progressMismatch = false;
        if (progressbar) {
          const fill = progressbar.querySelector('.bar-fill');
          const thumb = progressbar.querySelector('.bar-thumb');
          const value = Number(progressbar.getAttribute('aria-valuenow'));
          progressMismatch = !fill || !thumb || parseFloat(fill.style.width) !== value ||
            parseFloat(thumb.style.left) !== value || value < 0 || value > 100;
        }
        return {
          horizontalOverflow: document.documentElement.scrollWidth > window.innerWidth,
          overflows,
          brokenImages: [...document.images].filter((image) => !image.complete || !image.naturalWidth).length,
          progressMismatch,
          buttons: document.querySelectorAll('button').length
        };
      });
      if (width === 375 || width === 320 && name.startsWith('done')) {
        await page.screenshot({ path: path.join(screenshots, name.replace('.html', '.png')), fullPage: true });
      }
      results.push({ name, ...measured });
      await page.close();
    }
  } finally { await browser.close(); }
  fs.writeFileSync(path.resolve('.qa/visual-report.json'), JSON.stringify(results, null, 2));
  const failed = results.filter((r) => r.horizontalOverflow || r.overflows.length || r.brokenImages || r.progressMismatch);
  console.log(JSON.stringify({ viewportsChecked: results.length, failures: failed }, null, 2));
  process.exitCode = failed.length ? 1 : 0;
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
