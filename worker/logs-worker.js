// Servidor de registros (Cloudflare Worker). La app le manda el diagnóstico con una clave corta y
// él lo guarda en la carpeta logs/ del repositorio privado usando el token de GitHub, que solo
// existe aquí como secreto. Así ninguna app necesita el token.
//
// Variables del Worker (Settings → Variables and Secrets):
//   GH_TOKEN  (secreto)  token fine-grained con "Contents: Read and write" solo en el repositorio
//   LOG_KEY   (secreto)  clave corta que se escribe en la app (o varias separadas por comas)
//   REPO      (texto)    usuario/repositorio, por defecto WindradeFarren/dsp-logs
//
// Rutas: GET / → estado · POST /logs → { name, day?, content (base64) } con cabecera X-Log-Key.

const MAX_BYTES = 4 * 1024 * 1024; // 4 MB por registro
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Log-Key',
  'Access-Control-Max-Age': '86400',
};
const json = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8' } });

// Comparación en tiempo constante (sobre el hash, para no filtrar la longitud).
async function sameSecret(a, b) {
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([a, b].map((s) => crypto.subtle.digest('SHA-256', enc.encode(String(s)))));
  const u = new Uint8Array(x), v = new Uint8Array(y);
  let d = 0;
  for (let i = 0; i < u.length; i++) d |= u[i] ^ v[i];
  return d === 0;
}
async function keyOk(given, env) {
  const keys = String(env.LOG_KEY || '').split(',').map((k) => k.trim()).filter(Boolean);
  let ok = false;
  for (const k of keys) if (await sameSecret(given, k)) ok = true;
  return ok;
}

export async function handle(req, env) {
  const url = new URL(req.url);
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (req.method === 'GET' && url.pathname === '/') return json(200, { ok: true, service: 'dsp-logs', configured: !!(env.GH_TOKEN && env.LOG_KEY) });
  if (req.method !== 'POST' || url.pathname !== '/logs') return json(404, { error: 'No encontrado' });
  if (!env.GH_TOKEN || !env.LOG_KEY) return json(500, { error: 'El servidor no tiene GH_TOKEN o LOG_KEY' });
  if (!(await keyOk(req.headers.get('X-Log-Key') || '', env))) return json(401, { error: 'Clave incorrecta' });
  if (+(req.headers.get('Content-Length') || 0) > MAX_BYTES) return json(413, { error: 'Registro demasiado grande' });
  const text = await req.text();
  if (text.length > MAX_BYTES) return json(413, { error: 'Registro demasiado grande' });
  let body;
  try { body = JSON.parse(text); } catch { return json(400, { error: 'JSON no válido' }); }
  const content = String(body.content || '').replace(/\s+/g, '');
  if (!content || !/^[A-Za-z0-9+/]+={0,2}$/.test(content)) return json(400, { error: 'Contenido no válido (se espera base64)' });
  let name = String(body.name || '').replace(/[^\w.-]+/g, '_').replace(/\.{2,}/g, '_').replace(/_+/g, '_').replace(/^[._]+/, '').slice(0, 90) || `registro-${Date.now()}`;
  if (!name.endsWith('.txt')) name += '.txt';
  const day = /^\d{4}-\d\d-\d\d$/.test(body.day || '') ? body.day : new Date().toISOString().slice(0, 10);
  const repo = /^[\w.-]+\/[\w.-]+$/.test(env.REPO || '') ? env.REPO : 'WindradeFarren/dsp-logs';
  const path = `logs/${day}/${name}`;
  const r = await fetch(`https://api.github.com/repos/${repo}/contents/${path}`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${env.GH_TOKEN}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', 'User-Agent': 'dsp-logs-worker' },
    body: JSON.stringify({ message: `Registro ${day} ${name}`, content }),
  });
  if (!r.ok) {
    const why = r.status === 401 ? 'el token de GitHub no es válido o caducó'
      : r.status === 404 ? 'el repositorio no existe o el token no tiene acceso'
        : r.status === 403 ? 'el token no tiene permiso de escritura'
          : r.status === 422 ? 'ya existe un archivo con ese nombre' : '';
    return json(502, { error: `GitHub respondió ${r.status}${why ? `: ${why}` : ''}` });
  }
  return json(201, { ok: true, path });
}

export default { fetch: (req, env) => handle(req, env).catch((e) => json(500, { error: String(e?.message || e) })) };
