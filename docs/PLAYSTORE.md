# Publicar en Google Play

Lo técnico ya está listo en el repositorio. Lo que falta son pasos en la consola de Google que
solo puede hacer el dueño de la cuenta.

## Lo que ya hace el repositorio
- **AAB firmado**: GitHub Actions compila `DSP-Car-Music-PlayStore.aab` en cada cambio y lo publica en
  Releases → "Apps Android y Windows". El número de versión (`versionCode`) sube solo en cada compilación.
- **Paquete**: `io.github.windradefarren.dspweb`. **No se puede cambiar** después de la primera publicación.
- **Política de privacidad**: <https://windradefarren.github.io/dsp-web/privacidad.html>
- **Borrado de cuenta**: dentro de la app (Ajustes → Cuenta → Eliminar cuenta) y desde la web.
- **Imágenes** en `store/` (se regeneran con `node build.mjs && node tools/store-assets.cjs`):
  icono 512×512, imagen destacada 1024×500 y 5 capturas de teléfono 1080×1920.
  Conviene cambiarlas después por capturas reales del teléfono conectado al DSP.

## Antes de subir el primer AAB: la clave de firma
Google Play usa **Play App Signing**: Google guarda la clave final y nosotros firmamos con una
"clave de subida". Esa clave debe ser **siempre la misma**. Hoy Actions la guarda en su caché, que se
borra si pasan 7 días sin compilar. Para que sea permanente hay que guardarla como secreto del
repositorio (`ANDROID_KEYSTORE_B64` y `ANDROID_KEYSTORE_PASS`). Si se pierde, Google permite
pedir un cambio de clave de subida desde la consola (tarda unos días).

## 1. Cuenta de desarrollador
1. <https://play.google.com/console> → crear cuenta **Personal** → pago único de **25 USD**.
2. Verificar identidad (documento) y teléfono.
3. Las cuentas personales nuevas deben hacer una **prueba cerrada con al menos 12 personas
   durante 14 días seguidos** antes de poder publicar en producción.

## 2. Crear la app
**Crear app** → nombre `DSP Car Music` → idioma predeterminado **Español (Latinoamérica)** → App →
Gratis → aceptar declaraciones.

## 3. Ficha de Play Store
- **Nombre** (30): `DSP Car Music`
- **Descripción breve** (80): `Ajusta por Bluetooth el DSP de tu auto: ecualizador, cortes, retardos y más.`
- **Descripción completa**:

```
Controla desde el teléfono el procesador de sonido (DSP) de tu auto por Bluetooth.

• Ecualizador gráfico de 31 bandas, general y por salida, con curvas sugeridas según el tipo de parlante.
• Ecualización automática con el micrófono del teléfono y ruido rosa.
• Paso alto y paso bajo por salida, con filtros sugeridos para tweeter, medio-grave, rango completo y subwoofer.
• Alineación temporal: retardo por salida a partir de las distancias, y balance y fader sobre el mapa del auto.
• Perfiles seguros para tu subwoofer.
• Probar parlantes uno por uno, comparar con y sin EQ, deshacer cambios.
• Guarda tus ajustes con nombre y recupéralos con tu cuenta al cambiar de teléfono.

Compatible con DSP que usan la app "Car Music" (Bluetooth "Car Music(BLE)").
```

- **Categoría**: Música y audio (o Herramientas). **Etiquetas**: audio de auto, ecualizador.
- **Correo de contacto**: el tuyo (lo pide la consola; se muestra en la ficha).
- **Imágenes**: las de `store/`.

## 4. Contenido de la app (Política)
| Sección | Respuesta |
|---|---|
| Política de privacidad | `https://windradefarren.github.io/dsp-web/privacidad.html` |
| Acceso a la app | Todo funciona sin cuenta; la cuenta es opcional → "Toda la funcionalidad está disponible sin restricciones" |
| Anuncios | No contiene anuncios |
| Clasificación del contenido | Cuestionario IARC → categoría "Utilidad / herramienta"; todo "No" → Apto para todos |
| Público objetivo | 18 años o más (evita requisitos de apps para niños) |
| Apps de noticias / salud / gobierno / préstamos | No |
| ID de publicidad | No usa |
| Eliminación de cuentas | Sí se crean cuentas → URL: `https://windradefarren.github.io/dsp-web/privacidad.html#eliminar` (explica cómo borrarla desde la app o la web) |

### Seguridad de los datos
- ¿Recopila o comparte datos? **Sí recopila, no comparte.**
- ¿Cifrado en tránsito? **Sí.** ¿El usuario puede pedir que se borren? **Sí.**
- Datos recopilados:
  - **Información personal → Dirección de correo**: recopilado, opcional, *Administración de la cuenta*.
  - **Información y rendimiento de la app → Registros de fallos / Otros datos de diagnóstico**: opcional, *Estadísticas / Diagnóstico* (solo si se activan los registros).
  - **Archivos y documentos / Otros contenidos generados por el usuario** (ajustes guardados): opcional, *Funcionalidad de la app*.
- **Audio (micrófono)**: no se recopila (se procesa en el teléfono y no sale de él).
- **Ubicación**: no (el permiso de Bluetooth se pide con `neverForLocation`).

## 5. Prueba cerrada (obligatoria para cuentas personales nuevas)
1. **Pruebas → Prueba cerrada → Crear canal** → lista de correos de los testers (12 o más).
2. **Crear versión** → subir `DSP-Car-Music-PlayStore.aab` (de Releases) → notas de versión → revisar y publicar.
3. Compartir el enlace de inscripción con los testers; deben instalarla y mantenerla **14 días**.
4. Después: **Producción → Solicitar acceso** (preguntas sobre la prueba) → crear versión con el AAB más reciente.

## 6. Actualizaciones
Cada push a `main` genera un AAB con versión mayor. Para publicar una actualización: subir el AAB nuevo
en el canal correspondiente. Si cambia lo que se recopila, actualizar la sección de seguridad de datos.
