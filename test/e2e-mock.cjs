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
      case 0x0602: { const ch = p[1]; const fcs = [20,25,31,40,50,63,80,100,125,160,200,250,315,400,500,630,800,1000,1250,1600,2000,2500,3150,4000,5000,6300,8000,10000,12500,16000,20000];
        return frame(0x602, [0, ch, BANDS, 0, ...fcs.map((f, i) => [...u16(f), ...u16(ch === 0 && i === 5 ? 400 : 0), ...u16(432), 0, 0]).flat()]); }
      case 0x0202: return frame(0x202, [0, OUT, ...Array.from({ length: OUT }, (_, i) => [...u16((-i * 150) & 0xffff), i === 9 ? 1 : 0, i === 3 ? 1 : 0]).flat()]);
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
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1300, height: 1000 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await page.addInitScript(mock);
  await page.goto('file://' + path.resolve(__dirname, '../dist/dsp-diagnostico.html'));
  await page.click('#btn-connect');
  await page.waitForFunction(() => document.querySelector('#summary').textContent.includes('AK810'), null, { timeout: 15000 });
  await page.waitForFunction(() => document.querySelector('#log').textContent.includes('Lectura completa'), null, { timeout: 60000 });
  page.on('dialog', (d) => d.accept());
  await page.click('#btn-wtest');
  await page.waitForFunction(() => document.querySelector('#log').textContent.includes('la escritura funciona'), null, { timeout: 15000 });
  console.log('Prueba de escritura segura: OK');
  // Control: volumen maestro con el deslizador
  await page.$eval('#vol', (el) => { el.value = '-30'; el.dispatchEvent(new Event('input')); });
  await page.waitForFunction(() => document.querySelector('#log').textContent.includes('Volumen maestro -30 dB: aplicado'), null, { timeout: 15000 });
  // Proteger agudos (salidas 3-8 del simulador son agudos sin paso alto)
  await page.click('#btn-protect');
  await page.waitForFunction(() => document.querySelector('#log').textContent.includes('Verificado: paso alto activo'), null, { timeout: 30000 });
  // Cambio manual del paso bajo de la salida 9
  await page.$eval('[data-xo="lpf"][data-ch="8"] .xo-fc', (el) => { el.value = '63'; el.dispatchEvent(new Event('change')); });
  await page.waitForFunction(() => document.querySelector('#log').textContent.includes('Paso bajo salida 9: 63 Hz'), null, { timeout: 15000 });
  // Desactivar el paso alto de un tweeter pide confirmación (se acepta) y se aplica
  await page.$eval('[data-xo="hpf"][data-ch="0"] .xo-on', (el) => { el.checked = false; el.dispatchEvent(new Event('change')); });
  await page.waitForTimeout(500); // deja que se cierre el confirm() antes de sondear la página
  await page.waitForFunction(() => document.querySelector('#log').textContent.includes('Paso alto salida 1: OFF: aplicado'), null, { timeout: 15000 });
  await page.click('#btn-read');
  await page.waitForFunction(() => (document.querySelector('#log').textContent.match(/Lectura completa/g) || []).length >= 2, null, { timeout: 60000 });
  const ctl = await page.evaluate(() => ({
    vol: document.querySelector('#vol').value,
    lpf9: document.querySelector('[data-xo="lpf"][data-ch="8"] .xo-fc').value,
    hpf3: document.querySelector('[data-xo="hpf"][data-ch="2"] .xo-fc').value,
    hpf1on: document.querySelector('[data-xo="hpf"][data-ch="0"] .xo-on').checked,
  }));
  console.log('Control tras releer:', ctl);
  if (ctl.vol !== '-30' || ctl.lpf9 !== '63' || ctl.hpf3 !== '3000' || ctl.hpf1on) errors.push('El estado releído no coincide con lo escrito');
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
