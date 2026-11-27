const fs = require('fs');
const path = require('path');
const { chromium } = require('C:/Users/le/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright');

async function main() {
  const browser = await chromium.launch({ headless: true, channel: 'msedge' });
  try {
    const page = await browser.newPage({ viewport: { width: 430, height: 300 }, deviceScaleFactor: 2 });
    await page.setContent(`<!doctype html><html><meta charset="utf-8"><style>
      * { box-sizing: border-box; }
      html, body { margin: 0; background: transparent; font-family: Arial, sans-serif; }
      .document { position: absolute; border-radius: 15px; border: 2px solid; overflow: hidden; }
      .word { left: 34px; top: 37px; width: 156px; height: 218px; transform: rotate(-5deg);
        color: #2777e3; background: linear-gradient(150deg, #fff, #e1f0ff);
        border-color: #c6e2fb; box-shadow: 0 13px 22px #74b9bd33; padding: 25px 24px; }
      .line { height: 7px; background: #c7dffc; border: 1px solid #b6d4f8; border-radius: 4px; margin: 15px 0; }
      .line.short { width: 65%; }
      .letter { font-size: 58px; font-weight: 700; color: #2777e3; line-height: 1.3; text-shadow: 0 2px 0 #a5d1ff; }
      .pdf { right: 37px; top: 120px; width: 118px; height: 144px; transform: rotate(8deg);
        background: linear-gradient(145deg, #ff8184, #f34655); border-color: #ffb5b8;
        box-shadow: 0 12px 20px #b9757b22; padding: 17px 12px; }
      .pdf-label { color: #fff; text-align: center; font-weight: 700; font-size: 30px; line-height: 1.9; margin-top: 17px; }
      .pdf .line { background: #ffb6bc; border: 0; height: 5px; margin: 10px 0; }
      .arrow { position: absolute; left: 184px; top: 83px; color: #13bfb3; font-size: 92px;
        font-weight: 700; line-height: 1; transform: rotate(10deg); text-shadow: 0 2px 0 #fff; }
    </style><body>
      <div class="document word"><div class="line short"></div><div class="letter">W</div><div class="line"></div><div class="line short"></div></div>
      <div class="arrow">&#8594;</div>
      <div class="document pdf"><div class="pdf-label">PDF</div><div class="line"></div><div class="line short"></div></div>
    </body></html>`);
    const output = path.join(__dirname, '../miniprogram/assets/conversion-art.png');
    await page.screenshot({ path: output, omitBackground: true });
    console.log(`Generated conversion-art.png (${(fs.statSync(output).size / 1024).toFixed(1)} KB).`);
  } finally {
    await browser.close();
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
