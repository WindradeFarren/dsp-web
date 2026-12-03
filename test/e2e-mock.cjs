// Prueba de extremo a extremo con un DSP simulado (navigator.bluetooth falso).
const { chromium } = require('playwright');
const path = require('path');

const mock = () => {
  const PRO = 0xf107, OUT = 10, BANDS = 31; let seq = 0;
  const u16 = (v) => [v & 255, (v >> 8) & 255];
  const frame = (cmd, p) => { let s = 0; p.forEach((b) => (s = (s + b) & 0xffff)); seq = (seq + 1) & 255; return [0x55, seq, ...u16(PRO), ...u16(cmd), ...u16(p.length), ...p, ...u16((-s) & 0xffff)]; };
  const name20 = (s) => [...new TextEncoder().encode(s.padEnd(20, ' '))];
  let dropFirstInfo = true; // simula una primera respuesta perdida -> reintento
  // Estado modificable por los SET
  let master = [...u16(-1250 & 0xffff), 0, 0];
  const hpf = Array.from({ length: OUT }, (_, i) => [...u16(i < 2 ? 2200 : 20), 11, i < 2 ? 0 : 1]);
  const lpf = Array.from({ length: OUT }, (_, i) => [...u16(i >= 8 ? 80 : 20000), 11, i >= 8 ? 0 : 1]);
  const FCS = [20,25,31,40,50,63,80,100,125,160,200,250,315,400,500,630,800,1000,1250,1600,2000,2500,3150,4000,5000,6300,8000,10000,12500,16000,20000];
  const eq = Array.from({ length: OUT }, (_, ch) => FCS.map((f, i) => [...u16(f), ...u16(ch === 0 && i === 5 ? 400 : 0), ...u16(432), 0, 0]));
  const gains = Array.from({ length: OUT }, (_, i) => [...u16((-i * 150) & 0xffff), i === 9 ? 1 : 0, i === 3 ? 1 : 0]);
  window.__mock = { eq, gains, sets: [] };
  const ack = () => frame(1, [0]); // el equipo real responde len 1, payload 00
  const reply = (cmd, p) => {
    switch (cmd) {
      case 0x0003: if (dropFirstInfo) { dropFirstInfo = false; return null; } return frame(3, [...u16(PRO), 0, 1, 4, 7, 23, 11, 2]);
      case 0x0005: return frame(5, name20('').slice(0, 8));
      case 0x0101: return frame(0x101, [0, 1, 0x03, 0x00]);
      case 0x0104: return frame(0x104, [2, 0, ...name20('Calle'), 1, ...name20('Concierto')]);
      case 0x0e02: return frame(0xe02, [4, ...u16(2), ...u16(0), ...u16(-1 & 0xffff), ...u16(3)]);
      case 0x0402: return frame(0x402, [0, OUT, ...Array.from({ length: OUT }, (_, i) => [...u16(i * 25), i > 7 ? 1 : 0]).flat()]);
      case 0x0403: return frame(0x403, [0, 0, ...u16(56), ...u16(109), 0]);
      case 0x1b01: return frame(0x1b01, [3]);
      case 0x0602: return frame(0x602, [0, p[1], BANDS, 0, ...eq[p[1]].flat()]);
      case 0x0701: window.__mock.sets.push('EQ_SET'); eq[p[1]][p[2]] = p.slice(4, 12); return ack();
      case 0x0702: window.__mock.sets.push('EQ_MULTI_SET'); for (let i = 0; i < p[2]; i++) eq[p[1]][i] = p.slice(4 + i * 8, 12 + i * 8); return ack();
      case 0x0301: gains[p[1]] = p.slice(2, 6); return ack();
      case 0x0202: return frame(0x202, [0, OUT, ...gains.flat()]);
      case 0x0802: return frame(0x802, [0, OUT, ...hpf.flat()]);
      case 0x0a02: return frame(0xa02, [0, OUT, ...lpf.flat()]);
      case 0x0901: hpf[p[1]] = p.slice(2, 6); return ack();
      case 0x0b01: lpf[p[1]] = p.slice(2, 6); return ack();
      case 0x1101: master = p.slice(0, 4); return ack();
      case 0x1601: return frame(0x1601, [1, 3]);
      case 0x1001: return frame(0x1001, master);
      case 0x1802: return frame(0x1802, [OUT, ...Array.from({ length: OUT }, (_, i) => [14, ...Array.from({ length: 14 }, (_, j) => (j === i % 2 ? 100 : 0))]).flat()]);
      case 0x1401: return frame(0x1401, [...u16(-120 & 0xffff), 1]);
      case 0x0c02: return frame(0xc02, [OUT, ...Array.from({ length: OUT }, (_, i) => [i < 8 ? (i >> 2) : 3, (i % 2) + 1, i >= 8 ? 8 : 4]).flat()]);
      case 0x1201: return frame(0x1201, [...u16(1), ...u16(1)]);
      case 0x0002: return frame(2, []);
      default: return ack();
    }
  };
  const listeners = [];
  let rx = [];
  const notifyChar = {
    uuid: '0000ae02-0000-1000-8000-00805f9b34fb', properties: { notify: true },
    addEventListener: (_, f) => listeners.push(f), startNotifications: async () => {},
  };
  const emit = (bytes) => {
    for (let i = 0; i < bytes.length; i += 20) {
      const part = new Uint8Array(20); part.set(bytes.slice(i, i + 20)); // relleno con ceros como el DSP real
      setTimeout(() => listeners.forEach((f) => f({ target: { value: new DataView(part.buffer) } })), 5 + i);
    }
  };
  const onWrite = async (data) => {
    rx.push(...new Uint8Array(data));
    if (rx.length < 8) return;
    const total = (rx[6] | (rx[7] << 8)) + 10;
    if (rx.length < total) return;
    const f = rx.splice(0, total);
    const r = reply(f[4] | (f[5] << 8), f.slice(8, total - 2));
    if (r) emit(r);
  };
  const writeChar = {
    uuid: '0000ae01-0000-1000-8000-00805f9b34fb', properties: { write: true, writeWithoutResponse: true },
    writeValueWithResponse: onWrite, writeValueWithoutResponse: onWrite,
  };
  const dev = {
    name: 'DSP-SIMULADO', id: 'mock', addEventListener() {},
    gatt: {
      connected: true, disconnect() { this.connected = false; },
      connect: async () => ({
        getPrimaryService: async () => ({
          getCharacteristics: async () => [writeChar, notifyChar],
          getCharacteristic: async (u) => (u.includes('ae01') ? writeChar : notifyChar),
        }),
      }),
    },
  };
  Object.defineProperty(navigator, 'bluetooth', { value: { requestDevice: async () => dev } });
};

(async () => {
  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  const page = await browser.newPage({ viewport: { width: 1300, height: 1000 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await page.addInitScript(mock);
  await page.addInitScript(() => {
    window.__AUTOEQ_FAST = true;
    // Micrófono simulado: ruido a nivel moderado
    navigator.mediaDevices.getUserMedia = async () => {
      const ctx = new AudioContext(), buf = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate), d = buf.getChannelData(0);
      for (let i = 0; i < d.length; i++) d[i] = (Math.random() * 2 - 1) * 0.1;
      const src = ctx.createBufferSource(), dst = ctx.createMediaStreamDestination();
      src.buffer = buf; src.loop = true; src.connect(dst); src.start();
      return dst.stream;
    };
  });
  await page.goto('file://' + path.resolve(__dirname, '../dist/dsp-diagnostico.html'));
  await page.click('#btn-connect');
  await page.waitForFunction(() => document.querySelector('#summary').textContent.includes('AK810'), null, { timeout: 15000 });
  await page.waitForFunction(() => document.querySelector('#log').textContent.includes('Lectura completa'), null, { timeout: 60000 });
  page.on('dialog', (d) => d.accept());
  const tab = (t) => page.click(`.tabbar [data-tab="${t}"]`);
  // Escribe en el número de un control (aunque su pestaña esté oculta) y lo confirma
  const typeNum = (key, text) => page.$eval(`[data-num="${key}"]`, (el, t) => { el.value = t; el.dispatchEvent(new Event('change', { bubbles: true })); }, text);
  const sliderVal = (key) => page.$eval(`.slider[data-k="${key}"]`, (el) => el.getAttribute('aria-valuenow'));
  const logHas = (t, timeout = 15000) => page.waitForFunction((x) => document.querySelector('#log').textContent.includes(x), t, { timeout });
  await tab('set'); await page.click('#adv > summary');
  await page.click('#btn-wtest');
  await page.waitForFunction(() => document.querySelector('#log').textContent.includes('la escritura funciona'), null, { timeout: 15000 });
  console.log('Prueba de escritura segura: OK');
  // Control: volumen maestro con el deslizador
  await tab('home');
  // Escribir el número junto al deslizador (con coma decimal)
  await page.fill('[data-num="master"]', '-30');
  await page.press('[data-num="master"]', 'Enter');
  await logHas('Volumen maestro -30 dB: aplicado');
  if ((await sliderVal('master')) !== '-30') errors.push('El deslizador no siguió al número escrito');
  // Deslizador: tocar el círculo y dejar el dedo quieto -> lupa de ajuste fino; mover 60 px cambia poco
  const thumb = await page.$eval('.slider[data-k="master"] .sl-thumb', (el) => { const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
  await page.mouse.move(thumb.x, thumb.y); await page.mouse.down();
  await page.waitForTimeout(700);
  const fineOn = await page.$eval('#loupe', (el) => !el.hidden && el.classList.contains('fine'));
  await page.mouse.move(thumb.x + 60, thumb.y, { steps: 6 });
  const inLoupe = await page.$eval('#loupe-val', (el) => el.textContent);
  await page.mouse.up();
  const fineV = +(await sliderVal('master'));
  console.log('Lupa de ajuste fino:', fineOn, inLoupe, '->', fineV);
  if (!fineOn || !(fineV > -30 && fineV < -27) || !(await page.$eval('#loupe', (el) => el.hidden))) errors.push('La lupa de ajuste fino no funcionó');
  await logHas(`Volumen maestro ${fineV} dB: aplicado`);
  // Arrastre normal (sin pausa): cubre todo el rango
  const tr = await page.$eval('.slider[data-k="master"]', (el) => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y + r.height / 2, w: r.width }; });
  await page.mouse.move(tr.x + 14 + (tr.w - 28) * ((fineV + 60) / 66), tr.y); await page.mouse.down();
  await page.mouse.move(tr.x + tr.w - 2, tr.y, { steps: 4 }); await page.mouse.up();
  if ((await sliderVal('master')) !== '6') errors.push('El arrastre normal no llega al máximo');
  await logHas('Volumen maestro +6 dB: aplicado');
  // Hoja de pasos opcional: +1 y OK grande guarda y cierra; Cancelar deshace
  await typeNum('master', '-12,5');
  await logHas('Volumen maestro -12.5 dB: aplicado');
  await page.click('[data-fine="master"]');
  await page.click('[data-step="10"]');
  await page.click('#fine-ok');
  await logHas('Volumen maestro -11.5 dB: aplicado');
  if (!(await page.$eval('#fine', (el) => el.hidden))) errors.push('El OK no cerró la hoja');
  await page.click('[data-fine="master"]');
  await page.click('[data-step="-10"]');
  await page.click('#fine-cancel');
  await page.waitForTimeout(800);
  if ((await sliderVal('master')) !== '-11.5') errors.push('Cancelar no deshizo el cambio');
  await page.click('#btn-protect');
  await page.waitForFunction(() => document.querySelector('#log').textContent.includes('Verificado: paso alto activo'), null, { timeout: 30000 });
  // Cambio manual del paso bajo de la salida 9
  await page.$eval('[data-xo="lpf"][data-ch="8"] .xo-fc', (el) => { el.value = '63'; el.dispatchEvent(new Event('change')); });
  await page.waitForFunction(() => document.querySelector('#log').textContent.includes('Paso bajo salida 9: 63 Hz'), null, { timeout: 15000 });
  // Desactivar el paso alto de un tweeter pide confirmación (se acepta) y se aplica
  await page.$eval('[data-xo="hpf"][data-ch="0"] .xo-on', (el) => { el.checked = false; el.dispatchEvent(new Event('change')); });
  await page.waitForTimeout(500); // deja que se cierre el confirm() antes de sondear la página
  await page.waitForFunction(() => document.querySelector('#log').textContent.includes('Paso alto salida 1: OFF: aplicado'), null, { timeout: 15000 });
  await tab('set');
  await page.click('#btn-read');
  await page.waitForFunction(() => (document.querySelector('#log').textContent.match(/Lectura completa/g) || []).length >= 2, null, { timeout: 60000 });
  const ctl = await page.evaluate(() => ({
    vol: document.querySelector('.slider[data-k="master"]').getAttribute('aria-valuenow'),
    lpf9: document.querySelector('[data-xo="lpf"][data-ch="8"] .xo-fc').value,
    hpf3: document.querySelector('[data-xo="hpf"][data-ch="2"] .xo-fc').value,
    hpf1on: document.querySelector('[data-xo="hpf"][data-ch="0"] .xo-on').checked,
  }));
  console.log('Control tras releer:', ctl);

  // --- Ecualizador general: arrastrar la banda de 1 kHz hacia arriba en modo cuerda ---
  await tab('eq');
  const box = await page.$eval('#eq-svg', (el) => { el.scrollIntoView(); const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; });
  const sx = box.w / 640, sy = box.h / 360;
  const px = box.x + (40 + (17 * (640 - 40 - 14)) / 30) * sx; // banda 17 = 1 kHz
  const py = box.y + (14 + (306 / 2)) * sy;                    // línea de 0 dB
  await page.mouse.move(px, py); await page.mouse.down();
  await page.mouse.move(px, py - 40 * sy, { steps: 5 }); await page.mouse.up();
  await page.waitForFunction(() => document.querySelector('#eq-status')?.textContent.includes('Todo enviado'), null, { timeout: 60000 });
  const eqRes = await page.evaluate(() => {
    const g = (ch, i) => { const b = window.__mock.eq[ch][i]; return ((b[2] | (b[3] << 8)) << 16 >> 16) / 100; };
    return { sel: document.querySelector('#eq-sel .num').value, out1k: g(2, 17), out1kNb: g(2, 16), tw1k: g(0, 17), tw5k: g(0, 24),
      multi: window.__mock.sets.filter((x) => x === 'EQ_MULTI_SET').length, single: window.__mock.sets.filter((x) => x === 'EQ_SET').length,
      verified: document.querySelector('#log').textContent.includes('El envío de EQ completo funciona') };
  });
  console.log('EQ general:', eqRes);
  // Salida 3 (tweeter en el simulador): 1 kHz fuera de rango -> no recibe el general
  if (!(eqRes.out1k === 0 && eqRes.tw1k === 0)) {
    // en el simulador las salidas 1-8 son tweeters, 9-10 subwoofer: 1 kHz no se aplica a ninguna
  }
  // --- Cambiar el tipo de la salida 3 a rango completo: ahora sí recibe el general en 1 kHz ---
  await tab('out');
  await page.selectOption('.spk-type[data-ch="2"]', 'full');
  // Al elegir el tipo se proponen sus filtros (se acepta): paso alto 80 Hz en la salida 3
  await page.waitForFunction(() => document.querySelector('#log').textContent.includes('Paso alto salida 3: 80 Hz Linkwitz-Riley 24 dB/oct (sugerido): aplicado'), null, { timeout: 15000 });
  await page.waitForFunction(() => document.querySelector('#eq-status')?.textContent.includes('Todo enviado'), null, { timeout: 30000 });
  const after = await page.evaluate(() => { const b = window.__mock.eq[2][17]; return ((b[2] | (b[3] << 8)) << 16 >> 16) / 100; });
  const v2 = await page.evaluate(() => ({ verified: document.querySelector('#log').textContent.includes('El envío de EQ completo funciona'),
    multi: window.__mock.sets.filter((x) => x === 'EQ_MULTI_SET').length }));
  console.log('Salida 3 (rango completo) a 1 kHz:', after, v2);
  // Antes del cambio de tipo nada debía enviarse (1 kHz está fuera del rango de tweeter y subwoofer).
  if (!(after > 0) || !v2.verified || eqRes.multi + eqRes.single !== 0 || eqRes.tw1k !== 0) errors.push('EQ general mal aplicado');
  // --- Vista por salida: un tweeter no muestra frecuencias por debajo de 2 kHz ---
  await tab('eq');
  await page.selectOption('#eq-view', '0');
  const pts = await page.$$eval('#eq-svg circle', (c) => c.length);
  console.log('Puntos visibles en la vista del tweeter:', pts);
  if (pts !== 11) errors.push('La vista del tweeter debería mostrar 11 bandas (2k-20k)');
  // --- Ganancia por salida ---
  await typeNum('gain:4', '-4.5');
  await page.waitForFunction(() => document.querySelector('#log').textContent.includes('Ganancia salida 5: -4.5 dB: aplicado'), null, { timeout: 15000 });
  // --- Preset: guardar en el espacio 1, cambiar algo, cargar y comprobar que vuelve ---
  page.removeAllListeners('dialog');
  page.on('dialog', (d) => (d.type() === 'prompt' ? d.accept('Prueba') : d.accept()));
  await tab('set');
  await page.click('[data-save="0"]');
  await page.waitForFunction(() => document.querySelector('#log').textContent.includes('Guardado "Prueba"'), null, { timeout: 5000 });
  await typeNum('gain:4', '-10');
  await page.waitForFunction(() => document.querySelector('#log').textContent.includes('Ganancia salida 5: -10 dB: aplicado'), null, { timeout: 15000 });
  await page.click('[data-load="0"]');
  await page.waitForFunction(() => (document.querySelector('#log').textContent.match(/Lectura completa/g) || []).length >= 3, null, { timeout: 90000 });
  const g5 = await sliderVal('gain:4');
  console.log('Ganancia salida 5 tras cargar el preset:', g5);
  if (g5 !== '-4.5') errors.push('El preset no restauró la ganancia');
  // Ganancia común: -3 dB a todas las salidas en uso
  const before = await page.evaluate(() => window.__mock.gains.map((b) => ((b[0] | (b[1] << 8)) << 16 >> 16) / 100));
  await tab('home');
  await typeNum('offset', '-3');
  await page.waitForFunction(() => document.querySelector('#log').textContent.includes('(común -3 dB): aplicado'), null, { timeout: 15000 });
  await page.waitForTimeout(1500);
  const afterG = await page.evaluate(() => window.__mock.gains.map((b) => ((b[0] | (b[1] << 8)) << 16 >> 16) / 100));
  console.log('Ganancias antes/después de la común -3 dB:', before.join(' '), '|', afterG.join(' '));
  if (!before.every((g, i) => Math.abs(afterG[i] - Math.max(-60, g - 3)) < 0.01)) errors.push('La ganancia común no se aplicó a todas las salidas');
  // Ganancia común en modo "Igualar": todas las salidas en uso quedan en -6 dB
  await page.click('[data-gmode="set"]');
  await typeNum('level', '-6');
  await page.waitForFunction(() => window.__mock.gains.every((b) => ((b[0] | (b[1] << 8)) << 16 >> 16) === -600), null, { timeout: 15000 });
  console.log('Igualar a -6 dB: todas las salidas en -6');
  // Mis ecualizaciones: guardar, importar (Equalizer APO), exportar y eliminar
  await tab('eq');
  await page.click('#eqp-save');
  await page.waitForSelector('.eqp-list [data-eqp-load="0"]');
  await page.click('#eqp-paste');
  await page.fill('#eqp-text', 'Preamp: -3 dB\nFilter 1: ON PK Fc 125 Hz Gain -6 dB Q 4.32\nFilter 2: ON HSC Fc 8000 Hz Gain 3 dB');
  await page.click('#eqp-text-go');
  await logHas('cargada en el EQ general');
  const imp = await page.evaluate(() => ({ n: document.querySelectorAll('.eqp-list [data-eqp-load]').length, cur: document.querySelector('.eqp.cur b')?.textContent }));
  console.log('Ecualizaciones guardadas tras importar:', imp);
  if (imp.n !== 1 || imp.cur !== 'Prueba') errors.push('Guardar/importar ecualización falló');
  await page.waitForFunction(() => document.querySelector('#eq-status')?.textContent.includes('Todo enviado'), null, { timeout: 60000 });
  const g125 = await page.evaluate(() => { const b = window.__mock.eq[9][8]; return ((b[2] | (b[3] << 8)) << 16 >> 16) / 100; });
  if (Math.abs(g125 - -6) > 0.2) errors.push(`El EQ importado no llegó al DSP (125 Hz sub: ${g125})`);
  await page.click('[data-eqp-more="0"]');
  const [dl] = await Promise.all([page.waitForEvent('download'), page.click('[data-eqp-exp="0"]')]);
  const exported = require('fs').readFileSync(await dl.path(), 'utf8');
  console.log('Exportada:', dl.suggestedFilename(), exported.slice(0, 60));
  if (!exported.startsWith('GraphicEQ: 20 ')) errors.push('La exportación no es GraphicEQ');
  await page.click('[data-eqp-del="0"]');
  await page.waitForFunction(() => !document.querySelector('.eqp-list [data-eqp-load]'));
  // Ecualización automática (micrófono falso de Chromium, tiempos acortados)
  await tab('eq');
  await page.click('[data-auto-src="phone"]');
  await page.click('#auto-measure');
  await page.waitForFunction(() => !document.querySelector('#auto-measure').disabled && /Auto-EQ: (medición|señal|micrófono saturado)/.test(document.querySelector('#log').textContent), null, { timeout: 20000 });
  console.log('Auto-EQ desde el teléfono:', await page.$eval('#auto-status', (el) => el.textContent));
  await page.click('[data-auto-src="external"]');
  await page.click('#auto-measure');
  await page.waitForSelector('#auto-apply', { timeout: 20000 });
  const setsBefore = await page.evaluate(() => window.__mock.sets.length);
  await page.click('#auto-apply');
  await page.waitForFunction(() => document.querySelector('#log').textContent.includes('corrección aplicada'), null, { timeout: 10000 });
  await page.waitForFunction((n) => window.__mock.sets.length > n, setsBefore, { timeout: 15000 });
  console.log('Auto-EQ aplicado:', (await page.evaluate(() => [...document.querySelectorAll('.log-row')].map((r) => r.innerText).filter((t) => t.includes('Auto-EQ')).join(' | '))).slice(0, 400));
  await page.screenshot({ path: path.resolve(__dirname, '../dist/captura-eq.png'), fullPage: true });
  if (ctl.vol !== '-11.5' || ctl.lpf9 !== '63' || ctl.hpf3 !== '3000' || ctl.hpf1on) errors.push('El estado releído no coincide con lo escrito');
  const res = await page.evaluate(() => ({
    summary: document.querySelector('#summary').innerText,
    state: document.querySelector('#state').innerText.slice(0, 1500),
    lastLog: [...document.querySelectorAll('.log-row')].slice(-1)[0].innerText,
    retry: document.querySelector('#log').textContent.includes('reintento 1'),
    full: document.querySelector('#log').textContent.includes('0 sin respuesta'),
  }));
  console.log(res.summary, '\n---\n', res.state, '\n---\n', res.lastLog, '\nreintento visto:', res.retry);
  await page.screenshot({ path: path.resolve(__dirname, '../dist/captura-simulador.png'), fullPage: true });
  console.log('Errores de página:', errors.length ? errors : 'ninguno');
  await browser.close();
  if (errors.length || !res.retry || !res.full) process.exit(1);
})();
