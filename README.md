# DSP LD8A10P — herramienta web

Herramienta de diagnóstico por Bluetooth (Web Bluetooth) para el DSP LD8A10P.

- **Abrir:** la página publicada con GitHub Pages (`index.html`).
- **Navegadores:** Chrome o Edge en PC/Android; en iPhone/iPad, la app **Bluefy**.
- **Interfaz:** estilo app oscura con pestañas (Inicio, EQ, Salidas, Ajustes); las herramientas técnicas están en Ajustes → Avanzado. Los deslizadores muestran siempre el rango completo; al dejar el dedo quieto aparece una lupa y el ajuste se vuelve 10 veces más fino. Cada valor tiene un número para escribirlo y un botón opcional de ajuste por pasos.
- **Funciones:** lectura completa; volumen maestro; ajuste de todas las salidas en dos modos (sumar a cada una o igualarlas); filtros sugeridos al elegir el tipo de parlante; reconexión automática si el navegador lo permite; ecualización automática con el micrófono del teléfono (ruido rosa desde el teléfono o desde el estéreo con `pink-noise.wav`); por salida: tipo de parlante, ganancia, silencio, fase, paso alto y paso bajo; ecualizador gráfico general y por salida (modo cuerda o banda a banda, con solo las frecuencias de cada tipo de parlante); ecualizaciones guardadas con nombre (sin límite) e importación desde Equalizer APO, REW, AutoEq, Wavelet (GraphicEQ) y CSV, con exportación en GraphicEQ; 3 espacios de ajustes completos guardados en el navegador, con exportar e importar.
- **Más funciones:** ayuda rápida con botones (?) en cada opción; nivel del subwoofer y tono rápido (booster) en Inicio; comparar con/sin EQ; EQ paramétrico (frecuencia y Q de cada banda); enlace izquierda/derecha; retardo por salida con calculadora de distancias; tonos de prueba y "Solo" por salida; memorias internas del DSP (cargar, guardar con nombre, arranque); fuente principal y de mezcla, atenuación, mezclador, puerta de ruido y retardo del remote.
- **Pestaña Auto:** mapa del vehículo (sedán, hatchback, pickup, camioneta, van) con balance y fader arrastrando un punto sobre el auto (capa aparte de la ganancia, no afecta al subwoofer), y alineación temporal a partir de las distancias medidas o estimadas. El retardo se ajusta en centímetros (0–200 cm).
- **Mi subwoofer** (Salidas): perfiles con parámetros seguros (por ahora Pioneer TS-WX130EA, o personalizado): subsónico, paso bajo, EQ y ganancia limitados en las salidas de sub para que no se caliente.
- **Probar parlantes** (Salidas): un botón por salida o pareja enlazada que deja sonando solo esa; mientras suena, la pestaña muestra solo esas salidas y un atajo a su ecualizador.
- **Curvas por salida** (EQ, con una salida elegida): curvas sugeridas según el tipo de parlante (tweeter, medio-grave, rango completo, sub…) y curvas propias guardadas con nombre.
- **Registros en GitHub** (Ajustes): sube el diagnóstico a `logs/` de un repositorio privado, por el **servidor de registros** (Cloudflare Worker con el token guardado; la app solo lleva una clave corta, ver [docs/SERVIDOR-REGISTROS.md](docs/SERVIDOR-REGISTROS.md)) o directo con un token propio; puede hacerlo solo tras 90 s sin actividad y al salir.
- **Cuenta** (Ajustes, opcional): correo y contraseña con Firebase; guarda en la nube todo lo guardado en el aparato y lo recupera al reinstalar u otro teléfono. Configuración: [docs/CUENTAS.md](docs/CUENTAS.md).
- **Avisos visibles** al guardar o cargar (✓ / ✕) y animación al pulsar los botones.
- **Deshacer** (botón flotante): vuelve atrás el último grupo de cambios enviados al DSP, hasta 30 pasos.
- **Enlace por pareja:** el enlace izquierda/derecha se activa en general o pareja por pareja.
- **Toques seguros:** los deslizadores solo cambian al arrastrarlos de lado y el gráfico del EQ y el mapa piden mantener presionado.
- **Protocolo:** [docs/PROTOCOLO.md](docs/PROTOCOLO.md)

## Apps para Android y Windows
- Se compilan solas en GitHub Actions (`.github/workflows/apps.yml`) y se publican en **Releases → "Apps Android y Windows"**:
  `DSP-Car-Music.apk` (Android), `DSP-Car-Music-portable.exe` y `DSP-Car-Music-instalador.exe` (Windows).
- **Android** (`android-shell/`): Capacitor + `@capacitor-community/bluetooth-le`. El WebView de Android no trae Web Bluetooth; `src/nativeble.js` crea un `navigator.bluetooth` mínimo sobre el plugin nativo. Firma: secreto `ANDROID_KEYSTORE_B64` (+ `ANDROID_KEYSTORE_PASS`, alias `dsp`) o, si no existe, una clave guardada en la caché de Actions.
- **Windows** (`desktop/`): Electron, que sí trae Web Bluetooth; `main.js` elige solo el "Car Music" (o muestra la lista) y permite micrófono y Bluetooth.
- **Google Play**: Actions también genera `DSP-Car-Music-PlayStore.aab` (versión automática). Guía, textos de la ficha y respuestas de seguridad de datos: [docs/PLAYSTORE.md](docs/PLAYSTORE.md). Política de privacidad: `privacidad.html`. Imágenes: `store/` (`node tools/store-assets.cjs`).
- En Android también funciona sin APK: Chrome abre la página publicada con Web Bluetooth.

## Desarrollo
- Código fuente en `src/`; `node build.mjs` genera `dist/dsp-diagnostico.html`. También escribe `index.html`, que es la página publicada. `node tools/pink-noise.mjs` regenera `pink-noise.wav`.
- Pruebas: `node test/protocol.test.mjs`, `node test/eqlogic.test.mjs`, `node test/autoeq.test.mjs`, `node test/eqimport.test.mjs`, `node test/nativeble.test.mjs`, `node test/worker.test.mjs`, `node test/cloud.test.mjs`, `node test/e2e-mock.cjs` (DSP simulado) y `node test/e2e-cloud.cjs` (cuenta con Firebase simulado); las dos últimas requieren Playwright.
