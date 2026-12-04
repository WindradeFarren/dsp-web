// Genera las imágenes para Google Play en store/: capturas de teléfono 1080×1920 (con el DSP
// simulado de las pruebas) y la imagen destacada 1024×500. Uso: node build.mjs && node tools/store-assets.cjs
const path = require('path');
const fs = require('fs');
const { chromium } = require('playwright');
const { mock } = require('../test/e2e-mock.cjs');

const out = path.resolve(__dirname, '../store');
fs.mkdirSync(out, { recursive: true });

(async () => {
  const browser = await chromium.launch();
  // 360×640 a 3× = 1080×1920 (9:16)
  const ctx = await browser.newContext({ viewport: { width: 360, height: 640 }, deviceScaleFactor: 3 });
  await ctx.addInitScript(mock);
  await ctx.addInitScript(() => localStorage.setItem('dsp-web:cloudCfg', '{"apiKey":"x","projectId":"x"}'));
  const page = await ctx.newPage();
  page.on('dialog', (d) => d.accept());
  await page.goto('file://' + path.resolve(__dirname, '../dist/dsp-diagnostico.html'));
  await page.click('#btn-connect');
  await page.waitForFunction(() => document.querySelector('#log').textContent.includes('Lectura completa'), null, { timeout: 60000 });
  const tab = async (t) => { await page.click(`.tabbar [data-tab="${t}"]`); await page.evaluate(() => window.scrollTo(0, 0)); await page.waitForTimeout(400); };
  const shots = [
    ['1-inicio', 'home'],
    ['2-ecualizador', 'eq'],
    ['3-auto', 'car'],
    ['4-salidas', 'out'],
  ];
  // Curva de ejemplo en el EQ general para que la captura no salga plana
  await tab('eq');
  await page.click('[data-eqp-builtin="versatile"]');
  await page.waitForTimeout(1500);
  await page.addStyleTag({ content: '#undo-btn, .toast, #toast { display: none !important; }' });
  for (const [name, t] of shots) { await tab(t); await page.screenshot({ path: path.join(out, `telefono-${name}.png`) }); }
  await tab('set');
  await page.$eval('#cloud-card', (el) => el.scrollIntoView({ block: 'start' }));
  await page.evaluate(() => window.scrollBy(0, -60));
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(out, 'telefono-5-cuenta.png') });

  // Imagen destacada 1024×500
  const fg = await browser.newPage({ viewport: { width: 1024, height: 500 } });
  const bars = Array.from({ length: 31 }, (_, i) => 40 + 110 * Math.abs(Math.sin(i * 0.45) * Math.cos(i * 0.17)) + (i % 5) * 6);
  await fg.setContent(`<!doctype html><html><body style="margin:0">
  <div style="width:1024px;height:500px;background:radial-gradient(circle at 75% 40%,#3a0d18 0,#121212 60%);color:#fff;font-family:system-ui,sans-serif;position:relative;overflow:hidden">
    <div style="position:absolute;left:64px;top:120px;width:520px">
      <div style="font-size:64px;font-weight:800;letter-spacing:-1px;line-height:1">DSP Car Music</div>
      <div style="font-size:28px;color:#ddd;margin-top:20px;line-height:1.3">Ecualiza, ajusta cortes y retardos de tu DSP de auto desde el teléfono, por Bluetooth.</div>
    </div>
    <div style="position:absolute;right:56px;bottom:90px;display:flex;align-items:flex-end;gap:6px;height:260px">
      ${bars.map((h, i) => `<div style="width:8px;height:${Math.round(h)}px;border-radius:4px;background:${i % 2 ? '#ff4d6a' : '#d81b3c'}"></div>`).join('')}
    </div>
  </div></body></html>`);
  await fg.screenshot({ path: path.join(out, 'destacada-1024x500.png') });
  await fs.promises.copyFile(path.resolve(__dirname, '../desktop/icon.png'), path.join(out, 'icono-512.png'));
  await browser.close();
  console.log('Imágenes en store/:', fs.readdirSync(out).join(', '));
})().catch((e) => { console.error(e); process.exit(1); });
