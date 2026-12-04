# Servidor de registros (Cloudflare Worker)

Un servidor pequeño y gratuito que recibe el diagnóstico de la app y lo guarda en `logs/` del
repositorio privado `dsp-logs`. El token de GitHub vive **solo en el servidor**; en la app (web,
Android o Windows) basta con la dirección del servidor y una **clave corta**.

Código: [`worker/logs-worker.js`](../worker/logs-worker.js). El plan gratuito de Cloudflare
(100 000 peticiones al día) sobra.

## 1. Token de GitHub (una sola vez)
1. GitHub → **Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token**.
2. Nombre: `dsp-logs-worker`. Caducidad: la más larga que permita (o sin caducidad).
3. **Repository access → Only select repositories →** `dsp-logs`.
4. **Permissions → Repository permissions → Contents: Read and write**.
5. Generar y copiar el token (`github_pat_…`). No se vuelve a mostrar.

## 2. Crear el Worker
1. Entrar (o crear cuenta gratis) en <https://dash.cloudflare.com>.
2. **Workers & Pages → Create → Create Worker** (plantilla "Hello World").
3. Nombre: `dsp-logs` → **Deploy**.
4. **Edit code**: borrar todo, pegar el contenido de `worker/logs-worker.js` → **Deploy**.

## 3. Secretos y variables
En el Worker: **Settings → Variables and Secrets → Add**:

| Nombre     | Tipo   | Valor |
|------------|--------|-------|
| `GH_TOKEN` | Secret | el token del paso 1 |
| `LOG_KEY`  | Secret | una clave corta inventada, p. ej. `pino-azul-73` (varias separadas por comas si se quiere una por persona) |
| `REPO`     | Text   | `WindradeFarren/dsp-logs` (opcional; es el valor por defecto) |

Guardar con **Deploy**.

## 4. Comprobar
Abrir en el navegador la dirección del Worker (algo como `https://dsp-logs.<tu-cuenta>.workers.dev`).
Debe responder:

```json
{"ok":true,"service":"dsp-logs","configured":true}
```

Si `configured` sale `false`, falta `GH_TOKEN` o `LOG_KEY`.

## 5. En la app
**Ajustes → Registros en GitHub → Enviar por: Servidor de registros**, escribir la dirección y la
clave, y pulsar **Subir ahora**. Si la dirección se incorpora en la app como predeterminada
(`LOG_SERVER_DEFAULT` en `src/app.js`), solo hace falta la clave.

## Seguridad
- Sin la clave el servidor responde 401 y no escribe nada. La clave se compara en tiempo constante.
- Si una clave se filtra, basta con cambiar `LOG_KEY` (las otras claves siguen valiendo).
- El token solo puede escribir en `dsp-logs`; cada registro tiene un máximo de 4 MB.
- El servidor no lee nada del repositorio: solo crea archivos nuevos.
