// Pruebas de importar/exportar ecualizaciones (node test/eqimport.test.mjs)
import assert from 'node:assert/strict';
import { parseEqText, toGraphicEq, biquadDb, interpLog } from '../src/eqimport.js';

const FCS = [20, 25, 31, 40, 50, 63, 80, 100, 125, 160, 200, 250, 315, 400, 500, 630, 800, 1000, 1250, 1600, 2000, 2500, 3150, 4000, 5000, 6300, 8000, 10000, 12500, 16000, 20000];
const at = (r, f) => r.gains[FCS.indexOf(f)];
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg}: ${a} vs ${b}`);

// Filtros: valores conocidos
near(biquadDb('PK', 1000, -6, 1.41, 1000), -6, 0.01, 'PK en su frecuencia');
near(biquadDb('PK', 1000, -6, 1.41, 20), 0, 0.05, 'PK lejos');
near(biquadDb('LS', 100, 6, 0.707, 20), 6, 0.3, 'shelf grave abajo');
near(biquadDb('LS', 100, 6, 0.707, 2000), 0, 0.1, 'shelf grave arriba');
near(biquadDb('HS', 5000, -4, 0.707, 16000), -4, 0.5, 'shelf agudo');
near(interpLog([[100, 0], [400, 6]], 200), 3, 1e-9, 'interpolación logarítmica');

// Equalizer APO / REW paramétrico
{
  const txt = `Preamp: -6.1 dB
Filter 1: ON LSC Fc 105 Hz Gain 5.5 dB Q 0.70
Filter 2: ON PK Fc 1000 Hz Gain -4.0 dB Q 4.32
Filter 3: ON HP Fc 30 Hz
Filter  4: ON  PK       Fc   63.0 Hz  Gain  -5.0 dB  Q  4.00
Filter 5: OFF PK Fc 2000 Hz Gain 9 dB Q 1`;
  const r = parseEqText(txt, FCS);
  near(at(r, 1000), -4, 0.2, 'PK 1 kHz');
  near(at(r, 63), biquadDb('LS', 105, 5.5, 0.7, 63) + biquadDb('PK', 1000, -4, 4.32, 63) - 5, 0.06, 'shelf + PK en 63 Hz');
  near(at(r, 20), 5.5, 0.3, 'shelf grave');
  near(at(r, 2000), 0, 0.2, 'filtro OFF ignorado');
  assert.match(r.kind, /paramétrico \(3 filtros\)/);
  assert.ok(r.notes.some((n) => n.includes('HP')) && r.notes.some((n) => n.includes('-6.1')));
}
// BW Oct
near(at(parseEqText('Filter: ON PK Fc 500 Hz Gain 3 dB BW Oct 1', FCS), 500), 3, 0.05, 'BW Oct');

// GraphicEQ (AutoEq / Wavelet)
{
  const r = parseEqText('GraphicEQ: 20 -1; 100 -1; 1000 2; 20000 2', FCS);
  assert.equal(at(r, 20), -1); assert.equal(at(r, 1000), 2); assert.equal(at(r, 16000), 2);
  near(at(r, 315), 0.5, 0.05, 'interpolado');
}

// CSV simple y de AutoEq con encabezado
assert.equal(at(parseEqText('freq;gain\n100;3\n1000;-3', FCS), 100), 3);
{
  const r = parseEqText('frequency,raw,error,smoothed,error_smoothed,equalization,parametric_eq,fixed_band_eq,equalized_raw\n20,1,2,3,4,-2.5,0,0,0\n20000,1,2,3,4,1.5,0,0,0', FCS);
  assert.equal(at(r, 20), -2.5); assert.equal(at(r, 20000), 1.5);
}
assert.equal(at(parseEqText('100 3\n200 3', FCS), 160), 3);

// JSON propio y exportación GraphicEQ ida y vuelta
{
  const g = FCS.map((_, i) => (i % 5) - 2);
  const back = parseEqText(toGraphicEq(FCS, g), FCS);
  assert.deepEqual(back.gains, g);
  assert.deepEqual(parseEqText(JSON.stringify({ format: 'dsp-web-eq', name: 'x', fcs: FCS, gains: g }), FCS).gains, g);
}

// Límite ±12 dB
{
  const r = parseEqText('GraphicEQ: 20 20; 20000 20', FCS);
  assert.ok(r.gains.every((g) => g === 12) && r.notes.some((n) => n.includes('31 bandas')));
}
assert.throws(() => parseEqText('hola mundo', FCS), /No se reconoce/);
assert.throws(() => parseEqText('', FCS), /vacío/);

console.log('OK: importar/exportar ecualizaciones');
