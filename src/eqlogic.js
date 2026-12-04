// Lógica del ecualizador (sin DOM): tipos de parlante, efecto "cuerda",
// capas general + por salida y presets de usuario.

// Límites de la app original: ganancia de banda ±15 dB (pasos de 0,1 dB).
export const EQ_MIN = -15;
export const EQ_MAX = 15;
export const GENERAL_LIMIT = 12; // la capa general se limita a ±12 dB

// Tipo de parlante de cada salida. `range` = bandas de EQ que se muestran y a las que
// se aplica el EQ general. Son rangos orientativos de cada tipo de parlante.
// `xo` = filtros sugeridos al elegir el tipo: [frecuencia Hz, tipo] o null (desactivado).
// Tipo 11 = Linkwitz-Riley 24 dB/oct. Son puntos de partida habituales, no valores exactos.
export const SPEAKER_TYPES = {
  tweeter: { name: 'Tweeter (agudos)', short: 'Tweeter', range: [2000, 20000], xo: { hpf: [3500, 11], lpf: null } },
  midhigh: { name: 'Medio-agudo', short: 'Medio-agudo', range: [1000, 20000], xo: { hpf: [500, 11], lpf: null } },
  mid: { name: 'Medio', short: 'Medio', range: [250, 8000], xo: { hpf: [250, 11], lpf: [3500, 11] } },
  midbass: { name: 'Medio-grave (puerta)', short: 'Medio-grave', range: [40, 5000], xo: { hpf: [80, 11], lpf: [3500, 11] } },
  full: { name: 'Rango completo', short: 'Completo', range: [20, 20000], xo: { hpf: [80, 11], lpf: null } },
  woofer: { name: 'Bajo (woofer)', short: 'Woofer', range: [25, 1000], xo: { hpf: [30, 11], lpf: [500, 11] } },
  sub: { name: 'Subwoofer', short: 'Subwoofer', range: [20, 250], xo: { hpf: [25, 11], lpf: [80, 11] } },
  none: { name: 'Sin usar', short: 'Sin usar', range: null, xo: null },
};

// Filtros sugeridos para un tipo, con la forma que usa hpfSet/lpfSet.
// Un filtro "desactivado" conserva la frecuencia y el tipo actuales (solo pone bypass).
export function suggestedFilters(type, cur = {}) {
  const xo = SPEAKER_TYPES[type]?.xo;
  if (!xo) return null;
  const mk = (sug, c, defFc) => (sug ? { fc: sug[0], type: sug[1], bypass: false } : { fc: c?.fc ?? defFc, type: c?.type ?? 11, bypass: true });
  return { hpf: mk(xo.hpf, cur.hpf, 20), lpf: mk(xo.lpf, cur.lpf, 20000) };
}
export const sameFilter = (a, b) => !!a && !!b && a.bypass === b.bypass && (a.bypass || (a.fc === b.fc && a.type === b.type));

// Ganancia común: la ganancia final de cada salida = propia + común (límites del DSP).
export const GAIN_MIN = -60;
export const GAIN_MAX = 6;
export const OFFSET_MIN = -30;
export const OFFSET_MAX = 6;
export const finalChannelGain = (own, offset) => Math.round(clamp(own + offset, GAIN_MIN, GAIN_MAX) * 10) / 10;

// Código `spk` del DSP (OUTMODE) → tipo por defecto.
const SPK_TO_TYPE = { 0: 'none', 1: 'woofer', 2: 'mid', 3: 'midbass', 4: 'tweeter', 6: 'midhigh', 7: 'full', 8: 'sub' };
export const defaultSpeakerType = (spk) => SPK_TO_TYPE[spk] || 'full';

export const inRange = (type, fc) => {
  const r = SPEAKER_TYPES[type]?.range;
  return !!r && fc >= r[0] && fc <= r[1];
};

const round1 = (v) => Math.round(v * 10) / 10;
export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// Peso del efecto "cuerda" a `d` bandas de distancia. width = bandas a cada lado (0 = solo una).
export function stringWeight(d, width) {
  if (d === 0) return 1;
  if (!width || d > width) return 0;
  return Math.cos((d / (width + 1)) * (Math.PI / 2)) ** 2; // cae suave hasta 0
}

// Arrastre: parte de `start` (ganancias al empezar), mueve la banda `idx` a `target`
// y tira de las vecinas. `allowed[i]` = la banda i se puede tocar.
export function dragCurve(start, idx, target, width, lo, hi, allowed) {
  const delta = target - start[idx];
  return start.map((g, i) => {
    if (allowed && !allowed[i]) return g;
    const w = stringWeight(Math.abs(i - idx), width);
    return w ? round1(clamp(g + delta * w, lo, hi)) : g;
  });
}

// Ganancia final de una banda = propia de la salida + general (si la banda está en su rango).
export function finalGain(own, general, type, fc) {
  return round1(clamp(own + (inRange(type, fc) ? general : 0), EQ_MIN, EQ_MAX));
}
// Al leer del DSP solo se conoce la final: la capa propia es lo que queda al quitar la general.
export function ownFromFinal(final, general, type, fc) {
  return round1(final - (inRange(type, fc) ? general : 0));
}

// Curvas de partida para el EQ general (31 bandas ISO).
const FREQS31 = [20, 25, 31, 40, 50, 63, 80, 100, 125, 160, 200, 250, 315, 400, 500, 630, 800, 1000, 1250, 1600, 2000, 2500, 3150, 4000, 5000, 6300, 8000, 10000, 12500, 16000, 20000];
const curve = (fn) => FREQS31.map((f) => round1(fn(Math.log10(f))));
const bump = (x, c, w, g) => g * Math.exp(-(((x - c) / w) ** 2));
export const STARTER_CURVES = {
  flat: { name: 'Plano', gains: FREQS31.map(() => 0) },
  // Punto de partida para muchos géneros en un auto: graves firmes sin inflar, sin "caja" en
  // 160–250 Hz, presencia suave (menos dureza en 3 kHz) y un poco de aire arriba.
  versatile: { name: 'Versátil (auto)', gains: curve((x) => 2.5 / (1 + Math.exp((x - 1.9) / 0.06)) - bump(x, 2.25, 0.12, 2) - bump(x, 3.5, 0.12, 1.5) + bump(x, 4.1, 0.12, 1)) },
  loudness: { name: 'Loudness suave', gains: curve((x) => bump(x, 1.7, 0.35, 4) + bump(x, 4.1, 0.3, 2.5)) },
  vocal: { name: 'Voces claras', gains: curve((x) => bump(x, 3.4, 0.25, 3) - bump(x, 2.4, 0.25, 1.5)) },
  bass: { name: 'Más graves', gains: curve((x) => bump(x, 1.75, 0.3, 5)) },
  soft: { name: 'Menos brillo', gains: curve((x) => -bump(x, 3.9, 0.35, 3)) },
};

// Curvas para el ajuste propio de una salida, según su tipo de parlante. Son retoques suaves
// (como mucho ±3,5 dB) pensados como punto de partida; fuera del rango del tipo quedan en 0.
export const FREQS = FREQS31;
const CH = {
  flat: ['Plano', () => 0],
  smooth: ['Suave (menos fatiga)', (x) => -bump(x, 3.6, 0.18, 2.5)],
  air: ['Más aire', (x) => bump(x, 4.15, 0.15, 2.5)],
  sib: ['Menos sibilancia', (x) => -bump(x, 3.85, 0.08, 3.5)],
  punch: ['Más pegada', (x) => bump(x, 2.0, 0.1, 3)],
  boom: ['Menos retumbe', (x) => -bump(x, 2.2, 0.12, 3)],
  vocal: ['Voces claras', (x) => -bump(x, 2.5, 0.12, 2) + bump(x, 3.3, 0.15, 1.5)],
  warm: ['Más cálido', (x) => bump(x, 2.3, 0.15, 2)],
  rearfill: ['Atrás discreto (relleno)', (x) => -bump(x, 3.6, 0.3, 3)],
  lessbass: ['Menos graves', (x) => -3.5 / (1 + Math.exp((x - 2.1) / 0.06))],
  subnat: ['Natural (orgánico)', (x) => bump(x, 1.8, 0.12, 2)],
  subdeep: ['Profundo', (x) => bump(x, 1.6, 0.1, 3)],
  subcabin: ['Menos retumbe de cabina', (x) => -bump(x, 1.8, 0.08, 3)],
};
const CH_BY_TYPE = {
  tweeter: ['flat', 'smooth', 'air', 'sib'],
  midhigh: ['flat', 'smooth', 'vocal', 'air'],
  mid: ['flat', 'vocal', 'warm', 'smooth'],
  midbass: ['flat', 'punch', 'boom', 'vocal', 'warm'],
  full: ['flat', 'rearfill', 'lessbass', 'vocal', 'warm'],
  woofer: ['flat', 'punch', 'boom', 'warm'],
  sub: ['flat', 'subnat', 'subdeep', 'subcabin'],
};
// Curvas sugeridas para un tipo: [{ key, name, fcs, gains }] sobre las 31 bandas ISO.
export function channelCurves(type) {
  return (CH_BY_TYPE[type] || []).map((key) => {
    const [name, fn] = CH[key];
    return { key, name, fcs: FREQS31, gains: FREQS31.map((f) => (inRange(type, f) ? round1(fn(Math.log10(f))) + 0 : 0)) };
  });
}

// Instantánea de la configuración para los presets de usuario (sin el volumen maestro).
export const PRESET_VERSION = 1;
export function makeSnapshot({ name, model, proId, outputs, types, general, eq, hpf, lpf, gains, delays, fade }) {
  return {
    format: 'dsp-web-preset', version: PRESET_VERSION, name, model, proId,
    date: new Date().toISOString(), outputs, types, general, ...(fade ? { fade: { x: fade.x, y: fade.y } } : {}),
    channels: Array.from({ length: outputs }, (_, ch) => ({
      eq: (eq?.[ch] || []).map((b) => ({ fc: b.fc, gainDb: b.gainDb, q: b.q, type: b.type, bypass: b.bypass })),
      hpf: hpf?.[ch] ? { fc: hpf[ch].fc, type: hpf[ch].type, bypass: hpf[ch].bypass } : null,
      lpf: lpf?.[ch] ? { fc: lpf[ch].fc, type: lpf[ch].type, bypass: lpf[ch].bypass } : null,
      gain: gains?.[ch] ? { gainDb: gains[ch].gainDb, mute: gains[ch].mute, phase180: gains[ch].phase180 } : null,
      delay: delays?.[ch] ? { ms: delays[ch].ms, bypass: delays[ch].bypass } : null,
    })),
  };
}

// Valida un preset importado. Devuelve un mensaje de error o null.
export function checkSnapshot(p, proId, outputs) {
  if (!p || p.format !== 'dsp-web-preset') return 'No es un preset de esta web.';
  if (p.version > PRESET_VERSION) return 'El preset es de una versión más nueva de la web.';
  if (proId != null && p.proId != null && p.proId !== proId) return `El preset es de otro modelo (${p.model || p.proId}).`;
  if (!Array.isArray(p.channels) || p.channels.length !== outputs) return `El preset tiene ${p.channels?.length} salidas y el DSP ${outputs}.`;
  for (const c of p.channels) {
    for (const b of c.eq || []) if (!(b.gainDb >= EQ_MIN && b.gainDb <= EQ_MAX && b.fc >= 20 && b.fc <= 20000)) return 'Valores de EQ fuera de rango.';
    for (const f of [c.hpf, c.lpf]) if (f && !(f.fc >= 20 && f.fc <= 20000 && f.type >= 0 && f.type <= 13)) return 'Valores de filtro fuera de rango.';
    if (c.gain && !(c.gain.gainDb >= -60 && c.gain.gainDb <= 6)) return 'Ganancia fuera de rango.';
    if (c.delay && !(c.delay.ms >= 0 && c.delay.ms <= 650)) return 'Retardo fuera de rango.';
  }
  return null;
}
