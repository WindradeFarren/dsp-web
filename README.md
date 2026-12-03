# DSP LD8A10P — herramienta web

Herramienta de diagnóstico por Bluetooth (Web Bluetooth) para el DSP LD8A10P.

- **Abrir:** la página publicada con GitHub Pages (`index.html`).
- **Navegadores:** Chrome o Edge en PC/Android; en iPhone/iPad, la app **Bluefy**.
- **Protocolo:** [docs/PROTOCOLO.md](docs/PROTOCOLO.md)

## Desarrollo
- Código fuente en `src/`; `node build.mjs` genera `dist/dsp-diagnostico.html`. Copia ese archivo a `index.html` para publicarlo.
- Pruebas: `node test/protocol.test.mjs` y `node test/e2e-mock.cjs` (DSP simulado, requiere Playwright).
