// Genera pink-noise.wav (ruido rosa, 60 s, 44,1 kHz, mono, pico -6 dBFS) para reproducirlo desde el estéreo.
import { writeFileSync } from 'node:fs';
import { pinkNoise, wavBytes } from '../src/autoeq.js';
const rate = 44100, n = rate * 60, x = pinkNoise(n, 20261203), fade = rate / 2;
for (let i = 0; i < fade; i++) { x[i] *= i / fade; x[n - 1 - i] *= i / fade; }
writeFileSync(new URL('../pink-noise.wav', import.meta.url), wavBytes(x, rate, 0.5));
console.log('pink-noise.wav', n * 2 + 44, 'bytes');
