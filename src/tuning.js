// Lógica sin DOM de la alineación temporal y del enlace izquierda/derecha.

// Velocidad del sonido a unos 20 °C: 343 m/s = 34,3 cm por milisegundo.
export const SOUND_CM_PER_MS = 34.3;
// Retardo máximo que ofrece la web (el DSP admite más, pero 20 ms ya son casi 7 m).
export const DELAY_MAX = 20;

export const msToCm = (ms) => Math.round(ms * SOUND_CM_PER_MS);
export const cmToMs = (cm) => Math.round((cm / SOUND_CM_PER_MS) * 100) / 100;

// Distancias (cm) de cada parlante a la cabeza del oyente → retardo de cada salida (ms).
// El parlante más lejano queda en 0 y los más cercanos se retrasan para que el sonido
// de todos llegue a la vez.
export function delaysFromDistances(dist) {
  const entries = Object.entries(dist).filter(([, d]) => Number.isFinite(d) && d > 0);
  if (!entries.length) return {};
  const far = Math.max(...entries.map(([, d]) => d));
  return Object.fromEntries(entries.map(([ch, d]) => [ch, Math.min(DELAY_MAX, cmToMs(far - d))]));
}

// Pares izquierda/derecha: misma posición (site) y mismo tipo de parlante, lado 1 (izq.) y 2 (der.).
// outModes: [{ ch, site, side, spk }] tal como lo da el DSP; typeOf(ch) → tipo en la web.
export function pairOutputs(outModes, typeOf) {
  const pairs = {};
  if (!Array.isArray(outModes)) return pairs;
  for (const l of outModes) {
    if (l.side !== 1 || typeOf(l.ch) === 'none' || pairs[l.ch] != null) continue;
    const r = outModes.find((o) => o.side === 2 && o.site === l.site && typeOf(o.ch) === typeOf(l.ch) && pairs[o.ch] == null);
    if (r) { pairs[l.ch] = r.ch; pairs[r.ch] = l.ch; }
  }
  return pairs;
}
