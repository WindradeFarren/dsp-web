import assert from 'node:assert/strict';
import { CARS, headPos, speakerPos, distanceCm, fadeDb, fadeLaw, fadeText, FADE_MIN } from '../src/scene.js';

// Hilux (pickup), volante a la izquierda: el medio-grave izquierdo está más cerca que el derecho
const h = headPos('pickup', 'driver', 'left');
const dl = distanceCm(h, speakerPos('pickup', { site: 0, side: 1 }, 'midbass'));
const dr = distanceCm(h, speakerPos('pickup', { site: 0, side: 2 }, 'midbass'));
assert.ok(dl < dr && dl > 60 && dr < 200, `${dl} ${dr}`);
// Copiloto: al revés
const hp = headPos('pickup', 'passenger', 'left');
assert.ok(distanceCm(hp, speakerPos('pickup', { site: 0, side: 1 }, 'midbass')) > distanceCm(hp, speakerPos('pickup', { site: 0, side: 2 }, 'midbass')));
// Ningún parlante de la cabina a más de 2 m de la cabeza en una pickup
for (const om of [{ site: 0, side: 1 }, { site: 0, side: 2 }, { site: 1, side: 1 }, { site: 1, side: 2 }])
  for (const t of ['tweeter', 'midbass', 'full']) assert.ok(distanceCm(h, speakerPos('pickup', om, t)) <= 200);
assert.ok(Object.keys(CARS).length >= 4);

// Ley del fader
assert.equal(fadeLaw(0), 0);
assert.equal(fadeLaw(0.5), -6);
assert.equal(fadeLaw(1), FADE_MIN);
// Balance a la derecha: baja la izquierda, no la derecha ni el sub
assert.equal(fadeDb({ x: 0.5, y: 0 }, { site: 0, side: 1 }, 'midbass'), -6);
assert.equal(fadeDb({ x: 0.5, y: 0 }, { site: 0, side: 2 }, 'midbass'), 0);
assert.equal(fadeDb({ x: 0.5, y: 0.5 }, { site: 3, side: 1 }, 'sub'), 0);
// Fader atrás: baja los delanteros; adelante: baja los traseros
assert.equal(fadeDb({ x: 0, y: 0.5 }, { site: 0, side: 1 }, 'tweeter'), -6);
assert.equal(fadeDb({ x: 0, y: 0.5 }, { site: 1, side: 1 }, 'full'), 0);
assert.equal(fadeDb({ x: 0, y: -0.5 }, { site: 1, side: 2 }, 'full'), -6);
// Ambos se suman, con tope
assert.equal(fadeDb({ x: 0.5, y: 0.5 }, { site: 0, side: 1 }, 'midbass'), -12);
assert.equal(fadeDb({ x: 1, y: 1 }, { site: 0, side: 1 }, 'midbass'), FADE_MIN);
assert.equal(fadeText({ x: 0, y: 0 }), 'Centrado');
assert.equal(fadeText({ x: 0.2, y: 0.35 }), '35 % atrás · 20 % a la derecha');
console.log('scene: OK', { dl, dr });
