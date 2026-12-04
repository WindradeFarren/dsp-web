// Puente Bluetooth de la app Android con un plugin nativo simulado.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const listeners = new Map(), calls = [];
const SVC = '0000ae30-0000-1000-8000-00805f9b34fb', W = '0000ae01-0000-1000-8000-00805f9b34fb', N = '0000ae02-0000-1000-8000-00805f9b34fb';
const plugin = {
  initialize: async (o) => { calls.push(['initialize', o]); },
  isEnabled: async () => ({ value: true }),
  requestDevice: async (o) => { calls.push(['requestDevice', o]); return { deviceId: 'AA:BB', name: 'Car Music(BLE)' }; },
  connect: async (o) => { calls.push(['connect', o.deviceId]); },
  disconnect: async () => { listeners.get('disconnected|AA:BB')?.(); },
  getServices: async () => ({ services: [{ uuid: SVC, characteristics: [
    { uuid: W, properties: { writeWithoutResponse: true, write: false } }, { uuid: N, properties: { notify: true } }] }] }),
  addListener: async (k, f) => { listeners.set(k, f); return { remove: async () => listeners.delete(k) }; },
  startNotifications: async (o) => { calls.push(['startNotifications', o.characteristic]); },
  writeWithoutResponse: async (o) => { calls.push(['write', o.value]); listeners.get(`notification|AA:BB|${SVC}|${N}`)?.({ value: '55aa01' }); },
};
globalThis.window = { Capacitor: { isNativePlatform: () => true, Plugins: { BluetoothLe: plugin } } };
const store = {};
globalThis.localStorage = { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = String(v); } };
Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true });
new Function(readFileSync(new URL('../src/nativeble.js', import.meta.url), 'utf8'))();

const bt = navigator.bluetooth;
assert.ok(bt?.__native);
const dev = await bt.requestDevice({ filters: [{ services: [SVC] }, { namePrefix: 'Car Music' }], optionalServices: [SVC] });
assert.deepEqual(calls.find((c) => c[0] === 'requestDevice')[1], { namePrefix: 'Car Music' });
let disc = 0; dev.addEventListener('gattserverdisconnected', () => disc++);
const srv = await dev.gatt.connect();
assert.equal(srv.connected, true);
const svc = await srv.getPrimaryService(SVC);
const chars = await svc.getCharacteristics();
assert.equal(chars.length, 2);
const w = await svc.getCharacteristic(W), n = await svc.getCharacteristic(N);
assert.equal(w.properties.writeWithoutResponse, true);
const got = [];
n.addEventListener('characteristicvaluechanged', (ev) => { const v = ev.target.value; got.push([...new Uint8Array(v.buffer, v.byteOffset, v.byteLength)]); });
await n.startNotifications();
await w.writeValueWithoutResponse(new Uint8Array([0x55, 0xff, 0x03]));
assert.deepEqual(calls.find((c) => c[0] === 'write'), ['write', '55ff03']);
assert.deepEqual(got, [[0x55, 0xaa, 0x01]]);
await assert.rejects(srv.getPrimaryService('0000ffff-0000-1000-8000-00805f9b34fb'));
// Reconexión: getDevices devuelve el último DSP guardado por la app
localStorage.setItem('dsp-web:lastDevice', 'AA:BB');
assert.equal((await bt.getDevices())[0], dev);
dev.gatt.disconnect();
assert.equal(disc, 1);
// El DSP se apaga: el aviso nativo llega como gattserverdisconnected
await dev.gatt.connect();
listeners.get('disconnected|AA:BB')();
assert.equal(disc, 2);
console.log('nativeble: OK');
