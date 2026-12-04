# Cuentas de usuario (Firebase)

La app guarda en la nube lo que guarda en el aparato (curvas, espacios de ajustes, perfiles,
preferencias, clave del servidor de registros) para recuperarlo al reinstalar o en otro teléfono.
Usa **Firebase Authentication** (correo y contraseña) y **Cloud Firestore**, por REST y sin
librerías (`src/cloud.js`). El plan gratuito (Spark) alcanza de sobra.

## 1. Crear el proyecto
1. <https://console.firebase.google.com> → **Agregar proyecto** → nombre `dsp-car-music`
   (Google Analytics: no hace falta).
2. **Compilación → Authentication → Comenzar → Correo electrónico/contraseña → Habilitar → Guardar.**
3. **Compilación → Firestore Database → Crear base de datos** → ubicación cercana (p. ej.
   `us-central1` o `southamerica-east1`) → **modo de producción**.
4. En Firestore → **Reglas**: pegar el contenido de [`firebase/firestore.rules`](../firebase/firestore.rules) → **Publicar**.

## 2. Datos para la app
**Configuración del proyecto (⚙) → General → Tus apps → Web (`</>`)** → registrar `dsp-web`
(sin Hosting). De la configuración que muestra solo hacen falta:

```js
apiKey: "AIza…",
projectId: "dsp-car-music-xxxxx",
```

Esos dos valores van en `FIREBASE_CONFIG` de `src/cloud.js`. La `apiKey` web de Firebase **no es
secreta** (identifica el proyecto); lo que protege los datos son las reglas de Firestore, que
solo dejan a cada usuario leer y escribir su propio documento.

Opcional (recomendado): en Google Cloud Console → APIs y servicios → Credenciales, restringir la
clave a las APIs *Identity Toolkit*, *Token Service* y *Cloud Firestore*.

## 3. Correo de cambio de contraseña
Authentication → **Plantillas** → *Restablecimiento de contraseña*: elegir idioma **español**.

## Cómo funciona
- Documento `users/{uid}` con `data` (texto JSON con las claves `dsp-web:*` del aparato),
  `updatedAt`, `device` y `version`.
- No se suben: el token de GitHub, el último DSP, el micrófono, la pestaña ni opciones del aparato.
- Se guarda unos 4 s después de cada cambio y al salir. Al abrir, si la nube tiene algo más
  nuevo de otro aparato, lo trae (o pregunta si este aparato también tenía cambios sin subir).
- **Eliminar cuenta** borra el documento y el usuario (exigido por Google Play).
