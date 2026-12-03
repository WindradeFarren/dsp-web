// Perfiles de subwoofer con parámetros seguros (que no lo calienten ni lo lleven a protección).
// Sin DOM. hpf: paso alto (subsónico) · lpf: paso bajo · eqMax: refuerzo máximo del EQ por encima
// del subsónico (por debajo no se permite refuerzo) · gainMax: ganancia máxima de la salida del DSP ·
// boosterMax: máximo del tono rápido "Subwoofer". Frecuencias en Hz, niveles en dB.

export const SUB_PROFILES = {
  'pioneer-ts-wx130ea': {
    name: 'Pioneer TS-WX130EA',
    desc: 'Subwoofer amplificado compacto para debajo del asiento (20 × 13 cm, amplificador integrado de baja potencia).',
    hpf: 35, lpf: 80, eqMax: 3, gainMax: -3, boosterMax: 0,
    tips: [
      'Selector de refuerzo de graves (bass boost) del sub en 0.',
      'Paso bajo (LPF) del propio sub en el máximo: ya filtra el DSP.',
      'Ganancia (level) del sub baja; súbela solo hasta que suene equilibrado.',
      'Deja aire alrededor del sub y revisa que la tierra esté firme.',
    ],
  },
};
export const CUSTOM_DEFAULT = { name: 'Personalizado', desc: 'Límites a tu medida.', hpf: 30, lpf: 80, eqMax: 4, gainMax: 0, boosterMax: 3, tips: [] };
// Rangos permitidos para el perfil personalizado.
export const CUSTOM_RANGE = { hpf: [15, 60], lpf: [40, 200], eqMax: [0, 12], gainMax: [-30, 6], boosterMax: [-6, 6] };

const clampR = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// Devuelve el perfil elegido (o null = sin límites). custom: valores guardados del personalizado.
export function subProfile(key, custom) {
  if (SUB_PROFILES[key]) return SUB_PROFILES[key];
  if (key !== 'custom') return null;
  const p = { ...CUSTOM_DEFAULT };
  for (const [k, [lo, hi]] of Object.entries(CUSTOM_RANGE)) {
    const v = Number(custom?.[k]);
    if (Number.isFinite(v)) p[k] = clampR(Math.round(v), lo, hi);
  }
  if (p.lpf <= p.hpf) p.lpf = Math.min(CUSTOM_RANGE.lpf[1], p.hpf + 20);
  return p;
}

// Refuerzo máximo permitido en una banda del EQ del sub.
export const eqCap = (p, fc) => (fc < p.hpf ? 0 : p.eqMax);

// Valores seguros para una salida de sub a partir de los actuales.
// cur: { eq: [{fc, gainDb}], gainDb, booster }. Devuelve lo que hay que enviar.
export function safeSubPlan(p, cur, xoType = 11) {
  return {
    hpf: { fc: p.hpf, type: xoType, bypass: false },
    lpf: { fc: p.lpf, type: xoType, bypass: false },
    eq: (cur.eq || []).map((b) => Math.min(b.gainDb, eqCap(p, b.fc))),
    gainDb: cur.gainDb == null ? null : Math.min(cur.gainDb, p.gainMax),
    booster: cur.booster == null ? null : Math.min(cur.booster, p.boosterMax),
  };
}
