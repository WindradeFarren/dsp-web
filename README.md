# DSP LD8A10P — herramienta web

Herramienta de diagnóstico por Bluetooth (Web Bluetooth) para el DSP LD8A10P.

- **Abrir:** la página publicada con GitHub Pages (`index.html`).
- **Navegadores:** Chrome o Edge en PC/Android; en iPhone/iPad, la app **Bluefy**.
- **Interfaz:** estilo app oscura con pestañas (Inicio, EQ, Salidas, Ajustes); las herramientas técnicas están en Ajustes → Avanzado. Todo valor se puede escribir; mantener pulsado un deslizador abre el ajuste fino.
- **Funciones:** lectura completa; volumen maestro; ajuste común de ganancia para todas las salidas; filtros sugeridos al elegir el tipo de parlante; reconexión automática si el navegador lo permite; ecualización automática con el micrófono del teléfono (ruido rosa desde el teléfono o desde el estéreo con `pink-noise.wav`); por salida: tipo de parlante, ganancia, silencio, fase, paso alto y paso bajo; ecualizador gráfico general y por salida (modo cuerda o banda a banda, con solo las frecuencias de cada tipo de parlante); 3 espacios de ajustes guardados en el navegador, con exportar e importar.
- **Protocolo:** [docs/PROTOCOLO.md](docs/PROTOCOLO.md)

## Desarrollo
- Código fuente en `src/`; `node build.mjs` genera `dist/dsp-diagnostico.html`. También escribe `index.html`, que es la página publicada. `node tools/pink-noise.mjs` regenera `pink-noise.wav`.
- Pruebas: `node test/protocol.test.mjs`, `node test/eqlogic.test.mjs`, `node test/autoeq.test.mjs` y `node test/e2e-mock.cjs` (DSP simulado, requiere Playwright).
