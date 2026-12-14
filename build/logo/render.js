const { chromium } = require('playwright'); const fs = require('fs');
(async () => {
  const b = await chromium.launch(); const pg = await b.newPage({ viewport: { width: 1024, height: 1024 } });
  const svg = fs.readFileSync(__dirname + '/logo.svg', 'utf8');
  const shot = async (s, f) => { await pg.setContent(`<html><body style="margin:0">${s.replace('<svg ', '<svg width="1024" height="1024" ')}</body></html>`); await pg.screenshot({ path: __dirname + '/' + f }); };
  await shot(svg.replace('<g id="art">', '<g id="art" transform="translate(512 512) scale(1.1) translate(-512 -536)">'), 'logo-1024.png');
  // maskable: same art at 78% so it survives circular and squircle masks
  await shot(svg.replace('<g id="art">', '<g id="art" transform="translate(512 512) scale(0.78) translate(-512 -540)">'), 'maskable-1024.png');
  await b.close();
})();
