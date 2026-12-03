// Pruebas de la ecualización automática (node test/autoeq.test.mjs)
import assert from 'node:assert/strict';
import { pinkNoise, wavBytes, bandLevels, targetCurve, proposeCorrection, averageDb, CORR_MIN, CORR_MAX } from '../src/autoeq.js';

const FCS = [20, 25, 31, 40, 50, 63, 80, 100, 125, 160, 200, 250, 315, 400, 500, 630, 800, 1000, 1250, 1600, 2000, 2500, 3150, 4000, 5000, 6300, 8000, 10000, 12500, 16000, 20000];

// FFT radix 2 (solo para la prueba)
function fftPower(x) {
  const n = x.length, re = Float64Array.from(x), im = new Float64Array(n);
  for (let i = 1, j = 0; i < n; i++) {
    let b = n >> 1; for (; j & b; b >>= 1) j ^= b; j ^= b;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const a = (-2 * Math.PI) / len, wr = Math.cos(a), wi = Math.sin(a);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const ur = re[i + k], ui = im[i + k];
        const vr = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci, vi = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr;
        re[i + k] = ur + vr; im[i + k] = ui + vi; re[i + k + len / 2] = ur - vr; im[i + k + len / 2] = ui - vi;
        [cr, ci] = [cr * wr - ci * wi, cr * wi + ci * wr];
      }
    }
  }
  return Array.from({ length: n / 2 }, (_, k) => re[k] * re[k] + im[k] * im[k]);
}

// 1) El ruido rosa da el mismo nivel en todas las bandas de tercio de octava (±1,5 dB, 63 Hz–16 kHz)
{
  const rate = 48000, N = 65536, segs = 12;
  const x = pinkNoise(N * segs, 7);
  const acc = new Float64Array(N / 2);
  for (let s = 0; s < segs; s++) fftPower(x.subarray(s * N, (s + 1) * N)).forEach((p, k) => { acc[k] += p / segs; });
  const lv = bandLevels(acc, rate / N, FCS);
  const sel = FCS.map((f, i) => (f >= 63 && f <= 16000 ? lv[i] : null)).filter((v) => v != null);
  const mean = sel.reduce((a, b) => a + b, 0) / sel.length;
  const dev = Math.max(...sel.map((v) => Math.abs(v - mean)));
  assert.ok(dev < 1.5, `ruido rosa no plano: desviación ${dev.toFixed(2)} dB`);
  console.log(`Ruido rosa: desviación máxima por banda ${dev.toFixed(2)} dB`);
}

// 2) WAV válido
{
  const w = wavBytes(new Float32Array([0, 0.5, -0.5, 1]), 44100, 0.5);
  assert.equal(String.fromCharCode(...w.slice(0, 4)), 'RIFF');
  assert.equal(w.length, 44 + 8);
  assert.equal(new DataView(w.buffer).getInt16(44 + 2, true), Math.round(0.25 * 32767));
}

// 3) Propuesta: un pico de +6 dB en 125 Hz y un hueco de -10 dB en 2,5 kHz sobre la curva objetivo
{
  const tgt = targetCurve('car', FCS);
  const meas = tgt.map((t, i) => t + 20 + (FCS[i] === 125 ? 6 : 0) + (FCS[i] === 2500 ? -10 : 0));
  const p = proposeCorrection({ fcs: FCS, meas, current: Array(31).fill(0), target: 'car' });
  const at = (f) => p.gains[FCS.indexOf(f)];
  assert.equal(at(125), -6);
  assert.equal(at(2500), CORR_MAX, 'el realce queda limitado');
  assert.equal(at(1000), 0);
  assert.equal(at(20), 0, 'fuera del rango medible no se corrige');
  assert.equal(at(16000), 0);
  assert.ok(p.gains.every((g) => g >= CORR_MIN && g <= CORR_MAX));
}

// 4) Con el EQ general ya aplicado, la nueva propuesta parte de la respuesta del sistema sin él
{
  const tgt = targetCurve('flat', FCS);
  const current = Array(31).fill(0); current[FCS.indexOf(125)] = -6;
  const meas = tgt.map((t, i) => t + (FCS[i] === 125 ? 6 : 0) + current[i]); // pico ya corregido
  const p = proposeCorrection({ fcs: FCS, meas, current, target: 'flat' });
  assert.equal(p.gains[FCS.indexOf(125)], -6, 'mantiene la corrección que ya funciona');
}

// 5) Bandas con poco margen sobre el ruido de fondo no se tocan
{
  const meas = Array(31).fill(-40), noise = Array(31).fill(-80);
  meas[FCS.indexOf(63)] = -30; noise[FCS.indexOf(63)] = -35; // solo 5 dB de margen
  const current = Array(31).fill(0); current[FCS.indexOf(63)] = 2;
  const p = proposeCorrection({ fcs: FCS, meas, noise, current, target: 'flat' });
  assert.equal(p.gains[FCS.indexOf(63)], 2);
  assert.equal(p.valid[FCS.indexOf(63)], false);
}

// 6) Promedio de mediciones
assert.deepEqual(averageDb([[0, 2], [2, 4]]), [1, 3]);

console.log('OK: ecualización automática');
