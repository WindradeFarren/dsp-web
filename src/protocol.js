// Protocolo BLE del DSP LD8A10P (reconstruido a partir de la app Android v5.4.6).
// Ver docs/PROTOCOLO.md para la descripción completa.

export const BLE = {
  SERVICE: 0xae30,
  CHAR_WRITE: 0xae01,   // escritura de comandos
  CHAR_NOTIFY: 0xae02,  // respuestas (notify)
  CHUNK: 20,            // la app original fragmenta en paquetes de 20 bytes
};

export const BROADCAST_ADDR = 0xffff;

export const CMD = {
  ACK: 0x0001,
  LINK_STATUS_GET: 0x0002,      // keep-alive
  DEV_INFO_GET: 0x0003,         // se envía a la dirección 0xFFFF
  DEV_INFO_SET: 0x0004,
  PASSWORD_GET: 0x0005,
  PASSWORD_SET: 0x0006,
  DEV_RESET: 0x0007,            // reset de fábrica

  PRESET_INFO_GET: 0x0101,
  PRESET_INFO_SET: 0x0102,
  PRESET_NAME_GET: 0x0103,
  PRESET_NAME_MULTI_GET: 0x0104,
  PRESET_SAVE: 0x0105,
  PRESET_LOAD: 0x0106,
  PRESET_DEL: 0x0107,
  PRESET_COPY: 0x0108,

  GAIN_GET: 0x0201, GAIN_MULTI_GET: 0x0202,
  GAIN_SET: 0x0301, GAIN_MULTI_SET: 0x0302,

  DELAY_GET: 0x0401, DELAY_MULTI_GET: 0x0402, DELAY_MODE_GET: 0x0403,
  DELAY_SET: 0x0501, DELAY_MULTI_SET: 0x0502, DELAY_MODE_SET: 0x0503, DELAY_BYPASS_SET: 0x0504,

  EQ_GET: 0x0601, EQ_MULTI_GET: 0x0602,
  EQ_SET: 0x0701, EQ_MULTI_SET: 0x0702, EQ_BYPASS_SET: 0x0703, EQ_RESET: 0x0704,

  HPF_GET: 0x0801, HPF_MULTI_GET: 0x0802,
  HPF_SET: 0x0901, HPF_MULTI_SET: 0x0902,

  LPF_GET: 0x0a01, LPF_MULTI_GET: 0x0a02,
  LPF_SET: 0x0b01, LPF_MULTI_SET: 0x0b02,

  OUTMODE_GET: 0x0c01, OUTMODE_MULTI_GET: 0x0c02,
  OUTMODE_SET: 0x0d01, OUTMODE_MULTI_SET: 0x0d02,

  BOOSTER_GET: 0x0e01, BOOSTER_MULTI_GET: 0x0e02,
  BOOSTER_SET: 0x0f01, BOOSTER_MULTI_SET: 0x0f02,

  MASTERVOL_GET: 0x1001, MASTERVOL_SET: 0x1101,
  REMOUT_GET: 0x1201, REMOUT_SET: 0x1301,
  NOISEGATE_GET: 0x1401, NOISEGATE_SET: 0x1501,
  INSRC_GET: 0x1601, INSRC_SET: 0x1701,
  MIX_GET: 0x1801, MIX_MULTI_GET: 0x1802,
  MIX_SET: 0x1901, MIX_MULTI_SET: 0x1902,
  SRC_ATTEN_GET: 0x1b01, SRC_ATTEN_SET: 0x1c01,
};

// Tipos de filtro HPF/LPF: el byte "Type" es el índice en esta lista.
export const XOVER_TYPES = [
  'Butterworth 6 dB/oct', 'Butterworth 12 dB/oct', 'Butterworth 18 dB/oct',
  'Butterworth 24 dB/oct', 'Butterworth 36 dB/oct', 'Butterworth 48 dB/oct',
  'Bessel 12 dB/oct', 'Bessel 24 dB/oct', 'Bessel 36 dB/oct', 'Bessel 48 dB/oct',
  'Linkwitz-Riley 12 dB/oct', 'Linkwitz-Riley 24 dB/oct',
  'Linkwitz-Riley 36 dB/oct', 'Linkwitz-Riley 48 dB/oct',
];

export const INPUT_SOURCES = {
  0: 'OFF', 1: 'HiLevel', 2: 'AUX', 3: 'Bluetooth', 4: 'Player',
  5: 'TypeC', 6: 'S/PDIF', 7: 'LowLevel', 8: 'COAX',
};

// ---------------------------------------------------------------------------
// Utilidades little-endian
// ---------------------------------------------------------------------------
const u16 = (v) => [v & 0xff, (v >> 8) & 0xff];
const s16 = (v) => u16(v & 0xffff);
const readU16 = (b, i) => b[i] | (b[i + 1] << 8);
const readS16 = (b, i) => { const v = readU16(b, i); return v & 0x8000 ? v - 0x10000 : v; };
const readS8 = (b, i) => (b[i] & 0x80 ? b[i] - 0x100 : b[i]);

// Checksum: complemento a dos (16 bits) de la suma de los bytes del payload.
export function checksum(payload) {
  let sum = 0;
  for (const b of payload) sum = (sum + (b & 0xff)) & 0xffff;
  return (-sum) & 0xffff;
}

// Trama: 55 FF | addr(LE16) | cmd(LE16) | len(LE16) | payload | chk(LE16)
export function buildFrame(addr, cmd, payload = []) {
  const p = Array.from(payload, (x) => x & 0xff);
  return Uint8Array.from([
    0x55, 0xff, ...u16(addr), ...u16(cmd), ...u16(p.length), ...p, ...u16(checksum(p)),
  ]);
}

export function parseFrame(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes);
  if (b.length < 10 || b[0] !== 0x55) throw new Error('Trama inválida');
  const len = readU16(b, 6);
  if (b.length < len + 10) throw new Error('Trama incompleta');
  const payload = b.slice(8, 8 + len);
  const chk = readU16(b, 8 + len);
  if (chk !== checksum(payload)) throw new Error('Checksum incorrecto');
  return { addr: readU16(b, 2), cmd: readU16(b, 4), payload, raw: b.slice(0, len + 10) };
}

// Reensamblador de notificaciones BLE (las respuestas llegan en trozos).
export class FrameAssembler {
  constructor(onFrame, onError = () => {}) {
    this.buf = [];
    this.onFrame = onFrame;
    this.onError = onError;
  }
  push(chunk) {
    for (const x of chunk) this.buf.push(x);
    for (;;) {
      const start = this.buf.indexOf(0x55);
      if (start < 0) { this.buf = []; return; }
      if (start > 0) this.buf.splice(0, start);
      if (this.buf.length < 8) return;
      const total = readU16(this.buf, 6) + 10;
      if (total > 2048) { this.buf.shift(); continue; }
      if (this.buf.length < total) return;
      const frame = this.buf.splice(0, total);
      try { this.onFrame(parseFrame(frame)); } catch (e) { this.onError(e, frame); }
    }
  }
}

export function chunk(frame, size = BLE.CHUNK) {
  const out = [];
  for (let i = 0; i < frame.length; i += size) out.push(frame.slice(i, i + size));
  return out;
}

// ---------------------------------------------------------------------------
// Constructores de comandos (addr = ProId del equipo, obtenido con devInfoGet)
// Unidades "de usuario": dB, Hz, ms. La conversión a enteros se hace aquí.
// ---------------------------------------------------------------------------
const db100 = (db) => s16(Math.round(db * 100));
const GROUP_OUT = 0; // la app siempre usa 0 (salidas)

export const cmd = {
  devInfoGet: () => buildFrame(BROADCAST_ADDR, CMD.DEV_INFO_GET),
  linkStatus: (a) => buildFrame(a, CMD.LINK_STATUS_GET),
  passwordGet: (a) => buildFrame(a, CMD.PASSWORD_GET),
  presetInfoGet: (a) => buildFrame(a, CMD.PRESET_INFO_GET),
  presetNamesGet: (a) => buildFrame(a, CMD.PRESET_NAME_MULTI_GET),
  presetLoad: (a, idx) => buildFrame(a, CMD.PRESET_LOAD, [idx]),
  presetSave: (a, idx, name) => {
    const bytes = new TextEncoder().encode(name.padEnd(20, ' ')).slice(0, 20);
    return buildFrame(a, CMD.PRESET_SAVE, [idx, ...bytes]);
  },
  presetDelete: (a, idx) => buildFrame(a, CMD.PRESET_DEL, [idx]),
  // Preset con el que arranca el equipo (🔶 deducido: PRESET_INFO_SET con un solo byte).
  presetStartupSet: (a, idx) => buildFrame(a, CMD.PRESET_INFO_SET, [idx]),

  masterVolGet: (a) => buildFrame(a, CMD.MASTERVOL_GET),
  masterVolSet: (a, { gainDb, mute = false, phase = 0 }) =>
    buildFrame(a, CMD.MASTERVOL_SET, [...db100(gainDb), mute ? 1 : 0, phase]),

  gainMultiGet: (a, outCount) => buildFrame(a, CMD.GAIN_MULTI_GET, [GROUP_OUT, outCount]),
  gainSet: (a, ch, { gainDb, mute = false, phase180 = false }) =>
    buildFrame(a, CMD.GAIN_SET, [GROUP_OUT, ch, ...db100(gainDb), mute ? 1 : 0, phase180 ? 1 : 0]),

  delayMultiGet: (a, outCount) => buildFrame(a, CMD.DELAY_MULTI_GET, [GROUP_OUT, outCount]),
  delaySet: (a, ch, { ms, bypass = false }) =>
    buildFrame(a, CMD.DELAY_SET, [GROUP_OUT, ch, ...u16(Math.round(ms * 100)), bypass ? 1 : 0]),

  eqMultiGet: (a, ch, bands) => buildFrame(a, CMD.EQ_MULTI_GET, [GROUP_OUT, ch, bands, 0]),
  eqSet: (a, ch, band, { fc, gainDb, q, type = 0, bypass = false }) =>
    buildFrame(a, CMD.EQ_SET, [
      GROUP_OUT, ch, band, 0, ...u16(fc), ...db100(gainDb), ...u16(Math.round(q * 100)),
      type, bypass ? 1 : 0,
    ]),
  // Todas las bandas de una salida en una trama: G, ch, n, 0, n × (fc, gain, q, type, bypass).
  // Misma estructura que la respuesta de EQ_MULTI_GET (AmFunBuild.ChEqMultiSet).
  eqMultiSet: (a, ch, bands) =>
    buildFrame(a, CMD.EQ_MULTI_SET, [
      GROUP_OUT, ch, bands.length, 0,
      ...bands.flatMap((b) => [...u16(b.fc), ...db100(b.gainDb), ...u16(Math.round(b.q * 100)), b.type || 0, b.bypass ? 1 : 0]),
    ]),
  eqReset: (a, ch) => buildFrame(a, CMD.EQ_RESET, [GROUP_OUT, ch]),
  // Bypass de todas las bandas de una salida: G, ch, n, n × bypass.
  eqBypassSet: (a, ch, n, bypass) => buildFrame(a, CMD.EQ_BYPASS_SET, [GROUP_OUT, ch, n, ...Array(n).fill(bypass ? 1 : 0)]),

  hpfMultiGet: (a, outCount) => buildFrame(a, CMD.HPF_MULTI_GET, [GROUP_OUT, outCount]),
  lpfMultiGet: (a, outCount) => buildFrame(a, CMD.LPF_MULTI_GET, [GROUP_OUT, outCount]),
  hpfSet: (a, ch, { fc, type, bypass = false }) =>
    buildFrame(a, CMD.HPF_SET, [GROUP_OUT, ch, ...u16(fc), type, bypass ? 1 : 0]),
  lpfSet: (a, ch, { fc, type, bypass = false }) =>
    buildFrame(a, CMD.LPF_SET, [GROUP_OUT, ch, ...u16(fc), type, bypass ? 1 : 0]),

  outModeMultiGet: (a, outCount) => buildFrame(a, CMD.OUTMODE_MULTI_GET, [outCount]),
  outModeSet: (a, ch, { site, side, spk }) => buildFrame(a, CMD.OUTMODE_SET, [ch, site, side, spk]),

  boosterMultiGet: (a) => buildFrame(a, CMD.BOOSTER_MULTI_GET),
  boosterSet: (a, idx, db) => buildFrame(a, CMD.BOOSTER_SET, [idx, ...s16(Math.round(db))]),

  inSrcGet: (a) => buildFrame(a, CMD.INSRC_GET),
  inSrcSet: (a, main, mix) => buildFrame(a, CMD.INSRC_SET, [main, mix]),
  srcAttenGet: (a) => buildFrame(a, CMD.SRC_ATTEN_GET),
  srcAttenSet: (a, v) => buildFrame(a, CMD.SRC_ATTEN_SET, [v]),

  mixMultiGet: (a) => buildFrame(a, CMD.MIX_MULTI_GET),
  mixSet: (a, ch, gains) => buildFrame(a, CMD.MIX_SET, [ch, gains.length, ...gains]),

  noiseGateGet: (a) => buildFrame(a, CMD.NOISEGATE_GET),
  noiseGateSet: (a, { thd, bypass = false }) =>
    buildFrame(a, CMD.NOISEGATE_SET, [...s16(thd), bypass ? 1 : 0]),

  remoteDelayGet: (a) => buildFrame(a, CMD.REMOUT_GET),
  remoteDelaySet: (a, { on, off }) => buildFrame(a, CMD.REMOUT_SET, [...u16(on), ...u16(off)]),
};

// ---------------------------------------------------------------------------
// Decodificadores de respuesta (reciben el payload, índices relativos al payload)
// ---------------------------------------------------------------------------
const latin = (bytes) => new TextDecoder().decode(bytes).replace(/\0/g, '').trim();

export const decode = {
  // Respuesta a los SET: 1 byte, 0 = correcto (confirmado con el equipo real).
  [CMD.ACK]: (p) => ({ code: p.length ? p[0] : 0 }),
  [CMD.DEV_INFO_GET]: (p) => ({
    // p[2] coincide con el contador de la cabecera de la respuesta (no es una dirección)
    proId: readU16(p, 0), seq: p[2],
    firmware: `${p[3]}.${p[4]}.${p[5]}`, date: `20${p[6]}-${p[7]}-${p[8]}`,
  }),
  [CMD.PASSWORD_GET]: (p) => ({ password: latin(p.slice(0, 8)) }),
  [CMD.PRESET_INFO_GET]: (p) => ({ startUp: p[0], current: p[1], validMask: readU16(p, 2) }),
  [CMD.PRESET_NAME_GET]: (p) => ({ index: p[0], name: latin(p.slice(1, 21)) }),
  [CMD.PRESET_NAME_MULTI_GET]: (p) => {
    const out = []; let i = 1;
    for (let n = 0; n < p[0]; n++, i += 21) out.push({ index: p[i], name: latin(p.slice(i + 1, i + 21)) });
    return { presets: out };
  },
  [CMD.MASTERVOL_GET]: (p) => ({ gainDb: readS16(p, 0) / 100, mute: !!p[2], phase: p[3] }),
  [CMD.GAIN_GET]: (p) => ({ ch: p[1], gainDb: readS16(p, 2) / 100, mute: !!p[4], phase180: !!p[5] }),
  [CMD.GAIN_MULTI_GET]: (p) => ({
    channels: Array.from({ length: p[1] }, (_, n) => {
      const i = 2 + n * 4;
      return { ch: n, gainDb: readS16(p, i) / 100, mute: !!p[i + 2], phase180: !!p[i + 3] };
    }),
  }),
  [CMD.DELAY_GET]: (p) => ({ ch: p[1], ms: readU16(p, 2) / 100, bypass: !!p[4] }),
  [CMD.DELAY_MULTI_GET]: (p) => ({
    channels: Array.from({ length: p[1] }, (_, n) => {
      const i = 2 + n * 3;
      return { ch: n, ms: readU16(p, i) / 100, bypass: !!p[i + 2] };
    }),
  }),
  [CMD.DELAY_MODE_GET]: (p) => ({ x: readS16(p, 2), y: readS16(p, 4), mode: p[6] }),
  [CMD.EQ_GET]: (p) => ({ ch: p[1], band: p[2], ...eqBand(p, 4) }),
  [CMD.EQ_MULTI_GET]: (p) => ({
    ch: p[1],
    bands: Array.from({ length: p[2] }, (_, n) => ({ band: n, ...eqBand(p, 4 + n * 8) })),
  }),
  // Nota: la app original decodifica mal HPF_GET individual (lee fc desde p[1]).
  // Aquí usamos la estructura coherente con LPF_GET.
  [CMD.HPF_GET]: (p) => ({ ch: p[1], ...xover(p, 2) }),
  [CMD.LPF_GET]: (p) => ({ ch: p[1], ...xover(p, 2) }),
  [CMD.HPF_MULTI_GET]: (p) => ({ channels: Array.from({ length: p[1] }, (_, n) => ({ ch: n, ...xover(p, 2 + n * 4) })) }),
  [CMD.LPF_MULTI_GET]: (p) => ({ channels: Array.from({ length: p[1] }, (_, n) => ({ ch: n, ...xover(p, 2 + n * 4) })) }),
  [CMD.OUTMODE_GET]: (p) => ({ ch: p[0], site: p[1], side: p[2], spk: p[3] }),
  [CMD.OUTMODE_MULTI_GET]: (p) => ({
    channels: Array.from({ length: p[0] }, (_, n) => {
      const i = 1 + n * 3;
      return { ch: n, site: p[i], side: p[i + 1], spk: p[i + 2] };
    }),
  }),
  [CMD.BOOSTER_GET]: (p) => ({ index: p[0], db: readS16(p, 1) }),
  [CMD.BOOSTER_MULTI_GET]: (p) => ({ bands: Array.from({ length: p[0] }, (_, n) => ({ index: n, db: readS16(p, 1 + n * 2) })) }),
  [CMD.INSRC_GET]: (p) => ({ main: p[0], mix: p[1] }),
  [CMD.SRC_ATTEN_GET]: (p) => ({ value: p[0] }),
  [CMD.MIX_GET]: (p) => ({ ch: p[0], gains: Array.from(p.slice(2, 2 + p[1])) }),
  [CMD.MIX_MULTI_GET]: (p) => {
    const outs = []; let i = 1;
    for (let o = 0; o < p[0]; o++) { const n = p[i++]; outs.push({ ch: o, gains: Array.from(p.slice(i, i + n)) }); i += n; }
    return { outputs: outs };
  },
  [CMD.NOISEGATE_GET]: (p) => ({ thd: readS16(p, 0), bypass: !!p[2] }),
  [CMD.REMOUT_GET]: (p) => ({ on: readU16(p, 0), off: readU16(p, 2) }),
};

function eqBand(p, i) {
  return { fc: readU16(p, i), gainDb: readS16(p, i + 2) / 100, q: readU16(p, i + 4) / 100, type: p[i + 6], bypass: !!p[i + 7] };
}
function xover(p, i) {
  return { fc: readU16(p, i), type: p[i + 2], typeName: XOVER_TYPES[p[i + 2]], bypass: !!p[i + 3] };
}

export const toHex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join(' ');
export { readS8 };
