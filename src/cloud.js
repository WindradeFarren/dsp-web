// Cuenta de usuario (Firebase Auth + Firestore por REST, sin librerías): guarda en la nube los
// ajustes de la app (curvas, espacios, perfiles, preferencias) para recuperarlos al cambiar de
// teléfono o reinstalar. Se usa correo y contraseña porque el inicio con Google no funciona
// dentro de las apps (WebView de Android, Electron).
//
// Todo lo guardado en el navegador con el prefijo "dsp-web:" se sincroniza, salvo lo que es
// propio de este aparato o secreto (CLOUD_SKIP).

// Proyecto de Firebase (la apiKey web de Firebase no es secreta: el acceso lo limitan las reglas).
// googleClientId: cliente OAuth web (Authentication → Google). Solo sirve en el navegador: Google no
// deja iniciar sesión dentro de las apps (WebView de Android, Electron).
export const FIREBASE_CONFIG = {
  apiKey: 'AIzaSyD-QYMWIACPBCgYJofLA568lbGWnIxku1U',
  projectId: 'dsp-car-music',
  googleClientId: '509946440595-k6sj3lhqe0sil7ecrcntbg4darke3c6n.apps.googleusercontent.com',
};

// Inicio con Google por redirección (funciona también en Bluefy, donde las ventanas emergentes fallan):
// la página va a Google y vuelve con #id_token=… en la dirección.
export function googleAuthUrl({ clientId, redirectUri, state, nonce }) {
  const p = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, response_type: 'id_token', scope: 'openid email profile', state, nonce, prompt: 'select_account' });
  return `https://accounts.google.com/o/oauth2/v2/auth?${p}`;
}
// Lee la vuelta de Google: null si la dirección no trae nada de Google.
export function parseGoogleReturn(hash) {
  const p = new URLSearchParams(String(hash || '').replace(/^#/, ''));
  if (!p.has('id_token') && !p.has('error')) return null;
  return { idToken: p.get('id_token') || '', state: p.get('state') || '', error: p.get('error') || '' };
}
// Contenido (sin verificar la firma: eso lo hace Firebase) de un JWT.
export function jwtPayload(t) {
  try {
    const b = String(t).split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const bin = atob(b + '='.repeat((4 - (b.length % 4)) % 4));
    return JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, (ch) => ch.charCodeAt(0))));
  } catch { return null; }
}
export const randomId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');

const PREFIX = 'dsp-web:';
export const CLOUD_SKIP = /^(cloud|ghToken$|ghLast$|lastDevice$|micId$|tab$|opt-)/;
export const CLOUD_MAX = 900000; // Firestore admite ~1 MB por documento

export const cloudSynced = (key) => key.startsWith(PREFIX) && !CLOUD_SKIP.test(key.slice(PREFIX.length));

export function collectLocal(storage) {
  const out = {};
  for (let i = 0; i < storage.length; i++) {
    const k = storage.key(i);
    if (k && cloudSynced(k)) out[k.slice(PREFIX.length)] = storage.getItem(k);
  }
  return out;
}

// Pone en el teléfono lo de la nube: reemplaza lo sincronizable (lo que no viene se borra).
export function applyData(storage, data) {
  const drop = [];
  for (let i = 0; i < storage.length; i++) { const k = storage.key(i); if (k && cloudSynced(k) && !(k.slice(PREFIX.length) in data)) drop.push(k); }
  for (const k of drop) storage.removeItem(k);
  for (const [k, v] of Object.entries(data || {})) if (cloudSynced(PREFIX + k) && typeof v === 'string') storage.setItem(PREFIX + k, v);
}

const AUTH_ERR = {
  EMAIL_EXISTS: 'Ya hay una cuenta con ese correo. Usa "Entrar".',
  EMAIL_NOT_FOUND: 'Correo o contraseña incorrectos.',
  INVALID_PASSWORD: 'Correo o contraseña incorrectos.',
  INVALID_LOGIN_CREDENTIALS: 'Correo o contraseña incorrectos.',
  INVALID_EMAIL: 'El correo no es válido.',
  MISSING_PASSWORD: 'Falta la contraseña.',
  WEAK_PASSWORD: 'La contraseña debe tener al menos 6 caracteres.',
  USER_DISABLED: 'Esta cuenta está desactivada.',
  TOO_MANY_ATTEMPTS_TRY_LATER: 'Demasiados intentos. Espera unos minutos.',
  TOKEN_EXPIRED: 'La sesión caducó. Vuelve a entrar.',
  INVALID_REFRESH_TOKEN: 'La sesión caducó. Vuelve a entrar.',
  USER_NOT_FOUND: 'La cuenta ya no existe.',
  CREDENTIAL_TOO_OLD_LOGIN_AGAIN: 'Por seguridad, cierra sesión y vuelve a entrar antes de eliminar la cuenta.',
  OPERATION_NOT_ALLOWED: 'El proyecto de Firebase no tiene activado ese método de acceso.',
  INVALID_IDP_RESPONSE: 'Google no confirmó el inicio de sesión. Inténtalo de nuevo.',
  FEDERATED_USER_ID_ALREADY_LINKED: 'Esa cuenta de Google ya está unida a otra cuenta.',
};
export class CloudError extends Error {
  constructor(msg, code, status) { super(msg); this.code = code; this.status = status; }
}
export function authMessage(code) {
  const c = String(code || '').split(/[ :]/)[0];
  return AUTH_ERR[c] || (c.startsWith('WEAK_PASSWORD') ? AUTH_ERR.WEAK_PASSWORD : `Error de la cuenta (${code || 'desconocido'})`);
}

// Cliente REST. `session` = { uid, email, idToken, refreshToken, exp } (se guarda fuera).
export function createCloud({ config = FIREBASE_CONFIG, fetch: f = globalThis.fetch, now = () => Date.now() } = {}) {
  const ready = () => !!(config.apiKey && config.projectId);
  const call = async (url, body, form) => {
    let r;
    try {
      r = await f(url, form
        ? { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body).toString() }
        : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    } catch { throw new CloudError('Sin conexión a internet', 'NETWORK'); }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { const code = j?.error?.message || `HTTP_${r.status}`; throw new CloudError(authMessage(code), code, r.status); }
    return j;
  };
  const idt = (p) => `https://identitytoolkit.googleapis.com/v1/accounts:${p}?key=${encodeURIComponent(config.apiKey)}`;
  const sess = (j) => ({ uid: j.localId || j.user_id, email: j.email, idToken: j.idToken || j.id_token, refreshToken: j.refreshToken || j.refresh_token, exp: now() + (+(j.expiresIn || j.expires_in) || 3600) * 1000 });

  async function token(s) {
    if (s.idToken && s.exp - 60000 > now()) return s;
    const j = await call(`https://securetoken.googleapis.com/v1/token?key=${encodeURIComponent(config.apiKey)}`, { grant_type: 'refresh_token', refresh_token: s.refreshToken }, true);
    return { ...s, ...sess(j), email: s.email };
  }
  const docUrl = (uid) => `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(config.projectId)}/databases/(default)/documents/users/${encodeURIComponent(uid)}`;
  async function fsReq(s, method, body) {
    let r;
    try {
      r = await f(docUrl(s.uid), { method, headers: { Authorization: `Bearer ${s.idToken}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    } catch { throw new CloudError('Sin conexión a internet', 'NETWORK'); }
    if (method === 'GET' && r.status === 404) return null;
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      const msg = r.status === 403 ? 'La nube rechazó el acceso (revisa las reglas de Firestore).' : r.status === 401 ? 'La sesión caducó. Vuelve a entrar.' : j?.error?.message || `Error ${r.status} de la nube`;
      throw new CloudError(msg, `FS_${r.status}`, r.status);
    }
    return j;
  }

  return {
    config,
    ready,
    signUp: async (email, password) => sess(await call(idt('signUp'), { email, password, returnSecureToken: true })),
    signIn: async (email, password) => sess(await call(idt('signInWithPassword'), { email, password, returnSecureToken: true })),
    googleReady: () => ready() && !!config.googleClientId,
    // Con el id_token de Google crea la cuenta o entra (la primera vez la crea sola).
    async signInGoogle(idToken, requestUri) {
      const j = await call(idt('signInWithIdp'), { postBody: `id_token=${encodeURIComponent(idToken)}&providerId=google.com`, requestUri, returnSecureToken: true, returnIdpCredential: true });
      if (j.needConfirmation || !j.idToken) throw new CloudError(`Ya hay una cuenta con ${j.email || 'ese correo'} y contraseña. Entra con la contraseña.`, 'NEED_CONFIRMATION');
      return { ...sess(j), isNew: !!j.isNewUser };
    },
    resetPassword: (email) => call(idt('sendOobCode'), { requestType: 'PASSWORD_RESET', email }),
    token,
    // Devuelve { data, updatedAt, device } o null si todavía no hay nada guardado.
    async pull(s) {
      const d = await fsReq(s, 'GET');
      if (!d) return null;
      const F = d.fields || {};
      let data = {};
      try { data = JSON.parse(F.data?.stringValue || '{}'); } catch { /* vacío */ }
      return { data, updatedAt: +(F.updatedAt?.integerValue || 0), device: F.device?.stringValue || '' };
    },
    async push(s, data, device, version = '') {
      const json = JSON.stringify(data);
      if (json.length > CLOUD_MAX) throw new CloudError('Hay demasiados datos guardados para la nube (más de 900 KB).', 'TOO_BIG');
      const updatedAt = now();
      await fsReq(s, 'PATCH', { fields: { data: { stringValue: json }, updatedAt: { integerValue: String(updatedAt) }, device: { stringValue: String(device).slice(0, 80) }, version: { stringValue: String(version) } } });
      return updatedAt;
    },
    async deleteAccount(s) {
      await fsReq(s, 'DELETE');
      await call(idt('delete'), { idToken: s.idToken });
    },
  };
}
