// Lógica sin DOM del mapa del auto: medidas por tipo de vehículo, posición estimada de cada
// parlante, distancia a la cabeza del oyente y atenuación de balance (izq./der.) y fader
// (adelante/atrás). Unidades: cm. Vista desde arriba: x de izquierda a derecha, y desde el
// paragolpes delantero hacia atrás, z altura desde el piso.

// dash: tablero · front/rear: posición de la cabeza en la fila delantera/trasera ·
// cabinEnd: fin de la cabina · cargo: dónde suele ir el subwoofer.
export const CARS = {
  sedan: { name: 'Sedán', L: 470, W: 180, dash: 130, front: 215, rear: 295, cabinEnd: 335, sub: 'trunk' },
  hatch: { name: 'Hatchback', L: 410, W: 176, dash: 120, front: 200, rear: 280, cabinEnd: 360, sub: 'cargo' },
  pickup: { name: 'Pickup', L: 530, W: 185, dash: 135, front: 220, rear: 300, cabinEnd: 335, sub: 'seat' },
  suv: { name: 'Camioneta', L: 470, W: 188, dash: 130, front: 215, rear: 300, cabinEnd: 430, sub: 'cargo' },
  van: { name: 'Van', L: 500, W: 195, dash: 95, front: 165, rear: 265, cabinEnd: 470, sub: 'cargo' },
};
export const CAR_KEYS = Object.keys(CARS);
const HEAD_Z = 110;

// Cabeza del oyente. seat: 'driver' | 'passenger'; wheel: 'left' (volante a la izquierda) | 'right'.
export function headPos(car, seat = 'driver', wheel = 'left') {
  const c = CARS[car] || CARS.sedan;
  const left = (seat === 'driver') === (wheel === 'left');
  return { x: left ? c.W * 0.29 : c.W * 0.71, y: c.front, z: HEAD_Z };
}

// Posición estimada de un parlante según dónde lo declara el DSP (site 0 delantero, 1 trasero,
// 2 central, 3 subwoofer; side 1 izq., 2 der.) y el tipo de parlante elegido en la web.
export function speakerPos(car, om, type) {
  const c = CARS[car] || CARS.sedan;
  const side = om?.side === 1 ? -1 : om?.side === 2 ? 1 : 0;
  const xAt = (inset) => (side < 0 ? inset : side > 0 ? c.W - inset : c.W / 2);
  let site = om?.site;
  if (type === 'sub') site = 3;
  else if (site == null || site > 3) site = 0;
  if (site === 3) {
    const y = c.sub === 'seat' ? c.rear + 15 : c.sub === 'trunk' ? c.cabinEnd + 55 : Math.min(c.cabinEnd - 25, c.rear + 75);
    return { x: c.W / 2 + side * 28, y, z: 30 };
  }
  if (site === 2) return { x: c.W / 2, y: c.dash, z: 95 };
  if (site === 1) return { x: xAt(7), y: c.rear - 20, z: 45 };
  if (type === 'tweeter' || type === 'midhigh') return { x: xAt(type === 'tweeter' ? 20 : 30), y: c.dash + 8, z: 95 };
  return { x: xAt(7), y: c.front - 45, z: 40 };
}

export function distanceCm(a, b) {
  return Math.round(Math.hypot(a.x - b.x, a.y - b.y, (a.z ?? 0) - (b.z ?? 0)));
}

// Zona del fader en el plano: la cabina entera. Devuelve el rectángulo { x0, y0, x1, y1 }.
export function fadeArea(car) {
  const c = CARS[car] || CARS.sedan;
  return { x0: 10, x1: c.W - 10, y0: c.dash - 10, y1: Math.max(c.rear + 30, Math.min(c.cabinEnd, c.rear + 60)) };
}

// Atenuación máxima al llevar el punto al extremo (el lado contrario queda casi mudo).
export const FADE_MIN = -40;
// t de 0 (centro) a 1 (extremo) → dB que se restan al lado contrario.
export function fadeLaw(t) {
  if (!(t > 0)) return 0;
  if (t >= 0.99) return FADE_MIN;
  return Math.max(FADE_MIN, Math.round(20 * Math.log10(1 - t) * 2) / 2);
}

// fade: { x, y } en -1..1 (x>0 = hacia la derecha, y>0 = hacia atrás).
// om: posición declarada por el DSP; type: tipo en la web. El subwoofer no se ve afectado.
export function fadeDb(fade, om, type) {
  if (!fade || type === 'none' || type === 'sub' || om?.site === 3) return 0;
  const x = Math.max(-1, Math.min(1, fade.x || 0)), y = Math.max(-1, Math.min(1, fade.y || 0));
  let db = 0;
  if (om?.side === 1 && x > 0) db += fadeLaw(x);
  if (om?.side === 2 && x < 0) db += fadeLaw(-x);
  const rear = om?.site === 1;
  if (!rear && y > 0) db += fadeLaw(y);
  if (rear && y < 0) db += fadeLaw(-y);
  return Math.max(FADE_MIN, db);
}

// Texto corto del punto: "Centrado", "35 % atrás · 20 % a la derecha".
export function fadeText(fade) {
  const pct = (v) => `${Math.round(Math.abs(v) * 100)} %`;
  const parts = [];
  if (Math.abs(fade?.y || 0) >= 0.02) parts.push(`${pct(fade.y)} ${fade.y > 0 ? 'atrás' : 'adelante'}`);
  if (Math.abs(fade?.x || 0) >= 0.02) parts.push(`${pct(fade.x)} a la ${fade.x > 0 ? 'derecha' : 'izquierda'}`);
  return parts.length ? parts.join(' · ') : 'Centrado';
}
