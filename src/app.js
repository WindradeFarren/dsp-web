// Herramienta de diagnóstico y control BLE para el DSP LD8A10P.
// Se empaqueta en un único HTML con build.mjs (las líneas import/export se eliminan).
import { MODELS } from './models.js';
import {
  BLE, BROADCAST_ADDR, CMD, XOVER_TYPES, INPUT_SOURCES,
  buildFrame, FrameAssembler, chunk, cmd, decode, toHex,
} from './protocol.js';
import {
  EQ_MIN, EQ_MAX, GENERAL_LIMIT, SPEAKER_TYPES, STARTER_CURVES, defaultSpeakerType, inRange, clamp,
  dragCurve, finalGain, ownFromFinal, makeSnapshot, checkSnapshot,
  suggestedFilters, sameFilter, finalChannelGain, GAIN_MIN, GAIN_MAX, OFFSET_MIN, OFFSET_MAX,
} from './eqlogic.js';
import { parseEqText, toGraphicEq, interpLog } from './eqimport.js';
import { pinkNoise, bandLevels, proposeCorrection, averageDb, TARGETS, MEAS_RANGE, CORR_MIN, CORR_MAX } from './autoeq.js';

const $ = (id) => document.getElementById(id);
const uuid16 = (n) => `0000${n.toString(16).padStart(4, '0')}-0000-1000-8000-00805f9b34fb`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CMD_NAME = Object.fromEntries(Object.entries(CMD).map(([k, v]) => [v, k]));
const cmdLabel = (c) => `${CMD_NAME[c] || 'DESCONOCIDO'} (0x${c.toString(16).padStart(4, '0')})`;

const S = {
  device: null, server: null, wChar: null, nChar: null,
  writeMode: 'auto', proId: null, model: null, info: null,
  outputs: 8, bands: 31, state: {}, pending: null,
  queue: Promise.resolve(), busy: 0, keepAlive: null, log: [], gatt: [],
};

// ---------------------------------------------------------------------------
// Registro
// ---------------------------------------------------------------------------
function log(kind, text, hex) {
  const t = new Date();
  const ts = t.toLocaleTimeString('es', { hour12: false }) + '.' + String(t.getMilliseconds()).padStart(3, '0');
  const entry = { ts, kind, text, hex };
  S.log.push(entry);
  const row = document.createElement('div');
  row.className = `log-row k-${kind}`;
  row.innerHTML = `<span class="ts">${ts}</span><span class="kind">${kind}</span><span class="txt"></span>`;
  row.querySelector('.txt').textContent = text + (hex ? `\n${hex}` : '');
  const box = $('log');
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
  box.appendChild(row);
  while (box.childElementCount > 600) box.firstChild.remove();
  if (atBottom) box.scrollTop = box.scrollHeight;
}

function exportText() {
  const lines = [
    'Diagnóstico DSP LD8A10P',
    `Fecha: ${new Date().toISOString()}`,
    `Navegador: ${navigator.userAgent}`,
    `Dispositivo BLE: ${S.device ? S.device.name || '(sin nombre)' : '-'}`,
    `ProId: ${S.proId != null ? '0x' + S.proId.toString(16) : '-'}  Modelo: ${S.model ? S.model.name : 'desconocido'}`,
    `Salidas/bandas usadas: ${S.outputs}/${S.bands}`,
    '', '== GATT ==', ...S.gatt,
    '', '== Estado decodificado ==', JSON.stringify(S.state, null, 1),
    '', '== Registro ==',
    ...S.log.map((e) => `${e.ts} ${e.kind.padEnd(5)} ${e.text}${e.hex ? '  | ' + e.hex : ''}`),
  ];
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Bluetooth
// ---------------------------------------------------------------------------
async function connect() {
  if (!navigator.bluetooth) {
    showNoBluetooth();
    return;
  }
  const all = $('opt-all').checked;
  const opts = all
    ? { acceptAllDevices: true, optionalServices: [uuid16(BLE.SERVICE)] }
    : { filters: [{ services: [uuid16(BLE.SERVICE)] }, { namePrefix: 'Car Music' }], optionalServices: [uuid16(BLE.SERVICE)] };
  let device;
  try {
    device = await navigator.bluetooth.requestDevice(opts);
  } catch (e) {
    log('ERR', `No se eligió dispositivo: ${errText(e)}`);
    if (!all) log('INFO', 'Si tu DSP no aparece en la lista, marca "Mostrar todos los dispositivos" y vuelve a intentarlo.');
    return;
  }
  await connectDevice(device);
}

// Intenta reconectar al último DSP sin mostrar el selector (solo navegadores con getDevices()).
async function autoReconnect() {
  if (!navigator.bluetooth?.getDevices || !$('opt-autoconn').checked) return;
  let id;
  try { id = localStorage.getItem('dsp-web:lastDevice'); } catch { return; }
  if (!id) return;
  try {
    const d = (await navigator.bluetooth.getDevices()).find((x) => x.id === id);
    if (d) { log('INFO', `Reconectando a "${d.name || 'DSP'}"…`); await connectDevice(d); }
  } catch (e) { log('INFO', `No se pudo reconectar solo: ${errText(e)}`); }
}

async function connectDevice(device) {
  S.device = device;
  device.addEventListener('gattserverdisconnected', onDisconnected);
  setStatus('connecting', `Conectando a ${device.name || 'dispositivo'}…`);
  log('INFO', `Conectando a "${device.name || '(sin nombre)'}" id=${device.id}`);
  try {
    S.server = await device.gatt.connect();
    const svc = await S.server.getPrimaryService(uuid16(BLE.SERVICE));
    const chars = await svc.getCharacteristics();
    S.gatt = chars.map((c) => {
      const p = c.properties;
      const props = ['read', 'write', 'writeWithoutResponse', 'notify', 'indicate'].filter((k) => p[k]).join(', ');
      return `${c.uuid}  [${props}]`;
    });
    S.gatt.forEach((l) => log('INFO', `Característica ${l}`));
    S.wChar = await svc.getCharacteristic(uuid16(BLE.CHAR_WRITE));
    S.nChar = await svc.getCharacteristic(uuid16(BLE.CHAR_NOTIFY));
    const asm = new FrameAssembler(onFrame, (e, f) => log('ERR', `Trama descartada: ${e.message}`, toHex(f)));
    S.assembler = asm;
    S.nChar.addEventListener('characteristicvaluechanged', (ev) => {
      const v = new Uint8Array(ev.target.value.buffer.slice(ev.target.value.byteOffset, ev.target.value.byteOffset + ev.target.value.byteLength));
      if ($('opt-raw').checked) log('RAW', `notificación ${v.length} bytes`, toHex(v));
      asm.push(v);
    });
    await S.nChar.startNotifications();
    log('OK', 'Conectado y notificaciones activadas.');
    try { localStorage.setItem('dsp-web:lastDevice', device.id); } catch { /* sin almacenamiento */ }
    setStatus('connected', `Conectado: ${device.name || 'dispositivo'}`);
    updateButtons();
    await identify();
    if (S.proId != null && $('opt-autoread').checked) await readAll();
  } catch (e) {
    log('ERR', `Error al conectar: ${errText(e)}`);
    if (/service/i.test(e.message)) {
      log('INFO', 'El dispositivo no tiene el servicio 0xAE30. ¿Seguro que es el DSP?');
    }
    disconnect();
  }
}

function disconnect() {
  stopKeepAlive();
  if (S.device && S.device.gatt.connected) S.device.gatt.disconnect();
  else onDisconnected();
}

function onDisconnected() {
  stopKeepAlive();
  if (S.pending) { S.pending.reject(new Error('Desconectado')); S.pending = null; }
  S.wChar = S.nChar = S.server = null;
  setStatus('idle', 'Desconectado');
  log('INFO', 'Desconectado.');
  updateButtons();
  renderUI(); renderEq();
}

async function writeFrame(frame) {
  const props = S.wChar.properties;
  let mode = S.writeMode;
  if (mode === 'auto') mode = props.writeWithoutResponse ? 'without' : 'with';
  for (const part of chunk(frame, BLE.CHUNK)) {
    if (mode === 'without') {
      if (S.wChar.writeValueWithoutResponse) await S.wChar.writeValueWithoutResponse(part);
      else await S.wChar.writeValue(part);
      await sleep(8);
    } else {
      if (S.wChar.writeValueWithResponse) await S.wChar.writeValueWithResponse(part);
      else await S.wChar.writeValue(part);
    }
  }
}

function onFrame(f) {
  const name = cmdLabel(f.cmd);
  let decoded = null;
  if (decode[f.cmd]) {
    try { decoded = decode[f.cmd](f.payload); } catch (e) { log('ERR', `No se pudo decodificar ${name}: ${e.message}`); }
  }
  log('RX', `${name} addr=0x${f.addr.toString(16)} len=${f.payload.length}${decoded ? '\n' + JSON.stringify(decoded) : ''}`, toHex(f.raw));
  if (decoded) applyState(f.cmd, decoded);
  if (S.pending) {
    const p = S.pending; S.pending = null;
    p.resolve({ ...f, decoded });
  } else {
    log('INFO', 'Trama recibida sin petición pendiente (el DSP la envió por su cuenta).');
  }
}

// Envía una trama y espera una respuesta (como la app original: 3 intentos).
function transact(frame, label) {
  const run = async () => {
    if (!S.wChar) throw new Error('No conectado');
    const c = frame[4] | (frame[5] << 8);
    const timeout = (c >= 0x0100 && (c & 0xff) === 0x02) || c === CMD.PRESET_LOAD || c === CMD.EQ_BYPASS_SET ? 3000 : 2000;
    for (let attempt = 1; attempt <= 3; attempt++) {
      log('TX', `${label || cmdLabel(c)}${attempt > 1 ? `  (reintento ${attempt - 1})` : ''}`, toHex(frame));
      const wait = new Promise((resolve, reject) => {
        S.pending = { resolve, reject };
        setTimeout(() => { if (S.pending && S.pending.resolve === resolve) { S.pending = null; resolve(null); } }, timeout);
      });
      try { await writeFrame(frame); } catch (e) { S.pending = null; throw new Error(`Fallo al escribir: ${e.message}`); }
      const r = await wait;
      if (r) {
        if (r.cmd !== c && r.cmd !== CMD.ACK) log('WARN', `Se esperaba ${cmdLabel(c)} y llegó ${cmdLabel(r.cmd)}`);
        return r;
      }
      log('WARN', `Sin respuesta en ${timeout} ms`);
    }
    return null;
  };
  S.busy++; updateButtons();
  const p = S.queue.then(run, run);
  S.queue = p.catch(() => {});
  return p.finally(() => { S.busy--; updateButtons(); });
}

// ---------------------------------------------------------------------------
// Flujos
// ---------------------------------------------------------------------------
async function identify() {
  const r = await transact(cmd.devInfoGet(), 'DEV_INFO_GET (difusión)');
  if (!r || r.cmd !== CMD.DEV_INFO_GET) {
    log('ERR', 'El DSP no respondió a la petición de información. Prueba "Modo de escritura" distinto o reconecta.');
    renderAll();
    return;
  }
  S.info = r.decoded;
  S.proId = r.decoded.proId;
  S.model = MODELS[S.proId] || null;
  if (S.model) {
    S.outputs = S.model.outputs; S.bands = S.model.eqBands;
    log('OK', `Modelo reconocido: ${S.model.name} (ProId 0x${S.proId.toString(16)}), ${S.outputs} salidas, ${S.bands} bandas EQ.`);
  } else {
    log('WARN', `ProId 0x${S.proId.toString(16)} no está en la tabla de la app. Ajusta salidas/bandas a mano antes de "Leer todo".`);
  }
  $('cfg-out').value = S.outputs; $('cfg-bands').value = S.bands;
  renderAll(); updateHero();
}

async function readAll() {
  if (S.proId == null) { await identify(); if (S.proId == null) return; }
  S.outputs = clampInt($('cfg-out').value, 1, 32, 8);
  S.bands = clampInt($('cfg-bands').value, 1, 31, 31);
  const a = S.proId;
  const steps = [
    ['PRESET_INFO_GET', cmd.presetInfoGet(a)],
    ['PRESET_NAME_MULTI_GET', cmd.presetNamesGet(a)],
    ['PASSWORD_GET', cmd.passwordGet(a)],
    ['BOOSTER_MULTI_GET', cmd.boosterMultiGet(a)],
    ['DELAY_MULTI_GET', cmd.delayMultiGet(a, S.outputs)],
    ['DELAY_MODE_GET', buildFrame(a, CMD.DELAY_MODE_GET, [0, 0])],
    ['SRC_ATTEN_GET', cmd.srcAttenGet(a)],
    ...Array.from({ length: S.outputs }, (_, ch) => [`EQ_MULTI_GET salida ${ch + 1}`, cmd.eqMultiGet(a, ch, S.bands)]),
    ['GAIN_MULTI_GET', cmd.gainMultiGet(a, S.outputs)],
    ['HPF_MULTI_GET', cmd.hpfMultiGet(a, S.outputs)],
    ['LPF_MULTI_GET', cmd.lpfMultiGet(a, S.outputs)],
    ['INSRC_GET', cmd.inSrcGet(a)],
    ['MASTERVOL_GET', cmd.masterVolGet(a)],
    ['MIX_MULTI_GET', cmd.mixMultiGet(a)],
    ['NOISEGATE_GET', cmd.noiseGateGet(a)],
    ['OUTMODE_MULTI_GET', cmd.outModeMultiGet(a, S.outputs)],
    ['REMOUT_GET', cmd.remoteDelayGet(a)],
  ];
  let ok = 0, fail = 0;
  const prog = $('progress');
  prog.hidden = false; prog.max = steps.length; prog.value = 0;
  for (const [label, frame] of steps) {
    if (!S.wChar) break;
    try {
      const r = await transact(frame, label);
      r ? ok++ : fail++;
    } catch (e) { fail++; log('ERR', `${label}: ${e.message}`); }
    prog.value++;
  }
  prog.hidden = true;
  log(fail ? 'WARN' : 'OK', `Lectura completa: ${ok} respuestas, ${fail} sin respuesta.`);
  initEqLayers();
  initGainLayer();
  renderAll(); renderUI(); renderEq();
}

function startKeepAlive() {
  stopKeepAlive();
  S.keepAlive = setInterval(() => {
    if (S.wChar && S.busy === 0 && S.proId != null) transact(cmd.linkStatus(S.proId), 'LINK_STATUS_GET (keep-alive)').catch(() => {});
  }, 6000);
}
function stopKeepAlive() { clearInterval(S.keepAlive); S.keepAlive = null; }

// Escribe el MISMO volumen maestro que ya tiene el DSP: valida el formato de escritura
// y la respuesta (ACK) sin cambiar nada audible.
async function writeTest() {
  const m = S.state.master;
  if (!m) { log('ERR', 'Primero pulsa "Leer todo" para conocer el volumen actual.'); return; }
  if (!confirm(`Se enviará al DSP el MISMO volumen maestro que ya tiene (${fmtDb(m.gainDb)}). No debería oírse ningún cambio. ¿Continuar?`)) return;
  const before = { ...m };
  const r = await transact(cmd.masterVolSet(S.proId, { gainDb: m.gainDb, mute: m.mute, phase: m.phase }), 'MASTERVOL_SET (mismo valor)');
  if (!r) { log('ERR', 'El DSP no respondió a la escritura.'); return; }
  log('OK', `Respuesta a la escritura: ${cmdLabel(r.cmd)}, payload [${toHex(r.payload)}]`);
  const g = await transact(cmd.masterVolGet(S.proId), 'MASTERVOL_GET (verificación)');
  if (g && g.decoded) {
    const same = g.decoded.gainDb === before.gainDb && g.decoded.mute === before.mute;
    log(same ? 'OK' : 'WARN', `Volumen tras la prueba: ${fmtDb(g.decoded.gainDb)} (antes ${fmtDb(before.gainDb)}). ${same ? 'Sin cambios: la escritura funciona.' : 'El valor cambió: revisa el registro.'}`);
  }
  renderAll();
}

async function sendRaw() {
  const c = parseInt($('raw-cmd').value.replace(/^0x/i, ''), 16);
  if (!(c >= 0 && c <= 0xffff)) { log('ERR', 'Código de comando inválido (usa hexadecimal, p. ej. 1001).'); return; }
  const hex = $('raw-payload').value.replace(/0x/gi, '').replace(/[^0-9a-f]/gi, '');
  if (hex.length % 2) { log('ERR', 'El payload debe tener un número par de dígitos hexadecimales.'); return; }
  const payload = hex.match(/../g)?.map((h) => parseInt(h, 16)) || [];
  const isSet = ((c >> 8) & 1) === 1 || c === CMD.DEV_RESET || c === CMD.PASSWORD_SET || (c >= 0x0102 && c <= 0x0108 && c !== 0x0103 && c !== 0x0104);
  if (isSet && !confirm(`El comando ${cmdLabel(c)} MODIFICA la configuración del DSP. ¿Enviarlo?`)) return;
  const addr = $('raw-broadcast').checked ? BROADCAST_ADDR : (S.proId ?? BROADCAST_ADDR);
  try { await transact(buildFrame(addr, c, payload), `Manual ${cmdLabel(c)}`); } catch (e) { log('ERR', e.message); }
  renderAll();
}

// ---------------------------------------------------------------------------
// Datos locales (por modelo de DSP, en el almacenamiento del navegador)
// ---------------------------------------------------------------------------
const lsKey = (k) => `dsp-web:${S.proId}:${k}`;
function lsGet(k, def) {
  try { const v = localStorage.getItem(lsKey(k)); return v == null ? def : JSON.parse(v); } catch { return def; }
}
function lsSet(k, v) {
  try { localStorage.setItem(lsKey(k), JSON.stringify(v)); return true; } catch { return false; }
}

const EQ = {
  view: 'general', mode: 'string', width: 2, sel: null,
  general: null, own: {}, types: {},
  dirty: new Set(), syncing: false, multiOk: null, status: '',
};

function typeOf(ch) { return EQ.types[ch] || defaultSpeakerType(S.state.outModes?.[ch]?.spk); }
function eqChannels() { return Object.keys(S.state.eq || {}).map(Number).filter((ch) => typeOf(ch) !== 'none'); }

// Tras leer del DSP: carga la capa general y los tipos guardados y calcula la capa propia de cada salida.
function initEqLayers() {
  const n = S.bands;
  const g = lsGet('general', null);
  EQ.general = Array.isArray(g) && g.length === n ? g : Array(n).fill(0);
  EQ.types = lsGet('types', {}) || {};
  deriveOwn();
}
function deriveOwn(chs) {
  for (const ch of chs || Object.keys(S.state.eq || {}).map(Number)) {
    const bands = S.state.eq[ch];
    EQ.own[ch] = bands.map((b, i) => ownFromFinal(b.gainDb, EQ.general[i] || 0, typeOf(ch), b.fc));
  }
}
function targetGains(ch) {
  return S.state.eq[ch].map((b, i) => finalGain(EQ.own[ch][i], EQ.general[i] || 0, typeOf(ch), b.fc));
}

// ---------------------------------------------------------------------------
// Envío del EQ al DSP (agrupa los cambios y los manda salida por salida)
// ---------------------------------------------------------------------------
function queueEqSync(chs) {
  chs.forEach((ch) => EQ.dirty.add(ch));
  if (!EQ.syncing) syncEq().catch((e) => log('ERR', `EQ: ${e.message}`));
}
async function syncEq() {
  EQ.syncing = true;
  try {
    while (EQ.dirty.size && S.wChar) {
      const ch = EQ.dirty.values().next().value;
      EQ.dirty.delete(ch);
      setEqStatus(`Enviando salida ${ch + 1}…`);
      await sendEqChannel(ch, targetGains(ch));
    }
  } finally {
    EQ.syncing = false;
    setEqStatus(EQ.dirty.size ? '' : 'Todo enviado al DSP.');
  }
}
async function sendEqChannel(ch, gains) {
  const bands = S.state.eq[ch];
  const changed = gains.map((g, i) => (g !== bands[i].gainDb ? i : -1)).filter((i) => i >= 0);
  if (!changed.length) return true;
  const useMulti = changed.length > 3 && EQ.multiOk !== false;
  if (useMulti) {
    const next = bands.map((b, i) => ({ ...b, gainDb: gains[i] }));
    const ok = await sendSet(cmd.eqMultiSet(S.proId, ch, next), `EQ salida ${ch + 1}: ${changed.length} bandas`);
    if (ok && EQ.multiOk === null) {
      // Primera vez en la sesión: se comprueba releyendo que el DSP entendió la trama completa.
      const r = await transact(cmd.eqMultiGet(S.proId, ch, S.bands), `EQ_MULTI_GET salida ${ch + 1} (verificación)`);
      EQ.multiOk = !!r?.decoded && r.decoded.bands.every((b, i) => b.gainDb === gains[i]);
      log(EQ.multiOk ? 'OK' : 'WARN', EQ.multiOk ? 'El envío de EQ completo funciona.' : 'El envío de EQ completo no se aplicó bien: se usará banda por banda.');
      if (EQ.multiOk) return true;
    } else if (ok) {
      next.forEach((b, i) => { bands[i].gainDb = b.gainDb; });
      return true;
    }
    if (EQ.multiOk === null) EQ.multiOk = false;
  }
  let all = true;
  for (const i of changed) {
    if (S.state.eq[ch][i].gainDb === gains[i]) continue;
    const b = S.state.eq[ch][i];
    if (await sendSet(cmd.eqSet(S.proId, ch, i, { ...b, gainDb: gains[i] }), `EQ salida ${ch + 1} ${fmtHz(b.fc)} ${fmtDb(gains[i])}`)) b.gainDb = gains[i];
    else all = false;
  }
  return all;
}
function setEqStatus(t) { EQ.status = t; const el = $('eq-status'); if (el) el.textContent = t; }

// ---------------------------------------------------------------------------
// Editor gráfico
// ---------------------------------------------------------------------------
const G = { W: 640, H: 360, L: 40, R: 14, T: 14, B: 40 };
function eqLayer() { return EQ.view === 'general' ? EQ.general : EQ.own[EQ.view]; }
function eqLimits() { return EQ.view === 'general' ? [-GENERAL_LIMIT, GENERAL_LIMIT] : [EQ_MIN, EQ_MAX]; }
function eqFreqs() { const ch = eqChannels()[0]; return (S.state.eq[EQ.view === 'general' ? ch : EQ.view] || []).map((b) => b.fc); }
function eqVisible() {
  const fcs = eqFreqs();
  if (EQ.view === 'general') return fcs.map((_, i) => i);
  return fcs.map((f, i) => (inRange(typeOf(EQ.view), f) ? i : -1)).filter((i) => i >= 0);
}
const shortHz = (f) => (f >= 1000 ? `${trimNum((f / 1000).toFixed(1))}k` : String(f));

function eqGeom() {
  const vis = eqVisible(), [lo, hi] = eqLimits();
  const pw = G.W - G.L - G.R, ph = G.H - G.T - G.B;
  const x = (k) => G.L + (vis.length > 1 ? (k * pw) / (vis.length - 1) : pw / 2);
  const y = (g) => G.T + ((hi - g) / (hi - lo)) * ph;
  return { vis, lo, hi, ph, x, y };
}

function drawEqGraph() {
  const svg = $('eq-svg');
  if (!svg) return;
  const { vis, lo, hi, x, y } = eqGeom();
  const layer = eqLayer(), fcs = eqFreqs();
  const parts = [];
  for (let g = lo; g <= hi; g += 3) {
    const major = g % 6 === 0;
    parts.push(`<line x1="${G.L}" x2="${G.W - G.R}" y1="${y(g)}" y2="${y(g)}" class="${g === 0 ? 'eq-zero' : major ? 'eq-grid' : 'eq-grid2'}"/>`);
    if (major) parts.push(`<text x="${G.L - 6}" y="${y(g) + 4}" class="eq-lbl" text-anchor="end">${g > 0 ? '+' : ''}${g}</text>`);
  }
  const step = vis.length > 16 ? 3 : vis.length > 9 ? 2 : 1;
  vis.forEach((bi, k) => { if (k % step === 0 || k === vis.length - 1) parts.push(`<text x="${x(k)}" y="${G.H - 10}" class="eq-lbl" text-anchor="middle">${shortHz(fcs[bi])}</text>`); });
  if (EQ.view !== 'general') {
    const fin = targetGains(EQ.view);
    parts.push(`<polyline class="eq-final" points="${vis.map((bi, k) => `${x(k)},${y(clamp(fin[bi], lo, hi))}`).join(' ')}"/>`);
  }
  const pts = vis.map((bi, k) => `${x(k)},${y(layer[bi])}`).join(' ');
  if (vis.length) parts.push(`<polygon class="eq-area" points="${x(0)},${y(0)} ${pts} ${x(vis.length - 1)},${y(0)}"/>`);
  parts.push(`<polyline class="eq-line" points="${pts}"/>`);
  vis.forEach((bi, k) => parts.push(`<circle cx="${x(k)}" cy="${y(layer[bi])}" r="${bi === EQ.sel ? 11 : 7}" class="eq-pt${bi === EQ.sel ? ' sel' : ''}"/>`));
  svg.innerHTML = `<defs><linearGradient id="eqfill" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fa2d48" stop-opacity=".35"/><stop offset="1" stop-color="#fa2d48" stop-opacity=".03"/></linearGradient></defs>${parts.join('')}`;
  const has = EQ.sel != null && vis.includes(EQ.sel);
  const f = $('eq-sel-f'), box = $('eq-sel');
  if (f) f.textContent = has ? fmtHz(fcs[EQ.sel]) : 'Toca o arrastra un punto';
  if (box) {
    box.hidden = !has;
    const inp = box.querySelector('.num');
    if (has && inp !== document.activeElement) inp.value = numText(layer[EQ.sel]);
  }
  document.querySelectorAll('.eq-sel-row [data-needs-sel]').forEach((b) => { b.disabled = !has; });
}

function eqPointer(svg) {
  let drag = null;
  const toSvg = (ev) => {
    const r = svg.getBoundingClientRect();
    return { x: ((ev.clientX - r.left) / r.width) * G.W, y: ((ev.clientY - r.top) / r.height) * G.H };
  };
  svg.addEventListener('pointerdown', (ev) => {
    const { vis, x, lo, hi, ph } = eqGeom();
    if (!vis.length) return;
    const p = toSvg(ev);
    let best = 0;
    vis.forEach((_, k) => { if (Math.abs(x(k) - p.x) < Math.abs(x(best) - p.x)) best = k; });
    EQ.sel = vis[best];
    const allowed = eqFreqs().map((_, i) => vis.includes(i));
    drag = { id: ev.pointerId, y0: p.y, start: eqLayer().slice(), idx: vis[best], allowed, scale: (hi - lo) / ph, lo, hi, moved: false };
    svg.setPointerCapture(ev.pointerId);
    drawEqGraph();
    ev.preventDefault();
  });
  svg.addEventListener('pointermove', (ev) => {
    if (!drag || ev.pointerId !== drag.id) return;
    const p = toSvg(ev);
    const target = drag.start[drag.idx] + (drag.y0 - p.y) * drag.scale;
    const width = EQ.mode === 'string' ? EQ.width : 0;
    const next = dragCurve(drag.start, drag.idx, Math.round(target * 2) / 2, width, drag.lo, drag.hi, drag.allowed);
    const layer = eqLayer();
    next.forEach((g, i) => { if (layer[i] !== g) { layer[i] = g; drag.moved = true; } });
    drawEqGraph();
  });
  const end = (ev) => {
    if (!drag || ev.pointerId !== drag.id) return;
    const moved = drag.moved;
    drag = null;
    if (moved) commitEqLayer();
  };
  svg.addEventListener('pointerup', end);
  svg.addEventListener('pointercancel', end);
}

// Guarda la capa editada y manda al DSP las salidas afectadas.
function commitEqLayer() {
  if (EQ.view === 'general') { lsSet('general', EQ.general); queueEqSync(eqChannels()); } else queueEqSync([EQ.view]);
  drawEqGraph();
}
function nudgeSel(delta) {
  if (EQ.sel == null) return;
  const [lo, hi] = eqLimits();
  const layer = eqLayer();
  layer[EQ.sel] = Math.round(clamp(layer[EQ.sel] + delta, lo, hi) * 10) / 10;
  commitEqLayer();
}
function setSel(v) {
  if (EQ.sel == null) return;
  eqLayer()[EQ.sel] = v;
  commitEqLayer();
}

function renderEq() {
  renderAutoEq();
  renderEqPresets();
  const el = $('eq');
  if (!S.wChar || !S.state.eq || !EQ.general || !eqChannels().length) { el.innerHTML = ''; return; }
  const chs = eqChannels();
  if (EQ.view !== 'general' && !chs.includes(EQ.view)) EQ.view = 'general';
  const label = (ch) => `Salida ${ch + 1} · ${SPEAKER_TYPES[typeOf(ch)].name}`;
  const views = [`<option value="general"${EQ.view === 'general' ? ' selected' : ''}>General (todas las salidas)</option>`,
    ...chs.map((ch) => `<option value="${ch}"${EQ.view === ch ? ' selected' : ''}>${esc(label(ch))}</option>`)].join('');
  const isGen = EQ.view === 'general';
  const range = !isGen && SPEAKER_TYPES[typeOf(EQ.view)].range;
  el.innerHTML = `
  <section class="card">
    <select id="eq-view" aria-label="Qué ecualizar" style="width:100%">${views}</select>
    <p class="note">${isGen
      ? 'El EQ general se suma a cada salida, solo en las frecuencias que corresponden a su tipo de parlante.'
      : `Ajuste propio de esta salida (línea roja), que se suma al general; la línea blanca discontinua es el resultado final. Solo se muestran las frecuencias de un ${esc(SPEAKER_TYPES[typeOf(EQ.view)].name.toLowerCase())}: ${fmtHz(range[0])} a ${fmtHz(range[1])}.`}</p>
    <svg id="eq-svg" viewBox="0 0 ${G.W} ${G.H}" role="img" aria-label="Curva de ecualización"></svg>
    <div class="eq-sel-row">
      <span class="freq" id="eq-sel-f"></span>
      <span id="eq-sel" hidden><span class="num-field"><input class="num" data-num="eqband" inputmode="decimal" enterkeyhint="done" autocomplete="off" aria-label="Ganancia de la banda (escribir)"><span class="unit">dB</span><button class="sign" data-sign="eqband" tabindex="-1" aria-label="Cambiar signo">±</button></span></span>
      <span style="flex:1"></span>
      <button id="eq-down" data-needs-sel aria-label="Bajar 0,5 dB">−0,5</button>
      <button id="eq-up" data-needs-sel aria-label="Subir 0,5 dB">+0,5</button>
      <button id="eq-zero" data-needs-sel>0 dB</button>
    </div>
  </section>
  <section class="card">
    <div class="eq-tools">
      <div class="seg" role="group" aria-label="Modo de arrastre">
        <button id="eq-m-string" class="${EQ.mode === 'string' ? 'on' : ''}">Cuerda</button>
        <button id="eq-m-single" class="${EQ.mode === 'single' ? 'on' : ''}">Una banda</button>
      </div>
      <select id="eq-width" ${EQ.mode === 'string' ? '' : 'hidden'} aria-label="Ancho de la cuerda">
        <option value="1"${EQ.width === 1 ? ' selected' : ''}>Estrecha</option>
        <option value="2"${EQ.width === 2 ? ' selected' : ''}>Media</option>
        <option value="4"${EQ.width === 4 ? ' selected' : ''}>Ancha</option>
      </select>
    </div>
    <p class="note">Cuerda: al arrastrar un punto, los vecinos lo siguen. Una banda: solo se mueve el punto. Toca el valor para escribirlo.</p>
    <div class="row" style="margin-top:12px">
      <button id="eq-flat">Poner plano</button>
    </div>
    <p class="note" id="eq-status">${esc(EQ.status)}</p>
  </section>`;
  $('eq-view').addEventListener('change', (e) => { EQ.view = e.target.value === 'general' ? 'general' : +e.target.value; EQ.sel = null; renderEq(); });
  $('eq-m-string').addEventListener('click', () => { EQ.mode = 'string'; renderEq(); });
  $('eq-m-single').addEventListener('click', () => { EQ.mode = 'single'; renderEq(); });
  $('eq-width').addEventListener('change', (e) => { EQ.width = +e.target.value; });
  $('eq-down').addEventListener('click', () => nudgeSel(-0.5));
  $('eq-up').addEventListener('click', () => nudgeSel(0.5));
  $('eq-zero').addEventListener('click', () => setSel(0));
  $('eq-flat').addEventListener('click', () => {
    if (!confirm(isGen ? '¿Poner plano el EQ general?' : `¿Poner plano el ajuste propio de la salida ${EQ.view + 1}?`)) return;
    eqLayer().fill(0); commitEqLayer();
  });
  eqPointer($('eq-svg'));
  drawEqGraph();
}

// ---------------------------------------------------------------------------
// Ganancia por salida, ganancia común y tipo de parlante
// ---------------------------------------------------------------------------
// La ganancia final de cada salida en uso = propia + común. El DSP solo guarda la final;
// la común se guarda en el navegador y la propia se deduce al leer.
const GAIN = { offset: 0, own: {}, running: false, mode: 'add', level: null };
const inUse = (ch) => typeOf(ch) !== 'none';
function initGainLayer() {
  const o = lsGet('gainOffset', 0);
  GAIN.offset = Number.isFinite(o) ? o : 0;
  GAIN.mode = lsGet('gainMode', 'add') === 'set' ? 'set' : 'add';
  const lv = lsGet('gainLevel', null);
  GAIN.level = Number.isFinite(lv) ? lv : null;
  deriveOwnGain();
}
// Modo "Igualar": todas las salidas en uso quedan con la misma ganancia.
const usedFinals = () => (S.state.gains || []).map((g, ch) => (inUse(ch) ? g.gainDb : null)).filter((v) => v != null);
function levelValue() {
  const f = usedFinals();
  if (f.length && f.every((v) => v === f[0])) return f[0];
  return GAIN.level ?? (f.length ? round01(f.reduce((a, b) => a + b, 0) / f.length) : 0);
}
function setAllLevel(v) {
  GAIN.level = v; lsSet('gainLevel', v);
  GAIN.offset = 0; lsSet('gainOffset', 0);
  (S.state.gains || []).forEach((_, ch) => { if (inUse(ch)) GAIN.own[ch] = v; });
  applyGainOffset().catch((e) => log('ERR', e.message));
}
function setGainMode(mode) {
  if (mode === GAIN.mode) return;
  const f = usedFinals();
  if (mode === 'set' && f.some((v) => v !== f[0])
    && !confirm('En el modo "Igualar", al mover el control todas las salidas en uso quedan con la misma ganancia y se pierde la diferencia que hay ahora entre ellas.\n\nSi quieres conservarla, guarda antes en "Mis ajustes". ¿Cambiar de modo?')) return;
  GAIN.mode = mode; lsSet('gainMode', mode);
  renderHome();
}
function commonGainHtml() {
  const add = GAIN.mode === 'add', f = usedFinals();
  const differ = f.some((v) => v !== f[0]);
  const note = add
    ? 'Suma este valor a la ganancia propia de cada salida en uso: suben o bajan todas juntas y se mantiene la diferencia entre ellas.'
    : `Pone todas las salidas en uso en este mismo valor.${differ ? ` Ahora tienen valores distintos (de ${fmtDb(Math.min(...f))} a ${fmtDb(Math.max(...f))}); al moverlo quedarán iguales.` : ''}`;
  return `<section class="card">
      <h3>Ajuste de todas las salidas</h3>
      <div class="seg" role="group" aria-label="Modo" style="margin-bottom:10px">
        <button data-gmode="add" class="${add ? 'on' : ''}">Sumar</button><button data-gmode="set" class="${add ? '' : 'on'}">Igualar</button>
      </div>
      ${add ? ctlHtml('offset', 'Sumar a cada una', GAIN.offset) : ctlHtml('level', 'Todas en', levelValue())}
      <p class="note">${note}</p>
    </section>`;
}
function deriveOwnGain() {
  (S.state.gains || []).forEach((g, ch) => { GAIN.own[ch] = Math.round((g.gainDb - (inUse(ch) ? GAIN.offset : 0)) * 10) / 10; });
}
async function setGain(ch, change) {
  const g = { ...S.state.gains[ch], ...change };
  const what = change.mute !== undefined ? (g.mute ? 'silenciar' : 'quitar silencio') : change.phase180 !== undefined ? (g.phase180 ? 'fase invertida' : 'fase normal') : fmtDb(g.gainDb);
  if (await sendSet(cmd.gainSet(S.proId, ch, g), `Ganancia salida ${ch + 1}: ${what}`)) {
    S.state.gains[ch] = g;
    GAIN.own[ch] = Math.round((g.gainDb - (inUse(ch) ? GAIN.offset : 0)) * 10) / 10;
  }
  renderAll(); renderUI();
}
function setGainOffset(v) {
  GAIN.offset = v;
  lsSet('gainOffset', v);
  applyGainOffset().catch((e) => log('ERR', e.message));
}
// Envía la ganancia final a cada salida en uso; repite mientras el valor común siga cambiando.
async function applyGainOffset() {
  if (GAIN.running) return;
  GAIN.running = true;
  try {
    let again = true;
    while (again && S.wChar) {
      again = false;
      for (const [ch, g] of (S.state.gains || []).entries()) {
        if (!inUse(ch)) continue;
        const t = finalChannelGain(GAIN.own[ch] ?? g.gainDb, GAIN.offset);
        if (t === g.gainDb) continue;
        const ng = { ...g, gainDb: t };
        if (!(await sendSet(cmd.gainSet(S.proId, ch, ng), `Ganancia salida ${ch + 1}: ${fmtDb(t)}${GAIN.offset ? ` (común ${fmtDb(GAIN.offset)})` : ''}`))) return;
        S.state.gains[ch] = ng;
        again = true;
      }
    }
  } finally {
    GAIN.running = false;
    renderAll(); renderUI();
  }
}

function setSpeakerType(ch, type) {
  EQ.types[ch] = type;
  lsSet('types', EQ.types);
  if (S.state.gains?.[ch]) GAIN.own[ch] = Math.round((S.state.gains[ch].gainDb - (inUse(ch) ? GAIN.offset : 0)) * 10) / 10;
  // La capa propia del EQ no cambia; cambia a qué bandas se aplica el general.
  if (S.state.eq?.[ch]) queueEqSync([ch]);
  renderUI(); renderEq();
  applySuggested(ch, true).catch((e) => log('ERR', e.message));
}
const xoText = (f) => (f.bypass ? 'desactivado' : `${fmtHz(f.fc)} ${XOVER_TYPES[f.type].replace(' dB/oct', '')}`);
function pendingSuggestion(ch) {
  const sug = suggestedFilters(typeOf(ch), { hpf: S.state.hpf?.[ch], lpf: S.state.lpf?.[ch] });
  if (!sug) return null;
  const todo = ['hpf', 'lpf'].filter((k) => S.state[k]?.[ch] && !sameFilter(S.state[k][ch], sug[k]));
  return { sug, todo };
}
// Aplica los filtros sugeridos para el tipo de parlante de la salida (preguntando antes).
async function applySuggested(ch, ask) {
  const p = pendingSuggestion(ch);
  if (!p || !p.todo.length) return;
  const { sug, todo } = p;
  const desc = todo.map((k) => `${k === 'hpf' ? 'paso alto' : 'paso bajo'} ${xoText(sug[k])}`).join(' y ');
  const danger = S.state.outModes?.[ch]?.spk === 4 && todo.includes('hpf') && (sug.hpf.bypass || sug.hpf.fc < 1000);
  const msg = `${danger ? '⚠️ En el DSP esta salida está marcada como TWEETER: bajar su paso alto puede dañarlo.\n\n' : ''}Filtros sugeridos para ${SPEAKER_TYPES[typeOf(ch)].name} en la salida ${ch + 1}: ${desc}. Podrás cambiarlos después. ¿Aplicarlos?`;
  if ((ask || danger) && !confirm(msg)) return;
  for (const k of todo) {
    const v = sug[k];
    const frame = k === 'hpf' ? cmd.hpfSet(S.proId, ch, v) : cmd.lpfSet(S.proId, ch, v);
    if (await sendSet(frame, `${k === 'hpf' ? 'Paso alto' : 'Paso bajo'} salida ${ch + 1}: ${v.bypass ? 'OFF' : `${fmtHz(v.fc)} ${XOVER_TYPES[v.type]}`} (sugerido)`)) {
      S.state[k][ch] = { ch, ...v, typeName: XOVER_TYPES[v.type] };
    }
  }
  renderAll(); renderUI();
}

// ---------------------------------------------------------------------------
// Valores ajustables: deslizador con lupa, número escribible y hoja de pasos
// ---------------------------------------------------------------------------
// Cada valor tiene una clave ('master', 'offset', 'level', 'gain:3', 'eqband') con su especificación.
function ctlSpec(key) {
  const [k, arg] = key.split(':');
  if (k === 'master') return { title: 'Volumen maestro', min: -60, max: 6, fmt: fmtDb, get: () => S.state.master.gainDb, send: (v) => setMaster({ gainDb: v }) };
  if (k === 'offset') return { title: 'Sumar a todas las salidas', min: OFFSET_MIN, max: OFFSET_MAX, fmt: fmtDb, get: () => GAIN.offset, send: setGainOffset };
  if (k === 'level') return { title: 'Todas las salidas en', min: GAIN_MIN, max: GAIN_MAX, fmt: fmtDb, get: levelValue, send: setAllLevel };
  if (k === 'gain') {
    const ch = +arg;
    return { title: `Ganancia salida ${ch + 1}`, min: GAIN_MIN, max: GAIN_MAX, fmt: fmtDb, get: () => S.state.gains[ch].gainDb, send: (v) => setGain(ch, { gainDb: v }) };
  }
  if (k === 'eqband') {
    if (EQ.sel == null) return null;
    const [lo, hi] = eqLimits();
    return {
      title: `EQ ${EQ.view === 'general' ? 'general' : `salida ${EQ.view + 1}`} · ${fmtHz(eqFreqs()[EQ.sel])}`, min: lo, max: hi, fmt: fmtDb,
      get: () => eqLayer()[EQ.sel],
      preview: (v) => { eqLayer()[EQ.sel] = v; drawEqGraph(); },
      send: () => commitEqLayer(),
    };
  }
  return null;
}
const timers = {}, pendingSend = {}, latest = {};
function schedule(key, fn, ms = 350) {
  clearTimeout(timers[key]);
  pendingSend[key] = fn;
  timers[key] = setTimeout(() => { delete pendingSend[key]; fn(); }, ms);
}
// Envía ya lo que estuviera esperando para esa clave.
function flush(key) {
  const fn = pendingSend[key];
  if (!fn) return;
  clearTimeout(timers[key]);
  delete pendingSend[key];
  fn();
}
const round01 = (v) => Math.round(v * 10) / 10;
const numText = (v) => trimNum((+v).toFixed(1)).replace(/^-0$/, '0');
// Valor vigente: el último elegido si aún no se envió, o el del DSP.
function currentValue(key) {
  const spec = ctlSpec(key);
  return pendingSend[key] && latest[key] != null ? latest[key] : spec?.get();
}

// Muestra un valor nuevo en todos los deslizadores y campos de esa clave (sin enviarlo).
function previewValue(key, v, spec) {
  document.querySelectorAll(`.slider[data-k="${key}"]`).forEach((el) => setSliderPos(el, v));
  document.querySelectorAll(`[data-num="${key}"]`).forEach((el) => { if (el !== document.activeElement) el.value = numText(v); });
  document.querySelectorAll(`[data-val="${key}"]`).forEach((el) => { el.textContent = spec.fmt(v); });
  spec.preview?.(v);
}
function changeValue(key, v, step = 0.1) {
  const spec = ctlSpec(key);
  if (!spec) return;
  v = round01(clamp(Math.round(v / step) * step, spec.min, spec.max));
  if (v === latest[key] && pendingSend[key]) return;
  latest[key] = v;
  previewValue(key, v, spec);
  if (FINE.key === key) { FINE.value = v; $('fine-value').textContent = spec.fmt(v); }
  schedule(key, () => spec.send(v));
}

// Deslizador propio: muestra siempre el rango completo. Al dejar el dedo quieto medio segundo
// aparece una lupa y el movimiento se vuelve 10 veces más fino.
const SL_PAD = 14; // radio del círculo
function sliderHtml(key, value, cls = '') {
  const spec = ctlSpec(key);
  const p = clamp((value - spec.min) / (spec.max - spec.min), 0, 1) * 100;
  return `<div class="slider ${cls}" data-k="${key}" data-min="${spec.min}" data-max="${spec.max}" role="slider" tabindex="0"
    aria-label="${esc(spec.title)}" aria-valuemin="${spec.min}" aria-valuemax="${spec.max}" aria-valuenow="${value}" style="--p:${p}%">
    <div class="sl-track"><div class="sl-fill"></div></div><div class="sl-thumb"></div></div>`;
}
function setSliderPos(el, v) {
  const mn = +el.dataset.min, mx = +el.dataset.max;
  el.style.setProperty('--p', `${clamp((v - mn) / (mx - mn), 0, 1) * 100}%`);
  el.setAttribute('aria-valuenow', v);
}
function numHtml(key, value) {
  const spec = ctlSpec(key);
  return `<span class="num-field"><input class="num" data-num="${key}" value="${numText(value)}" inputmode="decimal" enterkeyhint="done" autocomplete="off" aria-label="${esc(spec.title)} (escribir)"><span class="unit">dB</span><button class="sign" data-sign="${key}" tabindex="-1" aria-label="Cambiar signo">±</button></span>`;
}
const fineBtnHtml = (key) => `<button class="fine-btn" data-fine="${key}">Ajuste fino</button>`;
// Fila estándar: título, número y botón de pasos arriba; deslizador debajo.
const ctlHtml = (key, label, value) => `<div class="ctl"><div class="ctl-top"><span class="ctl-label">${label}</span>${numHtml(key, value)}${fineBtnHtml(key)}</div>${sliderHtml(key, value)}</div>`;

const SL = { d: null };
function loupeShow(d, x) {
  const lp = $('loupe'), v = currentValue(d.key);
  lp.hidden = false;
  lp.classList.toggle('fine', d.fine);
  $('loupe-val').textContent = d.spec.fmt(v);
  $('loupe-ruler').style.backgroundPositionX = `${80 - v * 80}px, ${80 - v * 80}px`;
  const r = d.el.isConnected ? d.el.getBoundingClientRect() : d.r;
  lp.style.left = `${clamp(x, 70, window.innerWidth - 70)}px`;
  lp.style.top = `${r.top - 12}px`;
}
function sliderDown(e) {
  const el = e.target.closest('.slider[data-k]');
  if (!el || e.button > 0) return;
  const key = el.dataset.k, spec = ctlSpec(key);
  if (!spec) return;
  const r = el.getBoundingClientRect(), w = r.width - 2 * SL_PAD, span = spec.max - spec.min;
  const cur = currentValue(key);
  const thumbX = r.left + SL_PAD + clamp((cur - spec.min) / span, 0, 1) * w;
  const onThumb = Math.abs(e.clientX - thumbX) < 26;
  const d = SL.d = { el, key, spec, id: e.pointerId, r, w, span, fine: false, grab: onThumb ? e.clientX - thumbX : 0, x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY, timer: null };
  d.valAt = (x) => spec.min + clamp((x - d.grab - r.left - SL_PAD) / w, 0, 1) * span;
  el.setPointerCapture?.(e.pointerId);
  el.focus({ preventScroll: true });
  if (!onThumb) changeValue(key, d.valAt(e.clientX), 0.5);
  armHold(d);
  loupeShow(d, e.clientX);
  e.preventDefault();
}
function armHold(d) {
  clearTimeout(d.timer);
  d.timer = setTimeout(() => {
    if (SL.d !== d) return;
    d.fine = true; d.ax = d.x; d.av = currentValue(d.key);
    navigator.vibrate?.(10);
    loupeShow(d, d.x);
  }, 450);
}
function sliderMove(e) {
  const d = SL.d;
  if (!d || e.pointerId !== d.id) return;
  d.x = e.clientX;
  let v;
  if (d.fine) v = d.av + ((e.clientX - d.ax) / d.w) * d.span / 10;
  else {
    if (Math.hypot(e.clientX - d.sx, e.clientY - d.sy) > 6) { d.sx = e.clientX; d.sy = e.clientY; armHold(d); }
    v = d.valAt(e.clientX);
  }
  changeValue(d.key, v, d.fine ? 0.1 : 0.5);
  loupeShow(d, e.clientX);
}
function sliderUp(e) {
  const d = SL.d;
  if (!d || e.pointerId !== d.id) return;
  clearTimeout(d.timer);
  SL.d = null;
  $('loupe').hidden = true;
  flush(d.key);
}

// Número escribible
function parseNum(t) {
  const s = String(t).trim().replace(',', '.').replace(/\s|dB/gi, '').replace(/^[−–]/, '-');
  return s ? parseFloat(s) : NaN;
}
function commitNum(el) {
  const key = el.dataset.num, spec = ctlSpec(key);
  if (!spec) return;
  const v = parseNum(el.value);
  if (!Number.isFinite(v)) { el.value = numText(currentValue(key)); return; }
  changeValue(key, v);
  flush(key);
  el.value = numText(round01(clamp(v, spec.min, spec.max)));
}
function toggleSign(input) {
  const t = input.value.trim();
  input.value = t.startsWith('-') || t.startsWith('−') ? t.slice(1) : `-${t}`;
}

// Hoja de pasos (opcional): pasos de 0,1 y 1, deslizador grande y OK.
const FINE = { key: null, value: 0, orig: 0 };
function openFine(key) {
  const spec = ctlSpec(key);
  if (!spec) return;
  FINE.key = key;
  FINE.value = FINE.orig = currentValue(key);
  $('fine-title').textContent = spec.title;
  $('fine-value').textContent = spec.fmt(FINE.value);
  $('fine-slider').innerHTML = sliderHtml(key, FINE.value, 'big');
  $('fine-lo').textContent = spec.fmt(spec.min); $('fine-hi').textContent = spec.fmt(spec.max);
  const n = $('fine-num');
  n.value = ''; n.placeholder = numText(FINE.value);
  $('fine').hidden = false;
  document.body.classList.add('sheet-open');
}
function closeFine() {
  if (!FINE.key) return;
  const key = FINE.key;
  FINE.key = null;
  $('fine').hidden = true;
  $('fine-slider').innerHTML = '';
  document.body.classList.remove('sheet-open');
  $('fine-num').blur();
  flush(key);
}
function applyFineText() {
  const v = parseNum($('fine-num').value);
  $('fine-num').value = '';
  if (Number.isFinite(v)) changeValue(FINE.key, v);
}
function fineOk() { if (FINE.key) { applyFineText(); closeFine(); } }
function fineCancel() {
  if (!FINE.key) return;
  if (FINE.value !== FINE.orig) changeValue(FINE.key, FINE.orig);
  closeFine();
}

function bindControls() {
  document.addEventListener('pointerdown', sliderDown);
  document.addEventListener('pointermove', sliderMove);
  document.addEventListener('pointerup', sliderUp);
  document.addEventListener('pointercancel', sliderUp);
  document.addEventListener('keydown', (e) => {
    const el = e.target.closest?.('.slider[data-k]');
    if (!el) return;
    const dir = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1 }[e.key];
    if (!dir) return;
    e.preventDefault();
    const step = e.shiftKey ? 0.1 : 0.5;
    changeValue(el.dataset.k, currentValue(el.dataset.k) + dir * step, step);
  });
  // Números
  document.addEventListener('focusin', (e) => { if (e.target.matches?.('.num')) setTimeout(() => e.target.select(), 0); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.matches?.('.num')) e.target.blur(); });
  document.addEventListener('change', (e) => { if (e.target.matches?.('.num')) commitNum(e.target); });
  // ± sin quitar el foco del campo (en iPhone el teclado decimal no tiene signo menos)
  const sign = (e) => {
    const b = e.target.closest?.('[data-sign]');
    if (!b) return;
    e.preventDefault();
    const input = b.parentElement.querySelector('.num');
    toggleSign(input);
    if (document.activeElement !== input) commitNum(input);
  };
  document.addEventListener('touchstart', sign, { passive: false });
  document.addEventListener('mousedown', sign);
  // Botón "Ajuste fino": abre la hoja de pasos
  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-fine]');
    if (b && !b.disabled) openFine(b.dataset.fine);
  });
  // Hoja
  $('fine-ok').addEventListener('click', fineOk);
  $('fine-cancel').addEventListener('click', fineCancel);
  $('fine').addEventListener('click', (e) => { if (e.target.id === 'fine') fineOk(); });
  $('fine-num').addEventListener('keydown', (e) => { if (e.key === 'Enter') fineOk(); });
  $('fine-sign').addEventListener('click', () => {
    const n = $('fine-num');
    if (n.value.trim()) toggleSign(n);
    else changeValue(FINE.key, -FINE.value);
  });
  document.querySelectorAll('.fine-steps button').forEach((b) => b.addEventListener('click', () => {
    changeValue(FINE.key, FINE.value + (+b.dataset.step) / 10);
  }));
}

// ---------------------------------------------------------------------------
// Pestañas
// ---------------------------------------------------------------------------
function showTab(name) {
  for (const t of ['home', 'eq', 'out', 'set']) $(`tab-${t}`).hidden = t !== name;
  document.querySelectorAll('.tabbar button').forEach((b) => b.classList.toggle('on', b.dataset.tab === name));
  window.scrollTo(0, 0);
  try { localStorage.setItem('dsp-web:tab', name); } catch { /* sin almacenamiento */ }
  if (name === 'eq') drawEqGraph();
}

// ---------------------------------------------------------------------------
// Inicio y Salidas
// ---------------------------------------------------------------------------
const ICON = {
  low: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M4 9h3l5-4v14l-5-4H4z"/></svg>',
  high: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M3 9h3l5-4v14l-5-4H3z"/><path d="M15 8.5a5 5 0 0 1 0 7M17.8 6a8.5 8.5 0 0 1 0 12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
  mute: '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" style="vertical-align:-3px"><path d="M3 9h3l5-4v14l-5-4H3z"/><path d="m15 9 6 6m0-6-6 6" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
  spk: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Zm0 4.5a5.5 5.5 0 1 1 0 11 5.5 5.5 0 0 1 0-11Zm0 3a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5Z"/></svg>',
  wave: '<svg viewBox="0 0 64 64" fill="none" stroke="currentColor" stroke-width="5" stroke-linecap="round"><path d="M12 32v0M20 24v16M28 14v36M36 22v20M44 10v44M52 26v12"/></svg>',
};
const TILE_BG = ['linear-gradient(135deg,#fa2d48,#a23cff)', 'linear-gradient(135deg,#0a84ff,#30d158)', 'linear-gradient(135deg,#ff9f0a,#ff375f)'];

function miniEqSvg(gains) {
  if (!gains?.length) return '';
  const W = 320, H = 70, n = gains.length, y = (g) => H / 2 - (g / GENERAL_LIMIT) * (H / 2 - 6);
  const pts = gains.map((g, i) => `${(i * W) / (n - 1)},${y(g).toFixed(1)}`).join(' ');
  return `<svg class="mini-eq" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">
    <defs><linearGradient id="mfill" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fa2d48" stop-opacity=".45"/><stop offset="1" stop-color="#fa2d48" stop-opacity="0"/></linearGradient></defs>
    <line x1="0" x2="${W}" y1="${H / 2}" y2="${H / 2}" stroke="rgba(255,255,255,.18)"/>
    <polygon points="0,${H} ${pts} ${W},${H}" fill="url(#mfill)"/>
    <polyline points="${pts}" fill="none" stroke="#fa2d48" stroke-width="2.5" stroke-linejoin="round" vector-effect="non-scaling-stroke"/></svg>`;
}

function updateHero() {
  $('hero-title').textContent = S.model?.name || 'DSP';
  const st = S.state, bits = [];
  if (S.device?.name) bits.push(S.device.name);
  if (S.wChar && st.inSrc) bits.push(INPUT_SOURCES[st.inSrc.main] ?? `Fuente ${st.inSrc.main}`);
  if (S.wChar && st.presetInfo) bits.push(`Preset ${st.presetInfo.current + 1}`);
  $('hero-sub').textContent = bits.join(' · ') || 'Car Music';
}

// Si estás escribiendo en un campo de esa sección, el redibujo espera a que salgas de él
// (si no, el teclado se cerraría a mitad del número).
const deferred = new Set();
function editingIn(el) {
  const a = document.activeElement;
  return !!(el && a && el.contains(a) && a.matches('input:not([type=checkbox]):not([type=file]), textarea, select'));
}
function deferRender(el, fn) {
  if (!editingIn(el)) return false;
  deferred.add(fn);
  return true;
}
document.addEventListener('focusout', () => setTimeout(() => {
  for (const fn of [...deferred]) {
    deferred.delete(fn);
    fn();
  }
}, 0));

function renderHome() {
  updateHero();
  if (deferRender($('home'), renderHome)) return;
  const el = $('home'), st = S.state;
  if (!S.wChar || !st.master) {
    el.innerHTML = S.wChar ? '' : '<p class="muted" style="margin:4px 2px">Enciende el DSP, acércate y pulsa <b>Conectar</b>. Cierra la app original si está conectada.</p>';
    return;
  }
  const m = st.master, parts = [];
  const warns = [];
  (st.outModes || []).forEach((om, i) => {
    if (om.spk === 4 && st.hpf?.[i]?.bypass) warns.push(`Salida ${i + 1} es un <b>tweeter</b> sin paso alto: recibe graves y puede dañarse con volumen alto.`);
    if (om.spk === 8 && st.lpf?.[i]?.bypass) warns.push(`Salida ${i + 1} es <b>subwoofer</b> sin paso bajo.`);
  });
  if (warns.length) {
    const unprotected = (st.outModes || []).some((om, i) => om.spk === 4 && st.hpf?.[i]?.bypass);
    parts.push(`<section class="card warn-card"><h3>Avisos</h3><ul>${warns.map((w) => `<li>${w}</li>`).join('')}</ul>
      ${unprotected ? `<button id="btn-protect" class="primary" style="margin-top:8px">Proteger tweeters (paso alto ${fmtHz(TWEETER_HPF)})</button>` : ''}</section>`);
  }
  parts.push(`<div class="section-title">Volumen</div>
    <section class="card">
      <div class="slider-row">${ICON.low}${sliderHtml('master', m.gainDb, 'accent')}${ICON.high}</div>
      <div class="row" style="margin-top:10px">
        ${numHtml('master', m.gainDb)}${fineBtnHtml('master')}
        <span style="flex:1"></span>
        <button id="btn-mute"${m.mute ? ' class="primary"' : ''}>${ICON.mute} ${m.mute ? 'Silenciado' : 'Silenciar'}</button>
      </div>
      <p class="note">Deja el dedo quieto sobre el deslizador para que aparezca la lupa y el ajuste sea más fino. Toca el número para escribirlo.</p>
    </section>
    ${commonGainHtml()}`);
  if (EQ.general) {
    parts.push(`<div class="section-title">Ecualizador <button class="linkbtn" data-go="eq">Editar</button></div>
      <section class="card" data-go="eq" style="cursor:pointer">${miniEqSvg(EQ.general)}
        <p class="note">EQ general · ${EQ.general.some((g) => g) ? 'personalizado' : 'plano'}</p></section>`);
  }
  const tiles = Array.from({ length: SLOTS }, (_, i) => {
    const p = lsGet(`slot${i}`, null);
    return p
      ? `<button class="tile" data-tile-load="${i}"><div class="tile-art" style="background:${TILE_BG[i % TILE_BG.length]}">${ICON.wave}</div>
          <div class="tile-name">${esc(p.name)}</div><div class="tile-sub">${esc(new Date(p.date).toLocaleDateString('es'))}</div></button>`
      : `<button class="tile empty" data-tile-save="${i}"><div class="tile-art"><span style="font-size:40px;color:var(--muted)">+</span></div>
          <div class="tile-name">Espacio ${i + 1}</div><div class="tile-sub">Guardar aquí</div></button>`;
  }).join('');
  parts.push(`<div class="section-title">Mis ajustes <button class="linkbtn" data-go="set">Ver todo</button></div><div class="shelf">${tiles}</div>`);
  el.innerHTML = parts.join('');
  $('btn-mute').addEventListener('click', () => setMaster({ mute: !S.state.master.mute }));
  el.querySelectorAll('[data-gmode]').forEach((b) => b.addEventListener('click', () => setGainMode(b.dataset.gmode)));
  $('btn-protect')?.addEventListener('click', () => protectTweeters().catch((e) => log('ERR', e.message)));
  el.querySelectorAll('[data-tile-load]').forEach((b) => b.addEventListener('click', () => applySnapshot(lsGet(`slot${b.dataset.tileLoad}`, null)).catch((e) => log('ERR', e.message))));
  el.querySelectorAll('[data-tile-save]').forEach((b) => b.addEventListener('click', () => saveSlot(+b.dataset.tileSave)));
}

function renderControl() {
  const el = $('control'), st = S.state;
  if (deferRender(el, renderControl)) return;
  if (!S.wChar || !st.master) { el.innerHTML = '<p class="muted">Conecta el DSP para ver sus salidas.</p>'; return; }
  const typeOpts = (sel) => XOVER_TYPES.map((t, i) => `<option value="${i}"${i === sel ? ' selected' : ''}>${esc(t.replace(' dB/oct', ''))}</option>`).join('');
  const xoBlock = (kind, ch) => {
    const f = st[kind]?.[ch];
    if (!f) return '';
    return `<div class="kv"><span>${kind === 'hpf' ? 'Paso alto' : 'Paso bajo'}</span><div class="xo" data-xo="${kind}" data-ch="${ch}">
      <label><input type="checkbox" class="xo-on"${f.bypass ? '' : ' checked'}> Activo</label>
      <label><input type="number" class="xo-fc" min="20" max="20000" step="1" value="${f.fc}"> Hz</label>
      <select class="xo-type" aria-label="Tipo de filtro">${typeOpts(f.type)}</select></div></div>`;
  };
  const n = Math.max(st.hpf?.length || 0, st.lpf?.length || 0, st.gains?.length || 0);
  const cards = Array.from({ length: n }, (_, i) => {
    const om = st.outModes?.[i], t = typeOf(i), g = st.gains?.[i];
    const where = om ? [SITE[om.site], SIDE[om.side]].filter((x) => x && x !== '—').join(' ') : '';
    const typeSel = `<select class="spk-type" data-ch="${i}" aria-label="Tipo de parlante de la salida ${i + 1}">${Object.entries(SPEAKER_TYPES).map(([k, v]) => `<option value="${k}"${k === t ? ' selected' : ''}>${esc(v.short)}</option>`).join('')}</select>`;
    const head = `<div class="out-head"><div class="badge" style="background:var(--c-${t})">${ICON.spk}</div>
      <div style="min-width:0"><b>Salida ${i + 1}</b><span class="muted">${esc(t === 'none' ? 'Sin usar' : where || SPEAKER_TYPES[t].name)}</span></div>${typeSel}</div>`;
    if (t === 'none') return `<div class="out-card">${head}</div>`;
    const ownNote = g && GAIN.offset ? `<p class="note">Propia ${fmtDb(GAIN.own[i] ?? g.gainDb)} + común ${fmtDb(GAIN.offset)}</p>` : '';
    const gain = g ? `${ctlHtml(`gain:${i}`, 'Ganancia', g.gainDb)}${ownNote}
      <div class="toggles"><label><input type="checkbox" class="ch-mute" data-ch="${i}"${g.mute ? ' checked' : ''}> Silenciar</label>
      <label><input type="checkbox" class="ch-phase" data-ch="${i}"${g.phase180 ? ' checked' : ''}> Invertir fase</label></div>` : '';
    const p = pendingSuggestion(i), sug = p?.sug;
    const sugg = sug ? `<div class="sugg">Sugerido: paso alto ${xoText(sug.hpf)} · paso bajo ${xoText(sug.lpf)}
      ${p.todo.length ? `<button data-sugg="${i}">Aplicar</button>` : '<span style="color:var(--ok)">✓ aplicado</span>'}</div>` : '';
    return `<div class="out-card">${head}${gain}<div class="sep"></div>${xoBlock('hpf', i)}${xoBlock('lpf', i)}${sugg}</div>`;
  }).join('');
  el.innerHTML = `<p class="note" style="margin:0 2px 12px">El volumen maestro sube o baja todo; la ganancia de cada salida equilibra unos parlantes con otros. Al elegir el tipo de parlante se proponen sus filtros. Baja el volumen antes de cambiar filtros.</p>
    <div class="out-grid">${cards}</div>`;
  el.querySelectorAll('.spk-type').forEach((x) => x.addEventListener('change', (e) => setSpeakerType(+e.target.dataset.ch, e.target.value)));
  el.querySelectorAll('.ch-mute').forEach((x) => x.addEventListener('change', (e) => setGain(+e.target.dataset.ch, { mute: e.target.checked })));
  el.querySelectorAll('.ch-phase').forEach((x) => x.addEventListener('change', (e) => setGain(+e.target.dataset.ch, { phase180: e.target.checked })));
  el.querySelectorAll('[data-sugg]').forEach((b) => b.addEventListener('click', () => applySuggested(+b.dataset.sugg, false).catch((e) => log('ERR', e.message))));
  el.querySelectorAll('.xo[data-xo] input, .xo[data-xo] select').forEach((x) => x.addEventListener('change', (e) => onXoverChange(e).catch((er) => log('ERR', er.message))));
}
function renderUI() { renderHome(); renderControl(); renderPresets(); }

// ---------------------------------------------------------------------------
// Mis ecualizaciones: curvas del EQ general guardadas con nombre (sin límite)
// ---------------------------------------------------------------------------
const EQP = { open: null, paste: false };
function eqPresets() { const l = lsGet('eqPresets', []); return Array.isArray(l) ? l.filter((p) => p && p.name && Array.isArray(p.gains)) : []; }
function setEqPresets(l) { if (!lsSet('eqPresets', l)) alert('No se pudo guardar: el navegador no tiene espacio o lo bloquea.'); }
// Ganancias de un preset en las bandas de este DSP (si se guardó con otras frecuencias, se interpola).
function presetGains(p) {
  const fcs = autoFcs();
  if (!Array.isArray(p.fcs) || p.fcs.length !== p.gains.length || p.fcs.every((f, i) => f === fcs[i])) return fcs.map((_, i) => +p.gains[i] || 0);
  const pts = p.fcs.map((f, i) => [f, +p.gains[i] || 0]);
  return fcs.map((f) => round01(interpLog(pts, f)));
}
const sameCurve = (a, b) => a.length === b.length && a.every((g, i) => Math.abs(g - b[i]) < 0.05);
function askName(def, list, skip) {
  for (;;) {
    const name = prompt('Nombre de la ecualización:', def)?.trim();
    if (!name) return null;
    const i = list.findIndex((p, k) => k !== skip && p.name.toLowerCase() === name.toLowerCase());
    if (i < 0) return { name, replace: -1 };
    if (confirm(`Ya existe "${list[i].name}". ¿Reemplazarla?`)) return { name, replace: i };
    def = name;
  }
}
function eqPresetSave() {
  const list = eqPresets();
  const r = askName('', list);
  if (!r) return;
  const p = { name: r.name, fcs: autoFcs(), gains: EQ.general.slice(), date: Date.now() };
  if (r.replace >= 0) list[r.replace] = p; else list.push(p);
  setEqPresets(list);
  log('OK', `Ecualización "${r.name}" guardada.`);
  renderEqPresets();
}
function eqPresetLoad(name, gains) {
  if (!confirm(`¿Poner "${name}" en el EQ general? Se reemplaza la curva general actual (los ajustes propios de cada salida no cambian).`)) return;
  gains.forEach((g, i) => { if (i < EQ.general.length) EQ.general[i] = round01(clamp(g, -GENERAL_LIMIT, GENERAL_LIMIT)); });
  lsSet('general', EQ.general);
  queueEqSync(eqChannels());
  EQ.view = 'general'; EQ.sel = null;
  log('OK', `Ecualización "${name}" cargada en el EQ general.`);
  renderEq(); renderHome();
}
function eqPresetExport(p) {
  const text = toGraphicEq(autoFcs(), presetGains(p));
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  a.download = `${p.name.replace(/[^\w\- áéíóúñÁÉÍÓÚÑ]+/g, '_')}.txt`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  navigator.clipboard?.writeText(text).then(() => log('OK', `"${p.name}" exportada y copiada al portapapeles (formato GraphicEQ).`), () => log('OK', `"${p.name}" exportada (formato GraphicEQ).`));
}
function eqPresetImport(text, defName) {
  let r;
  try { r = parseEqText(text, autoFcs(), GENERAL_LIMIT); } catch (e) { alert(`No se pudo importar: ${e.message}`); log('WARN', `Importar ecualización: ${e.message}`); return; }
  const list = eqPresets();
  const n = askName(defName || 'Importada', list);
  if (!n) return;
  const p = { name: n.name, fcs: autoFcs(), gains: r.gains, date: Date.now() };
  if (n.replace >= 0) list[n.replace] = p; else list.push(p);
  setEqPresets(list);
  log('OK', `Ecualización "${n.name}" importada (${r.kind}).${r.notes.length ? ` ${r.notes.join(' ')}` : ''}`);
  EQP.paste = false;
  renderEqPresets();
  if (confirm(`"${n.name}" importada (${r.kind}).${r.notes.length ? `\n\n${r.notes.join('\n')}` : ''}\n\n¿Ponerla ahora en el EQ general?`)) eqPresetLoad(n.name, r.gains);
}

function renderEqPresets() {
  const el = $('eqpresets');
  if (!el || deferRender(el, renderEqPresets)) return;
  if (!S.wChar || !S.state.eq || !EQ.general || !eqChannels().length) { el.innerHTML = ''; return; }
  const list = eqPresets();
  const row = (name, gains, sub, idx, builtin) => {
    const cur = sameCurve(gains, EQ.general);
    return `<div class="eqp${cur ? ' cur' : ''}">
      <button class="eqp-main" ${builtin ? `data-eqp-builtin="${builtin}"` : `data-eqp-load="${idx}"`} aria-label="Cargar ${esc(name)}">
        <div class="eqp-art">${miniEqSvg(gains)}</div>
        <div class="eqp-txt"><b>${esc(name)}</b><small>${cur ? '● En uso · ' : ''}${esc(sub)}</small></div>
      </button>
      ${builtin ? '' : `<button class="eqp-more" data-eqp-more="${idx}" aria-label="Más opciones de ${esc(name)}">•••</button>`}
      ${!builtin && EQP.open === idx ? `<div class="eqp-actions"><button data-eqp-ren="${idx}">Renombrar</button><button data-eqp-exp="${idx}">Exportar</button><button data-eqp-del="${idx}" class="danger">Eliminar</button></div>` : ''}
    </div>`;
  };
  const mine = list.map((p, i) => row(p.name, presetGains(p), new Date(p.date || 0).toLocaleDateString('es'), i)).join('');
  const builtins = Object.entries(STARTER_CURVES).map(([k, c]) => row(c.name, c.gains, 'Incluida', null, k)).join('');
  el.innerHTML = `
  <div class="section-title">Mis ecualizaciones</div>
  <section class="card">
    <p class="note" style="margin-top:0">Guarda la curva del EQ general con un nombre; toca una para ponerla. Se puede importar desde Equalizer APO, REW, AutoEq o Wavelet (texto con "Filter…" o "GraphicEQ:") y desde CSV.</p>
    <div class="row" style="margin:10px 0 4px">
      <button id="eqp-save" class="primary">Guardar la actual…</button>
      <label class="filebtn"><input type="file" id="eqp-file" accept=".txt,.csv,.json,text/plain,text/csv,application/json"><span>Importar archivo…</span></label>
      <button id="eqp-paste">Pegar texto…</button>
    </div>
    ${EQP.paste ? `<textarea id="eqp-text" rows="4" style="width:100%;margin-top:6px;font:12px ui-monospace,monospace" placeholder="Pega aquí el texto (Filter 1: ON PK Fc … o GraphicEQ: …)"></textarea>
      <div class="row"><button id="eqp-text-go" class="primary">Importar texto</button><button id="eqp-text-cancel">Cancelar</button></div>` : ''}
    <div class="eqp-list">${mine || '<p class="muted" style="margin:8px 2px">Todavía no guardaste ninguna.</p>'}</div>
    <h3 style="margin-top:14px">Curvas incluidas</h3>
    <div class="eqp-list">${builtins}</div>
  </section>`;
  $('eqp-save').addEventListener('click', eqPresetSave);
  $('eqp-file').addEventListener('change', async (e) => {
    const f = e.target.files[0];
    e.target.value = '';
    if (f) eqPresetImport(await f.text(), f.name.replace(/\.[^.]+$/, ''));
  });
  $('eqp-paste').addEventListener('click', () => { EQP.paste = true; renderEqPresets(); $('eqp-text').focus(); });
  $('eqp-text-go')?.addEventListener('click', () => eqPresetImport($('eqp-text').value, ''));
  $('eqp-text-cancel')?.addEventListener('click', () => { EQP.paste = false; renderEqPresets(); });
  el.querySelectorAll('[data-eqp-load]').forEach((b) => b.addEventListener('click', () => { const p = eqPresets()[+b.dataset.eqpLoad]; if (p) eqPresetLoad(p.name, presetGains(p)); }));
  el.querySelectorAll('[data-eqp-builtin]').forEach((b) => b.addEventListener('click', () => { const c = STARTER_CURVES[b.dataset.eqpBuiltin]; eqPresetLoad(c.name, c.gains); }));
  el.querySelectorAll('[data-eqp-more]').forEach((b) => b.addEventListener('click', () => { const i = +b.dataset.eqpMore; EQP.open = EQP.open === i ? null : i; renderEqPresets(); }));
  el.querySelectorAll('[data-eqp-ren]').forEach((b) => b.addEventListener('click', () => {
    const l = eqPresets(), i = +b.dataset.eqpRen, r = askName(l[i].name, l, i);
    if (!r) return;
    l[i].name = r.name;
    if (r.replace >= 0) l.splice(r.replace, 1);
    setEqPresets(l); EQP.open = null; renderEqPresets();
  }));
  el.querySelectorAll('[data-eqp-exp]').forEach((b) => b.addEventListener('click', () => eqPresetExport(eqPresets()[+b.dataset.eqpExp])));
  el.querySelectorAll('[data-eqp-del]').forEach((b) => b.addEventListener('click', () => {
    const l = eqPresets(), i = +b.dataset.eqpDel;
    if (!confirm(`¿Eliminar "${l[i].name}"?`)) return;
    l.splice(i, 1); setEqPresets(l); EQP.open = null;
    log('OK', 'Ecualización eliminada.');
    renderEqPresets();
  }));
}

// ---------------------------------------------------------------------------
// Ecualización automática con el micrófono del teléfono
// ---------------------------------------------------------------------------
// Ruido rosa por el sistema -> el micrófono mide por tercios de octava -> se compara con
// una curva objetivo -> se propone una nueva capa general del EQ. Dos fuentes posibles:
// "phone" (la app reproduce el ruido) o "external" (el ruido sale del estéreo y la app solo escucha).
const AUTO = {
  source: lsGet('autoSource', 'phone') === 'external' ? 'external' : 'phone',
  target: TARGETS[lsGet('autoTarget', 'car')] ? lsGet('autoTarget', 'car') : 'car',
  meas: [], noise: null, proposal: null, running: false, status: '', mic: '', lowRate: false,
};
const autoDur = (s) => (window.__AUTOEQ_FAST ? Math.min(s, 0.6) : s); // las pruebas acortan los tiempos
const autoFcs = () => S.state.eq[eqChannels()[0]].map((b) => b.fc);
function setAutoStatus(t) { AUTO.status = t; const el = $('auto-status'); if (el) el.textContent = t; }

async function openMic() {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('Este navegador no permite usar el micrófono.');
  const ctx = new (window.AudioContext || window.webkitAudioContext)();
  ctx.resume().catch(() => {});
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
  } catch (e) { ctx.close().catch(() => {}); throw new Error(`Sin acceso al micrófono: ${errText(e)}`); }
  if (ctx.state !== 'running') await ctx.resume().catch(() => {});
  const an = ctx.createAnalyser();
  try { an.fftSize = 32768; } catch { an.fftSize = 16384; }
  an.smoothingTimeConstant = 0;
  ctx.createMediaStreamSource(stream).connect(an);
  const tr = stream.getAudioTracks()[0];
  const rate = tr?.getSettings?.().sampleRate || ctx.sampleRate;
  AUTO.mic = `${tr?.label || 'micrófono'} · ${rate} Hz`;
  AUTO.lowRate = rate < 44100;
  log(AUTO.lowRate ? 'WARN' : 'INFO', `Auto-EQ: micrófono "${tr?.label || '?'}", ${rate} Hz, audio ${ctx.state}.`);
  return { ctx, an, close: () => { stream.getTracks().forEach((t) => t.stop()); ctx.close().catch(() => {}); } };
}

// Escucha `seconds` y devuelve el nivel por banda (potencia media de muchas FFT).
async function capture(m, seconds, label) {
  const n = m.an.frequencyBinCount, acc = new Float64Array(n), fd = new Float32Array(n), td = new Float32Array(m.an.fftSize);
  const bar = () => $('auto-meter');
  let frames = 0, clip = false, sumRms = 0;
  const t0 = performance.now(), total = seconds * 1000;
  while (performance.now() - t0 < total) {
    await sleep(120);
    m.an.getFloatFrequencyData(fd);
    for (let k = 0; k < n; k++) if (Number.isFinite(fd[k])) acc[k] += 10 ** (fd[k] / 10);
    m.an.getFloatTimeDomainData(td);
    let ss = 0, pk = 0;
    for (const x of td) { ss += x * x; pk = Math.max(pk, Math.abs(x)); }
    if (pk >= 0.99) clip = true;
    const db = 10 * Math.log10(ss / td.length || 1e-12);
    sumRms += db; frames++;
    const b = bar(); if (b) b.style.width = `${clamp((db + 80) / 80, 0, 1) * 100}%`;
    setAutoStatus(`${label}… ${Math.max(0, Math.ceil((total - (performance.now() - t0)) / 1000))} s`);
  }
  const b = bar(); if (b) b.style.width = '0';
  for (let k = 0; k < n; k++) acc[k] /= frames || 1;
  return { levels: bandLevels(acc, m.ctx.sampleRate / m.an.fftSize, autoFcs()), clip, rms: frames ? sumRms / frames : -120 };
}

// Reproduce ruido rosa en bucle con subida suave; devuelve la función para detenerlo.
function playPink(ctx) {
  if (ctx.state !== 'running') throw new Error('El navegador no dejó reproducir sonido. Toca Medir otra vez.');
  const buf = ctx.createBuffer(1, Math.round(ctx.sampleRate * 8), ctx.sampleRate);
  buf.getChannelData(0).set(pinkNoise(buf.length, 99));
  const src = ctx.createBufferSource(), g = ctx.createGain();
  src.buffer = buf; src.loop = true;
  g.gain.setValueAtTime(0, ctx.currentTime);
  g.gain.linearRampToValueAtTime(0.35, ctx.currentTime + 1);
  src.connect(g); g.connect(ctx.destination); src.start();
  return () => {
    const t = ctx.currentTime;
    g.gain.cancelScheduledValues(t); g.gain.setValueAtTime(g.gain.value, t); g.gain.linearRampToValueAtTime(0, t + 0.3);
    src.stop(t + 0.35);
  };
}

// kind: 'full' (silencio + ruido desde el teléfono), 'noise' (solo silencio), 'listen' (ruido externo)
async function autoMeasure(kind) {
  if (AUTO.running) return;
  AUTO.running = true; renderAutoEq();
  let m = null;
  try {
    m = await openMic();
    if (kind !== 'listen') {
      AUTO.noise = (await capture(m, autoDur(3), 'Silencio: midiendo el ruido de fondo')).levels;
      log('INFO', 'Auto-EQ: ruido de fondo medido.');
      if (kind === 'noise') { setAutoStatus('Ruido de fondo medido. Ahora reproduce el ruido rosa y toca Medir.'); return; }
    }
    const stop = kind === 'full' ? playPink(m.ctx) : null;
    let r;
    try {
      if (stop) await sleep(autoDur(1.5) * 1000);
      r = await capture(m, autoDur(12), 'Ruido rosa: mueve el teléfono despacio');
    } finally { stop?.(); }
    if (r.clip) { setAutoStatus('El micrófono se saturó: baja el volumen y mide de nuevo.'); log('WARN', 'Auto-EQ: micrófono saturado, medición descartada.'); return; }
    if (AUTO.noise) {
      const snr = r.levels.map((v, i) => v - AUTO.noise[i]).filter(Number.isFinite).sort((a, b) => a - b);
      const med = snr[snr.length >> 1];
      if (!(med >= 10)) { setAutoStatus(`El ruido rosa casi no se oye sobre el ruido de fondo (${Number.isFinite(med) ? med.toFixed(0) : '?'} dB). Sube un poco el volumen o revisa que el sonido salga por el auto.`); log('WARN', 'Auto-EQ: señal demasiado baja, medición descartada.'); return; }
    }
    AUTO.meas.push(r.levels);
    computeProposal();
    log('OK', `Auto-EQ: medición ${AUTO.meas.length} lista (nivel ${r.rms.toFixed(0)} dBFS).`);
  } catch (e) {
    setAutoStatus(e.message); log('WARN', `Auto-EQ: ${e.message}`);
  } finally {
    m?.close(); AUTO.running = false; renderAutoEq();
  }
}

function computeProposal() {
  if (!AUTO.meas.length) { AUTO.proposal = null; return; }
  AUTO.proposal = proposeCorrection({ fcs: autoFcs(), meas: averageDb(AUTO.meas), noise: AUTO.noise, current: EQ.general, target: AUTO.target });
  setAutoStatus(AUTO.proposal
    ? `Listo. ${AUTO.meas.length > 1 ? `Promedio de ${AUTO.meas.length} mediciones. ` : ''}Puedes medir en otra posición para afinar el promedio, o aplicar.`
    : 'No hubo suficiente señal para proponer una corrección.');
}

function autoApply() {
  const p = AUTO.proposal;
  if (!p) return;
  if (!confirm('Se reemplazará el EQ general por la corrección propuesta. Si quieres conservar el actual, guárdalo antes en "Mis ajustes". ¿Continuar?')) return;
  p.gains.forEach((g, i) => { if (i < EQ.general.length) EQ.general[i] = clamp(g, -GENERAL_LIMIT, GENERAL_LIMIT); });
  lsSet('general', EQ.general);
  queueEqSync(eqChannels());
  AUTO.meas = []; AUTO.proposal = null;
  AUTO.status = 'Aplicado al EQ general. Mide de nuevo para verificar: si quedó bien, la nueva propuesta saldrá casi igual.';
  log('OK', `Auto-EQ: corrección aplicada al EQ general (${p.gains.map((g) => trimNum(g.toFixed(1))).join(' ')}).`);
  renderEq(); renderHome();
}

function drawAutoGraph() {
  const svg = $('auto-svg'), p = AUTO.proposal;
  if (!svg || !p) return;
  const fcs = autoFcs(), W = 640, H = 300, L = 40, R = 14, T = 14, B = 36, lo = -18, hi = 18;
  const x = (i) => L + (i * (W - L - R)) / (fcs.length - 1), y = (g) => T + ((hi - clamp(g, lo, hi)) / (hi - lo)) * (H - T - B);
  const parts = [];
  for (let g = lo; g <= hi; g += 6) {
    parts.push(`<line x1="${L}" x2="${W - R}" y1="${y(g)}" y2="${y(g)}" class="${g === 0 ? 'eq-zero' : 'eq-grid'}"/>`);
    parts.push(`<text x="${L - 6}" y="${y(g) + 4}" class="eq-lbl" text-anchor="end">${g > 0 ? '+' : ''}${g}</text>`);
  }
  fcs.forEach((f, i) => { if (i % 3 === 0 || i === fcs.length - 1) parts.push(`<text x="${x(i)}" y="${H - 8}" class="eq-lbl" text-anchor="middle">${shortHz(f)}</text>`); });
  const i0 = fcs.findIndex((f) => f >= MEAS_RANGE[0]), i1 = fcs.length - 1 - [...fcs].reverse().findIndex((f) => f <= MEAS_RANGE[1]);
  parts.push(`<rect x="${L}" y="${T}" width="${x(i0) - L}" height="${H - T - B}" class="auto-out"/><rect x="${x(i1)}" y="${T}" width="${W - R - x(i1)}" height="${H - T - B}" class="auto-out"/>`);
  const line = (vals, cls, only) => {
    const segs = []; let cur = [];
    vals.forEach((v, i) => { if (Number.isFinite(v) && (!only || p.valid[i])) cur.push(`${x(i)},${y(v)}`); else if (cur.length) { segs.push(cur); cur = []; } });
    if (cur.length) segs.push(cur);
    return segs.map((c) => `<polyline class="${cls}" points="${c.join(' ')}"/>`).join('');
  };
  parts.push(line(p.target, 'auto-target'));
  parts.push(line(p.level, 'auto-meas', true));
  parts.push(line(p.level.map((v, i) => v + p.gains[i]), 'auto-result', true));
  svg.innerHTML = parts.join('');
}

function renderAutoEq() {
  const el = $('autoeq');
  if (!el) return;
  if (!S.wChar || !S.state.eq || !EQ.general || !eqChannels().length) { el.innerHTML = ''; return; }
  const phone = AUTO.source === 'phone', p = AUTO.proposal, n = AUTO.meas.length, dis = AUTO.running ? ' disabled' : '';
  const skipped = p ? p.valid.filter((v, i) => !v && autoFcs()[i] >= MEAS_RANGE[0] && autoFcs()[i] <= MEAS_RANGE[1]).length : 0;
  el.innerHTML = `
  <div class="section-title">Ecualización automática</div>
  <section class="card">
    <div class="seg" role="group" aria-label="De dónde sale el ruido rosa">
      <button data-auto-src="phone" class="${phone ? 'on' : ''}"${dis}>Desde este teléfono</button>
      <button data-auto-src="external" class="${phone ? '' : 'on'}"${dis}>Desde el estéreo</button>
    </div>
    <ol class="steps">${phone ? `
      <li>Conecta el audio del teléfono al auto (Bluetooth del DSP o del estéreo) y elige esa fuente.</li>
      <li>Pon el volumen del estéreo a un nivel moderado.</li>
      <li>Siéntate en el asiento del conductor y toca <b>Medir</b>: 3 s de silencio y luego 12 s de ruido rosa. Mientras suena, mueve el teléfono despacio alrededor de donde va tu cabeza.</li>` : `
      <li>Descarga el <a href="pink-noise.wav" download>ruido rosa (60 s)</a> y ponlo en el estéreo, por ejemplo en una memoria USB. No lo reproduzcas desde este teléfono.</li>
      <li>Con el ruido en pausa, toca <b>Medir silencio</b>.</li>
      <li>Reproduce el ruido a volumen moderado, siéntate en el asiento del conductor y toca <b>Medir</b>. Durante 12 s mueve el teléfono despacio alrededor de donde va tu cabeza.</li>`}
    </ol>
    <div class="row">
      <select id="auto-target" aria-label="Curva objetivo"${dis}>${Object.entries(TARGETS).map(([k, t]) => `<option value="${k}"${k === AUTO.target ? ' selected' : ''}>Objetivo: ${esc(t.name)}</option>`).join('')}</select>
      ${phone ? '' : `<button id="auto-noise"${dis}>Medir silencio</button>`}
      <button id="auto-measure" class="primary"${dis}>${n ? 'Medir otra posición' : 'Medir'}</button>
    </div>
    <div class="meter" style="margin-top:12px"><div id="auto-meter"></div></div>
    <p class="note" id="auto-status">${esc(AUTO.status)}</p>
    ${AUTO.mic ? `<p class="note">Micrófono: ${esc(AUTO.mic)}${AUTO.lowRate ? ' — parece el micrófono del auto (Bluetooth), que es de baja calidad. Desconecta el Bluetooth o usa la opción "Desde el estéreo".' : ''}</p>` : ''}
    ${p ? `
    <svg id="auto-svg" class="auto-svg" viewBox="0 0 640 300" role="img" aria-label="Respuesta medida y corrección"></svg>
    <p class="note auto-legend"><span class="lg-meas">━ Medido</span> <span class="lg-target">┅ Objetivo</span> <span class="lg-result">━ Con la corrección</span></p>
    <p class="note">Corrección propuesta: de ${fmtHz(MEAS_RANGE[0])} a ${fmtHz(MEAS_RANGE[1])}, recortes hasta ${CORR_MIN} dB y realces hasta +${CORR_MAX} dB.${skipped ? ` ${skipped} bandas no se tocan porque la señal no superó bien el ruido de fondo.` : ''}</p>
    <div class="row"><button id="auto-apply" class="primary"${dis}>Aplicar al EQ general</button><button id="auto-reset"${dis}>Descartar mediciones</button></div>` : ''}
  </section>`;
  el.querySelectorAll('[data-auto-src]').forEach((b) => b.addEventListener('click', () => {
    if (AUTO.source === b.dataset.autoSrc) return;
    // Otra fuente = otras condiciones: se empieza de cero.
    AUTO.source = b.dataset.autoSrc; lsSet('autoSource', AUTO.source);
    AUTO.meas = []; AUTO.noise = null; AUTO.proposal = null; AUTO.status = '';
    renderAutoEq();
  }));
  $('auto-target').addEventListener('change', (e) => { AUTO.target = e.target.value; lsSet('autoTarget', AUTO.target); computeProposal(); renderAutoEq(); });
  $('auto-noise')?.addEventListener('click', () => autoMeasure('noise'));
  $('auto-measure').addEventListener('click', () => autoMeasure(phone ? 'full' : 'listen'));
  $('auto-apply')?.addEventListener('click', autoApply);
  $('auto-reset')?.addEventListener('click', () => { AUTO.meas = []; AUTO.proposal = null; AUTO.status = ''; renderAutoEq(); });
  drawAutoGraph();
}

// ---------------------------------------------------------------------------
// Prueba de micrófono (viabilidad del ecualizado automático)
// ---------------------------------------------------------------------------
async function micTest() {
  const out = $('mic-result'), bar = $('mic-meter');
  if (!navigator.mediaDevices?.getUserMedia) {
    out.textContent = 'Este navegador no permite usar el micrófono.';
    log('WARN', 'Micrófono: getUserMedia no está disponible en este navegador.');
    return;
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
  } catch (e) {
    out.textContent = `Sin acceso al micrófono: ${errText(e)}`;
    log('WARN', `Micrófono: ${errText(e)}`);
    return;
  }
  const ctx = new (window.AudioContext || window.webkitAudioContext)();
  const an = ctx.createAnalyser();
  an.fftSize = 2048;
  ctx.createMediaStreamSource(stream).connect(an);
  const buf = new Float32Array(an.fftSize);
  let peak = -120;
  const t0 = performance.now();
  out.textContent = 'Escuchando…';
  await new Promise((done) => {
    const tick = () => {
      an.getFloatTimeDomainData(buf);
      const rms = Math.sqrt(buf.reduce((s, x) => s + x * x, 0) / buf.length);
      const db = 20 * Math.log10(rms || 1e-6);
      peak = Math.max(peak, db);
      bar.style.width = `${clamp((db + 80) / 80, 0, 1) * 100}%`;
      if (performance.now() - t0 < 5000) requestAnimationFrame(tick); else done();
    };
    tick();
  });
  stream.getTracks().forEach((t) => t.stop());
  ctx.close();
  bar.style.width = '0';
  const ok = peak > -70;
  out.textContent = ok ? `Funciona (pico ${peak.toFixed(0)} dBFS, ${ctx.sampleRate} Hz).` : `Se abrió, pero no captó sonido (pico ${peak.toFixed(0)} dBFS).`;
  log(ok ? 'OK' : 'WARN', `Micrófono: ${out.textContent}`);
}

// ---------------------------------------------------------------------------
// Presets de usuario (3 espacios en el navegador + exportar/importar)
// ---------------------------------------------------------------------------
const SLOTS = 3;
function snapshotNow(name) {
  return makeSnapshot({
    name, model: S.model?.name, proId: S.proId, outputs: S.outputs,
    types: Object.fromEntries(Array.from({ length: S.outputs }, (_, ch) => [ch, typeOf(ch)])),
    general: EQ.general, eq: S.state.eq, hpf: S.state.hpf, lpf: S.state.lpf, gains: S.state.gains,
  });
}
function saveSlot(i) {
  const cur = lsGet(`slot${i}`, null);
  const name = prompt(`Nombre para el espacio ${i + 1}:`, cur?.name || `Mi ajuste ${i + 1}`);
  if (name == null) return;
  if (cur && !confirm(`El espacio ${i + 1} ya tiene "${cur.name}". ¿Sobrescribirlo?`)) return;
  const snap = snapshotNow(name.trim() || `Mi ajuste ${i + 1}`);
  if (lsSet(`slot${i}`, snap)) log('OK', `Guardado "${snap.name}" en el espacio ${i + 1}.`);
  else log('ERR', 'El navegador no permitió guardar (¿modo privado?). Usa "Exportar".');
  renderPresets();
}
async function applySnapshot(p) {
  const err = checkSnapshot(p, S.proId, S.outputs);
  if (err) { log('ERR', `No se puede cargar: ${err}`); alert(err); return; }
  if (!confirm(`Se aplicará "${p.name}" al DSP: filtros, ganancias y ecualizador de todas las salidas (el volumen maestro no cambia). Baja el volumen antes. ¿Continuar?`)) return;
  log('INFO', `Aplicando "${p.name}"…`);
  if (p.types) { EQ.types = Object.fromEntries(Object.entries(p.types).map(([k, v]) => [+k, v])); lsSet('types', EQ.types); }
  if (Array.isArray(p.general) && p.general.length === S.bands) { EQ.general = p.general.slice(); lsSet('general', EQ.general); }
  let fails = 0;
  for (let ch = 0; ch < S.outputs; ch++) {
    const c = p.channels[ch];
    if (c.hpf && !(await sendSet(cmd.hpfSet(S.proId, ch, c.hpf), `Paso alto salida ${ch + 1}`))) fails++;
    if (c.lpf && !(await sendSet(cmd.lpfSet(S.proId, ch, c.lpf), `Paso bajo salida ${ch + 1}`))) fails++;
    if (c.gain && !(await sendSet(cmd.gainSet(S.proId, ch, c.gain), `Ganancia salida ${ch + 1}`))) fails++;
    if (c.eq?.length === S.state.eq?.[ch]?.length) {
      c.eq.forEach((b, i) => { S.state.eq[ch][i].q = b.q; S.state.eq[ch][i].fc = b.fc; });
      if (!(await sendEqChannel(ch, c.eq.map((b) => b.gainDb)))) fails++;
    }
  }
  log(fails ? 'WARN' : 'OK', `"${p.name}" aplicado${fails ? ` con ${fails} errores` : ''}. Releyendo para comprobar…`);
  await readAll();
}
function exportSnapshot(snap) {
  const text = JSON.stringify(snap);
  const blob = new Blob([text], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `dsp-${(snap.name || 'preset').replace(/[^\w-]+/g, '_')}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  navigator.clipboard?.writeText(text).then(() => log('OK', 'Preset copiado también al portapapeles como texto.'), () => {});
  const ta = $('preset-text');
  ta.hidden = false; ta.value = text;
}
function importText(text) {
  let p;
  try { p = JSON.parse(text); } catch { log('ERR', 'El texto no es un preset válido.'); return; }
  applySnapshot(p).catch((e) => log('ERR', e.message));
}

function renderPresets() {
  const el = $('presets');
  if (!S.wChar || !S.state.eq || !EQ.general) { el.innerHTML = ''; return; }
  const slots = Array.from({ length: SLOTS }, (_, i) => {
    const p = lsGet(`slot${i}`, null);
    return `<div class="slot"><div><b>${i + 1}. ${p ? esc(p.name) : '<span class="muted">Vacío</span>'}</b>${p ? `<br><small class="muted">${esc(new Date(p.date).toLocaleString('es'))}</small>` : ''}</div>
      <div class="row"><button data-save="${i}">Guardar</button>${p ? `<button data-load="${i}" class="primary">Cargar</button><button data-exp="${i}">Exportar</button>` : ''}</div></div>`;
  }).join('');
  el.innerHTML = `
  <section class="card">
    <h3>Mis ajustes</h3>
    <p class="note">Guarda la configuración completa (EQ, filtros y ganancias; no el volumen) en este navegador. Exporta para tener una copia o compartirla.</p>
    ${slots}
    <div class="row" style="margin-top:10px">
      <button id="btn-exp-now">Exportar lo actual</button>
      <label class="filebtn"><input type="file" id="preset-file" accept=".json,application/json"><span>Importar archivo…</span></label>
      <button id="btn-paste">Pegar texto…</button>
    </div>
    <textarea id="preset-text" hidden rows="4" style="width:100%;margin-top:8px;font:12px ui-monospace,monospace" placeholder="Pega aquí el texto de un preset"></textarea>
    <button id="btn-paste-go" hidden>Aplicar texto pegado</button>
  </section>`;
  el.querySelectorAll('[data-save]').forEach((b) => b.addEventListener('click', () => saveSlot(+b.dataset.save)));
  el.querySelectorAll('[data-load]').forEach((b) => b.addEventListener('click', () => applySnapshot(lsGet(`slot${b.dataset.load}`, null)).catch((e) => log('ERR', e.message))));
  el.querySelectorAll('[data-exp]').forEach((b) => b.addEventListener('click', () => exportSnapshot(lsGet(`slot${b.dataset.exp}`, null))));
  $('btn-exp-now').addEventListener('click', () => exportSnapshot(snapshotNow(`${S.model?.name || 'DSP'} ${new Date().toLocaleDateString('es')}`)));
  $('preset-file').addEventListener('change', async (e) => { const f = e.target.files[0]; if (f) importText(await f.text()); e.target.value = ''; });
  $('btn-paste').addEventListener('click', () => { const ta = $('preset-text'); ta.hidden = false; ta.value = ''; ta.focus(); $('btn-paste-go').hidden = false; });
  $('btn-paste-go').addEventListener('click', () => importText($('preset-text').value));
}

// ---------------------------------------------------------------------------
// Control (escritura)
// ---------------------------------------------------------------------------
const TYPE_LR24 = 11;          // Linkwitz-Riley 24 dB/oct
const TWEETER_HPF = 3000;      // Hz, valor de protección para "Proteger agudos"

// Envía un SET y comprueba el ACK (1 byte, 0 = correcto).
async function sendSet(frame, label) {
  let r;
  try { r = await transact(frame, label); } catch (e) { log('ERR', `${label}: ${e.message}`); return false; }
  if (!r) { log('ERR', `${label}: el DSP no respondió.`); return false; }
  if (r.cmd !== CMD.ACK) { log('WARN', `${label}: respuesta inesperada ${cmdLabel(r.cmd)}.`); return false; }
  if (r.payload[0]) { log('ERR', `${label}: el DSP devolvió el código de error ${r.payload[0]}.`); return false; }
  log('OK', `${label}: aplicado.`);
  return true;
}

async function setMaster(change) {
  const m = { ...S.state.master, ...change };
  const label = change.mute !== undefined ? `Volumen maestro: ${m.mute ? 'silenciar' : 'quitar silencio'}` : `Volumen maestro ${fmtDb(m.gainDb)}`;
  if (await sendSet(cmd.masterVolSet(S.proId, m), label)) S.state.master = m;
  renderAll(); renderUI();
}

function readXoverRow(row) {
  const fc = clampInt(row.querySelector('.xo-fc').value, 20, 20000, 20);
  return { fc, type: +row.querySelector('.xo-type').value, bypass: !row.querySelector('.xo-on').checked };
}
async function onXoverChange(e) {
  const row = e.target.closest('[data-xo]');
  const kind = row.dataset.xo, ch = +row.dataset.ch;
  const v = readXoverRow(row);
  const list = S.state[kind];
  const prev = list?.[ch];
  const spk = S.state.outModes?.[ch]?.spk;
  if (kind === 'hpf' && spk === 4 && prev && !prev.bypass && (v.bypass || v.fc < 1000)) {
    const why = v.bypass ? 'desactivar el paso alto' : `bajar el paso alto a ${fmtHz(v.fc)}`;
    if (!confirm(`La salida ${ch + 1} es un tweeter. ${why[0].toUpperCase() + why.slice(1)} deja pasar graves y puede dañarlo. ¿Continuar?`)) { renderControl(); return; }
  }
  const name = kind === 'hpf' ? 'Paso alto' : 'Paso bajo';
  const label = `${name} salida ${ch + 1}: ${v.bypass ? 'OFF' : `${fmtHz(v.fc)} ${XOVER_TYPES[v.type]}`}`;
  const frame = kind === 'hpf' ? cmd.hpfSet(S.proId, ch, v) : cmd.lpfSet(S.proId, ch, v);
  if (await sendSet(frame, label) && list) list[ch] = { ch, ...v, typeName: XOVER_TYPES[v.type] };
  renderAll(); renderUI();
}

// Activa un paso alto de protección en las salidas de agudos que no lo tienen y lo verifica.
async function protectTweeters() {
  const outs = (S.state.outModes || []).filter((om, i) => om.spk === 4 && S.state.hpf?.[i]?.bypass).map((om) => om.ch);
  if (!outs.length) { log('INFO', 'Todas las salidas de agudos ya tienen el paso alto activado.'); return; }
  const list = outs.map((c) => c + 1).join(', ');
  if (!confirm(`Se activará un paso alto de ${fmtHz(TWEETER_HPF)} (${XOVER_TYPES[TYPE_LR24]}) en las salidas ${list}. Después puedes ajustar la frecuencia. ¿Continuar?`)) return;
  for (const ch of outs) {
    const v = { fc: TWEETER_HPF, type: TYPE_LR24, bypass: false };
    if (await sendSet(cmd.hpfSet(S.proId, ch, v), `Paso alto salida ${ch + 1}: ${fmtHz(v.fc)} ${XOVER_TYPES[v.type]}`)) S.state.hpf[ch] = { ch, ...v, typeName: XOVER_TYPES[v.type] };
  }
  const r = await transact(cmd.hpfMultiGet(S.proId, S.outputs), 'HPF_MULTI_GET (verificación)');
  if (r?.decoded) {
    const ok = outs.every((ch) => !r.decoded.channels[ch].bypass && r.decoded.channels[ch].fc === TWEETER_HPF);
    log(ok ? 'OK' : 'WARN', ok ? `Verificado: paso alto activo en las salidas ${list}.` : 'La lectura no coincide con lo enviado: revisa el registro.');
  }
  renderAll(); renderUI();
}

async function savePreset() {
  const pi = S.state.presetInfo;
  if (!pi) return;
  const p = S.state.presets?.find((x) => x.index === pi.current);
  const name = (p?.name || String(pi.current + 1)).trim();
  if (!confirm(`Se guardará la configuración actual en el preset ${pi.current + 1} ("${name}"), sobrescribiéndolo. ¿Continuar?`)) return;
  await sendSet(cmd.presetSave(S.proId, pi.current, name), `Guardar preset ${pi.current + 1}`);
}

// ---------------------------------------------------------------------------
// Estado y presentación
// ---------------------------------------------------------------------------
function applyState(c, d) {
  const st = S.state;
  switch (c) {
    case CMD.DEV_INFO_GET: st.info = d; break;
    case CMD.PASSWORD_GET: st.password = d.password; break;
    case CMD.PRESET_INFO_GET: st.presetInfo = d; break;
    case CMD.PRESET_NAME_MULTI_GET: st.presets = d.presets; break;
    case CMD.MASTERVOL_GET: st.master = d; break;
    case CMD.GAIN_MULTI_GET: st.gains = d.channels; break;
    case CMD.DELAY_MULTI_GET: st.delays = d.channels; break;
    case CMD.DELAY_MODE_GET: st.delayMode = d; break;
    case CMD.EQ_MULTI_GET: (st.eq ||= {})[d.ch] = d.bands; break;
    case CMD.HPF_MULTI_GET: st.hpf = d.channels; break;
    case CMD.LPF_MULTI_GET: st.lpf = d.channels; break;
    case CMD.OUTMODE_MULTI_GET: st.outModes = d.channels; break;
    case CMD.BOOSTER_MULTI_GET: st.booster = d.bands; break;
    case CMD.INSRC_GET: st.inSrc = d; break;
    case CMD.SRC_ATTEN_GET: st.srcAtten = d.value; break;
    case CMD.MIX_MULTI_GET: st.mix = d.outputs; break;
    case CMD.NOISEGATE_GET: st.noiseGate = d; break;
    case CMD.REMOUT_GET: st.remote = d; break;
    default: break;
  }
}

const SITE = ['Delantero', 'Trasero', 'Central', 'Subwoofer'];
const SIDE = ['—', 'Izq.', 'Der.', 'Centro'];
const SPK = { 0: '—', 1: 'Graves', 2: 'Medios', 3: 'Medio-graves', 4: 'Agudos', 6: 'Medio-agudos', 7: 'Completo', 8: 'Subwoofer' };
const esc = (s) => String(s).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
const trimNum = (s) => (s.includes('.') ? s.replace(/\.?0+$/, '') : s);
const fmtDb = (v) => `${v > 0 ? '+' : ''}${trimNum(v.toFixed(2))} dB`;
const fmtHz = (v) => (v >= 1000 ? `${trimNum((v / 1000).toFixed(2))} kHz` : `${v} Hz`);

function table(head, rows) {
  return `<div class="tbl-wrap"><table><thead><tr>${head.map((h) => `<th>${h}</th>`).join('')}</tr></thead><tbody>${
    rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
}
function card(title, body, note) {
  return `<section class="card"><h3>${title}</h3>${note ? `<p class="note">${note}</p>` : ''}${body}</section>`;
}

function renderAll() {
  const st = S.state, out = [];
  // Identificación
  const idRows = [];
  if (S.info) {
    idRows.push(['ProId', `0x${S.info.proId.toString(16).toUpperCase()} (${S.info.proId})`]);
    idRows.push(['Modelo', S.model ? `<b>${esc(S.model.name)}</b>` : '<span class="bad">No está en la tabla de la app</span>']);
    idRows.push(['Firmware', esc(S.info.firmware)], ['Fecha firmware', esc(S.info.date)]);
  }
  if (S.wChar) {
    const p = S.wChar.properties;
    idRows.push(['Escritura (AE01)', [p.write && 'con respuesta', p.writeWithoutResponse && 'sin respuesta'].filter(Boolean).join(' y ') || '?']);
  }
  if (st.password !== undefined) idRows.push(['Contraseña', st.password ? `Sí: <code>${esc(st.password)}</code>` : 'No tiene']);
  $('summary').innerHTML = idRows.length
    ? table(['Dato', 'Valor'], idRows)
    : '<p class="muted">Conecta el DSP para ver su identificación.</p>';

  const warns = [];
  (st.outModes || []).forEach((om, i) => {
    if (om.spk === 4 && st.hpf?.[i]?.bypass) warns.push(`Salida ${i + 1} está configurada como <b>agudos</b> pero su <b>filtro paso alto está desactivado</b>: el tweeter recibe todas las frecuencias. Si no tiene un crossover pasivo, puede dañarse con volumen alto.`);
    if (om.spk === 8 && st.lpf?.[i]?.bypass) warns.push(`Salida ${i + 1} es <b>subwoofer</b> pero su <b>filtro paso bajo está desactivado</b>.`);
  });
  if (warns.length) out.push(`<section class="card warn-card"><h3>Avisos sobre la configuración</h3><ul>${warns.map((w) => `<li>${w}</li>`).join('')}</ul></section>`);
  if (st.master) {
    const rows = [['Volumen maestro', `${fmtDb(st.master.gainDb)}${st.master.mute ? ' <span class="bad">(silenciado)</span>' : ''}`]];
    if (st.inSrc) rows.push(['Fuente principal', esc(INPUT_SOURCES[st.inSrc.main] ?? st.inSrc.main)], ['Fuente de mezcla', esc(INPUT_SOURCES[st.inSrc.mix] ?? st.inSrc.mix)]);
    if (st.srcAtten !== undefined) rows.push(['Atenuación fuente principal', st.srcAtten]);
    if (st.noiseGate) rows.push(['Puerta de ruido', `${st.noiseGate.thd} ${st.noiseGate.bypass ? '(desactivada)' : '(activa)'}`]);
    if (st.remote) rows.push(['Remote on/off', `${st.remote.on} / ${st.remote.off}`]);
    if (st.booster) rows.push(['Booster', st.booster.map((b) => `#${b.index}: ${fmtDb(b.db)}`).join(' · ')]);
    out.push(card('General', table(['Parámetro', 'Valor'], rows)));
  }
  if (st.presetInfo || st.presets) {
    const pi = st.presetInfo;
    const rows = (st.presets || []).map((p) => [p.index + 1, esc(p.name || '—'),
      pi && p.index === pi.current ? '● actual' : '', pi && p.index === pi.startUp ? 'arranque' : '']);
    out.push(card('Presets', table(['#', 'Nombre', '', ''], rows),
      pi ? `Actual: ${pi.current + 1} · Arranque: ${pi.startUp + 1} · Máscara ocupados: 0x${pi.validMask.toString(16)}` : ''));
  }
  if (st.gains || st.hpf || st.lpf || st.delays || st.outModes) {
    const n = Math.max(...[st.gains, st.hpf, st.lpf, st.delays, st.outModes].map((a) => (a ? a.length : 0)));
    const xo = (f) => (f ? (f.bypass ? '<span class="muted">OFF</span>' : `${fmtHz(f.fc)}<br><small>${esc(XOVER_TYPES[f.type] ?? 'tipo ' + f.type)}</small>`) : '');
    const rows = Array.from({ length: n }, (_, i) => {
      const g = st.gains?.[i], om = st.outModes?.[i], d = st.delays?.[i];
      return [
        `<b>${i + 1}</b>`,
        om ? `${SITE[om.site] ?? om.site} ${SIDE[om.side] ?? om.side}<br><small>${SPK[om.spk] ?? 'spk ' + om.spk}</small>` : '',
        g ? `${fmtDb(g.gainDb)}${g.mute ? ' <span class="bad">mute</span>' : ''}${g.phase180 ? ' 180°' : ''}` : '',
        xo(st.hpf?.[i]), xo(st.lpf?.[i]),
        d ? (d.bypass ? '<span class="muted">OFF</span>' : `${d.ms} ms`) : '',
      ];
    });
    out.push(card('Salidas', table(['Salida', 'Modo', 'Ganancia', 'Paso alto', 'Paso bajo', 'Retardo'], rows)));
  }
  if (st.mix) {
    const names = S.model?.inputNames || [];
    const maxIn = Math.max(...st.mix.map((o) => o.gains.length));
    const head = ['Salida', ...Array.from({ length: maxIn }, (_, i) => esc(names[i] || `In${i}`))];
    const rows = st.mix.map((o) => [`<b>${o.ch + 1}</b>`, ...o.gains.map((v) => (v ? `<b>${v}</b>` : '<span class="muted">0</span>'))]);
    out.push(card('Mezclador', table(head, rows), 'Valores en bruto (probablemente %).'));
  }
  $('state').innerHTML = out.join('') || '<p class="muted">Pulsa "Leer todo" para ver la configuración del DSP.</p>';
}

// ---------------------------------------------------------------------------
// UI
// ---------------------------------------------------------------------------
function setStatus(kind, text) {
  const el = $('status');
  el.dataset.kind = kind;
  el.querySelector('span').textContent = text;
}
function updateButtons() {
  const on = !!S.wChar;
  $('btn-connect').hidden = on;
  $('btn-disconnect').hidden = !on;
  for (const id of ['btn-read', 'btn-identify', 'btn-wtest', 'btn-raw', 'btn-save', 'opt-keepalive']) $(id).disabled = !on || (id !== 'opt-keepalive' && id !== 'btn-raw' && S.busy > 0);
}
function errText(e) {
  return (e && (e.message || e.name)) || String(e);
}
function clampInt(v, lo, hi, def) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : def;
}
function showExport() {
  const ta = $('export');
  ta.hidden = false;
  ta.value = exportText();
  ta.focus();
  ta.select();
}
function showNoBluetooth() {
  $('nobt').hidden = false;
  log('ERR', 'Este navegador no permite Web Bluetooth aquí. Usa Chrome o Edge en Windows/Mac/Android (ver aviso arriba).');
}

function init() {
  $('btn-connect').addEventListener('click', connect);
  $('btn-disconnect').addEventListener('click', disconnect);
  $('btn-identify').addEventListener('click', () => identify().catch((e) => log('ERR', e.message)));
  $('btn-read').addEventListener('click', () => readAll().catch((e) => log('ERR', e.message)));
  $('btn-raw').addEventListener('click', sendRaw);
  $('btn-wtest').addEventListener('click', () => writeTest().catch((e) => log('ERR', e.message)));
  $('opt-keepalive').addEventListener('change', (e) => (e.target.checked ? startKeepAlive() : stopKeepAlive()));
  $('opt-write').addEventListener('change', (e) => { S.writeMode = e.target.value; log('INFO', `Modo de escritura: ${e.target.value}`); });
  $('btn-clear').addEventListener('click', () => { $('log').innerHTML = ''; S.log = []; });
  $('btn-copy').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(exportText()); log('OK', 'Registro copiado al portapapeles.'); }
    catch { showExport(); log('INFO', 'No se pudo copiar automáticamente: el registro aparece en un cuadro de texto bajo el registro para copiarlo a mano.'); }
  });
  $('btn-show').addEventListener('click', showExport);
  $('btn-download').addEventListener('click', () => {
    const blob = new Blob([exportText()], { type: 'text/plain;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `dsp-diagnostico-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.txt`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  });
  $('btn-save').addEventListener('click', () => savePreset().catch((e) => log('ERR', e.message)));
  $('btn-mic').addEventListener('click', () => micTest().catch((e) => log('ERR', e.message)));
  document.querySelectorAll('.tabbar button').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));
  document.addEventListener('click', (e) => { const g = e.target.closest('[data-go]'); if (g) showTab(g.dataset.go); });
  // Recordar las opciones de la pestaña Ajustes
  for (const id of ['opt-autoread', 'opt-autoconn']) {
    try { const v = localStorage.getItem(`dsp-web:${id}`); if (v != null) $(id).checked = v === '1'; } catch { /* nada */ }
    $(id).addEventListener('change', (e) => { try { localStorage.setItem(`dsp-web:${id}`, e.target.checked ? '1' : '0'); } catch { /* nada */ } });
  }
  bindControls();
  if (!navigator.bluetooth) $('nobt').hidden = false;
  let tab = 'home';
  try { tab = localStorage.getItem('dsp-web:tab') || 'home'; } catch { /* nada */ }
  showTab(['home', 'eq', 'out', 'set'].includes(tab) ? tab : 'home');
  updateButtons();
  renderAll(); renderUI();
  autoReconnect();
  log('INFO', 'Listo. Enciende el DSP, acércate y pulsa "Conectar". Cierra la app del móvil si está conectada al DSP.');
}

init();
