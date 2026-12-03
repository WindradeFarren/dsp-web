// Ecualización automática con el micrófono del teléfono (sin DOM).
// Ruido rosa -> medición por tercios de octava -> comparación con una curva objetivo
// -> propuesta para la capa general del EQ.

// Ruido rosa (filtro de Paul Kellet). Determinista con `seed` para poder probarlo.
export function pinkNoise(n, seed = 1) {
  let s = seed >>> 0 || 1;
  const rnd = () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296 * 2 - 1; };
  const out = new Float32Array(n);
  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
  for (let i = 0; i < n; i++) {
    const w = rnd();
    b0 = 0.99886 * b0 + w * 0.0555179; b1 = 0.99332 * b1 + w * 0.0750759;
    b2 = 0.969 * b2 + w * 0.153852; b3 = 0.8665 * b3 + w * 0.3104856;
    b4 = 0.55 * b4 + w * 0.5329522; b5 = -0.7616 * b5 - w * 0.016898;
    out[i] = b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362;
    b6 = w * 0.115926;
  }
  let peak = 0;
  for (const v of out) peak = Math.max(peak, Math.abs(v));
  for (let i = 0; i < n; i++) out[i] /= peak; // pico = 0 dBFS; el volumen se ajusta al reproducir
  return out;
}

// WAV PCM 16 bits mono.
export function wavBytes(samples, rate, gain = 1) {
  const n = samples.length, buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
  const str = (o, t) => [...t].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); str(8, 'WAVE'); str(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.max(-32767, Math.min(32767, Math.round(samples[i] * gain * 32767))), true);
  return new Uint8Array(buf);
}

// Nivel (dB) de cada banda de tercio de octava a partir de la potencia media por bin de una FFT.
// Con ruido rosa y un sistema plano, todas las bandas dan el mismo nivel.
export function bandLevels(power, binHz, fcs) {
  return fcs.map((fc) => {
    const lo = fc / 2 ** (1 / 6), hi = fc * 2 ** (1 / 6);
    let sum = 0, cnt = 0;
    for (let k = Math.max(1, Math.ceil(lo / binHz)); k * binHz < hi && k < power.length; k++) { sum += power[k]; cnt++; }
    if (!cnt) { // banda más estrecha que un bin: se toma el bin más cercano
      const k = Math.round(fc / binHz);
      if (k < 1 || k >= power.length) return NaN;
      sum = power[k] * ((hi - lo) / binHz); cnt = 1;
    }
    return 10 * Math.log10(sum || 1e-20);
  });
}

// Curvas objetivo (dB relativos). En un auto suele sonar natural una subida de graves
// y una caída suave en agudos; "plana" es la referencia técnica.
const lerpLog = (f, pts) => {
  if (f <= pts[0][0]) return pts[0][1];
  for (let i = 1; i < pts.length; i++) {
    if (f <= pts[i][0]) {
      const [f0, g0] = pts[i - 1], [f1, g1] = pts[i];
      return g0 + ((g1 - g0) * Math.log(f / f0)) / Math.log(f1 / f0);
    }
  }
  return pts[pts.length - 1][1];
};
export const TARGETS = {
  car: { name: 'Auto (graves +6 dB)', pts: [[20, 6], [60, 6], [200, 0], [1000, 0], [20000, -4]] },
  bass: { name: 'Más graves (+9 dB)', pts: [[20, 9], [60, 9], [250, 0], [1000, 0], [20000, -4]] },
  flat: { name: 'Plana', pts: [[20, 0], [20000, 0]] },
};
export const targetCurve = (key, fcs) => fcs.map((f) => lerpLog(f, (TARGETS[key] || TARGETS.car).pts));

// Rango que el micrófono de un teléfono mide con algo de confianza.
export const MEAS_RANGE = [40, 12500];
export const CORR_MIN = -9; // los recortes pueden ser grandes...
export const CORR_MAX = 4; // ...los realces no: un hueco profundo no se arregla subiendo

const median = (a) => { const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

// meas: nivel medido por banda (dB) con el EQ general `current` ya aplicado.
// noise: nivel del ruido de fondo por banda (o null). Devuelve la nueva capa general propuesta.
export function proposeCorrection({ fcs, meas, noise = null, current, target = 'car', minSnr = 10 }) {
  const tgt = targetCurve(target, fcs);
  const raw = meas.map((m, i) => m - (current[i] || 0)); // respuesta del sistema sin el EQ general
  const valid = fcs.map((f, i) => f >= MEAS_RANGE[0] && f <= MEAS_RANGE[1] && Number.isFinite(meas[i])
    && (!noise || !Number.isFinite(noise[i]) || meas[i] - noise[i] >= minSnr));
  const ref = fcs.map((f, i) => (valid[i] && f >= 100 && f <= 5000 ? raw[i] - tgt[i] : NaN)).filter(Number.isFinite);
  if (ref.length < 3) return null;
  const k = median(ref); // nivel de referencia: la mitad de las bandas quedan arriba y la mitad abajo
  const level = raw.map((r) => r - k); // respuesta normalizada para graficar
  const gains = fcs.map((_, i) => {
    if (!valid[i]) return current[i] || 0;
    const g = tgt[i] - level[i];
    return Math.round(Math.max(CORR_MIN, Math.min(CORR_MAX, g)) * 2) / 2 || 0;
  });
  return { gains, level, target: tgt, valid, snrOk: valid.filter(Boolean).length };
}

// Promedio en dB de varias mediciones (posiciones distintas del teléfono).
export function averageDb(list) {
  if (!list.length) return null;
  return list[0].map((_, i) => list.reduce((s, m) => s + m[i], 0) / list.length);
}
