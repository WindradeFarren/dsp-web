# DSP LD8A10P — herramienta web

Herramienta de diagnóstico por Bluetooth (Web Bluetooth) para el DSP LD8A10P.

- **Abrir:** la página publicada con GitHub Pages (`index.html`).
- **Navegadores:** Chrome o Edge en PC/Android; en iPhone/iPad, la app **Bluefy**.
- **Interfaz:** estilo app oscura con pestañas (Inicio, EQ, Salidas, Ajustes); las herramientas técnicas están en Ajustes → Avanzado. Los deslizadores muestran siempre el rango completo; al dejar el dedo quieto aparece una lupa y el ajuste se vuelve 10 veces más fino. Cada valor tiene un número para escribirlo y un botón opcional de ajuste por pasos.
- **Funciones:** lectura completa; volumen maestro; ajuste de todas las salidas en dos modos (sumar a cada una o igualarlas); filtros sugeridos al elegir el tipo de parlante; reconexión automática si el navegador lo permite; ecualización automática con el micrófono del teléfono (ruido rosa desde el teléfono o desde el estéreo con `pink-noise.wav`); por salida: tipo de parlante, ganancia, silencio, fase, paso alto y paso bajo; ecualizador gráfico general y por salida (modo cuerda o banda a banda, con solo las frecuencias de cada tipo de parlante); ecualizaciones guardadas con nombre (sin límite) e importación desde Equalizer APO, REW, AutoEq, Wavelet (GraphicEQ) y CSV, con exportación en GraphicEQ; 3 espacios de ajustes completos guardados en el navegador, con exportar e importar.
- **Protocolo:** [docs/PROTOCOLO.md](docs/PROTOCOLO.md)

## Desarrollo
- Código fuente en `src/`; `node build.mjs` genera `dist/dsp-diagnostico.html`. También escribe `index.html`, que es la página publicada. `node tools/pink-noise.mjs` regenera `pink-noise.wav`.
- Pruebas: `node test/protocol.test.mjs`, `node test/eqlogic.test.mjs`, `node test/autoeq.test.mjs`, `node test/eqimport.test.mjs` y `node test/e2e-mock.cjs` (DSP simulado, requiere Playwright).
