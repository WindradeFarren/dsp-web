// Servidor de registros (Cloudflare Worker) con la API de GitHub simulada.
import assert from 'node:assert/strict';
import { handle } from '../worker/logs-worker.js';

const puts = [];
globalThis.fetch = async (url, init) => { puts.push({ url, init, body: JSON.parse(init.body) }); return new Response('{}', { status: 201 }); };
const env = { GH_TOKEN: 'ghp_x', LOG_KEY: 'abc123, otra', REPO: 'u/dsp-logs' };
const post = (body, key, raw) => handle(new Request('https://w.example/logs', { method: 'POST', headers: { 'Content-Type': 'application/json', ...(key ? { 'X-Log-Key': key } : {}) }, body: raw ?? JSON.stringify(body) }), env);
const b64 = Buffer.from('Diagnóstico ñ').toString('base64');

assert.equal((await handle(new Request('https://w.example/'), env)).status, 200);
assert.equal((await handle(new Request('https://w.example/logs', { method: 'OPTIONS' }), env)).headers.get('Access-Control-Allow-Origin'), '*');
assert.equal((await post({ name: 'a.txt', content: b64 }, 'mala')).status, 401);
assert.equal((await post({ name: 'a.txt', content: b64 })).status, 401);
assert.equal((await post(null, 'abc123', '{no')).status, 400);
assert.equal((await post({ name: 'a.txt', content: 'no es base64!' }, 'abc123')).status, 400);
let r = await post({ name: '../../x y.txt', day: '2026-12-04', content: b64 }, 'abc123');
assert.equal(r.status, 201);
assert.equal((await r.json()).path, 'logs/2026-12-04/x_y.txt');
assert.equal(puts[0].url, 'https://api.github.com/repos/u/dsp-logs/contents/logs/2026-12-04/x_y.txt');
assert.equal(puts[0].init.headers.Authorization, 'Bearer ghp_x');
assert.equal(puts[0].body.content, b64);
r = await post({ name: 'b', day: 'mal', content: b64 }, 'otra');
assert.equal(r.status, 201);
assert.match((await r.json()).path, /^logs\/\d{4}-\d\d-\d\d\/b\.txt$/);
assert.equal((await post({ name: 'c', content: 'A'.repeat(5 * 1024 * 1024) }, 'abc123')).status, 413);
globalThis.fetch = async () => new Response('{}', { status: 404 });
r = await post({ name: 'd', content: b64 }, 'abc123');
assert.equal(r.status, 502);
assert.match((await r.json()).error, /no existe/);
assert.equal((await handle(new Request('https://w.example/logs', { method: 'POST', body: '{}' }), {})).status, 500);
console.log('worker: OK');
