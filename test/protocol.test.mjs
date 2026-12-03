import assert from 'node:assert/strict';
import { buildFrame, parseFrame, FrameAssembler, cmd, decode, CMD, toHex, chunk, checksum } from '../src/protocol.js';

const P = 0xf101; // ProId de ejemplo
const ex = {
  'DEV_INFO_GET (broadcast)': cmd.devInfoGet(),
  'LINK_STATUS (keep-alive)': cmd.linkStatus(P),
  'MASTERVOL_SET -10 dB': cmd.masterVolSet(P, { gainDb: -10 }),
  'GAIN_SET out2 -3.5 dB mute': cmd.gainSet(P, 2, { gainDb: -3.5, mute: true }),
  'HPF_SET out0 80 Hz LR24': cmd.hpfSet(P, 0, { fc: 80, type: 11 }),
  'EQ_SET out1 band5 63 Hz +4 dB Q4.32': cmd.eqSet(P, 1, 5, { fc: 63, gainDb: 4, q: 4.32 }),
  'DELAY_SET out3 1.25 ms': cmd.delaySet(P, 3, { ms: 1.25 }),
  'PRESET_LOAD 2': cmd.presetLoad(P, 2),
};
for (const [k, v] of Object.entries(ex)) console.log(k.padEnd(38), toHex(v));

// Comparación con el algoritmo Java original para MasterVolSet(-1000,0,0)
assert.equal(toHex(ex['MASTERVOL_SET -10 dB']), '55 ff 01 f1 01 11 04 00 18 fc 00 00 ec fe');
// checksum: suma 0x18+0xfc=0x114 -> -0x114 = 0xfeec
assert.equal(checksum([0x18, 0xfc, 0, 0]), 0xfeec);

// Respuesta simulada GAIN_MULTI_GET con 2 canales y reensamblado en trozos
const resp = buildFrame(P, CMD.GAIN_MULTI_GET, [0, 2, 0x5e, 0xfe, 0, 1, 0x00, 0x00, 1, 0]);
const got = [];
const asm = new FrameAssembler((f) => got.push(f));
for (const c of chunk(Uint8Array.from([0x00, ...resp]), 7)) asm.push(c); // basura inicial + trozos
assert.equal(got.length, 1);
const d = decode[got[0].cmd](got[0].payload);
assert.deepEqual(d.channels[0], { ch: 0, gainDb: -4.18, mute: false, phase180: true });
assert.deepEqual(d.channels[1], { ch: 1, gainDb: 0, mute: true, phase180: false });

// Checksum malo -> error
const bad = Uint8Array.from(resp); bad[bad.length - 1] ^= 1;
assert.throws(() => parseFrame(bad), /Checksum/);

// Info del equipo
const info = decode[CMD.DEV_INFO_GET](Uint8Array.from([0x01, 0xf1, 0x00, 1, 2, 3, 23, 5, 9]));
assert.deepEqual(info, { proId: 0xf101, seq: 0, firmware: '1.2.3', date: '2023-5-9' });
// Comandos nuevos: formato de payload
const pl = (f) => toHex(f.slice(8, f.length - 2));
assert.equal(pl(cmd.delaySet(P, 3, { ms: 2.92 })), '00 03 24 01 00');
assert.equal(pl(cmd.eqBypassSet(P, 1, 3, true)), '00 01 03 01 01 01');
assert.equal(pl(cmd.presetStartupSet(P, 4)), '04');
assert.equal(pl(cmd.presetSave(P, 1, 'Ruta')).split(' ').length, 21);
assert.equal(pl(cmd.boosterSet(P, 0, -3)), '00 fd ff');
assert.equal(pl(cmd.mixSet(P, 2, [100, 0, 50])), '02 03 64 00 32');
assert.equal(pl(cmd.noiseGateSet(P, { thd: -90, bypass: false })), 'a6 ff 00');
assert.equal(pl(cmd.remoteDelaySet(P, { on: 5000, off: 20 })), '88 13 14 00');
assert.equal(pl(cmd.inSrcSet(P, 6, 0)), '06 00');
console.log('OK: todas las pruebas pasan');
