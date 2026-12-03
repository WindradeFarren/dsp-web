import assert from 'node:assert/strict';
import { SUB_PROFILES, subProfile, eqCap, safeSubPlan } from '../src/subs.js';

const p = subProfile('pioneer-ts-wx130ea');
assert.equal(p, SUB_PROFILES['pioneer-ts-wx130ea']);
assert.equal(subProfile('none'), null);
// Sin refuerzo por debajo del subsónico; como máximo eqMax por encima
assert.equal(eqCap(p, 31), 0);
assert.equal(eqCap(p, 40), 3);
// Plan con los valores reales del usuario (salida 9)
const eq = [[20, 1.1], [25, 1.9], [31, 2.8], [40, 4], [63, 4], [125, 3.5], [160, 1], [315, 0], [1000, -2]].map(([fc, gainDb]) => ({ fc, gainDb }));
const plan = safeSubPlan(p, { eq, gainDb: -5, booster: 3 });
assert.deepEqual(plan.eq, [0, 0, 0, 3, 3, 3, 1, 0, -2]);
assert.deepEqual(plan.hpf, { fc: 35, type: 11, bypass: false });
assert.equal(plan.lpf.fc, 80);
assert.equal(plan.gainDb, -5); // ya está por debajo del máximo
assert.equal(plan.booster, 0);
assert.equal(safeSubPlan(p, { eq: [], gainDb: 2, booster: -2 }).gainDb, -3);
// Personalizado: se acota y el paso bajo queda por encima del alto
const c = subProfile('custom', { hpf: 100, lpf: 50, eqMax: 40, gainMax: 'x' });
assert.equal(c.hpf, 60);
assert.equal(c.lpf, 80);
assert.equal(c.eqMax, 12);
assert.equal(c.gainMax, 0);
console.log('subs: OK');
