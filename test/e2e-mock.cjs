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
  const delays = Array.from({ length: OUT }, (_, i) => [...u16(i * 25), i > 7 ? 1 : 0]);
  const names = Array.from({ length: 8 }, (_, i) => name20(['Calle', 'Concierto'][i] || ''));
  const pinfo = { startUp: 0, current: 1, mask: 3 };
  const booster = [2, 0, -1, 3];
  let insrc = [1, 3], atten = 3, ngate = [...u16(-120 & 0xffff), 1], remote = [...u16(1), ...u16(1)];
  const mix = Array.from({ length: OUT }, (_, i) => Array.from({ length: 14 }, (_, j) => (j === i % 2 ? 100 : 0)));
  window.__mock = { eq, gains, delays, hpf, lpf, names, pinfo, booster, mix, sets: [], get insrc() { return insrc; }, get atten() { return atten; }, get ngate() { return ngate; }, get remote() { return remote; } };
  const s16v = (b, i) => ((b[i] | (b[i + 1] << 8)) << 16) >> 16;
  const ack = () => frame(1, [0]); // el equipo real responde len 1, payload 00
  const reply = (cmd, p) => {
    switch (cmd) {
      case 0x0003: if (dropFirstInfo) { dropFirstInfo = false; return null; } return frame(3, [...u16(PRO), 0, 1, 4, 7, 23, 11, 2]);
      case 0x0005: return frame(5, name20('').slice(0, 8));
      case 0x0101: return frame(0x101, [pinfo.startUp, pinfo.current, ...u16(pinfo.mask)]);
      case 0x0102: window.__mock.sets.push('PRESET_STARTUP'); pinfo.startUp = p[0]; return ack();
      case 0x0104: return frame(0x104, [8, ...names.flatMap((n, i) => [i, ...n])]);
      case 0x0105: window.__mock.sets.push('PRESET_SAVE'); names[p[0]] = p.slice(1, 21); pinfo.mask |= 1 << p[0]; pinfo.current = p[0]; return ack();
      case 0x0106: window.__mock.sets.push('PRESET_LOAD'); pinfo.current = p[0]; return ack();
      case 0x0e02: return frame(0xe02, [4, ...booster.flatMap((v) => u16(v & 0xffff))]);
      case 0x0f01: window.__mock.sets.push('BOOSTER'); booster[p[0]] = s16v(p, 1); return ack();
      case 0x0402: return frame(0x402, [0, OUT, ...delays.flat(), 0, 8, 2, 0, 0, 0x44, 0, 0x20, 2, 0]); // con los 10 bytes de basura del equipo real
      case 0x0501: window.__mock.sets.push('DELAY_SET'); delays[p[1]] = p.slice(2, 5); return ack();
      case 0x0703: window.__mock.sets.push('EQ_BYPASS'); for (let i = 0; i < p[2]; i++) eq[p[1]][i][7] = p[3 + i]; return ack();
      case 0x1701: window.__mock.sets.push('INSRC'); insrc = p.slice(0, 2); return ack();
      case 0x1c01: window.__mock.sets.push('ATTEN'); atten = p[0]; return ack();
      case 0x1901: window.__mock.sets.push('MIX'); mix[p[0]] = p.slice(2, 2 + p[1]); return ack();
      case 0x1501: window.__mock.sets.push('NOISEGATE'); ngate = p.slice(0, 3); return ack();
      case 0x1301: window.__mock.sets.push('REMOUT'); remote = p.slice(0, 4); return ack();
      case 0x0403: return frame(0x403, [0, 0, ...u16(56), ...u16(109), 0]);
      case 0x1b01: return frame(0x1b01, [atten]);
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
      case 0x1601: return frame(0x1601, insrc);
      case 0x1001: return frame(0x1001, master);
      case 0x1802: return frame(0x1802, [OUT, ...mix.flatMap((g) => [g.length, ...g])]);
      case 0x1401: return frame(0x1401, ngate);
      case 0x0c02: return frame(0xc02, [OUT, ...Array.from({ length: OUT }, (_, i) => [i < 8 ? (i >> 2) : 3, (i % 2) + 1, i >= 8 ? 8 : 4]).flat()]);
      case 0x1201: return frame(0x1201, remote);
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

module.exports = { mock };
if (require.main === module) (async () => {
  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  const page = await browser.newPage({ viewport: { width: 1300, height: 1000 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message + ' @ ' + (e.stack || '').split('\n').slice(1, 4).join(' / ')));
  page.on('console', (m) => m.type() === 'error' && !/status of 401/.test(m.text()) && errors.push(m.text()));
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
  const early = await page.evaluate(() => ({ retry: document.querySelector('#log').textContent.includes('reintento 1'), full: document.querySelector('#log').textContent.includes('0 sin respuesta') }));
  page.on('dialog', (d) => d.accept());
  const tab = (t) => page.click(`.tabbar [data-tab="${t}"]`);
  // Escribe en el número de un control (aunque su pestaña esté oculta) y lo confirma
  // (se busca y se cambia en un solo paso: la página puede redibujarse entre medias)
  const typeNum = async (key, text) => {
    await page.waitForSelector(`[data-num="${key}"]`, { state: 'attached' });
    await page.evaluate(([k, t]) => { const el = document.querySelector(`[data-num="${k}"]`); el.value = t; el.dispatchEvent(new Event('change', { bubbles: true })); }, [key, text]);
  };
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
  // --- Preset: guardar en el espacio 1 (pide nombre), volver a guardar en él (no pregunta),
  // cambiar algo, cargar y comprobar que vuelve ---
  page.removeAllListeners('dialog');
  let asked = 0;
  page.on('dialog', (d) => { if (d.type() === 'prompt') { asked++; d.accept('Prueba'); } else d.accept(); });
  await tab('set');
  await page.click('[data-save="0"]');
  await page.waitForFunction(() => document.querySelector('#log').textContent.includes('Guardado "Prueba"'), null, { timeout: 5000 });
  await typeNum('gain:4', '-10');
  await page.waitForFunction(() => document.querySelector('#log').textContent.includes('Ganancia salida 5: -10 dB: aplicado'), null, { timeout: 15000 });
  await page.click('[data-save="0"]');
  await page.waitForFunction(() => (document.querySelector('#log').textContent.match(/Guardado "Prueba"/g) || []).length >= 2, null, { timeout: 5000 });
  const toastTxt = await page.$eval('#toast.show', (el) => el.textContent).catch(() => '');
  console.log('Aviso al guardar:', toastTxt);
  if (!toastTxt.includes('Guardado en "Prueba"')) errors.push('Guardar no mostró el aviso visual');
  if (asked !== 1) errors.push(`Guardar en el espacio en uso no debería pedir nombre (preguntas: ${asked})`);
  await typeNum('gain:4', '-4.5');
  await page.waitForFunction(() => document.querySelector('#log').textContent.includes('Ganancia salida 5: -4.5 dB: aplicado'), null, { timeout: 15000 });
  await page.click('[data-load="0"]');
  await page.waitForFunction(() => (document.querySelector('#log').textContent.match(/Lectura completa/g) || []).length >= 3, null, { timeout: 90000 });
  const g5 = await sliderVal('gain:4');
  console.log('Ganancia salida 5 tras cargar el preset:', g5, '· preguntas de nombre:', asked);
  if (g5 !== '-10') errors.push('El preset no restauró la ganancia');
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
  await page.selectOption('#eq-view', 'general');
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
  // Ecualizaciones por salida: curva sugerida "Profundo" en el sub (pareja 9+10), guardar y ver que
  // no se mezcla con las del EQ general
  await page.waitForFunction(() => document.querySelector('#eq-status')?.textContent.includes('Todo enviado'), null, { timeout: 60000 });
  const eqG = (ch, i) => page.evaluate(([c, k]) => { const b = window.__mock.eq[c][k]; return ((b[2] | (b[3] << 8)) << 16 >> 16) / 100; }, [ch, i]);
  const sub40 = [await eqG(8, 3), await eqG(9, 3)];
  await page.selectOption('#eq-view', '8');
  const chTitle = await page.$eval('#eqpresets .section-title', (e) => e.textContent);
  const sugg = await page.$$eval('#eqpresets [data-eqp-builtin]', (b) => b.map((x) => x.textContent.trim().split('\n')[0]));
  await page.click('[data-eqp-builtin="subdeep"]');
  await page.waitForFunction(() => document.querySelector('#eq-status')?.textContent.includes('Todo enviado') && document.querySelector('.eqp.cur b')?.textContent === 'Profundo', null, { timeout: 60000 });
  const sub40b = [await eqG(8, 3), await eqG(9, 3)];
  console.log('EQ por salida:', chTitle.trim(), '· sugeridas', sugg.length, '· 40 Hz salidas 9/10:', sub40.join('/'), '→', sub40b.join('/'));
  // Si la pareja 9+10 está enlazada en este punto de la prueba, la curva se copia a la 10; si no, la 10 no cambia.
  const linked = /salida 9 y 10/.test(chTitle);
  if (!/salida 9/.test(chTitle) || Math.abs(sub40b[0] - sub40[0] - 3) > 0.15 || Math.abs(sub40b[1] - sub40[1] - (linked ? 3 : 0)) > 0.15) errors.push('La curva sugerida del sub no se aplicó bien');
  await page.click('#eqp-save');
  await page.waitForSelector('.eqp-list [data-eqp-load="0"]');
  await page.selectOption('#eq-view', 'general');
  if (await page.$('.eqp-list [data-eqp-load]')) errors.push('Una curva de salida apareció entre las del EQ general');
  await page.selectOption('#eq-view', '9');
  if (!(await page.$('.eqp-list [data-eqp-load="0"]'))) errors.push('La curva guardada de la salida no aparece');
  await page.click('[data-eqp-builtin="flat"]');
  await page.waitForFunction(() => document.querySelector('#eq-status')?.textContent.includes('Todo enviado') && document.querySelector('.eqp.cur b')?.textContent === 'Plano', null, { timeout: 60000 });
  await page.selectOption('#eq-view', 'general');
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
  // ======================= Funciones nuevas =======================
  const m = (expr) => page.evaluate(expr);
  const gainOf = (ch) => m(`((window.__mock.gains[${ch}][0] | (window.__mock.gains[${ch}][1] << 8)) << 16 >> 16) / 100`);
  const waitM = (fn, arg, ms = 15000) => page.waitForFunction(fn, arg, { timeout: ms }).catch(async (e) => {
    console.log('ÚLTIMO REGISTRO:\n' + (await page.evaluate(() => [...document.querySelectorAll('.log-row')].slice(-12).map((r) => r.innerText.replace(/\s+/g, ' ').slice(0, 160)).join('\n'))), '\nERRORES:', errors);
    throw e;
  });
  // Ayuda (?)
  await tab('home');
  await page.click('[data-help="master"]');
  const helpT = await page.$eval('#help', (el) => !el.hidden && document.querySelector('#help-title').textContent);
  await page.click('#help-ok');
  if (helpT !== 'Volumen maestro' || !(await page.$eval('#help', (el) => el.hidden))) errors.push('La ayuda (?) no se abrió/cerró');
  console.log('Ayuda:', helpT, '· textos:', await page.$$eval('[data-help]', (b) => b.length), 'botones en Inicio');
  // Subwoofer: las salidas 9 y 10 se mueven juntas
  await typeNum('sub', '-10');
  await waitM(() => [8, 9].every((c) => ((window.__mock.gains[c][0] | (window.__mock.gains[c][1] << 8)) << 16 >> 16) === -1000));
  console.log('Subwoofer -10 dB: salidas 9 y 10 =', await gainOf(8), await gainOf(9), '· salida 1 =', await gainOf(0));
  // Tono rápido (booster)
  await typeNum('boost:0', '4');
  await waitM(() => window.__mock.booster[0] === 4);
  // Comparar con/sin EQ
  await page.click('[data-ab="off"]');
  await logHas('el DSP acepta desactivar el EQ');
  await waitM(() => window.__mock.eq.every((ch) => ch.every((b) => b[7] === 1)));
  await tab('eq');
  if (!(await page.$eval('#eq-flat', (b) => b.disabled))) errors.push('Con "Sin EQ" el editor debería quedar bloqueado');
  await page.click('#eq [data-ab="on"]');
  await waitM(() => window.__mock.eq.every((ch) => ch.every((b) => b[7] === 0)));
  console.log('Comparar con/sin EQ: OK (bypass en las 31 bandas de las 10 salidas)');
  // EQ paramétrico: banda de 1 kHz en la vista general -> frecuencia y Q en todas las salidas
  await page.selectOption('#eq-view', 'general');
  const box2 = await page.$eval('#eq-svg', (el) => { el.scrollIntoView(); const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; });
  await page.mouse.click(box2.x + (40 + (17 * (640 - 40 - 14)) / 30) * (box2.w / 640), box2.y + 100 * (box2.h / 360));
  await page.waitForSelector('#eq-fc');
  await page.fill('#eq-fc', '1100'); await page.press('#eq-fc', 'Enter');
  await waitM(() => window.__mock.eq.every((ch) => (ch[17][0] | (ch[17][1] << 8)) === 1100));
  await typeNum('eqq', '2');
  await waitM(() => window.__mock.eq.every((ch) => (ch[17][4] | (ch[17][5] << 8)) === 200));
  await page.click('#eq-param-reset');
  await waitM(() => window.__mock.eq.every((ch) => (ch[17][0] | (ch[17][1] << 8)) === 1000 && (ch[17][4] | (ch[17][5] << 8)) === 432));
  console.log('EQ paramétrico: 1 kHz → 1100 Hz, Q 2 y restablecer: OK');
  // Enlace izquierda/derecha: la ganancia de la salida 1 se copia a la 2
  await tab('out');
  await page.check('#opt-link');
  await typeNum('gain:0', '-2');
  await waitM(() => [0, 1].every((c) => ((window.__mock.gains[c][0] | (window.__mock.gains[c][1] << 8)) << 16 >> 16) === -200));
  console.log('Enlace I/D: salidas 1 y 2 =', await gainOf(0), await gainOf(1));
  // Enlace por pareja: separar 1+2 y mover la salida 1 no toca la 2; 3+4 sigue enlazada
  console.log('Parejas:', await page.$$eval('[data-linkpair]', (els) => els.map((e) => e.dataset.linkpair + '=' + e.checked).join(' ')));
  await page.waitForTimeout(1700); // cada cambio separado por una pausa = un paso de deshacer
  await page.uncheck('[data-linkpair="0-1"]');
  await typeNum('gain:0', '-3');
  await waitM(() => ((window.__mock.gains[0][0] | (window.__mock.gains[0][1] << 8)) << 16 >> 16) === -300);
  await page.waitForTimeout(1700);
  const g45 = [await gainOf(4), await gainOf(5)];
  await typeNum('gain:4', '-5');
  await waitM(() => [4, 5].every((c) => ((window.__mock.gains[c][0] | (window.__mock.gains[c][1] << 8)) << 16 >> 16) === -500));
  console.log('Enlace por pareja: 1 =', await gainOf(0), '· 2 =', await gainOf(1), '(separadas) · 5 y 6 =', await gainOf(4), await gainOf(5));
  if (await gainOf(1) !== -2) errors.push('La pareja separada se movió');
  if (!(await page.$eval('#opt-link', (el) => el.indeterminate))) errors.push('El interruptor general no muestra "algunas"');
  // Deshacer: vuelve atrás el último cambio (5+6 a su valor anterior) y luego el de la salida 1
  await page.waitForSelector('#undo-btn:not([hidden])');
  console.log('Botón:', await page.$eval('#undo-btn', (el) => el.textContent.trim()));
  await page.click('#undo-btn');
  await waitM(([a, b]) => ((window.__mock.gains[4][0] | (window.__mock.gains[4][1] << 8)) << 16 >> 16) / 100 === a && ((window.__mock.gains[5][0] | (window.__mock.gains[5][1] << 8)) << 16 >> 16) / 100 === b, g45, 30000);
  await page.waitForFunction(() => document.querySelector('#log').textContent.includes('Deshecho: Ganancia salida'), null, { timeout: 15000 });
  await page.waitForTimeout(300);
  await page.click('#undo-btn');
  await waitM(() => ((window.__mock.gains[0][0] | (window.__mock.gains[0][1] << 8)) << 16 >> 16) === -200, null, 30000);
  if (await gainOf(1) !== -2) errors.push('Deshacer tocó la salida 2');
  console.log('Deshacer ×2: salidas 1, 2, 5, 6 =', await gainOf(0), await gainOf(1), await gainOf(4), await gainOf(5));
  await page.check('#opt-link');
  // Deshacer con "Sin EQ" activo
  await tab('home');
  await page.click('[data-ab="off"]');
  await waitM(() => window.__mock.eq.every((ch) => ch.every((b) => b[7] === 1)));
  await tab('out');
  const g4 = await gainOf(4);
  await page.waitForTimeout(1700);
  await typeNum('gain:4', '-9');
  await waitM(() => ((window.__mock.gains[4][0] | (window.__mock.gains[4][1] << 8)) << 16 >> 16) === -900);
  await page.click('#undo-btn');
  await waitM(([a]) => ((window.__mock.gains[4][0] | (window.__mock.gains[4][1] << 8)) << 16 >> 16) / 100 === a, [g4], 30000);
  console.log('Deshacer con "Sin EQ": salida 5', -9, '→', await gainOf(4));
  await tab('home');
  await page.click('[data-ab="on"]');
  await waitM(() => window.__mock.eq.every((ch) => ch.every((b) => b[7] === 0)));
  await tab('out');
  // Distancia en Salidas = la de Auto: al cambiarla se recalculan los retardos (el más lejano en 0)
  await typeNum('dist:4', '50');
  await page.waitForFunction(() => document.querySelector('#log').textContent.includes('Retardo salida 5'), null, { timeout: 15000 });
  await page.waitForTimeout(1500);
  const dls = await m(() => window.__mock.delays.map((d) => (d[0] | (d[1] << 8)) / 100));
  const far = await page.$$eval('.slider[data-k^="dist:"]', (els) => Math.max(...els.map((e) => +e.getAttribute('aria-valuenow'))));
  console.log('Distancia salida 5 = 50 cm → retardos', dls.join(' '), '· más lejano', far, 'cm');
  if (Math.abs(dls[4] - Math.round((far - 50) / 34.3 * 100) / 100) > 0.011) errors.push('La distancia no dio el retardo esperado');
  // Pestaña Auto: distancias (medidas + estimadas) y calcular
  await tab('car');
  await page.click('[data-car="pickup"]');
  await page.click('[data-smode="dist"]');
  if (await page.$eval('[data-dist="4"]', (el) => el.value) !== '50') errors.push('La distancia de Salidas no aparece en Auto');
  const nRows = await page.$$eval('[data-dist]', (els) => els.length);
  const sentBefore = await m(() => window.__mock.sets.filter((x) => x === 'DELAY_SET').length);
  await page.fill('[data-dist="0"]', '100');
  await page.fill('[data-dist="1"]', '134,3');
  await page.click('#calc-go');
  await waitM((n) => window.__mock.sets.filter((x) => x === 'DELAY_SET').length > n, sentBefore);
  await logHas('Retardos aplicados');
  console.log('Auto → distancias:', nRows, 'parlantes; retardo salida 1 =', await m(() => (window.__mock.delays[0][0] | (window.__mock.delays[0][1] << 8)) / 100), 'ms');
  // Balance: arrastrar el punto al borde derecho baja los parlantes izquierdos (no el sub)
  await page.click('[data-smode="fade"]');
  const g0 = await gainOf(0), g8 = await gainOf(8), g1 = await gainOf(1);
  const pk = await page.$eval('#fade-puck', (el) => { const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
  const mp = await page.$eval('#car-map', (el) => { const r = el.getBoundingClientRect(); return { r: r.right }; });
  await page.mouse.move(pk.x, pk.y); await page.mouse.down();
  await page.mouse.move((pk.x + mp.r) / 2 + 5, pk.y, { steps: 5 }); await page.mouse.up();
  await waitM(([a]) => ((window.__mock.gains[0][0] | (window.__mock.gains[0][1] << 8)) << 16 >> 16) / 100 < a - 3, [g0], 30000);
  await page.waitForTimeout(1500);
  const fadeTxt = await page.$eval('#fade-text', (el) => el.textContent);
  console.log('Balance:', fadeTxt, '· salida 1', g0, '→', await gainOf(0), '· salida 2', g1, '→', await gainOf(1), '· sub', g8, '→', await gainOf(8));
  if (await gainOf(8) !== g8 || await gainOf(1) !== g1) errors.push('El balance cambió el sub o el lado derecho');
  // Con balance puesto, mover la salida 2 enlazada: la 1 recibe la misma ganancia propia
  // (−4) más su balance, no el mismo valor final.
  const bal0 = (await gainOf(0)) - g0;
  await tab('out');
  await typeNum('gain:1', '-4');
  await waitM(([b]) => ((window.__mock.gains[0][0] | (window.__mock.gains[0][1] << 8)) << 16 >> 16) / 100 === Math.max(-60, -4 + b), [bal0], 30000);
  console.log('Enlace con balance: salida 2 =', await gainOf(1), '· salida 1 =', await gainOf(0));
  await tab('car');
  await page.click('#fade-center');
  await waitM(() => ((window.__mock.gains[0][0] | (window.__mock.gains[0][1] << 8)) << 16 >> 16) / 100 === -4, [], 30000);
  console.log('Centrar: salida 1 vuelve a', await gainOf(0));
  await tab('out');
  // Mi subwoofer: perfil Pioneer TS-WX130EA → subsónico 35 Hz, tono sub 0 y ganancia máx. −3 dB
  await page.selectOption('#sub-model', 'pioneer-ts-wx130ea');
  await page.click('#sub-apply');
  await waitM(() => [8, 9].every((c) => (window.__mock.hpf[c][0] | (window.__mock.hpf[c][1] << 8)) === 35 && window.__mock.hpf[c][3] === 0) && window.__mock.booster[3] === 0, null, 30000);
  await typeNum('gain:8', '3');
  await page.waitForTimeout(1500);
  console.log('Sub seguro: paso alto 35 Hz, tono sub', await m(() => window.__mock.booster[3]), '· ganancia pedida +3 → salida 9 =', await gainOf(8), '· salida 10 =', await gainOf(9));
  if (await gainOf(8) > -3 || await gainOf(9) > -3) errors.push('El perfil del sub no limitó la ganancia');
  await page.selectOption('#sub-model', 'none');
  // Toques con el dedo sobre un deslizador: tocar o deslizar en vertical no cambia nada;
  // arrastrar de lado sí.
  const touchOn = (key, moves) => page.evaluate(([k, mv]) => {
    const el = document.querySelector(`.slider[data-k="${k}"]`);
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect(), x = r.left + r.width * 0.2, y = r.top + r.height / 2;
    const ev = (type, dx, dy) => el.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 7, pointerType: 'touch', isPrimary: true, clientX: x + dx, clientY: y + dy }));
    ev('pointerdown', 0, 0);
    mv.forEach(([dx, dy]) => ev('pointermove', dx, dy));
    ev(mv.length && mv[mv.length - 1][1] > 8 ? 'pointercancel' : 'pointerup', ...(mv[mv.length - 1] || [0, 0]));
  }, [key, moves]);
  const gBefore = await gainOf(4);
  await touchOn('gain:4', []);
  await touchOn('gain:4', [[1, 12], [2, 40]]);
  await page.waitForTimeout(800);
  if (await gainOf(4) !== gBefore) errors.push('Un toque o desplazamiento vertical cambió un deslizador');
  await touchOn('gain:4', [[12, 1], [30, 2]]);
  await waitM(([b]) => ((window.__mock.gains[4][0] | (window.__mock.gains[4][1] << 8)) << 16 >> 16) / 100 !== b, [gBefore]);
  console.log('Táctil: toque y scroll vertical sin cambios; arrastre lateral → salida 5', gBefore, '→', await gainOf(4));
  // Solo de la salida 9 (con su pareja 10): las demás se silencian y luego se restauran
  await page.click('[data-solo="8"]');
  await waitM(() => window.__mock.gains.every((g, c) => (c >= 8 ? g[2] === 0 || c === 9 : g[2] === 1)), null, 30000);
  await page.click('[data-solo="8"]');
  await waitM(() => window.__mock.gains.slice(0, 8).every((g) => g[2] === 0), null, 30000);
  console.log('Solo salida 9+10 y restaurar: OK');
  // Tarjeta "Probar parlantes": un toque deja sonando solo esa pareja; "Todas" restaura
  await page.click('[data-solo-grp="0"]');
  await waitM(() => window.__mock.gains.every((g, c) => (c <= 1 ? g[2] === 0 : g[2] === 1 || c === 3 || c === 9)), null, 30000);
  await page.waitForSelector('[data-solo-grp="0"].on');
  // Mientras se prueba, la pestaña muestra solo esas salidas (casilla para ver todas)
  const cardsSolo = await page.$$eval('#control .out-card', (c) => c.length);
  await page.uncheck('#solo-filter');
  const cardsAll = await page.$$eval('#control .out-card', (c) => c.length);
  await page.check('#solo-filter');
  console.log('Filtro durante la prueba: tarjetas', cardsSolo, '→ todas', cardsAll);
  if (cardsSolo !== 2 || cardsAll !== 10) errors.push('El filtro de "Probar parlantes" no muestra solo las salidas que suenan');
  // Al cambiar de grupo nunca deben sonar ambos a la vez (antes se reactivaba todo entre medias)
  await page.evaluate(() => { window.__overlap = 0; window.__ovT = setInterval(() => { const g = window.__mock.gains; if (g[0][2] === 0 && g[4][2] === 0) window.__overlap++; }, 2); });
  await page.click('[data-solo-grp="4"]');
  await waitM(() => window.__mock.gains[4][2] === 0 && window.__mock.gains[5][2] === 0 && window.__mock.gains[0][2] === 1, null, 30000);
  const overlap = await page.evaluate(() => { clearInterval(window.__ovT); return window.__overlap; });
  if (overlap) errors.push('Al cambiar de prueba sonaron a la vez el grupo anterior y el nuevo');
  if (await page.evaluate(() => window.__mock.gains[3][2]) !== 1) errors.push('La salida 4 (silenciada por el usuario) se activó en la prueba');
  await page.click('#solo-all');
  await waitM(() => window.__mock.gains.slice(0, 8).every((g, c) => g[2] === 0 || c === 3), null, 30000);
  console.log('Probar parlantes: 1+2, luego 5+6, luego Todas: OK');
  // Tonos de prueba
  await page.click('#tones > summary');
  await page.selectOption('#tone-kind', 'bass');
  await page.click('#tone-play');
  const playing = await page.$eval('#tone-play', (b) => b.textContent);
  await page.click('#tone-play');
  if (!playing.includes('Detener')) errors.push('El tono de prueba no empezó');
  // Memorias del DSP: guardar en la 4, usarla al encender y cargar la 1
  await tab('set');
  await page.click('[data-mem-save="3"]');
  await waitM(() => new TextDecoder().decode(new Uint8Array(window.__mock.names[3])).startsWith('Prueba'));
  await page.click('[data-mem-start="3"]');
  await logHas('el DSP arrancará con la memoria 4');
  const nReads = await m(() => (document.querySelector('#log').textContent.match(/Lectura completa/g) || []).length);
  await page.click('[data-mem-load="0"]');
  await waitM((n) => (document.querySelector('#log').textContent.match(/Lectura completa/g) || []).length > n, nReads, 90000);
  const memTxt = await page.$eval('#dspmem', (el) => el.innerText.replace(/\s+/g, ' ').slice(0, 160));
  console.log('Memorias:', memTxt);
  if (await m(() => window.__mock.pinfo.current) !== 0) errors.push('No se cargó la memoria 1');
  // Entrada, atenuación, puerta de ruido, mezclador y remote
  await page.selectOption('#in-main', '2');
  await waitM(() => window.__mock.insrc[0] === 2);
  await typeNum('atten', '5');
  await waitM(() => window.__mock.atten === 5);
  await page.check('#ng-on');
  await waitM(() => window.__mock.ngate[2] === 0);
  await typeNum('ngate', '-80');
  await waitM(() => (((window.__mock.ngate[0] | (window.__mock.ngate[1] << 8)) << 16) >> 16) === -80);
  await page.click('#mixer > summary');
  await typeNum('mix:0:1', '50');
  await waitM(() => window.__mock.mix[0][1] === 50 && window.__mock.mix[0][0] === 100);
  await page.fill('#rem-on', '3000'); await page.press('#rem-on', 'Tab');
  await waitM(() => (window.__mock.remote[0] | (window.__mock.remote[1] << 8)) === 3000);
  console.log('Entrada AUX, atenuación 5, puerta −80 dB, mezcla 50 %, remote 3000: OK');
  // Registros en GitHub (API simulada): subida manual y al salir de la web
  const ghReqs = [];
  await page.route('https://api.github.com/**', async (route) => {
    const r = route.request();
    ghReqs.push({ url: r.url(), method: r.method(), auth: r.headers().authorization, body: JSON.parse(r.postData() || '{}') });
    await route.fulfill({ status: 201, contentType: 'application/json', body: '{"content":{}}' });
  });
  await tab('set');
  // Servidor de registros (simulado): clave corta en vez de token
  const srvReqs = [];
  await page.route('https://logs.prueba.dev/**', async (route) => {
    const r = route.request();
    srvReqs.push({ url: r.url(), method: r.method(), key: r.headers()['x-log-key'], body: JSON.parse(r.postData() || '{}') });
    const ok = r.headers()['x-log-key'] === 'clave-buena';
    await route.fulfill({ status: ok ? 201 : 401, contentType: 'application/json', body: JSON.stringify(ok ? { ok: true, path: 'logs/2026-01-01/x.txt' } : { error: 'Clave incorrecta' }) });
  });
  if (await page.$eval('#log-mode', (el) => el.value) !== 'server' || await page.isVisible('#gh-token')) errors.push('El modo servidor no es el predeterminado');
  await page.fill('#log-url', 'https://logs.prueba.dev/logs/'); await page.press('#log-url', 'Tab');
  await page.fill('#log-key', 'clave-mala'); await page.press('#log-key', 'Tab');
  await page.click('#gh-send');
  await page.waitForFunction(() => /No se pudo subir: 401: la clave no es correcta/.test(document.querySelector('#gh-status').textContent), null, { timeout: 15000 });
  await page.fill('#log-key', 'clave-buena'); await page.press('#log-key', 'Tab');
  await page.click('#gh-send');
  await page.waitForFunction(() => /Último envío.*logs\/2026-01-01\/x\.txt/.test(document.querySelector('#gh-status').textContent), null, { timeout: 15000 });
  const sv = srvReqs[1];
  console.log('Servidor:', srvReqs.map((r) => `${r.method} ${r.url} (${r.key})`).join(' · '));
  if (!sv || sv.method !== 'POST' || sv.url !== 'https://logs.prueba.dev/logs' || !/^\d{6}-\w+-manual\.txt$/.test(sv.body.name) || !/^\d{4}-\d\d-\d\d$/.test(sv.body.day)
    || !Buffer.from(sv.body.content || '', 'base64').toString('utf8').includes('== Estado decodificado ==')) errors.push('La subida al servidor de registros no se hizo bien');
  await page.screenshot({ path: path.resolve(__dirname, '../dist/iphone-registros.png') });
  await page.selectOption('#log-mode', 'github');
  await page.fill('#gh-repo', 'https://github.com/usuario/dsp-logs'); await page.press('#gh-repo', 'Tab');
  await page.fill('#gh-token', 'github_pat_prueba'); await page.press('#gh-token', 'Tab');
  await page.click('#gh-send');
  await page.waitForFunction(() => /Último envío/.test(document.querySelector('#gh-status').textContent), null, { timeout: 15000 });
  const reads = await page.evaluate(() => document.querySelector('#log').textContent.split('Lectura completa').length);
  await page.click('#btn-read');
  await page.waitForFunction((n) => document.querySelector('#log').textContent.split('Lectura completa').length > n, reads, { timeout: 60000 });
  await page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' }); document.dispatchEvent(new Event('visibilitychange')); });
  await page.waitForFunction(() => /salida\.txt/.test(document.querySelector('#gh-status').textContent), null, { timeout: 15000 });
  await page.evaluate(() => { delete document.visibilityState; });
  const dec = (b) => Buffer.from(b.content || '', 'base64').toString('utf8');
  const [gh0, gh1] = ghReqs;
  console.log('GitHub:', ghReqs.map((r) => `${r.method} ${r.url.replace('https://api.github.com', '')}`).join(' · '));
  if (!gh0 || gh0.method !== 'PUT' || !/\/repos\/usuario\/dsp-logs\/contents\/logs\/\d{4}-\d\d-\d\d\/\d{6}-\w+-manual\.txt$/.test(gh0.url) || gh0.auth !== 'Bearer github_pat_prueba'
    || !dec(gh0.body).includes('== Estado decodificado ==')) errors.push('La subida manual a GitHub no se hizo bien');
  if (!gh1 || !/-salida\.txt$/.test(gh1.url) || !/registro \d+–\d+ de esta sesión/.test(dec(gh1.body)) || !dec(gh1.body).includes('Lectura completa') || dec(gh1.body).includes('Conectado y notificaciones'))
    errors.push('La subida al salir no llevó solo lo nuevo');
  await page.uncheck('#gh-auto');
  // Capturas a ancho de iPhone
  await page.setViewportSize({ width: 390, height: 844 });
  for (const t of ['home', 'eq', 'car', 'out', 'set']) {
    await tab(t); await page.waitForTimeout(300);
    await page.screenshot({ path: path.resolve(__dirname, `../dist/iphone-${t}.png`), fullPage: true });
  }
  // Tarjeta "Mi subwoofer" con la barra de desplazamiento, tal como se ve en pantalla
  await tab('out');
  await page.selectOption('#sub-model', 'pioneer-ts-wx130ea');
  await page.$eval('#opt-link', (el) => el.closest('.card').scrollIntoView({ block: 'start' }));
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.resolve(__dirname, '../dist/iphone-sub.png') });
  await page.$eval('#solo-card', (el) => el.scrollIntoView({ block: 'start' }));
  await page.click('[data-solo-grp="4"]');
  await page.waitForSelector('[data-solo-grp="4"].on', { timeout: 30000 });
  await page.waitForFunction(() => !document.querySelector('.solo-pick[disabled]'));
  await page.$eval('#solo-card', (el) => el.scrollIntoView({ block: 'start' }));
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.resolve(__dirname, '../dist/iphone-solo.png') });
  await page.click('#solo-all');
  await page.waitForFunction(() => !document.querySelector('.solo-pick.on'), null, { timeout: 30000 });
  // Curvas de una salida (sub) tal como se ven en el teléfono
  await tab('eq');
  await page.selectOption('#eq-view', '8');
  await page.$eval('#eqpresets', (el) => el.scrollIntoView({ block: 'start' }));
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.resolve(__dirname, '../dist/iphone-eq-salida.png') });
  await page.selectOption('#eq-view', 'general');
  await tab('set');
  await page.$eval('#gh-card', (el) => el.scrollIntoView({ block: 'center' }));
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.resolve(__dirname, '../dist/iphone-github.png') });
  await tab('home');
  await page.$eval('#btn-slot-quick', (el) => el.scrollIntoView({ block: 'center' }));
  await page.click('#btn-slot-quick');
  await page.waitForTimeout(350);
  await page.screenshot({ path: path.resolve(__dirname, '../dist/iphone-guardar.png') });
  await tab('home');
  await page.click('[data-help="sub"]');
  await page.waitForTimeout(500);
  await page.screenshot({ path: path.resolve(__dirname, '../dist/iphone-ayuda.png') });
  await page.click('#help-ok');
  const wide = await m(() => document.documentElement.scrollWidth);
  if (wide > 390) errors.push(`La página es más ancha que el teléfono: ${wide}px`);
  await page.setViewportSize({ width: 1300, height: 1000 });
  await page.screenshot({ path: path.resolve(__dirname, '../dist/captura-eq.png'), fullPage: true });
  if (ctl.vol !== '-11.5' || ctl.lpf9 !== '63' || ctl.hpf3 !== '3000' || ctl.hpf1on) errors.push('El estado releído no coincide con lo escrito');
  const res = await page.evaluate(() => ({
    summary: document.querySelector('#summary').innerText,
    state: document.querySelector('#state').innerText.slice(0, 1500),
    lastLog: [...document.querySelectorAll('.log-row')].slice(-1)[0].innerText,
  }));
  res.retry = early.retry; res.full = early.full;
  console.log(res.summary, '\n---\n', res.state, '\n---\n', res.lastLog, '\nreintento visto:', res.retry);
  await page.screenshot({ path: path.resolve(__dirname, '../dist/captura-simulador.png'), fullPage: true });
  console.log('Errores de página:', errors.length ? errors : 'ninguno');
  await browser.close();
  if (errors.length || !res.retry || !res.full) process.exit(1);
})();
