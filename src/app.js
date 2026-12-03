// Herramienta de diagnóstico y control BLE para el DSP LD8A10P.
// Se empaqueta en un único HTML con build.mjs (las líneas import/export se eliminan).
import { MODELS } from './models.js';
import {
  BLE, BROADCAST_ADDR, CMD, XOVER_TYPES, INPUT_SOURCES,
  buildFrame, FrameAssembler, chunk, cmd, decode, toHex,
} from './protocol.js';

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
  renderControl();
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
  renderAll();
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
  renderAll(); renderControl();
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

let volTimer = null;
function onVolInput(e) {
  const v = +e.target.value;
  $('vol-val').textContent = fmtDb(v);
  clearTimeout(volTimer);
  volTimer = setTimeout(() => setMaster({ gainDb: v }), 350); // como la app: agrupa los cambios del deslizador
}
async function setMaster(change) {
  const m = { ...S.state.master, ...change };
  const label = change.mute !== undefined ? `Volumen maestro: ${m.mute ? 'silenciar' : 'quitar silencio'}` : `Volumen maestro ${fmtDb(m.gainDb)}`;
  if (await sendSet(cmd.masterVolSet(S.proId, m), label)) S.state.master = m;
  renderAll(); renderControl();
}

function readXoverRow(kind, ch) {
  const row = document.querySelector(`[data-xo="${kind}"][data-ch="${ch}"]`);
  const fc = clampInt(row.querySelector('.xo-fc').value, 20, 20000, 20);
  return { fc, type: +row.querySelector('.xo-type').value, bypass: !row.querySelector('.xo-on').checked };
}
async function onXoverChange(e) {
  const row = e.target.closest('[data-xo]');
  const kind = row.dataset.xo, ch = +row.dataset.ch;
  const v = readXoverRow(kind, ch);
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
  renderAll(); renderControl();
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
  renderAll(); renderControl();
}

async function savePreset() {
  const pi = S.state.presetInfo;
  if (!pi) return;
  const p = S.state.presets?.find((x) => x.index === pi.current);
  const name = (p?.name || String(pi.current + 1)).trim();
  if (!confirm(`Se guardará la configuración actual en el preset ${pi.current + 1} ("${name}"), sobrescribiéndolo. ¿Continuar?`)) return;
  await sendSet(cmd.presetSave(S.proId, pi.current, name), `Guardar preset ${pi.current + 1}`);
}

function renderControl() {
  const el = $('control');
  const st = S.state;
  if (!S.wChar || !st.master) { el.innerHTML = ''; return; }
  const m = st.master;
  const typeOpts = (sel) => XOVER_TYPES.map((t, i) => `<option value="${i}"${i === sel ? ' selected' : ''}>${esc(t.replace(' dB/oct', ''))}</option>`).join('');
  const xoBlock = (kind, ch) => {
    const f = st[kind]?.[ch];
    if (!f) return '';
    return `<div class="xo" data-xo="${kind}" data-ch="${ch}">
      <span class="xo-name">${kind === 'hpf' ? 'Paso alto' : 'Paso bajo'}</span>
      <label><input type="checkbox" class="xo-on"${f.bypass ? '' : ' checked'}> Activo</label>
      <label><input type="number" class="xo-fc" min="20" max="20000" step="1" inputmode="numeric" value="${f.fc}"> Hz</label>
      <select class="xo-type">${typeOpts(f.type)}</select></div>`;
  };
  const n = Math.max(st.hpf?.length || 0, st.lpf?.length || 0);
  const rows = Array.from({ length: n }, (_, i) => {
    const om = st.outModes?.[i];
    const mode = om ? `${SPK[om.spk] ?? 'spk ' + om.spk}${om.side ? ' ' + (SIDE[om.side] ?? '') : ''}` : '';
    return `<div class="out-ctl"><div class="out-h">Salida ${i + 1} <span class="muted">${esc(mode)}</span></div>${xoBlock('hpf', i)}${xoBlock('lpf', i)}</div>`;
  }).join('');
  const unprotected = (st.outModes || []).some((om, i) => om.spk === 4 && st.hpf?.[i]?.bypass);
  const pi = st.presetInfo;
  el.innerHTML = `
  <section class="card ctl-card">
    <h3>Control</h3>
    <p class="note">Cada cambio se envía al DSP al momento y se confirma en el registro. Baja el volumen del equipo antes de tocar los filtros.</p>
    <div class="vol-row">
      <span>Volumen maestro <b id="vol-val">${fmtDb(m.gainDb)}</b></span>
      <input type="range" id="vol" min="-60" max="0" step="1" value="${Math.round(m.gainDb)}" aria-label="Volumen maestro">
      <button id="btn-mute">${m.mute ? 'Quitar silencio' : 'Silenciar'}</button>
    </div>
    ${unprotected ? `<div class="row" style="margin-bottom:12px"><button id="btn-protect" class="primary">Proteger agudos (paso alto ${fmtHz(TWEETER_HPF)})</button></div>` : ''}
    <div class="out-grid">${rows}</div>
    ${pi ? `<div class="row" style="margin-top:12px"><button id="btn-save">Guardar en el preset ${pi.current + 1}</button>
      <span class="note">Úsalo si los cambios se pierden al apagar el DSP.</span></div>` : ''}
  </section>`;
  $('vol').addEventListener('input', onVolInput);
  $('btn-mute').addEventListener('click', () => setMaster({ mute: !S.state.master.mute }));
  $('btn-protect')?.addEventListener('click', () => protectTweeters().catch((e) => log('ERR', e.message)));
  $('btn-save')?.addEventListener('click', () => savePreset().catch((e) => log('ERR', e.message)));
  el.querySelectorAll('.xo input, .xo select').forEach((x) => x.addEventListener('change', (e) => onXoverChange(e).catch((er) => log('ERR', er.message))));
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
  if (st.eq && Object.keys(st.eq).length) {
    const blocks = Object.entries(st.eq).map(([ch, bands]) => {
      const active = bands.filter((b) => !b.bypass && b.gainDb !== 0);
      const rows = bands.map((b) => [b.band + 1, fmtHz(b.fc), fmtDb(b.gainDb), b.q, b.type, b.bypass ? 'sí' : '']);
      return `<details><summary>Salida ${+ch + 1} — ${active.length ? `${active.length} banda${active.length === 1 ? "" : "s"} modificada${active.length === 1 ? "" : "s"}` : 'plana'}</summary>${
        table(['Banda', 'Frecuencia', 'Ganancia', 'Q', 'Tipo', 'Bypass'], rows)}</details>`;
    });
    out.push(card('Ecualizador', blocks.join('')));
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
  for (const id of ['btn-read', 'btn-identify', 'btn-wtest', 'btn-raw', 'opt-keepalive']) $(id).disabled = !on || (id !== 'opt-keepalive' && id !== 'btn-raw' && S.busy > 0);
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
  if (!navigator.bluetooth) $('nobt').hidden = false;
  updateButtons();
  renderAll();
  log('INFO', 'Listo. Enciende el DSP, acércate y pulsa "Conectar". Cierra la app del móvil si está conectada al DSP.');
}

init();
