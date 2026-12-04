// Puente para la app de Android (Capacitor): su WebView no trae Web Bluetooth, así que aquí se
// crea un navigator.bluetooth mínimo sobre el plugin nativo @capacitor-community/bluetooth-le.
// Solo implementa lo que usa la app. En un navegador normal no hace nada.
(function installNativeBle() {
  const cap = typeof window !== 'undefined' ? window.Capacitor : null;
  if (!cap || !(cap.isNativePlatform?.() ?? cap.isNative) || (typeof navigator !== 'undefined' && navigator.bluetooth)) return;
  const reg = window.capacitorExports?.registerPlugin || cap.registerPlugin;
  const BLE = cap.Plugins?.BluetoothLe || (reg ? reg('BluetoothLe') : null);
  if (!BLE) return;

  const full = (u) => {
    if (typeof u === 'number') return `0000${u.toString(16).padStart(4, '0')}-0000-1000-8000-00805f9b34fb`;
    const s = String(u).toLowerCase();
    return /^[0-9a-f]{4}$/.test(s) ? `0000${s}-0000-1000-8000-00805f9b34fb` : s;
  };
  const toHex = (buf) => {
    const b = buf instanceof Uint8Array ? buf : ArrayBuffer.isView(buf) ? new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) : new Uint8Array(buf);
    let s = '';
    for (const x of b) s += x.toString(16).padStart(2, '0');
    return s;
  };
  const fromHex = (v) => {
    if (v instanceof DataView) return v;
    const h = String(v || '').replace(/[^0-9a-f]/gi, '');
    const b = new Uint8Array(h.length >> 1);
    for (let i = 0; i < b.length; i++) b[i] = parseInt(h.substr(i * 2, 2), 16);
    return new DataView(b.buffer);
  };
  let ready = null;
  const init = () => (ready ||= BLE.initialize({ androidNeverForLocation: true }).catch((e) => { ready = null; throw e; }));
  const devices = new Map();

  class Emitter {
    constructor() { this._l = {}; }
    addEventListener(t, f) { (this._l[t] ||= new Set()).add(f); }
    removeEventListener(t, f) { this._l[t]?.delete(f); }
    _emit(t, ev) { for (const f of this._l[t] || []) { try { f(ev); } catch (e) { console.error(e); } } }
  }

  class Characteristic extends Emitter {
    constructor(dev, svc, c) {
      super();
      this._dev = dev; this.service = svc; this.uuid = full(c.uuid);
      this.properties = { ...c.properties };
      this.value = null; this._sub = null;
    }
    _args(extra) { return { deviceId: this._dev.id, service: this.service.uuid, characteristic: this.uuid, ...extra }; }
    async writeValueWithoutResponse(buf) { await BLE.writeWithoutResponse(this._args({ value: toHex(buf) })); }
    async writeValueWithResponse(buf) { await BLE.write(this._args({ value: toHex(buf) })); }
    async writeValue(buf) { return this.properties.write ? this.writeValueWithResponse(buf) : this.writeValueWithoutResponse(buf); }
    async readValue() { const r = await BLE.read(this._args()); this.value = fromHex(r.value); return this.value; }
    async startNotifications() {
      if (!this._sub) {
        const key = `notification|${this._dev.id}|${this.service.uuid}|${this.uuid}`;
        this._sub = await BLE.addListener(key, (r) => {
          this.value = fromHex(r?.value);
          this._emit('characteristicvaluechanged', { target: this, type: 'characteristicvaluechanged' });
        });
      }
      await BLE.startNotifications(this._args());
      return this;
    }
    async stopNotifications() {
      try { await BLE.stopNotifications(this._args()); } finally { await this._sub?.remove?.(); this._sub = null; }
      return this;
    }
  }

  class Service {
    constructor(dev, s) { this.device = dev; this.uuid = full(s.uuid); this.isPrimary = true; this._chars = (s.characteristics || []).map((c) => new Characteristic(dev, this, c)); }
    async getCharacteristics() { return this._chars.slice(); }
    async getCharacteristic(u) {
      const c = this._chars.find((x) => x.uuid === full(u));
      if (!c) throw new DOMException(`No existe la característica ${full(u)}`, 'NotFoundError');
      return c;
    }
  }

  class Server {
    constructor(dev) { this.device = dev; this.connected = false; this._services = []; }
    async connect() {
      await init();
      const d = this.device;
      if (!d._discSub) {
        d._discSub = await BLE.addListener(`disconnected|${d.id}`, () => {
          if (!this.connected) return; // ya avisado por disconnect()
          this.connected = false;
          d._emit('gattserverdisconnected', { target: d, type: 'gattserverdisconnected' });
        });
      }
      await BLE.connect({ deviceId: d.id, timeout: 12000 });
      this.connected = true;
      const r = await BLE.getServices({ deviceId: d.id });
      this._services = (r?.services || []).map((s) => new Service(d, s));
      return this;
    }
    disconnect() {
      if (!this.connected) return;
      this.connected = false;
      BLE.disconnect({ deviceId: this.device.id }).catch(() => {});
      this.device._emit('gattserverdisconnected', { target: this.device, type: 'gattserverdisconnected' });
    }
    async getPrimaryService(u) {
      const s = this._services.find((x) => x.uuid === full(u));
      if (!s) throw new DOMException(`El dispositivo no tiene el servicio ${full(u)}`, 'NotFoundError');
      return s;
    }
    async getPrimaryServices() { return this._services.slice(); }
  }

  class Device extends Emitter {
    constructor(id, name) { super(); this.id = id; this.name = name || ''; this.gatt = new Server(this); }
  }
  const deviceFor = (id, name) => {
    let d = devices.get(id);
    if (!d) { d = new Device(id, name); devices.set(id, d); } else if (name) d.name = name;
    return d;
  };

  navigator.bluetooth = {
    __native: true,
    async getAvailability() { try { await init(); return (await BLE.isEnabled()).value; } catch { return false; } },
    async requestDevice(opts = {}) {
      await init();
      try { const en = await BLE.isEnabled(); if (!en.value) await BLE.requestEnable(); } catch { /* sigue */ }
      const req = {};
      if (!opts.acceptAllDevices) {
        const pref = (opts.filters || []).map((f) => f.namePrefix).find(Boolean);
        const name = (opts.filters || []).map((f) => f.name).find(Boolean);
        if (pref) req.namePrefix = pref;
        else if (name) req.name = name;
        else {
          const svcs = (opts.filters || []).flatMap((f) => f.services || []).map(full);
          if (svcs.length) req.services = svcs;
        }
      }
      let r;
      try { r = await BLE.requestDevice(req); } catch (e) {
        throw new DOMException(String(e?.message || e || 'Cancelado'), /cancel|no device/i.test(String(e?.message)) ? 'NotFoundError' : 'NetworkError');
      }
      return deviceFor(r.deviceId, r.name);
    },
    // El último DSP usado se guarda por la app (id = dirección MAC en Android): se puede reconectar sin buscar.
    async getDevices() {
      let id = null;
      try { id = localStorage.getItem('dsp-web:lastDevice'); } catch { /* nada */ }
      return id ? [deviceFor(id, devices.get(id)?.name || 'Car Music(BLE)')] : [];
    },
  };
})();
