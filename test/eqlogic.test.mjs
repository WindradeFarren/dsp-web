import assert from 'node:assert/strict';
import { dragCurve, stringWeight, finalGain, ownFromFinal, inRange, checkSnapshot, makeSnapshot, STARTER_CURVES } from '../src/eqlogic.js';
import { cmd, parseFrame, decode, CMD } from '../src/protocol.js';

// Cuerda: la banda movida llega al objetivo; las vecinas siguen menos; las lejanas no se mueven.
const z = Array(31).fill(0);
const c = dragCurve(z, 15, 6, 3, -15, 15);
assert.equal(c[15], 6);
assert.ok(c[14] > 0 && c[14] < 6 && c[14] === c[16]);
assert.ok(c[13] < c[14] && c[12] < c[13] && c[12] > 0);
assert.equal(c[11], 0); assert.equal(c[19], 0);
// Una sola banda
const one = dragCurve(z, 15, -4, 0, -15, 15);
assert.deepEqual(one.filter((g) => g !== 0), [-4]);
// Respeta límites y bandas no permitidas
const lim = dragCurve(z, 0, 40, 2, -12, 12, z.map((_, i) => i !== 1));
assert.equal(lim[0], 12); assert.equal(lim[1], 0); assert.ok(lim[2] > 0);
assert.equal(stringWeight(4, 3), 0);
// Capas
assert.equal(inRange('tweeter', 1000), false);
assert.equal(inRange('tweeter', 5000), true);
assert.equal(finalGain(2, 3, 'tweeter', 5000), 5);
assert.equal(finalGain(2, 3, 'tweeter', 100), 2);
assert.equal(finalGain(14, 5, 'full', 100), 15);
assert.equal(ownFromFinal(5, 3, 'tweeter', 5000), 2);
assert.equal(STARTER_CURVES.flat.gains.length, 31);
// Presets
const snap = makeSnapshot({ name: 'x', proId: 1, outputs: 2, types: {}, general: z, eq: { 0: [{ fc: 20, gainDb: 1, q: 4.32, type: 0, bypass: false }] }, hpf: [], lpf: [], gains: [] });
assert.equal(checkSnapshot(JSON.parse(JSON.stringify(snap)), 1, 2), null);
assert.match(checkSnapshot(snap, 2, 2), /otro modelo/);
assert.match(checkSnapshot({ format: 'x' }, 1, 2), /No es un preset/);
// EQ_MULTI_SET: misma estructura que la respuesta de EQ_MULTI_GET
const bands = [{ fc: 20, gainDb: -1.5, q: 4.32, type: 0, bypass: false }, { fc: 1000, gainDb: 3, q: 1, type: 0, bypass: true }];
const f = parseFrame(cmd.eqMultiSet(0xf107, 4, bands));
assert.equal(f.cmd, CMD.EQ_MULTI_SET);
assert.equal(f.payload.length, 4 + 2 * 8);
assert.deepEqual(decode[CMD.EQ_MULTI_GET](f.payload), { ch: 4, bands: bands.map((b, i) => ({ band: i, ...b })) });
console.log('OK: lógica de EQ');

// Filtros sugeridos y ganancia común
import { suggestedFilters, sameFilter, finalChannelGain } from '../src/eqlogic.js';
const tw = suggestedFilters('tweeter', { lpf: { fc: 20000, type: 0, bypass: true } });
assert.deepEqual(tw.hpf, { fc: 3500, type: 11, bypass: false });
assert.deepEqual(tw.lpf, { fc: 20000, type: 0, bypass: true });
const sub = suggestedFilters('sub');
assert.deepEqual(sub.lpf, { fc: 80, type: 11, bypass: false });
assert.equal(suggestedFilters('none'), null);
assert.ok(sameFilter({ fc: 20, type: 0, bypass: true }, { fc: 999, type: 5, bypass: true }));
assert.ok(!sameFilter({ fc: 80, type: 11, bypass: false }, { fc: 81, type: 11, bypass: false }));
assert.equal(finalChannelGain(-3, -2.5), -5.5);
assert.equal(finalChannelGain(4, 5), 6);
assert.equal(finalChannelGain(-59, -5), -60);
console.log('OK: filtros sugeridos y ganancia común');
