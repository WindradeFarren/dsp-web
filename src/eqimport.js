// Importar y exportar ecualizaciones en formatos populares (sin DOM).
//  - Equalizer APO / REW / AutoEq paramétrico: "Filter 1: ON PK Fc 100 Hz Gain -3 dB Q 1.41"
//  - GraphicEQ (Equalizer APO, AutoEq, Wavelet): "GraphicEQ: 20 -1.5; 25 -1.2; ..."
//  - CSV o texto con dos columnas: frecuencia y ganancia (también CSV de AutoEq con encabezado)
//  - JSON de esta app
// Todo se convierte a la ganancia de cada una de las bandas fijas del DSP.

// Interpolación lineal en dB sobre frecuencia logarítmica.
export function interpLog(points, f) {
  if (!points.length) return 0;
  if (f <= points[0][0]) return points[0][1];
  const last = points[points.length - 1];
  if (f >= last[0]) return last[1];
  let i = 1;
  while (points[i][0] < f) i++;
  const [f0, g0] = points[i - 1], [f1, g1] = points[i];
  return f1 === f0 ? g1 : g0 + ((g1 - g0) * Math.log(f / f0)) / Math.log(f1 / f0);
}

// Respuesta (dB) de un filtro biquad del "Audio EQ Cookbook" (R. Bristow-Johnson) en la frecuencia f.
export function biquadDb(type, fc, gain, q, f, fs = 48000) {
  const A = 10 ** (gain / 40), w0 = (2 * Math.PI * fc) / fs, c = Math.cos(w0), al = Math.sin(w0) / (2 * q), sa = 2 * Math.sqrt(A) * al;
  let b, a;
  if (type === 'PK') {
    b = [1 + al * A, -2 * c, 1 - al * A]; a = [1 + al / A, -2 * c, 1 - al / A];
  } else if (type === 'LS') {
    b = [A * (A + 1 - (A - 1) * c + sa), 2 * A * (A - 1 - (A + 1) * c), A * (A + 1 - (A - 1) * c - sa)];
    a = [A + 1 + (A - 1) * c + sa, -2 * (A - 1 + (A + 1) * c), A + 1 + (A - 1) * c - sa];
  } else if (type === 'HS') {
    b = [A * (A + 1 + (A - 1) * c + sa), -2 * A * (A - 1 + (A + 1) * c), A * (A + 1 + (A - 1) * c - sa)];
    a = [A + 1 - (A - 1) * c + sa, 2 * (A - 1 - (A + 1) * c), A + 1 - (A - 1) * c - sa];
  } else return 0;
  const w = (2 * Math.PI * f) / fs;
  const ev = (k) => {
    const re = k[0] + k[1] * Math.cos(w) + k[2] * Math.cos(2 * w), im = -(k[1] * Math.sin(w) + k[2] * Math.sin(2 * w));
    return re * re + im * im;
  };
  return 10 * Math.log10(ev(b) / ev(a));
}

const num = (s) => parseFloat(String(s).replace(',', '.'));

// Devuelve { gains, kind, notes } con una ganancia por cada frecuencia de `fcs`.
export function parseEqText(text, fcs, limit = 12) {
  const t = String(text || '').replace(/^﻿/, '').trim();
  if (!t) throw new Error('El archivo está vacío.');
  const notes = [];
  let kind, raw;

  // JSON de esta app (ecualización suelta o preset completo)
  if (/^[{[]/.test(t)) {
    let j;
    try { j = JSON.parse(t); } catch { throw new Error('El JSON no es válido.'); }
    const g = j?.format === 'dsp-web-preset' ? j.general : j?.gains;
    if (!Array.isArray(g) || !g.length) throw new Error('El JSON no contiene una ecualización.');
    const f = Array.isArray(j.fcs) && j.fcs.length === g.length ? j.fcs : g.length === fcs.length ? fcs : null;
    if (!f) throw new Error('El JSON no indica las frecuencias de sus bandas.');
    raw = fcs.map((x) => interpLog(f.map((fi, i) => [fi, +g[i] || 0]), x));
    kind = 'JSON de esta app';
  }

  // GraphicEQ
  const ge = !raw && t.match(/GraphicEQ\s*:\s*([^\n\r]+)/i);
  if (ge) {
    const pts = ge[1].split(';').map((p) => p.trim().split(/\s+/).map(num)).filter((p) => p.length >= 2 && p.every(Number.isFinite) && p[0] > 0)
      .sort((x, y) => x[0] - y[0]);
    if (pts.length < 2) throw new Error('La línea GraphicEQ no tiene puntos válidos.');
    raw = fcs.map((f) => interpLog(pts, f));
    kind = 'GraphicEQ';
  }

  // Paramétrico (Equalizer APO / REW / AutoEq)
  if (!raw && /Filter\s*\d*\s*:/i.test(t)) {
    const re = /Filter\s*\d*\s*:\s*(ON|OFF)\s+([A-Za-z]+)(?:\s+(\d+)\s*dB)?\s+Fc\s+([\d.,]+)\s*(k?)Hz(?:\s+Gain\s+(-?[\d.,]+)\s*dB)?(?:\s+Q\s+([\d.,]+)|\s+BW\s+Oct\s+([\d.,]+))?/gi;
    const filters = [], skipped = new Set();
    let m;
    while ((m = re.exec(t))) {
      if (m[1].toUpperCase() === 'OFF') continue;
      const ty = m[2].toUpperCase();
      const type = ['PK', 'PEQ', 'MODAL'].includes(ty) ? 'PK' : ['LS', 'LSC', 'LSQ'].includes(ty) ? 'LS' : ['HS', 'HSC', 'HSQ'].includes(ty) ? 'HS' : null;
      if (!type) { skipped.add(ty); continue; }
      const fc = num(m[4]) * (m[5] ? 1000 : 1), gain = m[6] != null ? num(m[6]) : 0;
      let q = m[7] != null ? num(m[7]) : type === 'PK' ? 1.41 : 0.707;
      if (m[8] != null) { const p = 2 ** num(m[8]); q = Math.sqrt(p) / (p - 1); }
      if (Number.isFinite(fc) && fc > 0 && Number.isFinite(gain) && q > 0) filters.push({ type, fc, gain, q });
    }
    if (skipped.size) notes.push(`Se ignoraron filtros que no son de ecualización: ${[...skipped].join(', ')}.`);
    if (!filters.length) throw new Error('No se encontraron filtros paramétricos válidos.');
    raw = fcs.map((f) => filters.reduce((s, x) => s + biquadDb(x.type, x.fc, x.gain, x.q, f), 0));
    kind = `paramétrico (${filters.length} filtros)`;
    const pre = t.match(/Preamp\s*:\s*(-?[\d.,]+)\s*dB/i);
    if (pre) notes.push(`El archivo pide un preamplificador de ${num(pre[1])} dB para no saturar; aquí no se aplica: si suena saturado, baja el volumen o la ganancia.`);
  }

  // CSV / dos columnas
  if (!raw) {
    const lines = t.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !/^[#;/]/.test(l));
    let fi = 0, gi = 1;
    const head = lines[0] && /[a-z]/i.test(lines[0]) ? lines[0].toLowerCase().split(/[,;\t]/).map((s) => s.trim()) : null;
    if (head) {
      const find = (...names) => names.map((n) => head.indexOf(n)).find((i) => i >= 0);
      fi = find('frequency', 'freq', 'hz', 'f') ?? 0;
      gi = find('equalization', 'fixed_band_eq', 'parametric_eq', 'gain', 'db', 'eq') ?? (fi === 0 ? 1 : 0);
    }
    const pts = lines.slice(head ? 1 : 0).map((l) => l.split(/[,;\t]|\s+/).filter(Boolean)).map((c) => [num(c[fi]), num(c[gi])])
      .filter((p) => p.every(Number.isFinite) && p[0] > 0).sort((x, y) => x[0] - y[0]);
    if (pts.length < 2) throw new Error('No se reconoce el formato. Se admiten: Equalizer APO/REW (Filter…), GraphicEQ, CSV de frecuencia y ganancia, y JSON de esta app.');
    raw = fcs.map((f) => interpLog(pts, f));
    kind = `tabla de ${pts.length} puntos`;
  }

  let clipped = 0;
  const gains = raw.map((g) => {
    const v = Math.round(Math.max(-limit, Math.min(limit, g)) * 10) / 10 || 0;
    if (Math.abs(g) > limit + 0.05) clipped++;
    return v;
  });
  if (clipped) notes.push(`${clipped} bandas pasaban de ±${limit} dB y se limitaron.`);
  return { gains, kind, notes };
}

// Exporta en formato GraphicEQ (lo leen Equalizer APO, Wavelet, AutoEq y esta app).
export function toGraphicEq(fcs, gains) {
  return `GraphicEQ: ${fcs.map((f, i) => `${f} ${Math.round((gains[i] || 0) * 10) / 10}`).join('; ')}`;
}
