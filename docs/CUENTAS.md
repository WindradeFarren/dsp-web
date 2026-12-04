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

## 4. Entrar con Google (página web y app de Android)
Google no deja iniciar sesión dentro de un WebView ni de Electron:
- **Navegador** (Chrome, Edge, Bluefy): la página va a Google y vuelve con `#id_token=…`; la app
  comprueba `state` y `nonce`, quita el token de la dirección y entra en Firebase con `accounts:signInWithIdp`.
- **Android**: plugin propio `GoogleSignIn` (`android-shell/native/`, Credential Manager) que pide la
  cuenta del teléfono y devuelve el `id_token` (destinatario: el cliente **web**); después, lo mismo.
  Google solo lo acepta si en Google Cloud existe un cliente OAuth **Android** con el paquete
  `io.github.windradefarren.dspweb` y la **SHA-1 de la clave que firma la app**: la de subida
  (APK de Releases) y, al publicar en Play, también la de *Play App Signing* (Play Console →
  Integridad de la app). Sin eso el error es `NO_CREDENTIAL` o "Developer console is not set up correctly".
- **Windows**: todavía no (solo correo y contraseña).

1. Authentication → **Método de acceso → Google → Habilitar**. El **ID de cliente web** que muestra
   va en `googleClientId` de `FIREBASE_CONFIG` (`src/cloud.js`).
2. Authentication → Configuración → **Dominios autorizados**: `windradefarren.github.io`.
3. Google Cloud Console → APIs y servicios → Credenciales → *Web client (auto created by Google Service)*:
   - URI de redireccionamiento: `https://windradefarren.github.io/dsp-web/`
   - Orígenes de JavaScript: `https://windradefarren.github.io`

Si ya existe una cuenta con contraseña con el mismo correo, Firebase no las une sola: la app avisa
y hay que entrar con la contraseña.

## Cómo funciona
- Documento `users/{uid}` con `data` (texto JSON con las claves `dsp-web:*` del aparato),
  `updatedAt`, `device` y `version`.
- No se suben: el token de GitHub, el último DSP, el micrófono, la pestaña ni opciones del aparato.
- Se guarda unos 4 s después de cada cambio y al salir. Al abrir, si la nube tiene algo más
  nuevo de otro aparato, lo trae (o pregunta si este aparato también tenía cambios sin subir).
- **Eliminar cuenta** borra el documento y el usuario (exigido por Google Play).
