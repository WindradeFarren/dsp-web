// Prueba del módulo de cuenta (src/cloud.js) con un Firebase simulado.
import assert from 'node:assert/strict';
import { createCloud, collectLocal, applyData, cloudSynced, authMessage } from '../src/cloud.js';

class Store {
  constructor(o = {}) { this.m = new Map(Object.entries(o)); }
  get length() { return this.m.size; }
  key(i) { return [...this.m.keys()][i] ?? null; }
  getItem(k) { return this.m.has(k) ? this.m.get(k) : null; }
  setItem(k, v) { this.m.set(k, String(v)); }
  removeItem(k) { this.m.delete(k); }
}

// Lo que se sincroniza y lo que no
assert.ok(cloudSynced('dsp-web:61703:eqPresets'));
assert.ok(cloudSynced('dsp-web:logKey'));
for (const k of ['dsp-web:ghToken', 'dsp-web:lastDevice', 'dsp-web:cloudSession', 'dsp-web:tab', 'dsp-web:opt-autoread', 'dsp-web:micId', 'otra:cosa']) assert.ok(!cloudSynced(k), k);
const st = new Store({ 'dsp-web:61703:eqPresets': '[1]', 'dsp-web:ghToken': '"x"', 'dsp-web:logKey': '"k"', 'dsp-web:61703:viejo': '1' });
assert.deepEqual(collectLocal(st), { '61703:eqPresets': '[1]', logKey: '"k"', '61703:viejo': '1' });
applyData(st, { '61703:eqPresets': '[2]', soloFilter: 'false', ghToken: '"robado"' });
assert.equal(st.getItem('dsp-web:61703:eqPresets'), '[2]');
assert.equal(st.getItem('dsp-web:soloFilter'), 'false');
assert.equal(st.getItem('dsp-web:61703:viejo'), null, 'lo que no está en la nube se borra');
assert.equal(st.getItem('dsp-web:logKey'), null);
assert.equal(st.getItem('dsp-web:ghToken'), '"x"', 'lo no sincronizable no se toca');
assert.match(authMessage('WEAK_PASSWORD : Password should be at least 6 characters'), /6 caracteres/);

// Firebase simulado
let t = 1_000_000;
const users = new Map(), docs = new Map(), calls = [];
const res = (status, obj) => ({ ok: status < 300, status, json: async () => obj });
const fakeFetch = async (url, o = {}) => {
  const u = new URL(url);
  calls.push(`${o.method || 'GET'} ${u.host}${u.pathname}`);
  if (u.host === 'identitytoolkit.googleapis.com') {
    assert.equal(u.searchParams.get('key'), 'AK');
    const b = JSON.parse(o.body), op = u.pathname.split(':')[1];
    if (op === 'signUp') {
      if (users.has(b.email)) return res(400, { error: { message: 'EMAIL_EXISTS' } });
      if (b.password.length < 6) return res(400, { error: { message: 'WEAK_PASSWORD : Password should be at least 6 characters' } });
      users.set(b.email, { pw: b.password, uid: `u${users.size + 1}` });
    }
    if (op === 'signUp' || op === 'signInWithPassword') {
      const us = users.get(b.email);
      if (!us || us.pw !== b.password) return res(400, { error: { message: 'INVALID_LOGIN_CREDENTIALS' } });
      return res(200, { localId: us.uid, email: b.email, idToken: `id-${us.uid}-1`, refreshToken: `rt-${us.uid}`, expiresIn: '3600' });
    }
    if (op === 'sendOobCode') return res(200, { email: b.email });
    if (op === 'delete') { for (const [e, us] of users) if (b.idToken.startsWith(`id-${us.uid}-`)) users.delete(e); return res(200, {}); }
  }
  if (u.host === 'securetoken.googleapis.com') {
    const p = new URLSearchParams(o.body);
    assert.equal(p.get('grant_type'), 'refresh_token');
    const uid = p.get('refresh_token').slice(3);
    return res(200, { id_token: `id-${uid}-2`, refresh_token: `rt-${uid}`, expires_in: '3600', user_id: uid });
  }
  if (u.host === 'firestore.googleapis.com') {
    const uid = decodeURIComponent(u.pathname.split('/').pop());
    assert.match(u.pathname, /^\/v1\/projects\/PID\/databases\/\(default\)\/documents\/users\//);
    if (!(o.headers?.Authorization || '').startsWith(`Bearer id-${uid}-`)) return res(403, { error: { message: 'PERMISSION_DENIED' } });
    if ((o.method || 'GET') === 'GET') return docs.has(uid) ? res(200, { fields: docs.get(uid) }) : res(404, {});
    if (o.method === 'PATCH') { docs.set(uid, JSON.parse(o.body).fields); return res(200, {}); }
    if (o.method === 'DELETE') { docs.delete(uid); return res(200, {}); }
  }
  return res(500, {});
};

const off = createCloud({ config: { apiKey: '', projectId: '' }, fetch: fakeFetch });
assert.equal(off.ready(), false);
const c = createCloud({ config: { apiKey: 'AK', projectId: 'PID' }, fetch: fakeFetch, now: () => t });
assert.ok(c.ready());
await assert.rejects(c.signUp('a@b.co', '123'), /6 caracteres/);
let s = await c.signUp('a@b.co', 'secreto1');
assert.equal(s.uid, 'u1'); assert.equal(s.exp, t + 3600e3);
await assert.rejects(c.signUp('a@b.co', 'secreto1'), /Ya hay una cuenta/);
await assert.rejects(c.signIn('a@b.co', 'mal'), /incorrectos/);
assert.equal(await c.pull(s), null, 'cuenta nueva: sin datos');
const at = await c.push(s, { '61703:eqPresets': '[1]' }, 'iPhone', '1');
assert.equal(at, t);
t += 10;
assert.deepEqual(await c.pull(s), { data: { '61703:eqPresets': '[1]' }, updatedAt: at, device: 'iPhone' });
// La sesión se renueva sola al caducar
t += 3600e3;
const s2 = await c.token(s);
assert.equal(s2.idToken, 'id-u1-2'); assert.equal(s2.email, 'a@b.co');
assert.equal(await c.token(s2), s2, 'no renueva si sigue vigente');
// Otro teléfono entra y recupera
const s3 = await c.signIn('a@b.co', 'secreto1');
assert.equal((await c.pull(s3)).data['61703:eqPresets'], '[1]');
// Otro usuario no puede leer lo ajeno
await assert.rejects(c.pull({ ...s3, uid: 'u9' }), /rechazó/);
await assert.rejects(c.push(s3, { x: 'y'.repeat(950000) }, 'x'), /demasiados datos/);
await c.resetPassword('a@b.co');
await c.deleteAccount(s3);
assert.equal(docs.size, 0); assert.equal(users.size, 0);
await assert.rejects(c.signIn('a@b.co', 'secreto1'), /incorrectos/);
const down = createCloud({ config: { apiKey: 'AK', projectId: 'PID' }, fetch: async () => { throw new TypeError('Failed to fetch'); } });
await assert.rejects(down.signIn('a@b.co', 'x'), /Sin conexión/);
console.log('cloud: OK');
