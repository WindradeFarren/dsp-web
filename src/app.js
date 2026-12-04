// Herramienta de diagnóstico y control BLE para el DSP LD8A10P.
// Se empaqueta en un único HTML con build.mjs (las líneas import/export se eliminan).
import { MODELS } from './models.js';
import {
  BLE, BROADCAST_ADDR, CMD, XOVER_TYPES, INPUT_SOURCES,
  buildFrame, FrameAssembler, chunk, cmd, decode, toHex,
} from './protocol.js';
import {
  EQ_MIN, EQ_MAX, GENERAL_LIMIT, SPEAKER_TYPES, STARTER_CURVES, channelCurves, defaultSpeakerType, inRange, clamp,
  dragCurve, finalGain, ownFromFinal, makeSnapshot, checkSnapshot,
  suggestedFilters, sameFilter, finalChannelGain, GAIN_MIN, GAIN_MAX, OFFSET_MIN, OFFSET_MAX,
} from './eqlogic.js';
import { parseEqText, toGraphicEq, interpLog } from './eqimport.js';
import { pinkNoise, bandLevels, proposeCorrection, averageDb, TARGETS, MEAS_RANGE, CORR_MIN, CORR_MAX } from './autoeq.js';
import { msToCm, cmToMs, delaysFromDistances, pairOutputs } from './tuning.js';
import { CARS, CAR_KEYS, headPos, speakerPos, distanceCm, fadeArea, fadeDb, fadeText } from './scene.js';
import { SUB_PROFILES, CUSTOM_DEFAULT, CUSTOM_RANGE, subProfile, eqCap, safeSubPlan } from './subs.js';
import { HELP } from './help.js';
import { FIREBASE_CONFIG, createCloud, collectLocal, applyData, cloudSynced, googleAuthUrl, parseGoogleReturn, jwtPayload, randomId } from './cloud.js';

const $ = (id) => document.getElementById(id);
const uuid16 = (n) => `0000${n.toString(16).padStart(4, '0')}-0000-1000-8000-00805f9b34fb`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CMD_NAME = Object.fromEntries(Object.entries(CMD).map(([k, v]) => [v, k]));
const cmdLabel = (c) => `${CMD_NAME[c] || 'DESCONOCIDO'} (0x${c.toString(16).padStart(4, '0')})`;

const S = {
  device: null, server: null, wChar: null, nChar: null,
  writeMode: 'auto', proId: null, model: null, info: null,
  outputs: 8, bands: 31, state: {}, pending: null,
  queue: Promise.resolve(), busy: 0, keepAlive: null, log: [], gatt: [],
};

// ---------------------------------------------------------------------------
// Registro
// ---------------------------------------------------------------------------
function log(kind, text, hex) {
  const t = new Date();
  const ts = t.toLocaleTimeString('es', { hour12: false }) + '.' + String(t.getMilliseconds()).padStart(3, '0');
  const entry = { ts, kind, text, hex };
  S.log.push(entry);
  const row = document.createElement('div');
  row.className = `log-row k-${kind}`;
  row.innerHTML = `<span class="ts">${ts}</span><span class="kind">${kind}</span><span class="txt"></span>`;
  row.querySelector('.txt').textContent = text + (hex ? `\n${hex}` : '');
  const box = $('log');
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
  box.appendChild(row);
  while (box.childElementCount > 600) box.firstChild.remove();
  if (atBottom) box.scrollTop = box.scrollHeight;
  ghSchedule();
}

// from/to: parte del registro (para subir a GitHub solo lo nuevo de cada vez).
function exportText(from = 0, to = S.log.length) {
  const lines = [
    'Diagnóstico DSP LD8A10P',
    `Fecha: ${new Date().toISOString()}`,
    ...(from || to < S.log.length ? [`Sesión: ${GH.session} · registro ${from + 1}–${to} de esta sesión`] : []),
    `Navegador: ${navigator.userAgent}`,
    `Dispositivo BLE: ${S.device ? S.device.name || '(sin nombre)' : '-'}`,
    `ProId: ${S.proId != null ? '0x' + S.proId.toString(16) : '-'}  Modelo: ${S.model ? S.model.name : 'desconocido'}`,
    `Salidas/bandas usadas: ${S.outputs}/${S.bands}`,
    '', '== GATT ==', ...S.gatt,
    '', '== Estado decodificado ==', JSON.stringify(S.state, null, 1),
    '', '== Registro ==',
    ...S.log.slice(from, to).map((e) => `${e.ts} ${e.kind.padEnd(5)} ${e.text}${e.hex ? '  | ' + e.hex : ''}`),
  ];
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Registros en GitHub: el diagnóstico se sube como archivo a un repositorio (logs/AAAA-MM-DD/…),
// por el servidor de registros (clave corta) o directo con un token personal guardado en el navegador. Cada subida lleva el estado del DSP y
// las líneas del registro nuevas desde la anterior.
// ---------------------------------------------------------------------------
// Preferencias del teléfono que no dependen del DSP conectado.
function gGet(k, def) { try { const v = localStorage.getItem(`dsp-web:${k}`); return v == null ? def : JSON.parse(v); } catch { return def; } }
function gSet(k, v) { try { localStorage.setItem(`dsp-web:${k}`, JSON.stringify(v)); cloudTouch(`dsp-web:${k}`); return true; } catch { return false; } }
const GH = { session: Math.random().toString(36).slice(2, 8), sent: 0, timer: null, first: 0, busy: false };
const GH_QUIET = 90e3, GH_MAXWAIT = 600e3; // sube tras 90 s sin actividad (o cada 10 min como mucho)
// Servidor de registros (worker/logs-worker.js): guarda el token de GitHub; la app solo manda una clave corta.
const LOG_SERVER_DEFAULT = 'https://dsp-logs.windrade.workers.dev';
const ghCfg = () => {
  const token = String(gGet('ghToken', '') || '').trim();
  return {
    mode: gGet('logMode', token ? 'github' : 'server') === 'github' ? 'github' : 'server',
    url: String(gGet('logUrl', LOG_SERVER_DEFAULT) || '').trim().replace(/\/+$/, ''),
    key: String(gGet('logKey', '') || '').trim(),
    repo: String(gGet('ghRepo', 'WindradeFarren/dsp-logs') || '').trim(), token, auto: gGet('ghAuto', true) !== false,
  };
};
const ghReady = (c = ghCfg()) => (c.mode === 'server' ? /^https?:\/\/[^\s/]+/.test(c.url) && !!c.key : !!c.token && /^[\w.-]+\/[\w.-]+$/.test(c.repo));
function ghStatus(t) { const el = $('gh-status'); if (el) el.textContent = t; }
function ghSchedule() {
  if (GH.busy || S.log.length <= GH.sent) return;
  const c = ghCfg();
  if (!c.auto || !ghReady(c)) return;
  const now = Date.now();
  if (!GH.first) GH.first = now;
  clearTimeout(GH.timer);
  GH.timer = setTimeout(() => ghUpload('auto'), Math.max(0, Math.min(GH_QUIET, GH.first + GH_MAXWAIT - now)));
}
function b64utf8(str) {
  const b = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < b.length; i += 0x8000) bin += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
  return btoa(bin);
}
async function ghUpload(reason = 'manual') {
  const c = ghCfg(), manual = reason === 'manual';
  if (!ghReady(c)) { if (manual) toast('err', c.mode === 'server' ? 'Falta la dirección o la clave del servidor' : 'Falta el repositorio o el token de GitHub'); return false; }
  const end = S.log.length;
  if (!manual && end <= GH.sent) return true;
  if (GH.busy) return false;
  GH.busy = true; clearTimeout(GH.timer); GH.first = 0;
  // Se da por enviado antes de esperar: al pasar a otra app el iPhone congela la página y la
  // respuesta puede no llegar nunca aunque el archivo sí se suba (si no, se repetían las líneas).
  const prevSent = GH.sent;
  GH.sent = end;
  ghStatus('Subiendo…');
  if (manual) toast('busy', 'Subiendo el registro…', 20000);
  const d = new Date(), p2 = (n) => String(n).padStart(2, '0');
  const day = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`, hms = `${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`;
  const name = `${hms}-${GH.session}-${reason}.txt`;
  let path = `logs/${day}/${name}`;
  try {
    const content = b64utf8(exportText(prevSent, end));
    const srv = c.mode === 'server';
    const body = JSON.stringify(srv ? { name, day, content } : { message: `Registro ${day} ${hms} (${reason})`, content });
    const r = await fetch(srv ? `${c.url}/logs` : `https://api.github.com/repos/${c.repo}/contents/${path}`, {
      method: srv ? 'POST' : 'PUT', body, keepalive: reason === 'salida' && body.length < 60000,
      headers: srv ? { 'X-Log-Key': c.key, 'Content-Type': 'application/json' }
        : { Authorization: `Bearer ${c.token}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' },
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      const why = srv ? (r.status === 401 ? 'la clave no es correcta' : j.error || '')
        : r.status === 401 ? 'el token no es válido o caducó'
          : r.status === 404 ? `no existe "${c.repo}" o el token no tiene acceso a él`
            : r.status === 403 ? 'el token no tiene permiso de escritura (Contents: Read and write)' : j.message || '';
      throw new Error(`${r.status}: ${why}`);
    }
    if (srv && j.path) path = j.path;
    gSet('ghLast', d.getTime());
    ghStatus(`Último envío: ${d.toLocaleTimeString('es', { hour12: false })} · ${path}`);
    if (manual) { toast('ok', 'Registro subido'); log('OK', `Registro subido: ${path}`); GH.sent = S.log.length; }
    return true;
  } catch (e) {
    if (GH.sent === end) GH.sent = prevSent; // se vuelve a intentar con esas líneas
    ghStatus(`No se pudo subir: ${errText(e)}`);
    if (manual) { toast('err', 'No se pudo subir el registro'); log('WARN', `Registro: ${errText(e)}`); }
    return false;
  } finally { GH.busy = false; }
}
function initGh() {
  const c = ghCfg();
  $('log-mode').value = c.mode;
  $('log-url').value = c.url;
  $('log-key').value = c.key;
  $('gh-repo').value = c.repo;
  $('gh-token').value = c.token;
  $('gh-auto').checked = c.auto;
  const showMode = () => { const m = ghCfg().mode; $('log-server-fields').hidden = m !== 'server'; $('log-gh-fields').hidden = m !== 'github'; };
  const idle = () => { const last = gGet('ghLast', 0); ghStatus(!ghReady() ? 'Sin configurar.' : last ? `Último envío: ${new Date(last).toLocaleString('es', { hour12: false })}` : 'Listo; todavía no se subió nada.'); };
  showMode(); idle();
  $('log-mode').addEventListener('change', (e) => { gSet('logMode', e.target.value); showMode(); idle(); ghSchedule(); });
  $('log-url').addEventListener('change', (e) => { gSet('logUrl', e.target.value.trim().replace(/\/+$/, '').replace(/\/logs$/, '')); $('log-url').value = ghCfg().url; idle(); ghSchedule(); });
  $('log-key').addEventListener('change', (e) => { gSet('logKey', e.target.value.trim()); idle(); ghSchedule(); });
  $('gh-repo').addEventListener('change', (e) => { gSet('ghRepo', e.target.value.trim().replace(/^https?:\/\/github\.com\//, '').replace(/\.git$|\/$/g, '')); $('gh-repo').value = ghCfg().repo; idle(); ghSchedule(); });
  $('gh-token').addEventListener('change', (e) => { gSet('ghToken', e.target.value.trim()); idle(); ghSchedule(); });
  $('gh-auto').addEventListener('change', (e) => { gSet('ghAuto', e.target.checked); if (e.target.checked) ghSchedule(); else clearTimeout(GH.timer); });
  $('gh-send').addEventListener('click', () => ghUpload('manual'));
  // Al salir de la web (o pasar a otra app) se intenta subir lo pendiente.
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden' && ghCfg().auto) ghUpload('salida'); });
}

// ---------------------------------------------------------------------------
// Cuenta (cloud.js): copia en la nube de todo lo guardado en el teléfono, para recuperarlo al
// reinstalar o en otro aparato. Se sube sola unos segundos después de cada cambio.
// ---------------------------------------------------------------------------
const CL = { api: null, timer: null, busy: false };
const CLOUD_WAIT = 4000;
const cloudSess = () => gGet('cloudSession', null);
// Para pruebas se puede poner otro proyecto en dsp-web:cloudCfg ({ apiKey, projectId }).
const cloudApi = () => (CL.api ||= createCloud({ config: gGet('cloudCfg', null)?.apiKey ? gGet('cloudCfg') : FIREBASE_CONFIG }));
const cloudDevice = () => (navigator.bluetooth?.__native ? 'Android' : /Electron/.test(navigator.userAgent) ? 'Windows'
  : /iPhone|iPad/.test(navigator.userAgent) ? 'iPhone' : /Android/.test(navigator.userAgent) ? 'Android (navegador)' : 'Navegador');
const fmtWhen = (t) => new Date(t).toLocaleString('es', { hour12: false, dateStyle: 'short', timeStyle: 'short' });
function cloudStatus(t) { const el = $('cloud-status'); if (el) el.textContent = t; }
function cloudTouch(fullKey) {
  if (!cloudSynced(fullKey) || !cloudSess()) return;
  try { localStorage.setItem('dsp-web:cloudDirty', 'true'); } catch { /* nada */ }
  clearTimeout(CL.timer);
  CL.timer = setTimeout(() => cloudPush(), CLOUD_WAIT);
}
async function cloudToken() {
  const s = await cloudApi().token(cloudSess());
  gSet('cloudSession', s);
  return s;
}
// Sube lo del teléfono. Si otro aparato guardó algo más nuevo, pregunta antes de pisarlo.
async function cloudPush({ force = false } = {}) {
  if (!cloudSess() || !cloudApi().ready()) return false;
  if (CL.busy) { clearTimeout(CL.timer); CL.timer = setTimeout(() => cloudPush(), CLOUD_WAIT); return false; }
  CL.busy = true; clearTimeout(CL.timer);
  try {
    const s = await cloudToken();
    if (!force) {
      const r = await cloudApi().pull(s);
      if (r && r.updatedAt > gGet('cloudSyncedAt', 0)) { CL.busy = false; return cloudConflict(r); }
    }
    gSet('cloudDirty', false);
    const at = await cloudApi().push(s, collectLocal(localStorage), cloudDevice(), 'web');
    gSet('cloudSyncedAt', at);
    cloudStatus(`Guardado en la nube: ${fmtWhen(at)}`);
    return true;
  } catch (e) {
    gSet('cloudDirty', true);
    cloudStatus(`No se pudo guardar en la nube: ${errText(e)}`);
    if (e.status === 400 || e.status === 401) cloudCheckSession(e);
    return false;
  } finally { CL.busy = false; }
}
function cloudCheckSession(e) {
  if (/TOKEN_EXPIRED|INVALID_REFRESH_TOKEN|USER_NOT_FOUND|USER_DISABLED/.test(e.code || '')) { cloudSignOut(true); toast('err', 'La sesión de la cuenta caducó; vuelve a entrar'); }
}
function cloudApply(r) {
  applyData(localStorage, r.data);
  gSet('cloudSyncedAt', r.updatedAt);
  gSet('cloudDirty', false);
  toast('ok', 'Ajustes recuperados de la cuenta; la app se recarga…', 3000);
  log('OK', `Ajustes recuperados de la cuenta (${r.device || '?'}, ${fmtWhen(r.updatedAt)}).`);
  setTimeout(() => location.reload(), 1200);
  return true;
}
function cloudConflict(r) {
  const yes = confirm(`La cuenta tiene ajustes más nuevos, guardados desde ${r.device || 'otro aparato'} el ${fmtWhen(r.updatedAt)}.\n\n`
    + 'Aceptar: usar los de la cuenta (reemplazan los de este aparato).\nCancelar: quedarse con los de este aparato y guardarlos en la cuenta.');
  return yes ? cloudApply(r) : cloudPush({ force: true });
}
// Al abrir la app o al pulsar "Sincronizar": trae lo nuevo o sube lo pendiente.
async function cloudSync(manual = false) {
  if (!cloudSess() || !cloudApi().ready()) return;
  cloudStatus('Sincronizando…');
  try {
    const r = await cloudApi().pull(await cloudToken());
    const dirty = gGet('cloudDirty', false);
    if (!r) return cloudPush({ force: true });
    if (r.updatedAt > gGet('cloudSyncedAt', 0)) return dirty ? cloudConflict(r) : cloudApply(r);
    if (dirty) return cloudPush({ force: true });
    cloudStatus(`Al día · último guardado: ${fmtWhen(r.updatedAt)} (${r.device || '?'})`);
    if (manual) toast('ok', 'La cuenta está al día');
  } catch (e) {
    cloudStatus(`No se pudo sincronizar: ${errText(e)}`);
    if (manual) toast('err', 'No se pudo sincronizar');
    cloudCheckSession(e);
  }
}
async function cloudSignIn(create) {
  const email = $('cloud-email').value.trim(), pass = $('cloud-pass').value;
  if (!email || !pass) { toast('err', 'Escribe el correo y la contraseña'); return; }
  cloudStatus(create ? 'Creando la cuenta…' : 'Entrando…');
  try {
    const s = await (create ? cloudApi().signUp(email, pass) : cloudApi().signIn(email, pass));
    $('cloud-pass').value = '';
    await cloudStart(s, create);
  } catch (e) {
    if (!cloudSess()) cloudStatus(errText(e));
    else cloudStatus(`No se pudo sincronizar: ${errText(e)}`);
    toast('err', errText(e));
  }
}
// Tras entrar (con contraseña o con Google): guarda la sesión y decide qué ajustes quedan.
async function cloudStart(s, create) {
  gSet('cloudSession', s); gSet('cloudSyncedAt', 0); gSet('cloudDirty', true);
  cloudRender();
  log('OK', create ? 'Cuenta creada.' : 'Sesión iniciada en la cuenta.');
  const r = create ? null : await cloudApi().pull(s);
  if (!r) { await cloudPush({ force: true }); toast('ok', create ? 'Cuenta creada; ajustes guardados en la nube' : 'Sesión iniciada; ajustes guardados en la nube'); return; }
  const local = Object.keys(collectLocal(localStorage)).length;
  if (!local || confirm(`La cuenta tiene ajustes guardados desde ${r.device || 'otro aparato'} el ${fmtWhen(r.updatedAt)}.\n\n`
    + 'Aceptar: recuperarlos (reemplazan los de este aparato).\nCancelar: guardar en la cuenta los de este aparato.')) cloudApply(r);
  else { await cloudPush({ force: true }); toast('ok', 'Ajustes de este aparato guardados en la cuenta'); }
}
// --- Entrar con Google: en el navegador por redirección; en la app de Android con el plugin
// nativo GoogleSignIn (android-shell/native). En Windows (Electron) todavía no.
const googleNative = () => {
  const cap = window.Capacitor;
  if (!cap?.isNativePlatform?.()) return null;
  return cap.Plugins?.GoogleSignIn || (window.capacitorExports?.registerPlugin || cap.registerPlugin)?.('GoogleSignIn') || null;
};
const googleAllowed = () => !!googleNative() || (!window.Capacitor?.isNativePlatform?.() && !/Electron/.test(navigator.userAgent) && /^https?:$/.test(location.protocol));
const googleRedirectUri = () => location.origin + location.pathname.replace(/index\.html$/, '');
const GOOGLE_NATIVE_ERR = {
  CANCELED: 'Inicio con Google cancelado.',
  NO_CREDENTIAL: 'No hay ninguna cuenta de Google disponible en este teléfono (o la app no está registrada en Google Cloud).',
};
async function cloudGoogleNative(plugin) {
  const nonce = randomId();
  cloudStatus('Abriendo Google…');
  try {
    let r;
    try { r = await plugin.signIn({ clientId: cloudApi().config.googleClientId, nonce }); }
    catch (e) { throw new Error(GOOGLE_NATIVE_ERR[e.code] || `Google no dejó entrar: ${e.message || e}`); }
    if (jwtPayload(r.idToken)?.nonce !== nonce) throw new Error('La respuesta de Google no corresponde a este intento.');
    cloudStatus('Entrando con Google…');
    const s = await cloudApi().signInGoogle(r.idToken, 'http://localhost');
    await cloudStart(s, s.isNew);
  } catch (e) { const m = errText(e); cloudStatus(m); toast('err', m); log('ERR', m); }
}
function cloudGoogleGo() {
  const plugin = googleNative();
  if (plugin) return cloudGoogleNative(plugin);
  if (S.device?.gatt?.connected && !confirm('Para entrar con Google la página va a Google y vuelve, y se corta la conexión con el DSP (puede que tengas que volver a conectar). Los cambios ya enviados al DSP no se pierden. ¿Continuar?')) return;
  const state = randomId(), nonce = randomId();
  gSet('cloudGoogle', { state, nonce, t: Date.now() });
  cloudStatus('Abriendo Google…');
  location.assign(googleAuthUrl({ clientId: cloudApi().config.googleClientId, redirectUri: googleRedirectUri(), state, nonce }));
}
// Al abrir la página: si viene de vuelta de Google, termina de entrar.
async function cloudGoogleReturn() {
  const r = parseGoogleReturn(location.hash);
  if (!r) return false;
  history.replaceState(null, '', location.pathname + location.search); // quita el token de la dirección
  const want = gGet('cloudGoogle', null);
  try { localStorage.removeItem('dsp-web:cloudGoogle'); } catch { /* nada */ }
  const fail = (m) => { cloudStatus(m); toast('err', m); log('ERR', m); return true; };
  if (r.error) return fail(r.error === 'access_denied' ? 'Inicio con Google cancelado.' : `Google no dejó entrar (${r.error}).`);
  if (!want || want.state !== r.state || Date.now() - want.t > 15 * 60e3 || jwtPayload(r.idToken)?.nonce !== want.nonce) return fail('La respuesta de Google no corresponde a este intento. Vuelve a pulsar "Entrar con Google".');
  cloudStatus('Entrando con Google…');
  try {
    const s = await cloudApi().signInGoogle(r.idToken, googleRedirectUri());
    await cloudStart(s, s.isNew);
  } catch (e) { fail(errText(e)); }
  return true;
}
function cloudSignOut(quiet) {
  clearTimeout(CL.timer);
  for (const k of ['cloudSession', 'cloudSyncedAt', 'cloudDirty']) { try { localStorage.removeItem(`dsp-web:${k}`); } catch { /* nada */ } }
  cloudRender();
  if (!quiet) { cloudStatus('Sesión cerrada. Los ajustes siguen en este aparato.'); log('INFO', 'Sesión de la cuenta cerrada.'); }
}
function cloudRender() {
  const s = cloudSess(), ok = cloudApi().ready();
  $('cloud-logged-out').hidden = !!s;
  $('cloud-logged-in').hidden = !s;
  for (const id of ['cloud-login', 'cloud-signup', 'cloud-reset']) $(id).disabled = !ok;
  $('cloud-google-row').hidden = !(googleAllowed() && cloudApi().googleReady());
  if (s) $('cloud-who').textContent = `Sesión iniciada: ${s.email}`;
  if (!ok) cloudStatus('La cuenta todavía no está activada en esta versión de la app.');
  else if (!s) cloudStatus('Sin sesión: los ajustes solo están en este aparato.');
}
function initCloud() {
  cloudRender();
  $('cloud-login').addEventListener('click', () => cloudSignIn(false));
  $('cloud-signup').addEventListener('click', () => cloudSignIn(true));
  $('cloud-pass').addEventListener('keydown', (e) => { if (e.key === 'Enter') cloudSignIn(false); });
  $('cloud-reset').addEventListener('click', async () => {
    const email = $('cloud-email').value.trim();
    if (!email) { toast('err', 'Escribe primero el correo'); return; }
    try { await cloudApi().resetPassword(email); toast('ok', 'Te enviamos un correo para cambiar la contraseña'); cloudStatus(`Correo de cambio de contraseña enviado a ${email} (mira también en spam).`); }
    catch (e) { toast('err', errText(e)); cloudStatus(errText(e)); }
  });
  $('cloud-sync').addEventListener('click', () => cloudSync(true));
  $('cloud-logout').addEventListener('click', () => cloudSignOut(false));
  $('cloud-delete').addEventListener('click', async () => {
    if (!confirm('¿Eliminar la cuenta y todo lo guardado en la nube? Los ajustes de este aparato no se borran. No se puede deshacer.')) return;
    try {
      await cloudApi().deleteAccount(await cloudToken());
      cloudSignOut(true); cloudStatus('Cuenta eliminada.'); toast('ok', 'Cuenta eliminada'); log('INFO', 'Cuenta eliminada.');
    } catch (e) { toast('err', errText(e)); cloudStatus(`No se pudo eliminar: ${errText(e)}`); }
  });
  // Al salir de la app se sube lo pendiente.
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden' && gGet('cloudDirty', false) && cloudSess()) cloudPush(); });
  $('cloud-google').addEventListener('click', cloudGoogleGo);
  cloudGoogleReturn().then((done) => { if (!done && cloudSess()) cloudSync(); });
}

// ---------------------------------------------------------------------------
// Bluetooth
// ---------------------------------------------------------------------------
async function connect() {
  if (!navigator.bluetooth) {
    showNoBluetooth();
    return;
  }
  const all = $('opt-all').checked;
  const opts = all
    ? { acceptAllDevices: true, optionalServices: [uuid16(BLE.SERVICE)] }
    : { filters: [{ services: [uuid16(BLE.SERVICE)] }, { namePrefix: 'Car Music' }], optionalServices: [uuid16(BLE.SERVICE)] };
  let device;
  try {
    device = await navigator.bluetooth.requestDevice(opts);
  } catch (e) {
    log('ERR', `No se eligió dispositivo: ${errText(e)}`);
    if (!all) log('INFO', 'Si tu DSP no aparece en la lista, marca "Mostrar todos los dispositivos" y vuelve a intentarlo.');
    return;
  }
  await connectDevice(device);
}

// Intenta reconectar al último DSP sin mostrar el selector (solo navegadores con getDevices()).
async function autoReconnect() {
  if (!navigator.bluetooth?.getDevices || !$('opt-autoconn').checked) return;
  let id;
  try { id = localStorage.getItem('dsp-web:lastDevice'); } catch { return; }
  if (!id) return;
  try {
    const d = (await navigator.bluetooth.getDevices()).find((x) => x.id === id);
    if (!d) return;
    log('INFO', `Reconectando a "${d.name || 'DSP'}"…`);
    // Algunos navegadores (Bluefy) solo dejan conectar a un equipo recordado después de "verlo"
    // anunciarse: se escucha hasta 8 s y se conecta en cuanto aparece.
    if (d.watchAdvertisements) {
      const seen = await new Promise((resolve) => {
        const ctl = typeof AbortController === 'function' ? new AbortController() : null;
        const done = (v) => { clearTimeout(t); d.removeEventListener('advertisementreceived', onAdv); try { ctl?.abort(); } catch { /* nada */ } resolve(v); };
        const onAdv = () => done(true);
        const t = setTimeout(() => done(false), 8000);
        d.addEventListener('advertisementreceived', onAdv);
        Promise.resolve().then(() => d.watchAdvertisements(ctl ? { signal: ctl.signal } : undefined)).catch((e) => { log('INFO', `Sin escucha de anuncios (${errText(e)}).`); done(null); });
      });
      if (seen) log('INFO', 'DSP a la vista; conectando…');
      else if (seen === false) log('INFO', 'No se vio el DSP anunciarse en 8 s; se intenta igual.');
      if (S.server || S.device && S.device !== d) return;
    }
    // Al abrir la web el Bluetooth del iPhone a veces aún no está listo y el primer intento falla
    // al instante: se reintenta unas veces antes de pedir que pulses "Conectar".
    for (let i = 0; i < 4; i++) {
      if (i) { await sleep(1500); if (S.server || S.device !== d) return; }
      if (await connectDevice(d, { quiet: i < 3 })) return;
    }
    log('INFO', 'No se pudo reconectar solo. Pulsa "Conectar".');
  } catch (e) { log('INFO', `No se pudo reconectar solo: ${errText(e)}`); }
}

// Devuelve true si quedó conectado. quiet: un fallo se anota como aviso (reintentos automáticos).
async function connectDevice(device, { quiet = false } = {}) {
  S.device = device;
  device.addEventListener('gattserverdisconnected', onDisconnected);
  setStatus('connecting', `Conectando a ${device.name || 'dispositivo'}…`);
  log('INFO', `Conectando a "${device.name || '(sin nombre)'}" id=${device.id}`);
  try {
    S.server = await device.gatt.connect();
    const svc = await S.server.getPrimaryService(uuid16(BLE.SERVICE));
    const chars = await svc.getCharacteristics();
    S.gatt = chars.map((c) => {
      const p = c.properties;
      const props = ['read', 'write', 'writeWithoutResponse', 'notify', 'indicate'].filter((k) => p[k]).join(', ');
      return `${c.uuid}  [${props}]`;
    });
    S.gatt.forEach((l) => log('INFO', `Característica ${l}`));
    S.wChar = await svc.getCharacteristic(uuid16(BLE.CHAR_WRITE));
    S.nChar = await svc.getCharacteristic(uuid16(BLE.CHAR_NOTIFY));
    const asm = new FrameAssembler(onFrame, (e, f) => log('ERR', `Trama descartada: ${e.message}`, toHex(f)));
    S.assembler = asm;
    S.nChar.addEventListener('characteristicvaluechanged', (ev) => {
      const v = new Uint8Array(ev.target.value.buffer.slice(ev.target.value.byteOffset, ev.target.value.byteOffset + ev.target.value.byteLength));
      if ($('opt-raw').checked) log('RAW', `notificación ${v.length} bytes`, toHex(v));
      asm.push(v);
    });
    await S.nChar.startNotifications();
    log('OK', 'Conectado y notificaciones activadas.');
    try { localStorage.setItem('dsp-web:lastDevice', device.id); } catch { /* sin almacenamiento */ }
    setStatus('connected', `Conectado: ${device.name || 'dispositivo'}`);
    updateButtons();
    await identify();
    if (S.proId != null && $('opt-autoread').checked) await readAll();
    return true;
  } catch (e) {
    if (quiet && !S.wChar) {
      log('INFO', `Aún no responde (${errText(e)}); reintentando…`);
      try { if (device.gatt.connected) device.gatt.disconnect(); } catch { /* nada */ }
      S.wChar = S.nChar = S.server = null;
      setStatus('connecting', `Buscando ${device.name || 'el DSP'}…`);
      return false;
    }
    log('ERR', `Error al conectar: ${errText(e)}`);
    if (/service/i.test(e.message)) {
      log('INFO', 'El dispositivo no tiene el servicio 0xAE30. ¿Seguro que es el DSP?');
    }
    disconnect();
    return false;
  }
}

function disconnect() {
  stopKeepAlive();
  if (S.device && S.device.gatt.connected) S.device.gatt.disconnect();
  else onDisconnected();
}

function onDisconnected() {
  stopKeepAlive();
  if (S.pending) { S.pending.reject(new Error('Desconectado')); S.pending = null; }
  S.wChar = S.nChar = S.server = null;
  setStatus('idle', 'Desconectado');
  log('INFO', 'Desconectado.');
  updateButtons();
  renderUI(); renderEq();
}

async function writeFrame(frame) {
  const props = S.wChar.properties;
  let mode = S.writeMode;
  if (mode === 'auto') mode = props.writeWithoutResponse ? 'without' : 'with';
  for (const part of chunk(frame, BLE.CHUNK)) {
    if (mode === 'without') {
      if (S.wChar.writeValueWithoutResponse) await S.wChar.writeValueWithoutResponse(part);
      else await S.wChar.writeValue(part);
      await sleep(8);
    } else {
      if (S.wChar.writeValueWithResponse) await S.wChar.writeValueWithResponse(part);
      else await S.wChar.writeValue(part);
    }
  }
}

function onFrame(f) {
  const name = cmdLabel(f.cmd);
  let decoded = null;
  if (decode[f.cmd]) {
    try { decoded = decode[f.cmd](f.payload); } catch (e) { log('ERR', `No se pudo decodificar ${name}: ${e.message}`); }
  }
  log('RX', `${name} addr=0x${f.addr.toString(16)} len=${f.payload.length}${decoded ? '\n' + JSON.stringify(decoded) : ''}`, toHex(f.raw));
  if (decoded) applyState(f.cmd, decoded);
  if (S.pending) {
    const p = S.pending; S.pending = null;
    p.resolve({ ...f, decoded });
  } else {
    log('INFO', 'Trama recibida sin petición pendiente (el DSP la envió por su cuenta).');
  }
}

// Envía una trama y espera una respuesta (como la app original: 3 intentos).
function transact(frame, label) {
  const run = async () => {
    if (!S.wChar) throw new Error('No conectado');
    const c = frame[4] | (frame[5] << 8);
    const timeout = (c >= 0x0100 && (c & 0xff) === 0x02) || c === CMD.PRESET_LOAD || c === CMD.EQ_BYPASS_SET ? 3000 : 2000;
    for (let attempt = 1; attempt <= 3; attempt++) {
      log('TX', `${label || cmdLabel(c)}${attempt > 1 ? `  (reintento ${attempt - 1})` : ''}`, toHex(frame));
      const wait = new Promise((resolve, reject) => {
        S.pending = { resolve, reject };
        setTimeout(() => { if (S.pending && S.pending.resolve === resolve) { S.pending = null; resolve(null); } }, timeout);
      });
      try { await writeFrame(frame); } catch (e) { S.pending = null; throw new Error(`Fallo al escribir: ${e.message}`); }
      const r = await wait;
      if (r) {
        if (r.cmd !== c && r.cmd !== CMD.ACK) log('WARN', `Se esperaba ${cmdLabel(c)} y llegó ${cmdLabel(r.cmd)}`);
        return r;
      }
      log('WARN', `Sin respuesta en ${timeout} ms`);
    }
    return null;
  };
  S.busy++; updateButtons();
  const p = S.queue.then(run, run);
  S.queue = p.catch(() => {});
  return p.finally(() => { S.busy--; updateButtons(); });
}

// ---------------------------------------------------------------------------
// Flujos
// ---------------------------------------------------------------------------
async function identify() {
  const r = await transact(cmd.devInfoGet(), 'DEV_INFO_GET (difusión)');
  if (!r || r.cmd !== CMD.DEV_INFO_GET) {
    log('ERR', 'El DSP no respondió a la petición de información. Prueba "Modo de escritura" distinto o reconecta.');
    renderAll();
    return;
  }
  S.info = r.decoded;
  S.proId = r.decoded.proId;
  S.model = MODELS[S.proId] || null;
  if (S.model) {
    S.outputs = S.model.outputs; S.bands = S.model.eqBands;
    log('OK', `Modelo reconocido: ${S.model.name} (ProId 0x${S.proId.toString(16)}), ${S.outputs} salidas, ${S.bands} bandas EQ.`);
  } else {
    log('WARN', `ProId 0x${S.proId.toString(16)} no está en la tabla de la app. Ajusta salidas/bandas a mano antes de "Leer todo".`);
  }
  $('cfg-out').value = S.outputs; $('cfg-bands').value = S.bands;
  renderAll(); updateHero();
}

async function readAll() {
  if (S.proId == null) { await identify(); if (S.proId == null) return; }
  S.outputs = clampInt($('cfg-out').value, 1, 32, 8);
  S.bands = clampInt($('cfg-bands').value, 1, 31, 31);
  const a = S.proId;
  const steps = [
    ['PRESET_INFO_GET', cmd.presetInfoGet(a)],
    ['PRESET_NAME_MULTI_GET', cmd.presetNamesGet(a)],
    ['PASSWORD_GET', cmd.passwordGet(a)],
    ['BOOSTER_MULTI_GET', cmd.boosterMultiGet(a)],
    ['DELAY_MULTI_GET', cmd.delayMultiGet(a, S.outputs)],
    ['DELAY_MODE_GET', buildFrame(a, CMD.DELAY_MODE_GET, [0, 0])],
    ['SRC_ATTEN_GET', cmd.srcAttenGet(a)],
    ...Array.from({ length: S.outputs }, (_, ch) => [`EQ_MULTI_GET salida ${ch + 1}`, cmd.eqMultiGet(a, ch, S.bands)]),
    ['GAIN_MULTI_GET', cmd.gainMultiGet(a, S.outputs)],
    ['HPF_MULTI_GET', cmd.hpfMultiGet(a, S.outputs)],
    ['LPF_MULTI_GET', cmd.lpfMultiGet(a, S.outputs)],
    ['INSRC_GET', cmd.inSrcGet(a)],
    ['MASTERVOL_GET', cmd.masterVolGet(a)],
    ['MIX_MULTI_GET', cmd.mixMultiGet(a)],
    ['NOISEGATE_GET', cmd.noiseGateGet(a)],
    ['OUTMODE_MULTI_GET', cmd.outModeMultiGet(a, S.outputs)],
    ['REMOUT_GET', cmd.remoteDelayGet(a)],
  ];
  let ok = 0, fail = 0;
  const prog = $('progress');
  prog.hidden = false; prog.max = steps.length; prog.value = 0;
  for (const [label, frame] of steps) {
    if (!S.wChar) break;
    try {
      const r = await transact(frame, label);
      r ? ok++ : fail++;
    } catch (e) { fail++; log('ERR', `${label}: ${e.message}`); }
    prog.value++;
  }
  prog.hidden = true;
  log(fail ? 'WARN' : 'OK', `Lectura completa: ${ok} respuestas, ${fail} sin respuesta.`);
  initEqLayers();
  initScene();
  initGainLayer();
  initLink();
  initAb();
  renderAll(); renderUI(); renderEq();
  undoRebase();
}

function startKeepAlive() {
  stopKeepAlive();
  S.keepAlive = setInterval(() => {
    if (S.wChar && S.busy === 0 && S.proId != null) transact(cmd.linkStatus(S.proId), 'LINK_STATUS_GET (keep-alive)').catch(() => {});
  }, 6000);
}
function stopKeepAlive() { clearInterval(S.keepAlive); S.keepAlive = null; }

// Escribe el MISMO volumen maestro que ya tiene el DSP: valida el formato de escritura
// y la respuesta (ACK) sin cambiar nada audible.
async function writeTest() {
  const m = S.state.master;
  if (!m) { log('ERR', 'Primero pulsa "Leer todo" para conocer el volumen actual.'); return; }
  if (!confirm(`Se enviará al DSP el MISMO volumen maestro que ya tiene (${fmtDb(m.gainDb)}). No debería oírse ningún cambio. ¿Continuar?`)) return;
  const before = { ...m };
  const r = await transact(cmd.masterVolSet(S.proId, { gainDb: m.gainDb, mute: m.mute, phase: m.phase }), 'MASTERVOL_SET (mismo valor)');
  if (!r) { log('ERR', 'El DSP no respondió a la escritura.'); return; }
  log('OK', `Respuesta a la escritura: ${cmdLabel(r.cmd)}, payload [${toHex(r.payload)}]`);
  const g = await transact(cmd.masterVolGet(S.proId), 'MASTERVOL_GET (verificación)');
  if (g && g.decoded) {
    const same = g.decoded.gainDb === before.gainDb && g.decoded.mute === before.mute;
    log(same ? 'OK' : 'WARN', `Volumen tras la prueba: ${fmtDb(g.decoded.gainDb)} (antes ${fmtDb(before.gainDb)}). ${same ? 'Sin cambios: la escritura funciona.' : 'El valor cambió: revisa el registro.'}`);
  }
  renderAll();
}

async function sendRaw() {
  const c = parseInt($('raw-cmd').value.replace(/^0x/i, ''), 16);
  if (!(c >= 0 && c <= 0xffff)) { log('ERR', 'Código de comando inválido (usa hexadecimal, p. ej. 1001).'); return; }
  const hex = $('raw-payload').value.replace(/0x/gi, '').replace(/[^0-9a-f]/gi, '');
  if (hex.length % 2) { log('ERR', 'El payload debe tener un número par de dígitos hexadecimales.'); return; }
  const payload = hex.match(/../g)?.map((h) => parseInt(h, 16)) || [];
  const isSet = ((c >> 8) & 1) === 1 || c === CMD.DEV_RESET || c === CMD.PASSWORD_SET || (c >= 0x0102 && c <= 0x0108 && c !== 0x0103 && c !== 0x0104);
  if (isSet && !confirm(`El comando ${cmdLabel(c)} MODIFICA la configuración del DSP. ¿Enviarlo?`)) return;
  const addr = $('raw-broadcast').checked ? BROADCAST_ADDR : (S.proId ?? BROADCAST_ADDR);
  try { await transact(buildFrame(addr, c, payload), `Manual ${cmdLabel(c)}`); } catch (e) { log('ERR', e.message); }
  renderAll();
}

// ---------------------------------------------------------------------------
// Datos locales (por modelo de DSP, en el almacenamiento del navegador)
// ---------------------------------------------------------------------------
const lsKey = (k) => `dsp-web:${S.proId}:${k}`;
function lsGet(k, def) {
  try { const v = localStorage.getItem(lsKey(k)); return v == null ? def : JSON.parse(v); } catch { return def; }
}
function lsSet(k, v) {
  try { localStorage.setItem(lsKey(k), JSON.stringify(v)); cloudTouch(lsKey(k)); return true; } catch { return false; }
}

const EQ = {
  view: 'general', mode: 'string', width: 2, sel: null,
  general: null, own: {}, types: {},
  dirty: new Set(), syncing: false, multiOk: null, status: '',
};

function typeOf(ch) { return EQ.types[ch] || defaultSpeakerType(S.state.outModes?.[ch]?.spk); }
function eqChannels() { return Object.keys(S.state.eq || {}).map(Number).filter((ch) => typeOf(ch) !== 'none'); }

// Tras leer del DSP: carga la capa general y los tipos guardados y calcula la capa propia de cada salida.
function initEqLayers() {
  const n = S.bands;
  const g = lsGet('general', null);
  EQ.general = Array.isArray(g) && g.length === n ? g : Array(n).fill(0);
  EQ.types = lsGet('types', {}) || {};
  deriveOwn();
}
function deriveOwn(chs) {
  for (const ch of chs || Object.keys(S.state.eq || {}).map(Number)) {
    const bands = S.state.eq[ch];
    EQ.own[ch] = bands.map((b, i) => ownFromFinal(b.gainDb, EQ.general[i] || 0, typeOf(ch), b.fc));
  }
}
function targetGains(ch) {
  return S.state.eq[ch].map((b, i) => capEq(ch, b.fc, finalGain(EQ.own[ch][i], EQ.general[i] || 0, typeOf(ch), b.fc)));
}

// ---------------------------------------------------------------------------
// Envío del EQ al DSP (agrupa los cambios y los manda salida por salida)
// ---------------------------------------------------------------------------
function queueEqSync(chs) {
  chs.forEach((ch) => EQ.dirty.add(ch));
  if (AB.off) { setEqStatus('EQ desactivado para comparar: los cambios se enviarán al volver a "Con EQ".'); return; }
  if (!EQ.syncing) syncEq().catch((e) => log('ERR', `EQ: ${e.message}`));
}
async function syncEq() {
  EQ.syncing = true;
  try {
    while (EQ.dirty.size && S.wChar) {
      const ch = EQ.dirty.values().next().value;
      EQ.dirty.delete(ch);
      setEqStatus(`Enviando salida ${ch + 1}…`);
      await sendEqChannel(ch, targetGains(ch));
    }
  } finally {
    EQ.syncing = false;
    setEqStatus(EQ.dirty.size ? '' : 'Todo enviado al DSP.');
  }
}
async function sendEqChannel(ch, gains) {
  const bands = S.state.eq[ch];
  gains = gains.map((g, i) => capEq(ch, bands[i].fc, g));
  const changed = gains.map((g, i) => (g !== bands[i].gainDb ? i : -1)).filter((i) => i >= 0);
  if (!changed.length) return true;
  const useMulti = changed.length > 3 && EQ.multiOk !== false;
  if (useMulti) {
    const next = bands.map((b, i) => ({ ...b, gainDb: gains[i] }));
    const ok = await sendSet(cmd.eqMultiSet(S.proId, ch, next), `EQ salida ${ch + 1}: ${changed.length} bandas`);
    if (ok && EQ.multiOk === null) {
      // Primera vez en la sesión: se comprueba releyendo que el DSP entendió la trama completa.
      const r = await transact(cmd.eqMultiGet(S.proId, ch, S.bands), `EQ_MULTI_GET salida ${ch + 1} (verificación)`);
      EQ.multiOk = !!r?.decoded && r.decoded.bands.every((b, i) => b.gainDb === gains[i]);
      log(EQ.multiOk ? 'OK' : 'WARN', EQ.multiOk ? 'El envío de EQ completo funciona.' : 'El envío de EQ completo no se aplicó bien: se usará banda por banda.');
      if (EQ.multiOk) return true;
    } else if (ok) {
      next.forEach((b, i) => { bands[i].gainDb = b.gainDb; });
      return true;
    }
    if (EQ.multiOk === null) EQ.multiOk = false;
  }
  let all = true;
  for (const i of changed) {
    if (S.state.eq[ch][i].gainDb === gains[i]) continue;
    const b = S.state.eq[ch][i];
    if (await sendSet(cmd.eqSet(S.proId, ch, i, { ...b, gainDb: gains[i] }), `EQ salida ${ch + 1} ${fmtHz(b.fc)} ${fmtDb(gains[i])}`)) b.gainDb = gains[i];
    else all = false;
  }
  return all;
}
function setEqStatus(t) { EQ.status = t; const el = $('eq-status'); if (el) el.textContent = t; }

// ---------------------------------------------------------------------------
// Editor gráfico
// ---------------------------------------------------------------------------
const G = { W: 640, H: 360, L: 40, R: 14, T: 14, B: 40 };
function eqLayer() { return EQ.view === 'general' ? EQ.general : EQ.own[EQ.view]; }
function eqLimits() { return EQ.view === 'general' ? [-GENERAL_LIMIT, GENERAL_LIMIT] : [EQ_MIN, EQ_MAX]; }
function eqFreqs() { const ch = eqChannels()[0]; return (S.state.eq[EQ.view === 'general' ? ch : EQ.view] || []).map((b) => b.fc); }
function eqVisible() {
  const fcs = eqFreqs();
  if (EQ.view === 'general') return fcs.map((_, i) => i);
  return fcs.map((f, i) => (inRange(typeOf(EQ.view), f) ? i : -1)).filter((i) => i >= 0);
}
const shortHz = (f) => (f >= 1000 ? `${trimNum((f / 1000).toFixed(1))}k` : String(f));

function eqGeom() {
  const vis = eqVisible(), [lo, hi] = eqLimits();
  const pw = G.W - G.L - G.R, ph = G.H - G.T - G.B;
  const x = (k) => G.L + (vis.length > 1 ? (k * pw) / (vis.length - 1) : pw / 2);
  const y = (g) => G.T + ((hi - g) / (hi - lo)) * ph;
  return { vis, lo, hi, ph, x, y };
}

function drawEqGraph() {
  const svg = $('eq-svg');
  if (!svg) return;
  const { vis, lo, hi, x, y } = eqGeom();
  const layer = eqLayer(), fcs = eqFreqs();
  const parts = [];
  for (let g = lo; g <= hi; g += 3) {
    const major = g % 6 === 0;
    parts.push(`<line x1="${G.L}" x2="${G.W - G.R}" y1="${y(g)}" y2="${y(g)}" class="${g === 0 ? 'eq-zero' : major ? 'eq-grid' : 'eq-grid2'}"/>`);
    if (major) parts.push(`<text x="${G.L - 6}" y="${y(g) + 4}" class="eq-lbl" text-anchor="end">${g > 0 ? '+' : ''}${g}</text>`);
  }
  const step = vis.length > 16 ? 3 : vis.length > 9 ? 2 : 1;
  vis.forEach((bi, k) => { if (k % step === 0 || k === vis.length - 1) parts.push(`<text x="${x(k)}" y="${G.H - 10}" class="eq-lbl" text-anchor="middle">${shortHz(fcs[bi])}</text>`); });
  if (EQ.view !== 'general') {
    const fin = targetGains(EQ.view);
    parts.push(`<polyline class="eq-final" points="${vis.map((bi, k) => `${x(k)},${y(clamp(fin[bi], lo, hi))}`).join(' ')}"/>`);
  }
  const pts = vis.map((bi, k) => `${x(k)},${y(layer[bi])}`).join(' ');
  if (vis.length) parts.push(`<polygon class="eq-area" points="${x(0)},${y(0)} ${pts} ${x(vis.length - 1)},${y(0)}"/>`);
  parts.push(`<polyline class="eq-line" points="${pts}"/>`);
  vis.forEach((bi, k) => parts.push(`<circle cx="${x(k)}" cy="${y(layer[bi])}" r="${bi === EQ.sel ? 11 : 7}" class="eq-pt${bi === EQ.sel ? ' sel' : ''}"/>`));
  svg.innerHTML = `<defs><linearGradient id="eqfill" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fa2d48" stop-opacity=".35"/><stop offset="1" stop-color="#fa2d48" stop-opacity=".03"/></linearGradient></defs>${parts.join('')}`;
  const has = EQ.sel != null && vis.includes(EQ.sel);
  const f = $('eq-sel-f'), box = $('eq-sel');
  if (f) f.textContent = has ? fmtHz(fcs[EQ.sel]) : 'Toca o arrastra un punto';
  if (box) {
    box.hidden = !has;
    const inp = box.querySelector('.num');
    if (has && inp !== document.activeElement) inp.value = numText(layer[EQ.sel]);
  }
  document.querySelectorAll('.eq-sel-row [data-needs-sel]').forEach((b) => { b.disabled = !has || AB.off; });
  renderEqParam();
}

// ---------------------------------------------------------------------------
// Toques seguros: en superficies que se arrastran (gráfico del EQ, mapa del auto) el dedo tiene
// que quedarse quieto un instante antes de cambiar algo. Si se mueve enseguida, se desplaza la página.
// ---------------------------------------------------------------------------
const HOLD_MS = 220;
const FLING = { raf: 0 };
function stopFling() { cancelAnimationFrame(FLING.raf); FLING.raf = 0; }
function fling(v) { // v en px/ms (positivo = el dedo bajó = la página sube)
  stopFling();
  let last = performance.now();
  const step = (t) => {
    const dt = Math.min(48, t - last); last = t;
    window.scrollBy(0, -v * dt);
    v *= Math.pow(0.996, dt);
    if (Math.abs(v) > 0.02) FLING.raf = requestAnimationFrame(step); else FLING.raf = 0;
  };
  if (Math.abs(v) > 0.1) FLING.raf = requestAnimationFrame(step);
}
function touchGate(el, { begin, move, end, tap, immediate }) {
  let g = null;
  el.addEventListener('pointerdown', (e) => {
    if (e.button > 0) return;
    stopFling();
    e.preventDefault();
    try { el.setPointerCapture(e.pointerId); } catch { /* nada */ }
    if (e.pointerType === 'mouse' || immediate?.(e)) {
      g = { id: e.pointerId, mode: begin(e) ? 'drag' : 'tapwait', ev: e };
      return;
    }
    g = { id: e.pointerId, mode: 'wait', x0: e.clientX, y0: e.clientY, y: e.clientY, t: performance.now(), v: 0, ev: e };
    const gg = g;
    gg.timer = setTimeout(() => {
      if (g !== gg || gg.mode !== 'wait') return;
      gg.mode = begin(gg.ev) ? 'drag' : 'tapwait';
      if (gg.mode === 'drag') navigator.vibrate?.(10);
    }, HOLD_MS);
  });
  el.addEventListener('pointermove', (e) => {
    if (!g || e.pointerId !== g.id) return;
    if (g.mode === 'drag') { move(e); return; }
    if (g.mode === 'tapwait') return;
    if (g.mode === 'wait') {
      g.ev = e;
      if (Math.hypot(e.clientX - g.x0, e.clientY - g.y0) <= 8) return;
      clearTimeout(g.timer);
      g.mode = 'scroll';
    }
    const now = performance.now(), dy = e.clientY - g.y, dt = Math.max(1, now - g.t);
    window.scrollBy(0, -dy);
    g.v = 0.7 * (dy / dt) + 0.3 * g.v;
    g.y = e.clientY; g.t = now;
  });
  const fin = (e, cancel) => {
    if (!g || e.pointerId !== g.id) return;
    const gg = g; g = null;
    clearTimeout(gg.timer);
    if (gg.mode === 'drag') end(e);
    else if (gg.mode === 'scroll') { if (performance.now() - gg.t < 80) fling(gg.v); }
    else if (!cancel && tap) tap(gg.ev.type === 'pointermove' ? e : gg.ev);
  };
  el.addEventListener('pointerup', (e) => fin(e, false));
  el.addEventListener('pointercancel', (e) => fin(e, true));
}

function eqPointer(svg) {
  let drag = null;
  const toSvg = (ev) => {
    const r = svg.getBoundingClientRect();
    return { x: ((ev.clientX - r.left) / r.width) * G.W, y: ((ev.clientY - r.top) / r.height) * G.H };
  };
  const begin = (ev) => {
    const { vis, x, lo, hi, ph } = eqGeom();
    if (!vis.length || AB.off) return false;
    const p = toSvg(ev);
    let best = 0;
    vis.forEach((_, k) => { if (Math.abs(x(k) - p.x) < Math.abs(x(best) - p.x)) best = k; });
    EQ.sel = vis[best];
    const allowed = eqFreqs().map((_, i) => vis.includes(i));
    drag = { id: ev.pointerId, y0: p.y, start: eqLayer().slice(), idx: vis[best], allowed, scale: (hi - lo) / ph, lo, hi, moved: false };
    drawEqGraph();
    return true;
  };
  const move = (ev) => {
    if (!drag || ev.pointerId !== drag.id) return;
    const p = toSvg(ev);
    const target = drag.start[drag.idx] + (drag.y0 - p.y) * drag.scale;
    const width = EQ.mode === 'string' ? EQ.width : 0;
    const next = dragCurve(drag.start, drag.idx, Math.round(target * 2) / 2, width, drag.lo, drag.hi, drag.allowed);
    const layer = eqLayer();
    next.forEach((g, i) => { if (layer[i] !== g) { layer[i] = g; drag.moved = true; } });
    drawEqGraph();
  };
  const end = (ev) => {
    if (!drag || ev.pointerId !== drag.id) return;
    const moved = drag.moved;
    drag = null;
    if (moved) commitEqLayer();
  };
  // Con el dedo: mantener presionado un instante para arrastrar; un deslizamiento rápido desplaza la página.
  touchGate(svg, { begin, move, end, tap: (ev) => { if (begin(ev)) end(ev); } });
}

// Guarda la capa editada y manda al DSP las salidas afectadas.
function commitEqLayer() {
  if (EQ.view === 'general') { lsSet('general', EQ.general); queueEqSync(eqChannels()); } else {
    const p = partnerOf(EQ.view);
    if (p != null && EQ.own[p]) EQ.own[p] = EQ.own[EQ.view].slice();
    queueEqSync(withPartner(EQ.view).filter((c) => S.state.eq?.[c]));
  }
  drawEqGraph();
  renderEqPresets(); // marca "En uso" si la curva coincide con una guardada
}
function nudgeSel(delta) {
  if (EQ.sel == null) return;
  const [lo, hi] = eqLimits();
  const layer = eqLayer();
  layer[EQ.sel] = Math.round(clamp(layer[EQ.sel] + delta, lo, hi) * 10) / 10;
  commitEqLayer();
}
function setSel(v) {
  if (EQ.sel == null) return;
  eqLayer()[EQ.sel] = v;
  commitEqLayer();
}

function renderEq() {
  renderAutoEq();
  const el = $('eq');
  if (!S.wChar || !S.state.eq || !EQ.general || !eqChannels().length) { el.innerHTML = ''; renderEqPresets(); return; }
  const chs = eqChannels();
  if (EQ.view !== 'general' && !chs.includes(EQ.view)) EQ.view = 'general';
  renderEqPresets();
  const label = (ch) => `Salida ${ch + 1} · ${SPEAKER_TYPES[typeOf(ch)].name}`;
  const views = [`<option value="general"${EQ.view === 'general' ? ' selected' : ''}>General (todas las salidas)</option>`,
    ...chs.map((ch) => `<option value="${ch}"${EQ.view === ch ? ' selected' : ''}>${esc(label(ch))}</option>`)].join('');
  const isGen = EQ.view === 'general';
  const range = !isGen && SPEAKER_TYPES[typeOf(EQ.view)].range;
  const pv = !isGen ? partnerOf(EQ.view) : null;
  el.innerHTML = `
  <section class="card">
    <div class="row" style="justify-content:space-between;margin-bottom:10px"><span class="ctl-label">Comparar${helpBtn('ab')}</span>${abHtml()}</div>
    ${AB.off ? '<p class="note warn-text">EQ desactivado para comparar. Pulsa "Con EQ" para volver a oírlo y editarlo.</p>' : ''}
    <div class="row" style="flex-wrap:nowrap"><select id="eq-view" aria-label="Qué ecualizar" style="flex:1;min-width:0">${views}</select>${helpBtn('eqview')}</div>
    <p class="note">${isGen
      ? 'El EQ general se suma a cada salida, solo en las frecuencias que corresponden a su tipo de parlante.'
      : `Ajuste propio de esta salida (línea roja), que se suma al general; la línea blanca discontinua es el resultado final. Solo se muestran las frecuencias de un ${esc(SPEAKER_TYPES[typeOf(EQ.view)].name.toLowerCase())}: ${fmtHz(range[0])} a ${fmtHz(range[1])}.${pv != null ? ` <b>Enlazada con la salida ${pv + 1}</b>: los cambios se copian a ella.` : ''}`}</p>
    <svg id="eq-svg" viewBox="0 0 ${G.W} ${G.H}" role="img" aria-label="Curva de ecualización"></svg>
    <div class="eq-sel-row">
      <span class="freq" id="eq-sel-f"></span>
      <span id="eq-sel" hidden><span class="num-field"><input class="num" data-num="eqband" inputmode="decimal" enterkeyhint="done" autocomplete="off" aria-label="Ganancia de la banda (escribir)"><span class="unit">dB</span><button class="sign" data-sign="eqband" tabindex="-1" aria-label="Cambiar signo">±</button></span></span>
      <span style="flex:1"></span>
      <button id="eq-down" data-needs-sel aria-label="Bajar 0,5 dB">−0,5</button>
      <button id="eq-up" data-needs-sel aria-label="Subir 0,5 dB">+0,5</button>
      <button id="eq-zero" data-needs-sel>0 dB</button>
    </div>
    <div id="eq-param"></div>
  </section>
  <section class="card">
    <div class="eq-tools">${helpBtn('eqmode')}
      <div class="seg" role="group" aria-label="Modo de arrastre">
        <button id="eq-m-string" class="${EQ.mode === 'string' ? 'on' : ''}">Cuerda</button>
        <button id="eq-m-single" class="${EQ.mode === 'single' ? 'on' : ''}">Una banda</button>
      </div>
      <select id="eq-width" ${EQ.mode === 'string' ? '' : 'hidden'} aria-label="Ancho de la cuerda">
        <option value="1"${EQ.width === 1 ? ' selected' : ''}>Estrecha</option>
        <option value="2"${EQ.width === 2 ? ' selected' : ''}>Media</option>
        <option value="4"${EQ.width === 4 ? ' selected' : ''}>Ancha</option>
      </select>
    </div>
    <p class="note">Cuerda: al arrastrar un punto, los vecinos lo siguen. Una banda: solo se mueve el punto. Toca el valor para escribirlo.</p>
    <div class="row" style="margin-top:12px">
      <button id="eq-flat">Poner plano</button>
    </div>
    <p class="note" id="eq-status">${esc(EQ.status)}</p>
  </section>`;
  $('eq-view').addEventListener('change', (e) => { EQ.view = e.target.value === 'general' ? 'general' : +e.target.value; EQ.sel = null; renderEq(); });
  EQ.paramKey = null;
  $('eq-m-string').addEventListener('click', () => { EQ.mode = 'string'; renderEq(); });
  $('eq-m-single').addEventListener('click', () => { EQ.mode = 'single'; renderEq(); });
  $('eq-width').addEventListener('change', (e) => { EQ.width = +e.target.value; });
  $('eq-down').addEventListener('click', () => nudgeSel(-0.5));
  $('eq-up').addEventListener('click', () => nudgeSel(0.5));
  $('eq-zero').addEventListener('click', () => setSel(0));
  $('eq-flat').addEventListener('click', () => {
    if (!confirm(isGen ? '¿Poner plano el EQ general?' : `¿Poner plano el ajuste propio de la salida ${EQ.view + 1}?`)) return;
    eqLayer().fill(0); commitEqLayer();
  });
  $('eq-flat').disabled = AB.off;
  eqPointer($('eq-svg'));
  drawEqGraph();
}

// ---------------------------------------------------------------------------
// Ganancia por salida, ganancia común y tipo de parlante
// ---------------------------------------------------------------------------
// La ganancia final de cada salida en uso = propia + común. El DSP solo guarda la final;
// la común se guarda en el navegador y la propia se deduce al leer.
const GAIN = { offset: 0, own: {}, running: false, mode: 'add', level: null };
const inUse = (ch) => typeOf(ch) !== 'none';
// Lo que se suma a la ganancia propia: el ajuste común y el balance/fader del mapa del auto.
const balanceOf = (ch) => (inUse(ch) ? fadeDb(SCENE.fade, S.state.outModes?.[ch], typeOf(ch)) : 0);
const layerOf = (ch) => (inUse(ch) ? GAIN.offset + balanceOf(ch) : 0);
function initGainLayer() {
  const o = lsGet('gainOffset', 0);
  GAIN.offset = Number.isFinite(o) ? o : 0;
  GAIN.mode = lsGet('gainMode', 'add') === 'set' ? 'set' : 'add';
  const lv = lsGet('gainLevel', null);
  GAIN.level = Number.isFinite(lv) ? lv : null;
  deriveOwnGain();
}
// Modo "Igualar": todas las salidas en uso quedan con la misma ganancia.
const usedFinals = () => (S.state.gains || []).map((g, ch) => (inUse(ch) ? g.gainDb : null)).filter((v) => v != null);
function levelValue() {
  const f = usedFinals();
  if (f.length && f.every((v) => v === f[0])) return f[0];
  return GAIN.level ?? (f.length ? round01(f.reduce((a, b) => a + b, 0) / f.length) : 0);
}
function setAllLevel(v) {
  GAIN.level = v; lsSet('gainLevel', v);
  GAIN.offset = 0; lsSet('gainOffset', 0);
  (S.state.gains || []).forEach((_, ch) => { if (inUse(ch)) GAIN.own[ch] = v; });
  applyGainOffset().catch((e) => log('ERR', e.message));
}
function setGainMode(mode) {
  if (mode === GAIN.mode) return;
  const f = usedFinals();
  if (mode === 'set' && f.some((v) => v !== f[0])
    && !confirm('En el modo "Igualar", al mover el control todas las salidas en uso quedan con la misma ganancia y se pierde la diferencia que hay ahora entre ellas.\n\nSi quieres conservarla, guarda antes en "Mis ajustes". ¿Cambiar de modo?')) return;
  GAIN.mode = mode; lsSet('gainMode', mode);
  renderHome();
}
function commonGainHtml() {
  const add = GAIN.mode === 'add', f = usedFinals();
  const differ = f.some((v) => v !== f[0]);
  const note = add
    ? 'Suma este valor a la ganancia propia de cada salida en uso: suben o bajan todas juntas y se mantiene la diferencia entre ellas.'
    : `Pone todas las salidas en uso en este mismo valor.${differ ? ` Ahora tienen valores distintos (de ${fmtDb(Math.min(...f))} a ${fmtDb(Math.max(...f))}); al moverlo quedarán iguales.` : ''}`;
  return `<section class="card">
      <h3>Ajuste de todas las salidas${helpBtn('gainmode')}</h3>
      <div class="seg" role="group" aria-label="Modo" style="margin-bottom:10px">
        <button data-gmode="add" class="${add ? 'on' : ''}">Sumar</button><button data-gmode="set" class="${add ? '' : 'on'}">Igualar</button>
      </div>
      ${add ? ctlHtml('offset', 'Sumar a cada una', GAIN.offset) : ctlHtml('level', 'Todas en', levelValue())}
      <p class="note">${note}</p>
    </section>`;
}
function deriveOwnGain() {
  (S.state.gains || []).forEach((g, ch) => { GAIN.own[ch] = Math.round((g.gainDb - layerOf(ch)) * 10) / 10; });
}
// Con el enlace izquierda/derecha activo, la ganancia y el silencio se copian a la pareja.
async function setGain(ch, change, linked = true, render = true) {
  const chs = linked && change.phase180 === undefined ? withPartner(ch) : [ch];
  // La pareja recibe la misma ganancia propia, no la misma final: así conserva su propio
  // balance del mapa (p. ej. la izquierda más baja que la derecha).
  const own = change.gainDb !== undefined ? round01(change.gainDb - layerOf(ch)) : null;
  for (const c of chs) {
    if (!S.state.gains[c]) continue;
    const g = { ...S.state.gains[c], ...change };
    if (own != null && c !== ch) g.gainDb = finalChannelGain(own, layerOf(c));
    if (change.gainDb !== undefined) g.gainDb = Math.min(g.gainDb, gainCap(c));
    const what = change.mute !== undefined ? (g.mute ? 'silenciar' : 'quitar silencio') : change.phase180 !== undefined ? (g.phase180 ? 'fase invertida' : 'fase normal') : fmtDb(g.gainDb);
    if (await sendSet(cmd.gainSet(S.proId, c, g), `Ganancia salida ${c + 1}: ${what}${c !== ch ? ' (enlazada)' : ''}`)) {
      S.state.gains[c] = g;
      GAIN.own[c] = Math.round((g.gainDb - layerOf(c)) * 10) / 10;
    }
  }
  if (render) { renderAll(); renderUI(); }
}
function setGainOffset(v) {
  GAIN.offset = v;
  lsSet('gainOffset', v);
  applyGainOffset().catch((e) => log('ERR', e.message));
}
// Envía la ganancia final a cada salida en uso; repite mientras el valor común siga cambiando.
async function applyGainOffset() {
  if (GAIN.running) return;
  GAIN.running = true;
  try {
    let again = true;
    while (again && S.wChar) {
      again = false;
      for (const [ch, g] of (S.state.gains || []).entries()) {
        if (!inUse(ch)) continue;
        const t = Math.min(finalChannelGain(GAIN.own[ch] ?? g.gainDb, layerOf(ch)), gainCap(ch));
        if (t === g.gainDb) continue;
        const ng = { ...g, gainDb: t };
        const parts = [GAIN.offset && `común ${fmtDb(GAIN.offset)}`, balanceOf(ch) && `balance ${fmtDb(balanceOf(ch))}`].filter(Boolean);
        if (!(await sendSet(cmd.gainSet(S.proId, ch, ng), `Ganancia salida ${ch + 1}: ${fmtDb(t)}${parts.length ? ` (${parts.join(', ')})` : ''}`))) return;
        S.state.gains[ch] = ng;
        again = true;
      }
    }
  } finally {
    GAIN.running = false;
    renderAll(); renderUI();
  }
}

function setSpeakerType(ch, type) {
  const chs = withPartner(ch); // se calcula antes de cambiar el tipo
  for (const c of chs) {
    EQ.types[c] = type;
    if (S.state.gains?.[c]) GAIN.own[c] = Math.round((S.state.gains[c].gainDb - layerOf(c)) * 10) / 10;
  }
  lsSet('types', EQ.types);
  // La capa propia del EQ no cambia; cambia a qué bandas se aplica el general.
  queueEqSync(chs.filter((c) => S.state.eq?.[c]));
  renderUI(); renderEq();
  (async () => { for (const c of chs) await applySuggested(c, true); })().catch((e) => log('ERR', e.message));
}
const xoText = (f) => (f.bypass ? 'desactivado' : `${fmtHz(f.fc)} ${XOVER_TYPES[f.type].replace(' dB/oct', '')}`);
function pendingSuggestion(ch) {
  const sug = suggestedFilters(typeOf(ch), { hpf: S.state.hpf?.[ch], lpf: S.state.lpf?.[ch] });
  if (!sug) return null;
  const todo = ['hpf', 'lpf'].filter((k) => S.state[k]?.[ch] && !sameFilter(S.state[k][ch], sug[k]));
  return { sug, todo };
}
// Aplica los filtros sugeridos para el tipo de parlante de la salida (preguntando antes).
async function applySuggested(ch, ask) {
  const p = pendingSuggestion(ch);
  if (!p || !p.todo.length) return;
  const { sug, todo } = p;
  const desc = todo.map((k) => `${k === 'hpf' ? 'paso alto' : 'paso bajo'} ${xoText(sug[k])}`).join(' y ');
  const danger = S.state.outModes?.[ch]?.spk === 4 && todo.includes('hpf') && (sug.hpf.bypass || sug.hpf.fc < 1000);
  const msg = `${danger ? '⚠️ En el DSP esta salida está marcada como TWEETER: bajar su paso alto puede dañarlo.\n\n' : ''}Filtros sugeridos para ${SPEAKER_TYPES[typeOf(ch)].name} en la salida ${ch + 1}: ${desc}. Podrás cambiarlos después. ¿Aplicarlos?`;
  if ((ask || danger) && !confirm(msg)) return;
  for (const k of todo) {
    const v = sug[k];
    const frame = k === 'hpf' ? cmd.hpfSet(S.proId, ch, v) : cmd.lpfSet(S.proId, ch, v);
    if (await sendSet(frame, `${k === 'hpf' ? 'Paso alto' : 'Paso bajo'} salida ${ch + 1}: ${v.bypass ? 'OFF' : `${fmtHz(v.fc)} ${XOVER_TYPES[v.type]}`} (sugerido)`)) {
      S.state[k][ch] = { ch, ...v, typeName: XOVER_TYPES[v.type] };
    }
  }
  renderAll(); renderUI();
}

// ---------------------------------------------------------------------------
// Valores ajustables: deslizador con lupa, número escribible y hoja de pasos
// ---------------------------------------------------------------------------
// Cada valor tiene una clave ('master', 'offset', 'level', 'gain:3', 'eqband') con su especificación.
function ctlSpec(key) {
  const sp = rawSpec(key);
  // unit: unidad mostrada; dec: decimales; step: paso fino; coarse: paso al arrastrar; signed: admite negativos
  return sp && { unit: 'dB', dec: 1, step: 0.1, coarse: 0.5, signed: true, ...sp };
}
function rawSpec(key) {
  const [k, arg, arg2] = key.split(':');
  const ext = extraSpec(k, arg, arg2);
  if (ext !== undefined) return ext;
  if (k === 'master') return { title: 'Volumen maestro', min: -60, max: 6, fmt: fmtDb, get: () => S.state.master.gainDb, send: (v) => setMaster({ gainDb: v }) };
  if (k === 'offset') return { title: 'Sumar a todas las salidas', min: OFFSET_MIN, max: OFFSET_MAX, fmt: fmtDb, get: () => GAIN.offset, send: setGainOffset };
  if (k === 'level') return { title: 'Todas las salidas en', min: GAIN_MIN, max: GAIN_MAX, fmt: fmtDb, get: levelValue, send: setAllLevel };
  if (k === 'gain') {
    const ch = +arg;
    return { title: `Ganancia salida ${ch + 1}`, min: GAIN_MIN, max: gainCap(ch), fmt: fmtDb, get: () => S.state.gains[ch].gainDb, send: (v) => setGain(ch, { gainDb: v }) };
  }
  if (k === 'eqband') {
    if (EQ.sel == null) return null;
    const [lo, hi] = eqLimits();
    return {
      title: `EQ ${EQ.view === 'general' ? 'general' : `salida ${EQ.view + 1}`} · ${fmtHz(eqFreqs()[EQ.sel])}`, min: lo, max: hi, fmt: fmtDb,
      get: () => eqLayer()[EQ.sel],
      preview: (v) => { eqLayer()[EQ.sel] = v; drawEqGraph(); },
      send: () => commitEqLayer(),
    };
  }
  return null;
}
const timers = {}, pendingSend = {}, latest = {};
// Valor que se está enviando ahora por cada clave (para no mandar dos veces el mismo).
const inflight = {};
function runSend(key, fn) {
  const v = latest[key];
  inflight[key] = v;
  const done = () => { if (inflight[key] === v) delete inflight[key]; };
  try { Promise.resolve(fn()).finally(done); } catch (e) { done(); throw e; }
}
function schedule(key, fn, ms = 350) {
  clearTimeout(timers[key]);
  pendingSend[key] = fn;
  timers[key] = setTimeout(() => { delete pendingSend[key]; runSend(key, fn); }, ms);
}
// Envía ya lo que estuviera esperando para esa clave.
function flush(key) {
  const fn = pendingSend[key];
  if (!fn) return;
  clearTimeout(timers[key]);
  delete pendingSend[key];
  runSend(key, fn);
}
const round01 = (v) => Math.round(v * 10) / 10;
const roundTo = (v, dec) => { const m = 10 ** dec; return Math.round(v * m) / m; };
const numText = (v, dec = 1) => trimNum((+v).toFixed(dec)).replace(/^-0$/, '0');
const specText = (key, v) => numText(v, ctlSpec(key)?.dec ?? 1);
// Valor vigente: el último elegido si aún no se envió, o el del DSP.
function currentValue(key) {
  const spec = ctlSpec(key);
  return pendingSend[key] && latest[key] != null ? latest[key] : spec?.get();
}

// Muestra un valor nuevo en todos los deslizadores y campos de esa clave (sin enviarlo).
function previewValue(key, v, spec) {
  document.querySelectorAll(`.slider[data-k="${key}"]`).forEach((el) => setSliderPos(el, v));
  document.querySelectorAll(`[data-num="${key}"]`).forEach((el) => { if (el !== document.activeElement) el.value = numText(v, spec.dec); });
  document.querySelectorAll(`[data-val="${key}"]`).forEach((el) => { el.textContent = spec.fmt(v); });
  spec.preview?.(v);
}
function changeValue(key, v, step) {
  const spec = ctlSpec(key);
  if (!spec) return;
  step ||= spec.step;
  v = roundTo(clamp(Math.round(v / step) * step, spec.min, spec.max), spec.dec);
  if (v === latest[key] && pendingSend[key]) return;
  // Ya es el valor del equipo (o el que se está enviando): solo se muestra.
  if (!pendingSend[key] && (key in inflight ? v === inflight[key] : v === roundTo(spec.get(), spec.dec))) {
    latest[key] = v; previewValue(key, v, spec);
    if (FINE.key === key) { FINE.value = v; $('fine-value').textContent = spec.fmt(v); }
    return;
  }
  latest[key] = v;
  previewValue(key, v, spec);
  if (FINE.key === key) { FINE.value = v; $('fine-value').textContent = spec.fmt(v); }
  schedule(key, () => spec.send(v));
}

// Deslizador propio: muestra siempre el rango completo. Al dejar el dedo quieto medio segundo
// aparece una lupa y el movimiento se vuelve 10 veces más fino.
const SL_PAD = 14; // radio del círculo
function sliderHtml(key, value, cls = '') {
  const spec = ctlSpec(key);
  const p = clamp((value - spec.min) / (spec.max - spec.min), 0, 1) * 100;
  return `<div class="slider ${cls}" data-k="${key}" data-min="${spec.min}" data-max="${spec.max}" role="slider" tabindex="0"
    aria-label="${esc(spec.title)}" aria-valuemin="${spec.min}" aria-valuemax="${spec.max}" aria-valuenow="${value}" style="--p:${p}%">
    <div class="sl-track"><div class="sl-fill"></div></div><div class="sl-thumb"></div></div>`;
}
function setSliderPos(el, v) {
  const mn = +el.dataset.min, mx = +el.dataset.max;
  el.style.setProperty('--p', `${clamp((v - mn) / (mx - mn), 0, 1) * 100}%`);
  el.setAttribute('aria-valuenow', v);
}
function numHtml(key, value) {
  const spec = ctlSpec(key);
  return `<span class="num-field"><input class="num" data-num="${key}" value="${numText(value, spec.dec)}" inputmode="decimal" enterkeyhint="done" autocomplete="off" aria-label="${esc(spec.title)} (escribir)"><span class="unit">${spec.unit}</span>${spec.signed ? `<button class="sign" data-sign="${key}" tabindex="-1" aria-label="Cambiar signo">±</button>` : ''}</span>`;
}
const fineBtnHtml = (key) => `<button class="fine-btn" data-fine="${key}">Ajuste fino</button>`;
// Fila estándar: título (con ayuda opcional), número y botón de pasos arriba; deslizador debajo.
const ctlHtml = (key, label, value, help) => `<div class="ctl"><div class="ctl-top"><span class="ctl-label">${label}${help ? helpBtn(help) : ''}</span>${numHtml(key, value)}${fineBtnHtml(key)}</div>${sliderHtml(key, value)}</div>`;

const SL = { d: null };
function loupeShow(d, x) {
  const lp = $('loupe'), v = currentValue(d.key);
  lp.hidden = false;
  lp.classList.toggle('fine', d.fine);
  $('loupe-val').textContent = d.spec.fmt(v);
  const rv = v / d.spec.step / 10;
  $('loupe-ruler').style.backgroundPositionX = `${80 - rv * 80}px, ${80 - rv * 80}px`;
  const r = d.el.isConnected ? d.el.getBoundingClientRect() : d.r;
  lp.style.left = `${clamp(x, 70, window.innerWidth - 70)}px`;
  lp.style.top = `${r.top - 12}px`;
}
function sliderDown(e) {
  const el = e.target.closest('.slider[data-k]');
  if (!el || e.button > 0) return;
  const key = el.dataset.k, spec = ctlSpec(key);
  if (!spec) return;
  const r = el.getBoundingClientRect(), w = r.width - 2 * SL_PAD, span = spec.max - spec.min;
  const cur = currentValue(key);
  const thumbX = r.left + SL_PAD + clamp((cur - spec.min) / span, 0, 1) * w;
  const onThumb = Math.abs(e.clientX - thumbX) < 26;
  const d = SL.d = { el, key, spec, id: e.pointerId, r, w, span, fine: false, grab: onThumb ? e.clientX - thumbX : 0, x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY, x0: e.clientX, y0: e.clientY, timer: null };
  d.valAt = (x) => spec.min + clamp((x - d.grab - r.left - SL_PAD) / w, 0, 1) * span;
  // Con el dedo, el valor no cambia hasta que se arrastra de lado: un toque o un deslizamiento
  // vertical (para desplazar la página) no lo modifica.
  d.pending = e.pointerType !== 'mouse';
  if (d.pending) { d.onThumb = onThumb; armHold(d); return; }
  el.setPointerCapture?.(e.pointerId);
  el.focus({ preventScroll: true });
  if (!onThumb) changeValue(key, d.valAt(e.clientX), spec.coarse);
  armHold(d);
  loupeShow(d, e.clientX);
  e.preventDefault();
}
// Paso de "esperando" a "arrastrando" en pantallas táctiles.
function sliderActivate(d) {
  d.pending = false;
  try { d.el.setPointerCapture?.(d.id); } catch { /* el puntero ya terminó */ }
  if (!d.onThumb) changeValue(d.key, d.valAt(d.x), d.spec.coarse);
}
function armHold(d) {
  clearTimeout(d.timer);
  d.timer = setTimeout(() => {
    if (SL.d !== d) return;
    if (d.pending) {
      // Mantener el dedo quieto sobre el botón del deslizador activa el ajuste fino.
      if (!d.onThumb) return;
      d.pending = false;
      try { d.el.setPointerCapture?.(d.id); } catch { /* nada */ }
    }
    d.fine = true; d.ax = d.x; d.av = currentValue(d.key);
    navigator.vibrate?.(10);
    loupeShow(d, d.x);
  }, 450);
}
function sliderMove(e) {
  const d = SL.d;
  if (!d || e.pointerId !== d.id) return;
  d.x = e.clientX;
  if (d.pending) {
    const dx = Math.abs(e.clientX - d.x0), dy = Math.abs(e.clientY - d.y0);
    if (dy > 8 && dy >= dx) { clearTimeout(d.timer); SL.d = null; return; } // desplazamiento vertical
    if (dx <= 8) return;
    sliderActivate(d);
    d.sx = e.clientX; d.sy = e.clientY;
    armHold(d);
    loupeShow(d, e.clientX);
    return;
  }
  let v;
  if (d.fine) v = d.av + ((e.clientX - d.ax) / d.w) * d.span / 10;
  else {
    if (Math.hypot(e.clientX - d.sx, e.clientY - d.sy) > 6) { d.sx = e.clientX; d.sy = e.clientY; armHold(d); }
    v = d.valAt(e.clientX);
  }
  changeValue(d.key, v, d.fine ? d.spec.step : d.spec.coarse);
  loupeShow(d, e.clientX);
}
function sliderUp(e) {
  const d = SL.d;
  if (!d || e.pointerId !== d.id) return;
  clearTimeout(d.timer);
  SL.d = null;
  $('loupe').hidden = true;
  if (!d.pending) flush(d.key);
}

// Número escribible
function parseNum(t) {
  const s = String(t).trim().replace(',', '.').replace(/\s|dB|ms|cm|%|hz/gi, '').replace(/^[−–]/, '-');
  return s ? parseFloat(s) : NaN;
}
function commitNum(el) {
  const key = el.dataset.num, spec = ctlSpec(key);
  if (!spec) return;
  const v = parseNum(el.value);
  if (!Number.isFinite(v)) { el.value = numText(currentValue(key), spec.dec); return; }
  changeValue(key, v);
  flush(key);
  el.value = numText(roundTo(clamp(v, spec.min, spec.max), spec.dec), spec.dec);
}
function toggleSign(input) {
  const t = input.value.trim();
  input.value = t.startsWith('-') || t.startsWith('−') ? t.slice(1) : `-${t}`;
}

// Hoja de pasos (opcional): pasos de 0,1 y 1, deslizador grande y OK.
const FINE = { key: null, value: 0, orig: 0 };
function openFine(key) {
  const spec = ctlSpec(key);
  if (!spec) return;
  FINE.key = key;
  FINE.value = FINE.orig = currentValue(key);
  $('fine-title').textContent = spec.title;
  $('fine-value').textContent = spec.fmt(FINE.value);
  $('fine-slider').innerHTML = sliderHtml(key, FINE.value, 'big');
  $('fine-lo').textContent = spec.fmt(spec.min); $('fine-hi').textContent = spec.fmt(spec.max);
  const n = $('fine-num');
  n.value = ''; n.placeholder = numText(FINE.value, spec.dec);
  $('fine-unit').textContent = spec.unit;
  $('fine-sign').hidden = !spec.signed;
  document.querySelectorAll('.fine-steps button').forEach((b) => { b.textContent = `${+b.dataset.step < 0 ? '−' : '+'}${numText(Math.abs(+b.dataset.step) * spec.step, spec.dec).replace('.', ',')}`; });
  $('fine').hidden = false;
  document.body.classList.add('sheet-open');
}
function closeFine() {
  if (!FINE.key) return;
  const key = FINE.key;
  FINE.key = null;
  $('fine').hidden = true;
  $('fine-slider').innerHTML = '';
  document.body.classList.remove('sheet-open');
  $('fine-num').blur();
  flush(key);
}
function applyFineText() {
  const v = parseNum($('fine-num').value);
  $('fine-num').value = '';
  if (Number.isFinite(v)) changeValue(FINE.key, v);
}
function fineOk() { if (FINE.key) { applyFineText(); closeFine(); } }
function fineCancel() {
  if (!FINE.key) return;
  if (FINE.value !== FINE.orig) changeValue(FINE.key, FINE.orig);
  closeFine();
}

function bindControls() {
  document.addEventListener('pointerdown', sliderDown);
  document.addEventListener('pointermove', sliderMove);
  document.addEventListener('pointerup', sliderUp);
  document.addEventListener('pointercancel', sliderUp);
  document.addEventListener('keydown', (e) => {
    const el = e.target.closest?.('.slider[data-k]');
    if (!el) return;
    const dir = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1 }[e.key];
    if (!dir) return;
    e.preventDefault();
    const sp = ctlSpec(el.dataset.k);
    if (!sp) return;
    const step = e.shiftKey ? sp.step : sp.coarse;
    changeValue(el.dataset.k, currentValue(el.dataset.k) + dir * step, step);
  });
  // Números
  document.addEventListener('focusin', (e) => { if (e.target.matches?.('.num')) setTimeout(() => e.target.select(), 0); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.matches?.('.num')) e.target.blur(); });
  document.addEventListener('change', (e) => { if (e.target.matches?.('.num[data-num]')) commitNum(e.target); });
  // ± sin quitar el foco del campo (en iPhone el teclado decimal no tiene signo menos)
  const sign = (e) => {
    const b = e.target.closest?.('[data-sign]');
    if (!b) return;
    e.preventDefault();
    const input = b.parentElement.querySelector('.num');
    toggleSign(input);
    if (document.activeElement !== input) commitNum(input);
  };
  document.addEventListener('touchstart', sign, { passive: false });
  document.addEventListener('mousedown', sign);
  // Botón "Ajuste fino": abre la hoja de pasos
  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-fine]');
    if (b && !b.disabled) openFine(b.dataset.fine);
  });
  // Hoja
  $('fine-ok').addEventListener('click', fineOk);
  $('fine-cancel').addEventListener('click', fineCancel);
  $('fine').addEventListener('click', (e) => { if (e.target.id === 'fine') fineOk(); });
  $('fine-num').addEventListener('keydown', (e) => { if (e.key === 'Enter') fineOk(); });
  $('fine-sign').addEventListener('click', () => {
    const n = $('fine-num');
    if (n.value.trim()) toggleSign(n);
    else changeValue(FINE.key, -FINE.value);
  });
  document.querySelectorAll('.fine-steps button').forEach((b) => b.addEventListener('click', () => {
    changeValue(FINE.key, FINE.value + (+b.dataset.step) * ctlSpec(FINE.key).step);
  }));
}

// ---------------------------------------------------------------------------
// Pestañas
// ---------------------------------------------------------------------------
const TABS = ['home', 'eq', 'car', 'out', 'set'];
function showTab(name) {
  for (const t of TABS) $(`tab-${t}`).hidden = t !== name;
  document.querySelectorAll('.tabbar button').forEach((b) => b.classList.toggle('on', b.dataset.tab === name));
  window.scrollTo(0, 0);
  try { localStorage.setItem('dsp-web:tab', name); } catch { /* sin almacenamiento */ }
  if (name === 'eq') drawEqGraph();
}

// ---------------------------------------------------------------------------
// Inicio y Salidas
// ---------------------------------------------------------------------------
const ICON = {
  low: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M4 9h3l5-4v14l-5-4H4z"/></svg>',
  high: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M3 9h3l5-4v14l-5-4H3z"/><path d="M15 8.5a5 5 0 0 1 0 7M17.8 6a8.5 8.5 0 0 1 0 12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
  mute: '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" style="vertical-align:-3px"><path d="M3 9h3l5-4v14l-5-4H3z"/><path d="m15 9 6 6m0-6-6 6" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
  spk: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Zm0 4.5a5.5 5.5 0 1 1 0 11 5.5 5.5 0 0 1 0-11Zm0 3a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5Z"/></svg>',
  wave: '<svg viewBox="0 0 64 64" fill="none" stroke="currentColor" stroke-width="5" stroke-linecap="round"><path d="M12 32v0M20 24v16M28 14v36M36 22v20M44 10v44M52 26v12"/></svg>',
};
const TILE_BG = ['linear-gradient(135deg,#fa2d48,#a23cff)', 'linear-gradient(135deg,#0a84ff,#30d158)', 'linear-gradient(135deg,#ff9f0a,#ff375f)'];

function miniEqSvg(gains, lim = GENERAL_LIMIT) {
  if (!gains?.length) return '';
  const W = 320, H = 70, n = gains.length, y = (g) => H / 2 - (clamp(g, -lim, lim) / lim) * (H / 2 - 6);
  const pts = gains.map((g, i) => `${(i * W) / (n - 1)},${y(g).toFixed(1)}`).join(' ');
  return `<svg class="mini-eq" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">
    <defs><linearGradient id="mfill" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fa2d48" stop-opacity=".45"/><stop offset="1" stop-color="#fa2d48" stop-opacity="0"/></linearGradient></defs>
    <line x1="0" x2="${W}" y1="${H / 2}" y2="${H / 2}" stroke="rgba(255,255,255,.18)"/>
    <polygon points="0,${H} ${pts} ${W},${H}" fill="url(#mfill)"/>
    <polyline points="${pts}" fill="none" stroke="#fa2d48" stroke-width="2.5" stroke-linejoin="round" vector-effect="non-scaling-stroke"/></svg>`;
}

function updateHero() {
  $('hero-title').textContent = S.model?.name || 'DSP';
  const st = S.state, bits = [];
  if (S.device?.name) bits.push(S.device.name);
  if (S.wChar && st.inSrc) bits.push(INPUT_SOURCES[st.inSrc.main] ?? `Fuente ${st.inSrc.main}`);
  if (S.wChar && st.presetInfo) bits.push(`Preset ${st.presetInfo.current + 1}`);
  $('hero-sub').textContent = bits.join(' · ') || 'Car Music';
}

// Si estás escribiendo en un campo de esa sección, el redibujo espera a que salgas de él
// (si no, el teclado se cerraría a mitad del número).
const deferred = new Set();
function editingIn(el) {
  const a = document.activeElement;
  return !!(el && a && el.contains(a) && a.matches('input:not([type=checkbox]):not([type=file]), textarea, select'));
}
function deferRender(el, fn) {
  if (!editingIn(el)) return false;
  deferred.add(fn);
  return true;
}
document.addEventListener('focusout', () => setTimeout(() => {
  for (const fn of [...deferred]) {
    deferred.delete(fn);
    fn();
  }
}, 0));

function renderHome() {
  updateHero();
  if (deferRender($('home'), renderHome)) return;
  const el = $('home'), st = S.state;
  if (!S.wChar || !st.master) {
    el.innerHTML = S.wChar ? '' : '<p class="muted" style="margin:4px 2px">Enciende el DSP, acércate y pulsa <b>Conectar</b>. Cierra la app original si está conectada.</p>';
    return;
  }
  const m = st.master, parts = [];
  const warns = [];
  (st.outModes || []).forEach((om, i) => {
    if (om.spk === 4 && st.hpf?.[i]?.bypass) warns.push(`Salida ${i + 1} es un <b>tweeter</b> sin paso alto: recibe graves y puede dañarse con volumen alto.`);
    if (om.spk === 8 && st.lpf?.[i]?.bypass) warns.push(`Salida ${i + 1} es <b>subwoofer</b> sin paso bajo.`);
  });
  if (warns.length) {
    const unprotected = (st.outModes || []).some((om, i) => om.spk === 4 && st.hpf?.[i]?.bypass);
    parts.push(`<section class="card warn-card"><h3>Avisos</h3><ul>${warns.map((w) => `<li>${w}</li>`).join('')}</ul>
      ${unprotected ? `<button id="btn-protect" class="primary" style="margin-top:8px">Proteger tweeters (paso alto ${fmtHz(TWEETER_HPF)})</button>` : ''}</section>`);
  }
  const soloLeft = SOLO.ch == null && lsGet('solo', null);
  if (Array.isArray(soloLeft) && soloLeft.length) {
    parts.push(`<section class="card warn-card"><h3>Salidas silenciadas por una prueba</h3>
      <p class="note">Las salidas ${soloLeft.map((c) => c + 1).join(', ')} quedaron silenciadas por "Solo" al cerrar la web.</p>
      <div class="row"><button id="btn-solo-restore" class="primary">Volver a activarlas</button><button id="btn-solo-forget">Dejarlas así</button></div></section>`);
  }
  if (SOLO.ch != null) {
    parts.push(`<section class="card warn-card"><h3>Escuchando solo la salida ${withPartner(SOLO.ch).map((c) => c + 1).join(' y ')}</h3>
      <div class="row"><button id="btn-solo-end" class="primary">Volver a activar todas</button></div></section>`);
  }
  parts.push(`<div class="section-title"><span>Volumen${helpBtn('master')}</span></div>
    <section class="card">
      <div class="slider-row">${ICON.low}${sliderHtml('master', m.gainDb, 'accent')}${ICON.high}</div>
      <div class="row" style="margin-top:10px">
        ${numHtml('master', m.gainDb)}${fineBtnHtml('master')}
        <span style="flex:1"></span>
        <button id="btn-mute"${m.mute ? ' class="primary"' : ''}>${ICON.mute} ${m.mute ? 'Silenciado' : 'Silenciar'}</button>
      </div>
      <p class="note">Deja el dedo quieto sobre el deslizador para que aparezca la lupa y el ajuste sea más fino. Toca el número para escribirlo.</p>
      ${subOutputs().length ? `<div class="sep"></div>${ctlHtml('sub', `Subwoofer <small class="muted">(salida${subOutputs().length > 1 ? 's' : ''} ${subOutputs().map((c) => c + 1).join(' y ')})</small>`, subLevel(), 'sub')}` : ''}
    </section>
    ${commonGainHtml()}`);
  if (st.booster?.length) {
    parts.push(`<div class="section-title"><span>Tono rápido${helpBtn('booster')}</span></div>
      <section class="card">${[...BOOST_ORDER.filter((i) => st.booster[i]), ...st.booster.map((_, i) => i).filter((i) => !BOOST_ORDER.includes(i))].map((i) => ctlHtml(`boost:${i}`, BOOST_NAMES[i] || `Banda ${i + 1}`, st.booster[i].db)).join('')}</section>`);
  }
  if (EQ.general) {
    parts.push(`<div class="section-title">Ecualizador <button class="linkbtn" data-go="eq">Editar</button></div>
      <section class="card"><div data-go="eq" style="cursor:pointer">${miniEqSvg(EQ.general)}</div>
        <div class="row" style="justify-content:space-between;margin-top:6px"><span class="note" style="margin:0">EQ general · ${AB.off ? 'desactivado para comparar' : EQ.general.some((g) => g) ? 'personalizado' : 'plano'}</span>
        <span class="row" style="flex-wrap:nowrap">${abHtml()}${helpBtn('ab')}</span></div></section>`);
  }
  const tiles = Array.from({ length: SLOTS }, (_, i) => {
    const p = lsGet(`slot${i}`, null);
    return p
      ? `<button class="tile${activeSlot() === i ? ' on' : ''}" data-tile-load="${i}"><div class="tile-art" style="background:${TILE_BG[i % TILE_BG.length]}">${ICON.wave}</div>
          <div class="tile-name">${esc(p.name)}</div><div class="tile-sub">${activeSlot() === i ? 'En uso' : esc(new Date(p.date).toLocaleDateString('es'))}</div></button>`
      : `<button class="tile empty" data-tile-save="${i}"><div class="tile-art"><span style="font-size:40px;color:var(--muted)">+</span></div>
          <div class="tile-name">Espacio ${i + 1}</div><div class="tile-sub">Guardar aquí</div></button>`;
  }).join('');
  const act = activeSlot();
  parts.push(`<div class="section-title"><span>Mis ajustes${helpBtn('slots')}</span><span><button class="linkbtn" data-go="set">Ver todo</button></span></div><div class="shelf">${tiles}</div>${act != null ? `<button class="quick-save" id="btn-slot-quick"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 3h11l3 3v15H5z"/><path d="M8 3v6h8V3M8 21v-7h8v7"/></svg><span>Guardar cambios en "${esc(lsGet(`slot${act}`, null).name)}"</span></button>` : ''}`);
  el.innerHTML = parts.join('');
  $('btn-mute').addEventListener('click', () => setMaster({ mute: !S.state.master.mute }));
  $('btn-solo-end')?.addEventListener('click', () => toggleSolo(SOLO.ch).catch((e) => log('ERR', e.message)));
  $('btn-solo-restore')?.addEventListener('click', () => endSolo(soloLeft).then(() => { renderAll(); renderUI(); }).catch((e) => log('ERR', e.message)));
  $('btn-solo-forget')?.addEventListener('click', () => { lsSet('solo', null); renderHome(); });
  el.querySelectorAll('[data-gmode]').forEach((b) => b.addEventListener('click', () => setGainMode(b.dataset.gmode)));
  $('btn-protect')?.addEventListener('click', () => protectTweeters().catch((e) => log('ERR', e.message)));
  el.querySelectorAll('[data-tile-load]').forEach((b) => b.addEventListener('click', () => applySnapshot(lsGet(`slot${b.dataset.tileLoad}`, null), +b.dataset.tileLoad).catch((e) => log('ERR', e.message))));
  el.querySelectorAll('[data-tile-save]').forEach((b) => b.addEventListener('click', () => saveSlot(+b.dataset.tileSave)));
  $('btn-slot-quick')?.addEventListener('click', () => { const a = activeSlot(); if (a != null) saveSlot(a); });
}

function renderControl() {
  const el = $('control'), st = S.state;
  if (deferRender(el, renderControl)) return;
  if (!S.wChar || !st.master) { el.innerHTML = '<p class="muted">Conecta el DSP para ver sus salidas.</p>'; return; }
  const typeOpts = (sel) => XOVER_TYPES.map((t, i) => `<option value="${i}"${i === sel ? ' selected' : ''}>${esc(t.replace(' dB/oct', ''))}</option>`).join('');
  const xoBlock = (kind, ch) => {
    const f = st[kind]?.[ch];
    if (!f) return '';
    return `<div class="kv"><span>${kind === 'hpf' ? 'Paso alto' : 'Paso bajo'}${helpBtn(kind)}</span><div class="xo" data-xo="${kind}" data-ch="${ch}">
      <label><input type="checkbox" class="xo-on"${f.bypass ? '' : ' checked'}> Activo</label>
      <label><input type="number" class="xo-fc" min="20" max="20000" step="1" value="${f.fc}"> Hz</label>
      <select class="xo-type" aria-label="Tipo de filtro">${typeOpts(f.type)}</select></div></div>`;
  };
  const n = Math.max(st.hpf?.length || 0, st.lpf?.length || 0, st.gains?.length || 0);
  // Durante una prueba de "Probar parlantes" se muestran solo las salidas que suenan (menos scroll).
  const soloOnly = SOLO.ch != null && SOLO.filter ? withPartner(SOLO.ch) : null;
  const cards = Array.from({ length: n }, (_, i) => {
    if (soloOnly && !soloOnly.includes(i)) return '';
    const om = st.outModes?.[i], t = typeOf(i), g = st.gains?.[i];
    const where = om ? [SITE[om.site], SIDE[om.side]].filter((x) => x && x !== '—').join(' ') : '';
    const typeSel = `<select class="spk-type" data-ch="${i}" aria-label="Tipo de parlante de la salida ${i + 1}">${Object.entries(SPEAKER_TYPES).map(([k, v]) => `<option value="${k}"${k === t ? ' selected' : ''}>${esc(v.short)}</option>`).join('')}</select>`;
    const pr = partnerOf(i), solo = SOLO.ch != null && withPartner(SOLO.ch).includes(i);
    const head = `<div class="out-head"><div class="badge" style="background:var(--c-${t})">${ICON.spk}</div>
      <div style="min-width:0"><b>Salida ${i + 1}</b><span class="muted">${esc(t === 'none' ? 'Sin usar' : where || SPEAKER_TYPES[t].name)}${pr != null ? ` · 🔗 ${pr + 1}` : ''}</span></div>${typeSel}</div>`;
    if (t === 'none') return `<div class="out-card">${head}</div>`;
    const bal = balanceOf(i);
    const ownNote = g && (GAIN.offset || bal) ? `<p class="note">Propia ${fmtDb(GAIN.own[i] ?? g.gainDb)}${GAIN.offset ? ` + común ${fmtDb(GAIN.offset)}` : ''}${bal ? ` + balance ${fmtDb(bal)}` : ''}</p>` : '';
    const gain = g ? `${ctlHtml(`gain:${i}`, 'Ganancia', g.gainDb, 'gain')}${ownNote}
      <div class="toggles"><label><input type="checkbox" class="ch-mute" data-ch="${i}"${g.mute ? ' checked' : ''}> Silenciar</label>
      <label><input type="checkbox" class="ch-phase" data-ch="${i}"${g.phase180 ? ' checked' : ''}> Invertir fase</label>${helpBtn('phase')}
      <span style="flex:1"></span><button class="solo${solo ? ' primary' : ''}" data-solo="${i}" aria-pressed="${solo}">${solo ? 'Solo ✓' : 'Solo'}</button>${helpBtn('solo')}</div>` : '';
    const dl = st.delays?.[i] ? ctlHtml(`dist:${i}`, `Distancia <small class="muted">· retardo ${trimNum(st.delays[i].ms.toFixed(2))} ms</small>`, Math.round(distOf(i)), 'delay') : '';
    const p = pendingSuggestion(i), sug = p?.sug;
    const sugg = sug ? `<div class="sugg">Sugerido: paso alto ${xoText(sug.hpf)} · paso bajo ${xoText(sug.lpf)}
      ${p.todo.length ? `<button data-sugg="${i}">Aplicar</button>` : '<span style="color:var(--ok)">✓ aplicado</span>'}</div>` : '';
    return `<div class="out-card">${head}${gain}${dl}<div class="sep"></div>${xoBlock('hpf', i)}${xoBlock('lpf', i)}${sugg}</div>`;
  }).join('');
  const grid = `<div class="out-grid">${cards}</div>`;
  const soloBar = SOLO.ch != null ? `<div class="solo-filter"><label><input type="checkbox" id="solo-filter"${SOLO.filter ? ' checked' : ''}> Mostrar solo ${chText(SOLO.ch).includes(' y ') ? 'las salidas' : 'la salida'} ${chText(SOLO.ch)}</label>
    <span style="flex:1"></span>${eqChannels().includes(SOLO.ch) ? '<button id="solo-eq">Ecualizar</button>' : ''}</div>` : '';
  el.innerHTML = `<p class="note" style="margin:0 2px 12px">El volumen maestro sube o baja todo; la ganancia de cada salida equilibra unos parlantes con otros. Al elegir el tipo de parlante se proponen sus filtros. Baja el volumen antes de cambiar filtros.</p>
    ${soloOnly ? `${soloCardHtml()}${soloBar}${grid}` : ''}
    ${linkCardHtml()}
    ${soloOnly ? '' : `${soloCardHtml()}${soloBar}`}
    ${toneHtml()}
    ${subCardHtml()}
    <section class="card"><div class="kv wide"><span>Alineación temporal y balance</span><button data-go="car">Abrir mapa</button></div>
      <p class="note" style="margin-bottom:0">En la pestaña Auto: retardos a partir de las distancias y balance/fader arrastrando un punto sobre el auto.</p></section>
    ${soloOnly ? '' : grid}`;
  $('solo-filter')?.addEventListener('change', (e) => { SOLO.filter = e.target.checked; gSet('soloFilter', SOLO.filter); renderControl(); });
  $('solo-eq')?.addEventListener('click', () => { EQ.view = SOLO.ch; EQ.sel = null; showTab('eq'); renderEq(); window.scrollTo(0, 0); });
  $('opt-link')?.addEventListener('change', (e) => setLink(e.target.checked));
  const ml = $('opt-link');
  if (ml?.dataset.mixed) ml.indeterminate = true;
  el.querySelectorAll('[data-linkpair]').forEach((x) => x.addEventListener('change', (e) => {
    const [a, b] = e.target.dataset.linkpair.split('-').map(Number);
    setPairLink(a, b, e.target.checked);
  }));
  bindTone(el);
  bindSubCard(el);
  el.querySelectorAll('[data-solo-grp]').forEach((b) => b.addEventListener('click', () => toggleSolo(+b.dataset.soloGrp).catch((e) => log('ERR', e.message))));
  $('solo-all')?.addEventListener('click', () => { if (SOLO.ch != null) toggleSolo(SOLO.ch).catch((e) => log('ERR', e.message)); });
  el.querySelectorAll('[data-solo]').forEach((b) => b.addEventListener('click', () => toggleSolo(+b.dataset.solo).catch((er) => log('ERR', er.message))));
  el.querySelectorAll('.spk-type').forEach((x) => x.addEventListener('change', (e) => setSpeakerType(+e.target.dataset.ch, e.target.value)));
  el.querySelectorAll('.ch-mute').forEach((x) => x.addEventListener('change', (e) => setGain(+e.target.dataset.ch, { mute: e.target.checked })));
  el.querySelectorAll('.ch-phase').forEach((x) => x.addEventListener('change', (e) => setGain(+e.target.dataset.ch, { phase180: e.target.checked })));
  el.querySelectorAll('[data-sugg]').forEach((b) => b.addEventListener('click', () => applySuggested(+b.dataset.sugg, false).catch((e) => log('ERR', e.message))));
  el.querySelectorAll('.xo[data-xo] input, .xo[data-xo] select').forEach((x) => x.addEventListener('change', (e) => onXoverChange(e).catch((er) => log('ERR', er.message))));
}
function renderUI() { renderHome(); renderControl(); renderPresets(); renderInputs(); renderScene(); }

// ---------------------------------------------------------------------------
// Mis ecualizaciones: curvas guardadas con nombre (sin límite). En la vista General son curvas
// del EQ general; con una salida elegida, curvas de su ajuste propio (con sugerencias por tipo).
// ---------------------------------------------------------------------------
const EQP = { open: null, paste: false };
const eqpGen = () => EQ.view === 'general';
const eqpKey = (gen = eqpGen()) => (gen ? 'eqPresets' : 'chEqPresets');
function eqPresets(gen = eqpGen()) { const l = lsGet(eqpKey(gen), []); return Array.isArray(l) ? l.filter((p) => p && p.name && Array.isArray(p.gains)) : []; }
function setEqPresets(l, gen = eqpGen()) { if (!lsSet(eqpKey(gen), l)) alert('No se pudo guardar: el navegador no tiene espacio o lo bloquea.'); }
// Ganancias de un preset en las bandas de este DSP (si se guardó con otras frecuencias, se interpola).
function presetGains(p) {
  const fcs = eqFreqs();
  if (!Array.isArray(p.fcs) || p.fcs.length !== p.gains.length || (p.fcs.length === fcs.length && p.fcs.every((f, i) => f === fcs[i]))) return fcs.map((_, i) => +p.gains[i] || 0);
  const pts = p.fcs.map((f, i) => [f, +p.gains[i] || 0]);
  return fcs.map((f) => round01(interpLog(pts, f)));
}
const sameCurve = (a, b) => a.length === b.length && a.every((g, i) => Math.abs(g - b[i]) < 0.05);
function askName(def, list, skip) {
  for (;;) {
    const name = prompt('Nombre de la ecualización:', def)?.trim();
    if (!name) return null;
    const i = list.findIndex((p, k) => k !== skip && p.name.toLowerCase() === name.toLowerCase());
    if (i < 0) return { name, replace: -1 };
    if (confirm(`Ya existe "${list[i].name}". ¿Reemplazarla?`)) return { name, replace: i };
    def = name;
  }
}
const chText = (ch) => withPartner(ch).sort((x, y) => x - y).map((c) => c + 1).join(' y ');
function eqPresetSave() {
  const gen = eqpGen(), list = eqPresets(gen);
  const r = askName('', list);
  if (!r) return;
  const p = { name: r.name, fcs: eqFreqs(), gains: eqLayer().slice(), date: Date.now(), ...(gen ? {} : { type: typeOf(EQ.view) }) };
  if (r.replace >= 0) list[r.replace] = p; else list.push(p);
  setEqPresets(list, gen);
  log('OK', `Ecualización "${r.name}" guardada${gen ? '' : ` (de la salida ${EQ.view + 1})`}.`);
  toast('ok', `Guardada "${r.name}"`);
  renderEqPresets();
}
function eqPresetLoad(name, gains) {
  if (!eqpGen()) return chPresetLoad(EQ.view, name, gains);
  if (!confirm(`¿Poner "${name}" en el EQ general? Se reemplaza la curva general actual (los ajustes propios de cada salida no cambian).`)) return;
  gains.forEach((g, i) => { if (i < EQ.general.length) EQ.general[i] = round01(clamp(g, -GENERAL_LIMIT, GENERAL_LIMIT)); });
  lsSet('general', EQ.general);
  queueEqSync(eqChannels());
  EQ.view = 'general'; EQ.sel = null;
  log('OK', `Ecualización "${name}" cargada en el EQ general.`);
  toast('ok', `"${name}" en el EQ general`);
  renderEq(); renderHome();
}
// En una salida se aplica sin preguntar (se puede deshacer); si está enlazada, también a su pareja.
function chPresetLoad(ch, name, gains) {
  if (AB.off) { toast('err', 'Vuelve a "Con EQ" para cambiar la curva'); return; }
  const own = EQ.own[ch];
  gains.forEach((g, i) => { if (i < own.length) own[i] = round01(clamp(g, EQ_MIN, EQ_MAX)); });
  EQ.view = ch;
  commitEqLayer();
  log('OK', `Ecualización "${name}" puesta en la salida ${chText(ch)}.`);
  toast('ok', `"${name}" en la salida ${chText(ch)}`);
  renderEqPresets(); renderHome();
}
function eqPresetExport(p) {
  const text = toGraphicEq(eqFreqs(), presetGains(p));
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  a.download = `${p.name.replace(/[^\w\- áéíóúñÁÉÍÓÚÑ]+/g, '_')}.txt`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  navigator.clipboard?.writeText(text).then(() => log('OK', `"${p.name}" exportada y copiada al portapapeles (formato GraphicEQ).`), () => log('OK', `"${p.name}" exportada (formato GraphicEQ).`));
}
function eqPresetImport(text, defName) {
  const gen = eqpGen();
  let r;
  try { r = parseEqText(text, eqFreqs(), gen ? GENERAL_LIMIT : EQ_MAX); } catch (e) { alert(`No se pudo importar: ${e.message}`); log('WARN', `Importar ecualización: ${e.message}`); return; }
  const list = eqPresets(gen);
  const n = askName(defName || 'Importada', list);
  if (!n) return;
  const p = { name: n.name, fcs: eqFreqs(), gains: r.gains, date: Date.now(), ...(gen ? {} : { type: typeOf(EQ.view) }) };
  if (n.replace >= 0) list[n.replace] = p; else list.push(p);
  setEqPresets(list, gen);
  log('OK', `Ecualización "${n.name}" importada (${r.kind}).${r.notes.length ? ` ${r.notes.join(' ')}` : ''}`);
  EQP.paste = false;
  renderEqPresets();
  const where = gen ? 'en el EQ general' : `en la salida ${chText(EQ.view)}`;
  if (confirm(`"${n.name}" importada (${r.kind}).${r.notes.length ? `\n\n${r.notes.join('\n')}` : ''}\n\n¿Ponerla ahora ${where}?`)) eqPresetLoad(n.name, r.gains);
}
// Curvas incluidas para la vista actual: las del EQ general o las sugeridas para el tipo de la salida.
function builtinCurves() {
  if (eqpGen()) return Object.entries(STARTER_CURVES).map(([key, c]) => ({ key, name: c.name, gains: c.gains }));
  return channelCurves(typeOf(EQ.view)).map((c) => ({ key: c.key, name: c.name, gains: presetGains(c) }));
}

function renderEqPresets() {
  const el = $('eqpresets');
  if (!el || deferRender(el, renderEqPresets)) return;
  if (!S.wChar || !S.state.eq || !EQ.general || !eqChannels().length) { el.innerHTML = ''; return; }
  const gen = eqpGen(), layer = eqLayer(), t = gen ? null : typeOf(EQ.view);
  if (!layer) { el.innerHTML = ''; return; }
  const list = eqPresets(gen);
  // En una salida la miniatura muestra solo las frecuencias de su tipo de parlante, con más zoom.
  const fcs = eqFreqs(), art = (g) => (gen ? miniEqSvg(g) : miniEqSvg(g.filter((_, i) => inRange(t, fcs[i])), 6));
  const row = (name, gains, sub, idx, builtin) => {
    const cur = sameCurve(gains, layer);
    return `<div class="eqp${cur ? ' cur' : ''}">
      <button class="eqp-main" ${builtin ? `data-eqp-builtin="${builtin}"` : `data-eqp-load="${idx}"`} aria-label="Poner ${esc(name)}">
        <div class="eqp-art">${art(gains)}</div>
        <div class="eqp-txt"><b>${esc(name)}</b><small>${cur ? '● En uso · ' : ''}${esc(sub)}</small></div>
      </button>
      ${builtin ? '' : `<button class="eqp-more" data-eqp-more="${idx}" aria-label="Más opciones de ${esc(name)}">•••</button>`}
      ${!builtin && EQP.open === idx ? `<div class="eqp-actions"><button data-eqp-ren="${idx}">Renombrar</button><button data-eqp-exp="${idx}">Exportar</button><button data-eqp-del="${idx}" class="danger">Eliminar</button></div>` : ''}
    </div>`;
  };
  // En una salida: primero las guardadas del mismo tipo de parlante, después las demás.
  const order = list.map((p, i) => i).sort((x, y) => (gen ? 0 : (list[y].type === t) - (list[x].type === t)) || x - y);
  const sub = (p) => [gen || p.type === t ? '' : SPEAKER_TYPES[p.type]?.short || '', new Date(p.date || 0).toLocaleDateString('es')].filter(Boolean).join(' · ');
  const mine = order.map((i) => row(list[i].name, presetGains(list[i]), sub(list[i]), i)).join('');
  const builtins = builtinCurves().map((c) => row(c.name, c.gains, gen ? 'Incluida' : `Sugerida para ${SPEAKER_TYPES[t].short.toLowerCase()}`, null, c.key)).join('');
  el.innerHTML = `
  <div class="section-title"><span>${gen ? 'Mis ecualizaciones' : `Curvas · salida ${esc(chText(EQ.view))}`}${helpBtn('eqpresets')}</span></div>
  <section class="card">
    <p class="note" style="margin-top:0">${gen
      ? 'Guarda la curva del EQ general con un nombre; toca una para ponerla. Para curvas de un solo parlante, elige la salida arriba en el ecualizador.'
      : `Curvas del ajuste propio de esta salida (${esc(SPEAKER_TYPES[t].name.toLowerCase())}); toca una para ponerla al instante. El EQ general se sigue sumando.`}
      Se puede importar desde Equalizer APO, REW, AutoEq o Wavelet (texto con "Filter…" o "GraphicEQ:") y desde CSV.</p>
    <div class="row" style="margin:10px 0 4px">
      <button id="eqp-save" class="primary">Guardar la actual…</button>
      <label class="filebtn"><input type="file" id="eqp-file" accept=".txt,.csv,.json,text/plain,text/csv,application/json"><span>Importar archivo…</span></label>
      <button id="eqp-paste">Pegar texto…</button>
    </div>
    ${EQP.paste ? `<textarea id="eqp-text" rows="4" style="width:100%;margin-top:6px;font:12px ui-monospace,monospace" placeholder="Pega aquí el texto (Filter 1: ON PK Fc … o GraphicEQ: …)"></textarea>
      <div class="row"><button id="eqp-text-go" class="primary">Importar texto</button><button id="eqp-text-cancel">Cancelar</button></div>` : ''}
    <div class="eqp-list">${mine || '<p class="muted" style="margin:8px 2px">Todavía no guardaste ninguna.</p>'}</div>
    <h3 style="margin-top:14px">${gen ? 'Curvas incluidas' : 'Curvas sugeridas'}</h3>
    <div class="eqp-list">${builtins}</div>
  </section>`;
  $('eqp-save').addEventListener('click', eqPresetSave);
  $('eqp-file').addEventListener('change', async (e) => {
    const f = e.target.files[0];
    e.target.value = '';
    if (f) eqPresetImport(await f.text(), f.name.replace(/\.[^.]+$/, ''));
  });
  $('eqp-paste').addEventListener('click', () => { EQP.paste = true; renderEqPresets(); $('eqp-text').focus(); });
  $('eqp-text-go')?.addEventListener('click', () => eqPresetImport($('eqp-text').value, ''));
  $('eqp-text-cancel')?.addEventListener('click', () => { EQP.paste = false; renderEqPresets(); });
  el.querySelectorAll('[data-eqp-load]').forEach((b) => b.addEventListener('click', () => { const p = eqPresets()[+b.dataset.eqpLoad]; if (p) eqPresetLoad(p.name, presetGains(p)); }));
  el.querySelectorAll('[data-eqp-builtin]').forEach((b) => b.addEventListener('click', () => { const c = builtinCurves().find((x) => x.key === b.dataset.eqpBuiltin); if (c) eqPresetLoad(c.name, c.gains); }));
  el.querySelectorAll('[data-eqp-more]').forEach((b) => b.addEventListener('click', () => { const i = +b.dataset.eqpMore; EQP.open = EQP.open === i ? null : i; renderEqPresets(); }));
  el.querySelectorAll('[data-eqp-ren]').forEach((b) => b.addEventListener('click', () => {
    const l = eqPresets(), i = +b.dataset.eqpRen, r = askName(l[i].name, l, i);
    if (!r) return;
    l[i].name = r.name;
    if (r.replace >= 0) l.splice(r.replace, 1);
    setEqPresets(l); EQP.open = null; renderEqPresets();
  }));
  el.querySelectorAll('[data-eqp-exp]').forEach((b) => b.addEventListener('click', () => eqPresetExport(eqPresets()[+b.dataset.eqpExp])));
  el.querySelectorAll('[data-eqp-del]').forEach((b) => b.addEventListener('click', () => {
    const l = eqPresets(), i = +b.dataset.eqpDel;
    if (!confirm(`¿Eliminar "${l[i].name}"?`)) return;
    l.splice(i, 1); setEqPresets(l); EQP.open = null;
    log('OK', 'Ecualización eliminada.');
    renderEqPresets();
  }));
}

// ---------------------------------------------------------------------------
// Ecualización automática con el micrófono del teléfono
// ---------------------------------------------------------------------------
// Ruido rosa por el sistema -> el micrófono mide por tercios de octava -> se compara con
// una curva objetivo -> se propone una nueva capa general del EQ. Dos fuentes posibles:
// "phone" (la app reproduce el ruido) o "external" (el ruido sale del estéreo y la app solo escucha).
const AUTO = {
  source: lsGet('autoSource', 'phone') === 'external' ? 'external' : 'phone',
  target: TARGETS[lsGet('autoTarget', 'car')] ? lsGet('autoTarget', 'car') : 'car',
  meas: [], noise: null, proposal: null, running: false, status: '', mic: '', lowRate: false,
};
const autoDur = (s) => (window.__AUTOEQ_FAST ? Math.min(s, 0.6) : s); // las pruebas acortan los tiempos
const autoFcs = () => S.state.eq[eqChannels()[0]].map((b) => b.fc);
function setAutoStatus(t) { AUTO.status = t; const el = $('auto-status'); if (el) el.textContent = t; }

// Elección del micrófono: el del teléfono (recomendado) en vez del del auto (CarPlay/Bluetooth).
const MIC = { list: [] };
const PHONE_MIC = /iphone|ipad|built.?in|integrad|interno|phone|teléfono|default|predeterminado/i;
const CAR_MIC = /carplay|bluetooth|hands.?free|manos libres|car|auto|hfp/i;
const micPref = () => { try { return localStorage.getItem('dsp-web:micId') || 'phone'; } catch { return 'phone'; } };
async function listMics() {
  try { MIC.list = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput'); } catch { MIC.list = []; }
  return MIC.list;
}
// Busca los micrófonos (pide permiso una vez para poder ver sus nombres).
async function scanMics() {
  if (!navigator.mediaDevices?.getUserMedia) { alert('Este navegador no permite usar el micrófono.'); return; }
  try {
    const st = await navigator.mediaDevices.getUserMedia({ audio: true });
    st.getTracks().forEach((t) => t.stop());
  } catch (e) { alert(`Sin acceso al micrófono: ${errText(e)}`); return; }
  await listMics();
  log('INFO', `Micrófonos: ${MIC.list.map((d) => d.label || '(sin nombre)').join(' · ') || 'ninguno'}`);
  renderAutoEq();
}
const micName = (d, i) => d.label || `Micrófono ${i + 1}`;
function micChoice() {
  const pref = micPref();
  if (pref === 'auto') return null;
  if (pref !== 'phone') return MIC.list.find((d) => d.deviceId === pref) ? pref : null;
  // "El del teléfono": el que tenga nombre de micrófono interno y no de auto.
  const d = MIC.list.find((x) => PHONE_MIC.test(x.label) && !CAR_MIC.test(x.label)) || MIC.list.find((x) => x.label && !CAR_MIC.test(x.label));
  return d?.deviceId || null;
}
function micSelectHtml(dis) {
  const pref = micPref();
  const opts = [['phone', 'Micrófono del teléfono (recomendado)'], ['auto', 'El que elija el teléfono'], ...MIC.list.map((d, i) => [d.deviceId, micName(d, i)])]
    .map(([v, t]) => `<option value="${esc(v)}"${v === pref ? ' selected' : ''}>${esc(t)}</option>`).join('');
  return `<div class="row" style="margin-top:4px"><select id="auto-mic" aria-label="Micrófono"${dis}>${opts}</select><button id="auto-mic-scan"${dis}>${MIC.list.length ? 'Actualizar' : 'Ver micrófonos'}</button></div>`;
}

async function openMic() {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('Este navegador no permite usar el micrófono.');
  const ctx = new (window.AudioContext || window.webkitAudioContext)();
  ctx.resume().catch(() => {});
  let stream;
  const base = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };
  try {
    if (!MIC.list.some((d) => d.label)) await listMics();
    let id = micChoice();
    if (id == null && micPref() === 'phone' && !MIC.list.some((d) => d.label)) {
      // Aún sin nombres: se abre una vez para obtener permiso y luego se elige el del teléfono.
      const st = await navigator.mediaDevices.getUserMedia({ audio: base });
      st.getTracks().forEach((t) => t.stop());
      await listMics();
      id = micChoice();
    }
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: id ? { ...base, deviceId: { exact: id } } : base });
    } catch (e) {
      if (!id) throw e;
      log('WARN', `No se pudo abrir el micrófono elegido (${errText(e)}); se usa el predeterminado.`);
      stream = await navigator.mediaDevices.getUserMedia({ audio: base });
    }
  } catch (e) { ctx.close().catch(() => {}); throw new Error(`Sin acceso al micrófono: ${errText(e)}`); }
  if (ctx.state !== 'running') await ctx.resume().catch(() => {});
  const an = ctx.createAnalyser();
  try { an.fftSize = 32768; } catch { an.fftSize = 16384; }
  an.smoothingTimeConstant = 0;
  ctx.createMediaStreamSource(stream).connect(an);
  const tr = stream.getAudioTracks()[0];
  const rate = tr?.getSettings?.().sampleRate || ctx.sampleRate;
  AUTO.mic = `${tr?.label || 'micrófono'} · ${rate} Hz`;
  AUTO.lowRate = rate < 44100;
  log(AUTO.lowRate ? 'WARN' : 'INFO', `Auto-EQ: micrófono "${tr?.label || '?'}", ${rate} Hz, audio ${ctx.state}.`);
  return { ctx, an, close: () => { stream.getTracks().forEach((t) => t.stop()); ctx.close().catch(() => {}); } };
}

// Escucha `seconds` y devuelve el nivel por banda (potencia media de muchas FFT).
async function capture(m, seconds, label) {
  const n = m.an.frequencyBinCount, acc = new Float64Array(n), fd = new Float32Array(n), td = new Float32Array(m.an.fftSize);
  const bar = () => $('auto-meter');
  let frames = 0, clip = false, sumRms = 0;
  const t0 = performance.now(), total = seconds * 1000;
  while (performance.now() - t0 < total) {
    await sleep(120);
    m.an.getFloatFrequencyData(fd);
    for (let k = 0; k < n; k++) if (Number.isFinite(fd[k])) acc[k] += 10 ** (fd[k] / 10);
    m.an.getFloatTimeDomainData(td);
    let ss = 0, pk = 0;
    for (const x of td) { ss += x * x; pk = Math.max(pk, Math.abs(x)); }
    if (pk >= 0.99) clip = true;
    const db = 10 * Math.log10(ss / td.length || 1e-12);
    sumRms += db; frames++;
    const b = bar(); if (b) b.style.width = `${clamp((db + 80) / 80, 0, 1) * 100}%`;
    setAutoStatus(`${label}… ${Math.max(0, Math.ceil((total - (performance.now() - t0)) / 1000))} s`);
  }
  const b = bar(); if (b) b.style.width = '0';
  for (let k = 0; k < n; k++) acc[k] /= frames || 1;
  return { levels: bandLevels(acc, m.ctx.sampleRate / m.an.fftSize, autoFcs()), clip, rms: frames ? sumRms / frames : -120 };
}

// Reproduce ruido rosa en bucle con subida suave; devuelve la función para detenerlo.
function playPink(ctx) {
  if (ctx.state !== 'running') throw new Error('El navegador no dejó reproducir sonido. Toca Medir otra vez.');
  const buf = ctx.createBuffer(1, Math.round(ctx.sampleRate * 8), ctx.sampleRate);
  buf.getChannelData(0).set(pinkNoise(buf.length, 99));
  const src = ctx.createBufferSource(), g = ctx.createGain();
  src.buffer = buf; src.loop = true;
  g.gain.setValueAtTime(0, ctx.currentTime);
  g.gain.linearRampToValueAtTime(0.35, ctx.currentTime + 1);
  src.connect(g); g.connect(ctx.destination); src.start();
  return () => {
    const t = ctx.currentTime;
    g.gain.cancelScheduledValues(t); g.gain.setValueAtTime(g.gain.value, t); g.gain.linearRampToValueAtTime(0, t + 0.3);
    src.stop(t + 0.35);
  };
}

// kind: 'full' (silencio + ruido desde el teléfono), 'noise' (solo silencio), 'listen' (ruido externo)
async function autoMeasure(kind) {
  if (AUTO.running) return;
  AUTO.running = true; renderAutoEq();
  let m = null;
  try {
    m = await openMic();
    if (kind !== 'listen') {
      AUTO.noise = (await capture(m, autoDur(3), 'Silencio: midiendo el ruido de fondo')).levels;
      log('INFO', 'Auto-EQ: ruido de fondo medido.');
      if (kind === 'noise') { setAutoStatus('Ruido de fondo medido. Ahora reproduce el ruido rosa y toca Medir.'); return; }
    }
    const stop = kind === 'full' ? playPink(m.ctx) : null;
    let r;
    try {
      if (stop) await sleep(autoDur(1.5) * 1000);
      r = await capture(m, autoDur(12), 'Ruido rosa: mueve el teléfono despacio');
    } finally { stop?.(); }
    if (r.clip) { setAutoStatus('El micrófono se saturó: baja el volumen y mide de nuevo.'); log('WARN', 'Auto-EQ: micrófono saturado, medición descartada.'); return; }
    if (AUTO.noise) {
      const snr = r.levels.map((v, i) => v - AUTO.noise[i]).filter(Number.isFinite).sort((a, b) => a - b);
      const med = snr[snr.length >> 1];
      if (!(med >= 10)) { setAutoStatus(`El ruido rosa casi no se oye sobre el ruido de fondo (${Number.isFinite(med) ? med.toFixed(0) : '?'} dB). Sube un poco el volumen o revisa que el sonido salga por el auto.`); log('WARN', 'Auto-EQ: señal demasiado baja, medición descartada.'); return; }
    }
    AUTO.meas.push(r.levels);
    computeProposal();
    log('OK', `Auto-EQ: medición ${AUTO.meas.length} lista (nivel ${r.rms.toFixed(0)} dBFS).`);
  } catch (e) {
    setAutoStatus(e.message); log('WARN', `Auto-EQ: ${e.message}`);
  } finally {
    m?.close(); AUTO.running = false; renderAutoEq();
  }
}

function computeProposal() {
  if (!AUTO.meas.length) { AUTO.proposal = null; return; }
  AUTO.proposal = proposeCorrection({ fcs: autoFcs(), meas: averageDb(AUTO.meas), noise: AUTO.noise, current: EQ.general, target: AUTO.target });
  setAutoStatus(AUTO.proposal
    ? `Listo. ${AUTO.meas.length > 1 ? `Promedio de ${AUTO.meas.length} mediciones. ` : ''}Puedes medir en otra posición para afinar el promedio, o aplicar.`
    : 'No hubo suficiente señal para proponer una corrección.');
}

function autoApply() {
  const p = AUTO.proposal;
  if (!p) return;
  if (!confirm('Se reemplazará el EQ general por la corrección propuesta. Si quieres conservar el actual, guárdalo antes en "Mis ajustes". ¿Continuar?')) return;
  p.gains.forEach((g, i) => { if (i < EQ.general.length) EQ.general[i] = clamp(g, -GENERAL_LIMIT, GENERAL_LIMIT); });
  lsSet('general', EQ.general);
  queueEqSync(eqChannels());
  AUTO.meas = []; AUTO.proposal = null;
  AUTO.status = 'Aplicado al EQ general. Mide de nuevo para verificar: si quedó bien, la nueva propuesta saldrá casi igual.';
  log('OK', `Auto-EQ: corrección aplicada al EQ general (${p.gains.map((g) => trimNum(g.toFixed(1))).join(' ')}).`);
  renderEq(); renderHome();
}

function drawAutoGraph() {
  const svg = $('auto-svg'), p = AUTO.proposal;
  if (!svg || !p) return;
  const fcs = autoFcs(), W = 640, H = 300, L = 40, R = 14, T = 14, B = 36, lo = -18, hi = 18;
  const x = (i) => L + (i * (W - L - R)) / (fcs.length - 1), y = (g) => T + ((hi - clamp(g, lo, hi)) / (hi - lo)) * (H - T - B);
  const parts = [];
  for (let g = lo; g <= hi; g += 6) {
    parts.push(`<line x1="${L}" x2="${W - R}" y1="${y(g)}" y2="${y(g)}" class="${g === 0 ? 'eq-zero' : 'eq-grid'}"/>`);
    parts.push(`<text x="${L - 6}" y="${y(g) + 4}" class="eq-lbl" text-anchor="end">${g > 0 ? '+' : ''}${g}</text>`);
  }
  fcs.forEach((f, i) => { if (i % 3 === 0 || i === fcs.length - 1) parts.push(`<text x="${x(i)}" y="${H - 8}" class="eq-lbl" text-anchor="middle">${shortHz(f)}</text>`); });
  const i0 = fcs.findIndex((f) => f >= MEAS_RANGE[0]), i1 = fcs.length - 1 - [...fcs].reverse().findIndex((f) => f <= MEAS_RANGE[1]);
  parts.push(`<rect x="${L}" y="${T}" width="${x(i0) - L}" height="${H - T - B}" class="auto-out"/><rect x="${x(i1)}" y="${T}" width="${W - R - x(i1)}" height="${H - T - B}" class="auto-out"/>`);
  const line = (vals, cls, only) => {
    const segs = []; let cur = [];
    vals.forEach((v, i) => { if (Number.isFinite(v) && (!only || p.valid[i])) cur.push(`${x(i)},${y(v)}`); else if (cur.length) { segs.push(cur); cur = []; } });
    if (cur.length) segs.push(cur);
    return segs.map((c) => `<polyline class="${cls}" points="${c.join(' ')}"/>`).join('');
  };
  parts.push(line(p.target, 'auto-target'));
  parts.push(line(p.level, 'auto-meas', true));
  parts.push(line(p.level.map((v, i) => v + p.gains[i]), 'auto-result', true));
  svg.innerHTML = parts.join('');
}

function renderAutoEq() {
  const el = $('autoeq');
  if (!el) return;
  if (!S.wChar || !S.state.eq || !EQ.general || !eqChannels().length) { el.innerHTML = ''; return; }
  const phone = AUTO.source === 'phone', p = AUTO.proposal, n = AUTO.meas.length, dis = AUTO.running ? ' disabled' : '';
  const skipped = p ? p.valid.filter((v, i) => !v && autoFcs()[i] >= MEAS_RANGE[0] && autoFcs()[i] <= MEAS_RANGE[1]).length : 0;
  el.innerHTML = `
  <div class="section-title"><span>Ecualización automática${helpBtn('autoeq')}</span></div>
  <section class="card">
    <div class="seg" role="group" aria-label="De dónde sale el ruido rosa">
      <button data-auto-src="phone" class="${phone ? 'on' : ''}"${dis}>Desde este teléfono</button>
      <button data-auto-src="external" class="${phone ? '' : 'on'}"${dis}>Desde el estéreo</button>
    </div>
    <ol class="steps">${phone ? `
      <li>Conecta el audio del teléfono al auto (Bluetooth del DSP o del estéreo) y elige esa fuente.</li>
      <li>Pon el volumen del estéreo a un nivel moderado.</li>
      <li>Siéntate en el asiento del conductor y toca <b>Medir</b>: 3 s de silencio y luego 12 s de ruido rosa. Mientras suena, mueve el teléfono despacio alrededor de donde va tu cabeza.</li>` : `
      <li>Descarga el <a href="pink-noise.wav" download>ruido rosa (60 s)</a> y ponlo en el estéreo, por ejemplo en una memoria USB. No lo reproduzcas desde este teléfono.</li>
      <li>Con el ruido en pausa, toca <b>Medir silencio</b>.</li>
      <li>Reproduce el ruido a volumen moderado, siéntate en el asiento del conductor y toca <b>Medir</b>. Durante 12 s mueve el teléfono despacio alrededor de donde va tu cabeza.</li>`}
    </ol>
    <div class="row">
      <select id="auto-target" aria-label="Curva objetivo"${dis}>${Object.entries(TARGETS).map(([k, t]) => `<option value="${k}"${k === AUTO.target ? ' selected' : ''}>Objetivo: ${esc(t.name)}</option>`).join('')}</select>
      ${phone ? '' : `<button id="auto-noise"${dis}>Medir silencio</button>`}
      <button id="auto-measure" class="primary"${dis}>${n ? 'Medir otra posición' : 'Medir'}</button>
    </div>
    ${micSelectHtml(dis)}
    <div class="meter" style="margin-top:12px"><div id="auto-meter"></div></div>
    <p class="note" id="auto-status">${esc(AUTO.status)}</p>
    ${AUTO.mic ? `<p class="note">Micrófono: ${esc(AUTO.mic)}${AUTO.lowRate ? ' — parece el micrófono del auto (CarPlay/Bluetooth), que es de baja calidad. Elige "Micrófono del teléfono" arriba; si el teléfono no lo permite, usa la opción "Desde el estéreo".' : ''}</p>` : ''}
    ${p ? `
    <svg id="auto-svg" class="auto-svg" viewBox="0 0 640 300" role="img" aria-label="Respuesta medida y corrección"></svg>
    <p class="note auto-legend"><span class="lg-meas">━ Medido</span> <span class="lg-target">┅ Objetivo</span> <span class="lg-result">━ Con la corrección</span></p>
    <p class="note">Corrección propuesta: de ${fmtHz(MEAS_RANGE[0])} a ${fmtHz(MEAS_RANGE[1])}, recortes hasta ${CORR_MIN} dB y realces hasta +${CORR_MAX} dB.${skipped ? ` ${skipped} bandas no se tocan porque la señal no superó bien el ruido de fondo.` : ''}</p>
    <div class="row"><button id="auto-apply" class="primary"${dis}>Aplicar al EQ general</button><button id="auto-reset"${dis}>Descartar mediciones</button></div>` : ''}
  </section>`;
  el.querySelectorAll('[data-auto-src]').forEach((b) => b.addEventListener('click', () => {
    if (AUTO.source === b.dataset.autoSrc) return;
    // Otra fuente = otras condiciones: se empieza de cero.
    AUTO.source = b.dataset.autoSrc; lsSet('autoSource', AUTO.source);
    AUTO.meas = []; AUTO.noise = null; AUTO.proposal = null; AUTO.status = '';
    renderAutoEq();
  }));
  $('auto-target').addEventListener('change', (e) => { AUTO.target = e.target.value; lsSet('autoTarget', AUTO.target); computeProposal(); renderAutoEq(); });
  $('auto-noise')?.addEventListener('click', () => autoMeasure('noise'));
  $('auto-mic').addEventListener('change', (e) => { try { localStorage.setItem('dsp-web:micId', e.target.value); } catch { /* nada */ } });
  $('auto-mic-scan').addEventListener('click', () => scanMics().catch((er) => log('ERR', er.message)));
  $('auto-measure').addEventListener('click', () => autoMeasure(phone ? 'full' : 'listen'));
  $('auto-apply')?.addEventListener('click', autoApply);
  $('auto-reset')?.addEventListener('click', () => { AUTO.meas = []; AUTO.proposal = null; AUTO.status = ''; renderAutoEq(); });
  drawAutoGraph();
}

// ---------------------------------------------------------------------------
// Prueba de micrófono (viabilidad del ecualizado automático)
// ---------------------------------------------------------------------------
async function micTest() {
  const out = $('mic-result'), bar = $('mic-meter');
  if (!navigator.mediaDevices?.getUserMedia) {
    out.textContent = 'Este navegador no permite usar el micrófono.';
    log('WARN', 'Micrófono: getUserMedia no está disponible en este navegador.');
    return;
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
  } catch (e) {
    out.textContent = `Sin acceso al micrófono: ${errText(e)}`;
    log('WARN', `Micrófono: ${errText(e)}`);
    return;
  }
  const ctx = new (window.AudioContext || window.webkitAudioContext)();
  const an = ctx.createAnalyser();
  an.fftSize = 2048;
  ctx.createMediaStreamSource(stream).connect(an);
  const buf = new Float32Array(an.fftSize);
  let peak = -120;
  const t0 = performance.now();
  out.textContent = 'Escuchando…';
  await new Promise((done) => {
    const tick = () => {
      an.getFloatTimeDomainData(buf);
      const rms = Math.sqrt(buf.reduce((s, x) => s + x * x, 0) / buf.length);
      const db = 20 * Math.log10(rms || 1e-6);
      peak = Math.max(peak, db);
      bar.style.width = `${clamp((db + 80) / 80, 0, 1) * 100}%`;
      if (performance.now() - t0 < 5000) requestAnimationFrame(tick); else done();
    };
    tick();
  });
  stream.getTracks().forEach((t) => t.stop());
  ctx.close();
  bar.style.width = '0';
  const ok = peak > -70;
  out.textContent = ok ? `Funciona (pico ${peak.toFixed(0)} dBFS, ${ctx.sampleRate} Hz).` : `Se abrió, pero no captó sonido (pico ${peak.toFixed(0)} dBFS).`;
  log(ok ? 'OK' : 'WARN', `Micrófono: ${out.textContent}`);
}

// ---------------------------------------------------------------------------
// Presets de usuario (3 espacios en el navegador + exportar/importar)
// ---------------------------------------------------------------------------
const SLOTS = 3;
function snapshotNow(name) {
  return makeSnapshot({
    name, model: S.model?.name, proId: S.proId, outputs: S.outputs,
    types: Object.fromEntries(Array.from({ length: S.outputs }, (_, ch) => [ch, typeOf(ch)])),
    general: EQ.general, eq: S.state.eq, hpf: S.state.hpf, lpf: S.state.lpf, gains: S.state.gains,
    delays: S.state.delays, fade: SCENE.fade,
  });
}
// Espacio en uso: el último que se cargó o guardó. Guardar en él sobrescribe sin preguntar.
const activeSlot = () => { const v = lsGet('activeSlot', null); return Number.isInteger(v) && lsGet(`slot${v}`, null) ? v : null; };
// Aviso flotante breve (✓ guardado, ✗ error…) para confirmar acciones que no cambian lo que se ve.
function toast(kind, text, ms = 2400) {
  let t = $('toast');
  if (!t) { t = document.createElement('div'); t.id = 'toast'; t.setAttribute('role', 'status'); t.setAttribute('aria-live', 'polite'); document.body.append(t); }
  t.className = `toast ${kind}`;
  t.innerHTML = `<span class="toast-ico">${kind === 'ok' ? '✓' : kind === 'err' ? '✕' : '…'}</span><span>${esc(text)}</span>`;
  void t.offsetWidth; // reinicia la animación
  t.classList.add('show');
  clearTimeout(toast.timer);
  if (kind !== 'busy') toast.timer = setTimeout(() => t.classList.remove('show'), ms);
  navigator.vibrate?.(kind === 'err' ? [30, 60, 30] : 15);
}
// Marca un botón como "trabajando" mientras dura la acción (por si la pantalla no se redibuja).
async function busyButton(btn, text, fn) {
  const old = btn?.innerHTML;
  if (btn) { btn.disabled = true; btn.classList.add('working'); btn.innerHTML = `<span class="spin"></span>${esc(text)}`; }
  try { return await fn(); } finally { if (btn?.isConnected) { btn.disabled = false; btn.classList.remove('working'); btn.innerHTML = old; } }
}

function saveSlot(i) {
  const cur = lsGet(`slot${i}`, null);
  let name = cur?.name;
  if (!(cur && activeSlot() === i)) {
    if (cur && !confirm(`El espacio ${i + 1} tiene "${cur.name}". ¿Sobrescribirlo con lo que suena ahora?`)) return;
    name = prompt(`Nombre para el espacio ${i + 1}:`, cur?.name || `Mi ajuste ${i + 1}`);
    if (name == null) return;
    name = name.trim() || `Mi ajuste ${i + 1}`;
  }
  const snap = snapshotNow(name);
  if (lsSet(`slot${i}`, snap)) { lsSet('activeSlot', i); log('OK', `Guardado "${snap.name}" en el espacio ${i + 1}.`); toast('ok', `Guardado en "${snap.name}"`); }
  else { log('ERR', 'El navegador no permitió guardar (¿modo privado?). Usa "Exportar".'); toast('err', 'No se pudo guardar en este navegador'); }
  renderPresets(); renderHome();
}
async function applySnapshot(p, slot = null) {
  const err = checkSnapshot(p, S.proId, S.outputs);
  if (err) { log('ERR', `No se puede cargar: ${err}`); alert(err); return; }
  if (!confirm(`Se aplicará "${p.name}" al DSP: filtros, ganancias, retardos y ecualizador de todas las salidas (el volumen maestro no cambia). Baja el volumen antes. ¿Continuar?`)) return;
  lsSet('activeSlot', slot);
  log('INFO', `Aplicando "${p.name}"…`);
  if (p.fade && Number.isFinite(p.fade.x) && Number.isFinite(p.fade.y)) setFadeState(p.fade);
  if (p.types) { EQ.types = Object.fromEntries(Object.entries(p.types).map(([k, v]) => [+k, v])); lsSet('types', EQ.types); }
  if (Array.isArray(p.general) && p.general.length === S.bands) { EQ.general = p.general.slice(); lsSet('general', EQ.general); }
  let fails = 0;
  for (let ch = 0; ch < S.outputs; ch++) {
    const c = p.channels[ch];
    if (c.hpf && !(await sendSet(cmd.hpfSet(S.proId, ch, c.hpf), `Paso alto salida ${ch + 1}`))) fails++;
    if (c.lpf && !(await sendSet(cmd.lpfSet(S.proId, ch, c.lpf), `Paso bajo salida ${ch + 1}`))) fails++;
    if (c.gain && !(await sendSet(cmd.gainSet(S.proId, ch, { ...c.gain, gainDb: Math.min(c.gain.gainDb, gainCap(ch)) }), `Ganancia salida ${ch + 1}`))) fails++;
    if (c.delay && S.state.delays?.[ch] && !(await sendSet(cmd.delaySet(S.proId, ch, { ...S.state.delays[ch], ...c.delay }), `Retardo salida ${ch + 1}`))) fails++;
    if (c.eq?.length === S.state.eq?.[ch]?.length) {
      c.eq.forEach((b, i) => { S.state.eq[ch][i].q = b.q; S.state.eq[ch][i].fc = b.fc; });
      if (!(await sendEqChannel(ch, c.eq.map((b) => b.gainDb)))) fails++;
    }
  }
  log(fails ? 'WARN' : 'OK', `"${p.name}" aplicado${fails ? ` con ${fails} errores` : ''}. Releyendo para comprobar…`);
  await readAll();
  toast(fails ? 'err' : 'ok', fails ? `"${p.name}" cargado con ${fails} errores` : `"${p.name}" cargado`);
}
function exportSnapshot(snap) {
  const text = JSON.stringify(snap);
  const blob = new Blob([text], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `dsp-${(snap.name || 'preset').replace(/[^\w-]+/g, '_')}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  navigator.clipboard?.writeText(text).then(() => log('OK', 'Preset copiado también al portapapeles como texto.'), () => {});
  const ta = $('preset-text');
  ta.hidden = false; ta.value = text;
}
function importText(text) {
  let p;
  try { p = JSON.parse(text); } catch { log('ERR', 'El texto no es un preset válido.'); return; }
  applySnapshot(p).catch((e) => log('ERR', e.message));
}

function renderPresets() {
  const el = $('presets');
  if (!S.wChar || !S.state.eq || !EQ.general) { el.innerHTML = ''; return; }
  const slots = Array.from({ length: SLOTS }, (_, i) => {
    const p = lsGet(`slot${i}`, null);
    const on = activeSlot() === i;
    return `<div class="slot${on ? ' on' : ''}"><div><b>${i + 1}. ${p ? esc(p.name) : '<span class="muted">Vacío</span>'}</b>${on ? ' <span class="pill">En uso</span>' : ''}${p ? `<br><small class="muted">${esc(new Date(p.date).toLocaleString('es'))}</small>` : ''}</div>
      <div class="row"><button data-save="${i}"${on ? ' class="primary"' : ''}>${on ? 'Guardar cambios' : 'Guardar'}</button>${p ? `<button data-load="${i}"${on ? '' : ' class="primary"'}>Cargar</button><button data-exp="${i}">Exportar</button>` : ''}</div></div>`;
  }).join('');
  el.innerHTML = `
  <section class="card">
    <h3>Mis ajustes${helpBtn('slots')}</h3>
    <p class="note">Guarda la configuración completa (EQ, filtros, ganancias, retardos y balance; no el volumen) en este navegador. "Guardar cambios" actualiza el espacio en uso sin preguntar; en otro espacio se pide nombre. Exporta para tener una copia o compartirla.</p>
    ${slots}
    <div class="row" style="margin-top:10px">
      <button id="btn-exp-now">Exportar lo actual</button>
      <label class="filebtn"><input type="file" id="preset-file" accept=".json,application/json"><span>Importar archivo…</span></label>
      <button id="btn-paste">Pegar texto…</button>
    </div>
    <textarea id="preset-text" hidden rows="4" style="width:100%;margin-top:8px;font:12px ui-monospace,monospace" placeholder="Pega aquí el texto de un preset"></textarea>
    <button id="btn-paste-go" hidden>Aplicar texto pegado</button>
  </section>`;
  el.querySelectorAll('[data-save]').forEach((b) => b.addEventListener('click', () => saveSlot(+b.dataset.save)));
  el.querySelectorAll('[data-load]').forEach((b) => b.addEventListener('click', () => applySnapshot(lsGet(`slot${b.dataset.load}`, null), +b.dataset.load).catch((e) => log('ERR', e.message))));
  el.querySelectorAll('[data-exp]').forEach((b) => b.addEventListener('click', () => exportSnapshot(lsGet(`slot${b.dataset.exp}`, null))));
  $('btn-exp-now').addEventListener('click', () => exportSnapshot(snapshotNow(`${S.model?.name || 'DSP'} ${new Date().toLocaleDateString('es')}`)));
  $('preset-file').addEventListener('change', async (e) => { const f = e.target.files[0]; if (f) importText(await f.text()); e.target.value = ''; });
  $('btn-paste').addEventListener('click', () => { const ta = $('preset-text'); ta.hidden = false; ta.value = ''; ta.focus(); $('btn-paste-go').hidden = false; });
  $('btn-paste-go').addEventListener('click', () => importText($('preset-text').value));
}

// ---------------------------------------------------------------------------
// Control (escritura)
// ---------------------------------------------------------------------------
const TYPE_LR24 = 11;          // Linkwitz-Riley 24 dB/oct
const TWEETER_HPF = 3000;      // Hz, valor de protección para "Proteger agudos"

// Envía un SET y comprueba el ACK (1 byte, 0 = correcto).
async function sendSet(frame, label) {
  let r;
  try { r = await transact(frame, label); } catch (e) { log('ERR', `${label}: ${e.message}`); return false; }
  if (!r) { log('ERR', `${label}: el DSP no respondió.`); return false; }
  if (r.cmd !== CMD.ACK) { log('WARN', `${label}: respuesta inesperada ${cmdLabel(r.cmd)}.`); return false; }
  if (r.payload[0]) { log('ERR', `${label}: el DSP devolvió el código de error ${r.payload[0]}.`); return false; }
  log('OK', `${label}: aplicado.`);
  undoNote(frame, label);
  return true;
}

// ---------------------------------------------------------------------------
// Deshacer: cada grupo de cambios seguidos (un arrastre, un botón que toca varias salidas…) es un paso.
// Se guarda el estado completo antes del grupo y al deshacer se reenvía lo que cambió.
// ---------------------------------------------------------------------------
const UNDO = { stack: [], base: null, open: null, t: 0, restoring: false, busy: false };
const UNDO_CMDS = new Set([CMD.MASTERVOL_SET, CMD.GAIN_SET, CMD.DELAY_SET, CMD.EQ_SET, CMD.EQ_MULTI_SET, CMD.HPF_SET, CMD.LPF_SET,
  CMD.BOOSTER_SET, CMD.INSRC_SET, CMD.SRC_ATTEN_SET, CMD.MIX_SET, CMD.NOISEGATE_SET, CMD.REMOUT_SET]);
const UNDO_GAP = 1500;
const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));
function undoSnap() {
  const st = S.state;
  if (!st.gains) return null;
  // Comparando "Sin EQ" con curva plana: en el DSP está todo a 0, pero lo que vale es la curva real.
  const flat = AB.off && AB.method === 'flat';
  const eq = flat && st.eq ? Object.fromEntries(Object.keys(st.eq).map((ch) => [ch, st.eq[ch].map((b, i) => ({ ...b, gainDb: targetGains(+ch)[i] }))])) : st.eq;
  return {
    dev: clone({ master: st.master, booster: st.booster, gains: st.gains, hpf: st.hpf, lpf: st.lpf, delays: st.delays, eq, mix: st.mix, noiseGate: st.noiseGate, srcAtten: st.srcAtten, inSrc: st.inSrc, remote: st.remote }),
    loc: clone({ general: EQ.general, own: EQ.own, types: EQ.types, offset: GAIN.offset, gown: GAIN.own, fade: SCENE.fade }),
  };
}
function undoNote(frame, label) {
  if (UNDO.restoring || AB.busy || SOLO.busy) return; // las pruebas de "solo" se deshacen con su propio botón
  const c = frame[4] | (frame[5] << 8);
  if (!UNDO_CMDS.has(c)) return;
  if (!UNDO.open) UNDO.open = { label };
  UNDO.open.label = label;
  clearTimeout(UNDO.t);
  UNDO.t = setTimeout(undoClose, UNDO_GAP);
  renderUndo();
}
// Cierra el grupo de cambios en curso: el estado de antes queda en la pila.
function undoClose() {
  clearTimeout(UNDO.t);
  if (UNDO.open && UNDO.base) {
    UNDO.stack.push({ snap: UNDO.base, label: UNDO.open.label });
    if (UNDO.stack.length > 30) UNDO.stack.shift();
  }
  UNDO.open = null;
  UNDO.base = undoSnap();
  renderUndo();
}
// Tras leer el DSP: el estado leído es el nuevo punto de partida (lo hecho antes se puede deshacer).
function undoRebase() { if (UNDO.open) undoClose(); else UNDO.base = undoSnap(); renderUndo(); }
const undoText = (l) => l.replace(/:.*$/, '').replace(/\s*\(.*\)\s*$/, '');
function renderUndo() {
  const b = $('undo-btn');
  if (!b) return;
  const top = UNDO.open ? { label: UNDO.open.label } : UNDO.stack[UNDO.stack.length - 1];
  b.hidden = !top || !S.wChar;
  b.disabled = UNDO.busy;
  if (top) b.querySelector('span').textContent = UNDO.busy ? 'Deshaciendo…' : `Deshacer: ${undoText(top.label)}`;
}
async function undoLast() {
  if (UNDO.busy || !S.wChar) return;
  while (SL.d || EQ.syncing || GAIN.running) await sleep(60);
  if (UNDO.open) undoClose();
  const e = UNDO.stack.pop();
  if (!e) { renderUndo(); return; }
  UNDO.busy = true; UNDO.restoring = true; renderUndo();
  let fails = 0;
  try {
    fails = await undoRestore(e.snap);
  } finally {
    UNDO.restoring = false; UNDO.busy = false;
    UNDO.base = undoSnap();
    renderAll(); renderUI(); renderEq(); renderUndo();
  }
  log(fails ? 'WARN' : 'OK', `Deshecho: ${e.label}${fails ? ` (${fails} errores)` : ''}.`);
  toast(fails ? 'err' : 'ok', `Deshecho: ${undoText(e.label)}`, 1600);
}
async function undoRestore({ dev: d, loc: l }) {
  const st = S.state, a = S.proId;
  let fails = 0;
  const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);
  const put = async (frame, label, apply) => { if (await sendSet(frame, `${label} (deshacer)`)) apply(); else fails++; };
  // Capas locales primero, para que la ganancia propia y el EQ por capas queden coherentes.
  EQ.general = l.general; lsSet('general', EQ.general);
  EQ.types = l.types || {}; lsSet('types', EQ.types);
  GAIN.offset = l.offset || 0; lsSet('gainOffset', GAIN.offset);
  if (l.fade) setFadeState(l.fade);
  if (d.master && !same(d.master, st.master)) await put(cmd.masterVolSet(a, d.master), 'Volumen maestro', () => { st.master = d.master; });
  for (const [ch, g] of (d.gains || []).entries()) {
    if (st.gains?.[ch] && !same(g, st.gains[ch])) await put(cmd.gainSet(a, ch, g), `Ganancia salida ${ch + 1}`, () => { st.gains[ch] = g; });
  }
  for (const k of ['hpf', 'lpf']) {
    for (const [ch, f] of (d[k] || []).entries()) {
      const c = st[k]?.[ch];
      if (c && (c.fc !== f.fc || c.type !== f.type || c.bypass !== f.bypass)) {
        await put(k === 'hpf' ? cmd.hpfSet(a, ch, f) : cmd.lpfSet(a, ch, f), `${k === 'hpf' ? 'Paso alto' : 'Paso bajo'} salida ${ch + 1}`, () => { st[k][ch] = f; });
      }
    }
  }
  for (const [ch, dl] of (d.delays || []).entries()) {
    if (st.delays?.[ch] && !same(dl, st.delays[ch])) await put(cmd.delaySet(a, ch, dl), `Retardo salida ${ch + 1}`, () => { st.delays[ch] = dl; });
  }
  // Con "Sin EQ" activo: si se compara con bypass, se envía igual (el DSP lo guarda desactivado);
  // si se compara con curva plana, se restauran las capas y se envía al volver a "Con EQ".
  const flat = AB.off && AB.method === 'flat';
  for (const [k, bands] of Object.entries(d.eq || {})) {
    const ch = +k, cur = st.eq?.[ch];
    if (!cur) continue;
    for (const [i, b] of bands.entries()) {
      if (cur[i] && (cur[i].fc !== b.fc || cur[i].q !== b.q)) {
        const nb = { ...cur[i], fc: b.fc, q: b.q, gainDb: flat ? cur[i].gainDb : b.gainDb };
        await put(cmd.eqSet(a, ch, i, nb), `EQ salida ${ch + 1} ${fmtHz(b.fc)}`, () => { cur[i] = nb; });
      }
    }
    if (flat) { EQ.dirty.add(ch); continue; }
    if (bands.some((b, i) => cur[i]?.gainDb !== b.gainDb) && !(await sendEqChannel(ch, bands.map((b) => b.gainDb)))) fails++;
  }
  for (const [i, b] of (d.booster || []).entries()) {
    if (st.booster?.[i] && b.db !== st.booster[i].db) await put(cmd.boosterSet(a, i, b.db), `Tono ${BOOST_NAMES[i] || i}`, () => { st.booster[i] = b; });
  }
  for (const [ch, m] of (d.mix || []).entries()) {
    if (st.mix?.[ch] && !same(m.gains, st.mix[ch].gains)) await put(cmd.mixSet(a, ch, m.gains), `Mezcla salida ${ch + 1}`, () => { st.mix[ch] = m; });
  }
  if (d.noiseGate && !same(d.noiseGate, st.noiseGate)) await put(cmd.noiseGateSet(a, d.noiseGate), 'Puerta de ruido', () => { st.noiseGate = d.noiseGate; });
  if (d.srcAtten != null && d.srcAtten !== st.srcAtten) await put(cmd.srcAttenSet(a, d.srcAtten), 'Atenuación', () => { st.srcAtten = d.srcAtten; });
  if (d.inSrc && !same(d.inSrc, st.inSrc)) await put(cmd.inSrcSet(a, d.inSrc.main, d.inSrc.mix), 'Fuente', () => { st.inSrc = d.inSrc; });
  if (d.remote && !same(d.remote, st.remote)) await put(cmd.remoteDelaySet(a, d.remote), 'Remote', () => { st.remote = d.remote; });
  EQ.own = l.own || {};
  GAIN.own = l.gown || {};
  if (fails && !flat) { deriveOwn(); deriveOwnGain(); }
  return fails;
}

async function setMaster(change) {
  const m = { ...S.state.master, ...change };
  const label = change.mute !== undefined ? `Volumen maestro: ${m.mute ? 'silenciar' : 'quitar silencio'}` : `Volumen maestro ${fmtDb(m.gainDb)}`;
  if (await sendSet(cmd.masterVolSet(S.proId, m), label)) S.state.master = m;
  renderAll(); renderUI();
}

function readXoverRow(row) {
  const fc = clampInt(row.querySelector('.xo-fc').value, 20, 20000, 20);
  return { fc, type: +row.querySelector('.xo-type').value, bypass: !row.querySelector('.xo-on').checked };
}
async function onXoverChange(e) {
  const row = e.target.closest('[data-xo]');
  const kind = row.dataset.xo, ch = +row.dataset.ch;
  const v = readXoverRow(row);
  const list = S.state[kind];
  const prev = list?.[ch];
  const spk = S.state.outModes?.[ch]?.spk;
  if (kind === 'hpf' && spk === 4 && prev && !prev.bypass && (v.bypass || v.fc < 1000)) {
    const why = v.bypass ? 'desactivar el paso alto' : `bajar el paso alto a ${fmtHz(v.fc)}`;
    if (!confirm(`La salida ${ch + 1} es un tweeter. ${why[0].toUpperCase() + why.slice(1)} deja pasar graves y puede dañarlo. ¿Continuar?`)) { renderControl(); return; }
  }
  const sp = subProf();
  if (kind === 'hpf' && sp && isSubCh(ch) && (v.bypass || v.fc < sp.hpf)
    && !confirm(`El perfil "${sp.name}" pide un paso alto de al menos ${sp.hpf} Hz: por debajo el sub se esfuerza y se calienta sin sonar más. ¿Continuar igualmente?`)) { renderControl(); return; }
  const name = kind === 'hpf' ? 'Paso alto' : 'Paso bajo';
  const label = `${name} salida ${ch + 1}: ${v.bypass ? 'OFF' : `${fmtHz(v.fc)} ${XOVER_TYPES[v.type]}`}`;
  for (const c of withPartner(ch)) {
    const frame = kind === 'hpf' ? cmd.hpfSet(S.proId, c, v) : cmd.lpfSet(S.proId, c, v);
    if (await sendSet(frame, c === ch ? label : `${name} salida ${c + 1} (enlazada)`) && list) list[c] = { ch: c, ...v, typeName: XOVER_TYPES[v.type] };
  }
  renderAll(); renderUI();
}

// Activa un paso alto de protección en las salidas de agudos que no lo tienen y lo verifica.
async function protectTweeters() {
  const outs = (S.state.outModes || []).filter((om, i) => om.spk === 4 && S.state.hpf?.[i]?.bypass).map((om) => om.ch);
  if (!outs.length) { log('INFO', 'Todas las salidas de agudos ya tienen el paso alto activado.'); return; }
  const list = outs.map((c) => c + 1).join(', ');
  if (!confirm(`Se activará un paso alto de ${fmtHz(TWEETER_HPF)} (${XOVER_TYPES[TYPE_LR24]}) en las salidas ${list}. Después puedes ajustar la frecuencia. ¿Continuar?`)) return;
  for (const ch of outs) {
    const v = { fc: TWEETER_HPF, type: TYPE_LR24, bypass: false };
    if (await sendSet(cmd.hpfSet(S.proId, ch, v), `Paso alto salida ${ch + 1}: ${fmtHz(v.fc)} ${XOVER_TYPES[v.type]}`)) S.state.hpf[ch] = { ch, ...v, typeName: XOVER_TYPES[v.type] };
  }
  const r = await transact(cmd.hpfMultiGet(S.proId, S.outputs), 'HPF_MULTI_GET (verificación)');
  if (r?.decoded) {
    const ok = outs.every((ch) => !r.decoded.channels[ch].bypass && r.decoded.channels[ch].fc === TWEETER_HPF);
    log(ok ? 'OK' : 'WARN', ok ? `Verificado: paso alto activo en las salidas ${list}.` : 'La lectura no coincide con lo enviado: revisa el registro.');
  }
  renderAll(); renderUI();
}

async function savePreset() {
  const pi = S.state.presetInfo;
  if (!pi) return;
  const p = S.state.presets?.find((x) => x.index === pi.current);
  const name = (p?.name || String(pi.current + 1)).trim();
  if (!confirm(`Se guardará la configuración actual en el preset ${pi.current + 1} ("${name}"), sobrescribiéndolo. ¿Continuar?`)) return;
  toast('busy', 'Guardando…');
  const ok = await sendSet(cmd.presetSave(S.proId, pi.current, name), `Guardar preset ${pi.current + 1}`);
  toast(ok ? 'ok' : 'err', ok ? `Guardado en la memoria ${pi.current + 1} del DSP` : 'No se pudo guardar');
}

// ---------------------------------------------------------------------------
// Ayuda rápida: botón (?) que abre una ventana con la explicación
// ---------------------------------------------------------------------------
const helpBtn = (k) => (HELP[k] ? `<button type="button" class="help" data-help="${k}" aria-label="Ayuda: ${esc(HELP[k].t)}">?</button>` : '');
function openHelp(k) {
  const h = HELP[k];
  if (!h) return;
  $('help-title').textContent = h.t;
  $('help-body').innerHTML = h.b;
  $('help').hidden = false;
  document.body.classList.add('sheet-open');
  $('help-ok').focus({ preventScroll: true });
}
function closeHelp() {
  $('help').hidden = true;
  if (!FINE.key) document.body.classList.remove('sheet-open');
}

// ---------------------------------------------------------------------------
// Controles extra: subwoofer, tono rápido, retardos, Q, mezclador, puerta de ruido, atenuación
// ---------------------------------------------------------------------------
// Orden de las bandas en el DSP (comprobado a oído en el equipo real): 0 agudos, 1 medios, 2 graves, 3 subwoofer.
const BOOST_NAMES = ['Agudos', 'Medios', 'Graves', 'Subwoofer'];
// Orden en pantalla: de graves a agudos y el sub al final.
const BOOST_ORDER = [2, 1, 0, 3];
const fmtMs = (v) => `${msToCm(v)} cm · ${trimNum((+v).toFixed(2))} ms`;
const DELAY_CM_MAX = 200;
const inputName = (i) => S.model?.inputNames?.[i] || `Entrada ${+i + 1}`;
const subOutputs = () => (S.state.gains || []).map((_, ch) => ch).filter((ch) => typeOf(ch) === 'sub');
const subLevel = () => Math.max(...subOutputs().map((ch) => S.state.gains[ch].gainDb));

// ---------------------------------------------------------------------------
// Mi subwoofer: perfil con parámetros seguros. Mientras hay uno elegido, la app no deja pasar
// sus límites en las salidas de subwoofer (ganancia, EQ y tono rápido "Subwoofer").
// ---------------------------------------------------------------------------
const BOOST_SUB = 3;
const subKey = () => lsGet('subModel', 'none');
const subProf = () => subProfile(subKey(), lsGet('subCustom', {}));
const isSubCh = (ch) => typeOf(ch) === 'sub';
const gainCap = (ch) => { const p = subProf(); return p && isSubCh(ch) ? p.gainMax : GAIN_MAX; };
const boostCap = (idx) => { const p = subProf(); return p && idx === BOOST_SUB && subOutputs().length ? p.boosterMax : 6; };
const capEq = (ch, fc, g) => { const p = subProf(); return p && isSubCh(ch) ? Math.min(g, eqCap(p, fc)) : g; };
function subCardHtml() {
  if (!subOutputs().length) return '';
  const key = subKey(), p = subProf(), custom = key === 'custom';
  const opts = [['none', 'Sin perfil (sin límites)'], ...Object.entries(SUB_PROFILES).map(([k, v]) => [k, v.name]), ['custom', 'Otro (personalizado)']]
    .map(([k, n]) => `<option value="${k}"${k === key ? ' selected' : ''}>${esc(n)}</option>`).join('');
  const field = (k, label, unit) => `<label class="sub-f">${label}<span class="num-field"><input class="num" data-subc="${k}" value="${p[k]}" inputmode="numeric" enterkeyhint="done"><span class="unit">${unit}</span></span></label>`;
  const limits = p && (custom
    ? `<div class="sub-fields">${field('hpf', 'Paso alto', 'Hz')}${field('lpf', 'Paso bajo', 'Hz')}${field('eqMax', 'EQ máx.', 'dB')}${field('gainMax', 'Ganancia máx.', 'dB')}${field('boosterMax', 'Tono sub máx.', 'dB')}</div>`
    : `<ul class="sub-lim"><li>Paso alto (subsónico) ${p.hpf} Hz · paso bajo ${p.lpf} Hz</li><li>EQ: sin refuerzo bajo ${p.hpf} Hz; máximo ${fmtDb(p.eqMax)} por encima</li><li>Ganancia de la salida: máximo ${fmtDb(p.gainMax)}</li><li>Tono rápido "Subwoofer": máximo ${fmtDb(p.boosterMax)}</li></ul>`);
  const tips = p?.tips?.length ? `<p class="note"><b>En el propio sub:</b></p><ul class="sub-lim">${p.tips.map((t) => `<li>${esc(t)}</li>`).join('')}</ul>` : '';
  return `<section class="card" id="sub-card">
    <div class="kv wide"><span>Mi subwoofer${helpBtn('subprofile')}</span><select id="sub-model" aria-label="Modelo de subwoofer">${opts}</select></div>
    ${p ? `<p class="note">${esc(p.desc)}</p>${limits}
      <div class="row" style="margin-top:10px"><button id="sub-apply" class="primary">Aplicar parámetros seguros</button></div>
      <p class="note">Se aplican a las salidas ${subOutputs().map((c) => c + 1).join(' y ')}. Mientras este perfil esté elegido, la app no deja pasar estos límites.</p>${tips}`
    : '<p class="note" style="margin-bottom:0">Elige tu subwoofer para aplicar filtros, EQ y ganancias que no lo calienten.</p>'}
  </section>`;
}
function bindSubCard(el) {
  el.querySelector('#sub-model')?.addEventListener('change', (e) => { lsSet('subModel', e.target.value); renderUI(); renderEq(); });
  el.querySelectorAll('[data-subc]').forEach((x) => x.addEventListener('change', (e) => {
    const c = { ...(lsGet('subCustom', {}) || {}), [e.target.dataset.subc]: parseNum(e.target.value) };
    lsSet('subCustom', c);
    renderUI(); renderEq();
  }));
  el.querySelector('#sub-apply')?.addEventListener('click', () => applySafeSub().catch((e) => log('ERR', e.message)));
}
async function applySafeSub() {
  const p = subProf(), chs = subOutputs();
  if (!p || !chs.length) return;
  if (!confirm(`Se aplicarán los parámetros seguros de "${p.name}" a las salidas ${chs.map((c) => c + 1).join(' y ')}: paso alto ${p.hpf} Hz, paso bajo ${p.lpf} Hz, EQ limitado, ganancia máx. ${fmtDb(p.gainMax)} y tono "Subwoofer" máx. ${fmtDb(p.boosterMax)}. ¿Continuar?`)) return;
  let fails = 0;
  const st = S.state;
  for (const ch of chs) {
    const plan = safeSubPlan(p, { eq: st.eq?.[ch], gainDb: st.gains?.[ch]?.gainDb }, TYPE_LR24);
    for (const k of ['hpf', 'lpf']) {
      if (!st[k]?.[ch] || sameFilter(st[k][ch], plan[k])) continue;
      const frame = k === 'hpf' ? cmd.hpfSet(S.proId, ch, plan[k]) : cmd.lpfSet(S.proId, ch, plan[k]);
      if (await sendSet(frame, `${k === 'hpf' ? 'Paso alto' : 'Paso bajo'} salida ${ch + 1}: ${fmtHz(plan[k].fc)} ${XOVER_TYPES[plan[k].type]} (sub seguro)`)) st[k][ch] = { ch, ...plan[k], typeName: XOVER_TYPES[plan[k].type] };
      else fails++;
    }
    if (st.gains?.[ch] && plan.gainDb !== st.gains[ch].gainDb) {
      const g = { ...st.gains[ch], gainDb: plan.gainDb };
      if (await sendSet(cmd.gainSet(S.proId, ch, g), `Ganancia salida ${ch + 1}: ${fmtDb(g.gainDb)} (sub seguro)`)) { st.gains[ch] = g; GAIN.own[ch] = round01(g.gainDb - layerOf(ch)); } else fails++;
    }
    if (st.eq?.[ch]) {
      if (!(await sendEqChannel(ch, plan.eq))) fails++;
      deriveOwn([ch]);
    }
  }
  const b = st.booster?.[BOOST_SUB];
  if (b && b.db > p.boosterMax) await setBooster(BOOST_SUB, p.boosterMax);
  log(fails ? 'WARN' : 'OK', `Parámetros seguros de "${p.name}" aplicados${fails ? ` con ${fails} errores` : ''}.`);
  toast(fails ? 'err' : 'ok', fails ? `Sub: ${fails} errores al aplicar` : `Parámetros seguros de "${p.name}" aplicados`);
  renderAll(); renderUI(); renderEq();
}

function extraSpec(k, a, b) {
  const st = S.state;
  switch (k) {
    case 'sub':
      return subOutputs().length ? { title: 'Nivel del subwoofer', min: GAIN_MIN, max: Math.min(...subOutputs().map(gainCap)), fmt: fmtDb, get: subLevel, send: setSubLevel } : null;
    case 'boost':
      return st.booster?.[a] ? { title: `Tono: ${BOOST_NAMES[a] || `banda ${+a + 1}`}`, min: -6, max: boostCap(+a), dec: 0, step: 1, coarse: 1, fmt: fmtDb, get: () => st.booster[a].db, send: (v) => setBooster(+a, v) } : null;
    case 'delay':
      // Se ajusta en centímetros de distancia (hasta 2 m); al DSP se envía en ms.
      return st.delays?.[a] ? { title: `Retardo salida ${+a + 1}`, min: 0, max: Math.max(DELAY_CM_MAX, msToCm(st.delays[a].ms)), unit: 'cm', dec: 0, step: 1, coarse: 1, signed: false, fmt: (v) => fmtMs(cmToMs(v)), get: () => msToCm(st.delays[a].ms), send: (v) => setDelay(+a, cmToMs(v)) } : null;
    case 'dist':
      // Distancia del parlante a la cabeza: la misma que en la pestaña Auto. Al cambiarla se
      // recalculan los retardos de todas las salidas (el más lejano queda en 0).
      return st.delays?.[a] && inUse(+a) ? { title: `Distancia salida ${+a + 1}`, min: 10, max: DIST_MAX, unit: 'cm', dec: 0, step: 1, coarse: 1, signed: false, fmt: (v) => `${v} cm`, get: () => Math.round(distOf(+a)), send: (v) => setDistance(+a, v) } : null;
    case 'eqq':
      return EQ.sel != null && selBand() ? { title: `Q de la banda ${fmtHz(selBand().fc)}`, min: 0.3, max: 15, unit: '', dec: 2, step: 0.05, coarse: 0.1, signed: false, fmt: (v) => `Q ${trimNum((+v).toFixed(2))}`, get: () => selBand().q, send: (v) => setEqParam({ q: v }) } : null;
    case 'mix':
      return st.mix?.[a]?.gains?.[b] != null ? { title: `Salida ${+a + 1} · ${inputName(b)}`, min: 0, max: 100, unit: '%', dec: 0, step: 1, coarse: 5, signed: false, fmt: (v) => `${v} %`, get: () => st.mix[a].gains[b], send: (v) => setMix(+a, +b, v) } : null;
    case 'ngate':
      return st.noiseGate ? { title: 'Umbral de la puerta de ruido', min: -120, max: 0, dec: 0, step: 1, coarse: 1, fmt: (v) => `${v} dB`, get: () => st.noiseGate.thd, send: (v) => setNoiseGate({ thd: v }) } : null;
    case 'atten':
      return st.srcAtten != null ? { title: 'Atenuación de la fuente', min: 0, max: Math.max(60, st.srcAtten), unit: '', dec: 0, step: 1, coarse: 1, signed: false, fmt: (v) => String(v), get: () => st.srcAtten, send: setAtten } : null;
    default:
      return undefined;
  }
}

// Sube o baja juntas las salidas de subwoofer, conservando la diferencia entre ellas.
async function setSubLevel(v) {
  const delta = v - subLevel();
  for (const ch of subOutputs()) {
    const g = S.state.gains[ch], t = round01(clamp(g.gainDb + delta, GAIN_MIN, gainCap(ch)));
    if (t === g.gainDb) continue;
    const ng = { ...g, gainDb: t };
    if (await sendSet(cmd.gainSet(S.proId, ch, ng), `Subwoofer: salida ${ch + 1} ${fmtDb(t)}`)) {
      S.state.gains[ch] = ng;
      GAIN.own[ch] = round01(t - layerOf(ch));
    }
  }
  renderAll(); renderUI();
}
async function setBooster(idx, db) {
  db = Math.min(db, boostCap(idx));
  if (await sendSet(cmd.boosterSet(S.proId, idx, db), `Tono ${BOOST_NAMES[idx] || idx}: ${fmtDb(db)}`)) S.state.booster[idx] = { ...S.state.booster[idx], db };
  renderAll(); renderHome();
}
async function setDelay(ch, ms, render = true) {
  const d = { ...S.state.delays[ch], ms, bypass: false };
  const ok = await sendSet(cmd.delaySet(S.proId, ch, d), `Retardo salida ${ch + 1}: ${fmtMs(ms)}`);
  if (ok) S.state.delays[ch] = d;
  if (render) { renderAll(); renderControl(); }
  return ok;
}
async function setMix(ch, input, v) {
  const gains = S.state.mix[ch].gains.slice();
  gains[input] = v;
  if (await sendSet(cmd.mixSet(S.proId, ch, gains), `Mezcla salida ${ch + 1}: ${inputName(input)} ${v} %`)) S.state.mix[ch] = { ...S.state.mix[ch], gains };
  renderAll(); renderInputs();
}
async function setNoiseGate(change) {
  const ng = { ...S.state.noiseGate, ...change };
  if (await sendSet(cmd.noiseGateSet(S.proId, ng), `Puerta de ruido: ${ng.bypass ? 'desactivada' : `${ng.thd} dB`}`)) S.state.noiseGate = ng;
  renderAll(); renderInputs();
}
async function setAtten(v) {
  if (await sendSet(cmd.srcAttenSet(S.proId, v), `Atenuación de la fuente: ${v}`)) S.state.srcAtten = v;
  renderAll(); renderInputs();
}
async function setSources(main, mix) {
  if (await sendSet(cmd.inSrcSet(S.proId, main, mix), `Fuente: ${INPUT_SOURCES[main]} · mezcla ${INPUT_SOURCES[mix]}`)) S.state.inSrc = { main, mix };
  renderAll(); renderInputs(); updateHero();
}
async function setRemote(on, off) {
  if (await sendSet(cmd.remoteDelaySet(S.proId, { on, off }), `Remote: encendido ${on} · apagado ${off}`)) S.state.remote = { on, off };
  renderAll(); renderInputs();
}

// ---------------------------------------------------------------------------
// Enlace izquierda/derecha
// ---------------------------------------------------------------------------
// Enlace izquierda/derecha por pareja: cada pareja (p. ej. tweeters 1+2) se enlaza o no por separado;
// el interruptor general las enlaza o separa todas.
const LINK = { pairs: {}, def: false };
const pairKey = (a, b) => `${Math.min(a, b)}-${Math.max(a, b)}`;
const allPairs = () => Object.entries(pairOutputs(S.state.outModes, typeOf)).filter(([a, b]) => +a < b).map(([a, b]) => [+a, b]);
const pairLinked = (a, b) => LINK.pairs[pairKey(a, b)] ?? LINK.def;
function initLink() {
  LINK.def = !!lsGet('link', false); // valor general de versiones anteriores
  const p = lsGet('linkPairs', {});
  LINK.pairs = p && typeof p === 'object' ? p : {};
}
function partnerOf(ch) {
  const p = pairOutputs(S.state.outModes, typeOf)[ch];
  return p != null && pairLinked(ch, p) ? p : undefined;
}
const withPartner = (ch) => { const p = partnerOf(ch); return p == null ? [ch] : [ch, p]; };
const pairName = (a, b) => `${a + 1}+${b + 1} ${SPEAKER_TYPES[typeOf(a)]?.short || ''}`.trim();
function setLink(on) {
  LINK.def = on;
  lsSet('link', on);
  LINK.pairs = {};
  lsSet('linkPairs', LINK.pairs);
  const list = allPairs().map(([a, b]) => `${a + 1}+${b + 1}`);
  log('INFO', on ? `Enlace izquierda/derecha activo${list.length ? `: salidas ${list.join(', ')}` : ' (no se encontraron parejas)'}.` : 'Enlace izquierda/derecha desactivado.');
  renderControl(); renderEq();
}
function setPairLink(a, b, on) {
  LINK.pairs[pairKey(a, b)] = on;
  lsSet('linkPairs', LINK.pairs);
  log('INFO', `Salidas ${a + 1} y ${b + 1}: ${on ? 'enlazadas' : 'separadas'}.`);
  renderControl(); renderEq();
}
function linkCardHtml() {
  const pairs = allPairs();
  if (!pairs.length) return `<section class="card"><div class="kv wide"><span>Enlazar izquierda y derecha${helpBtn('link')}</span><label class="switch"><input type="checkbox" id="opt-link" disabled> No</label></div>
    <p class="note" style="margin-bottom:0">No hay parejas izquierda/derecha del mismo tipo.</p></section>`;
  const on = pairs.filter(([a, b]) => pairLinked(a, b)).length;
  const all = on === pairs.length;
  return `<section class="card"><div class="kv wide"><span>Enlazar izquierda y derecha${helpBtn('link')}</span><label class="switch"><input type="checkbox" id="opt-link"${all ? ' checked' : ''}${on && !all ? ' data-mixed="1"' : ''}> ${all ? 'Todas' : on ? 'Algunas' : 'No'}</label></div>
    <div class="link-pairs">${pairs.map(([a, b]) => `<label class="chip-check"><input type="checkbox" data-linkpair="${a}-${b}"${pairLinked(a, b) ? ' checked' : ''}> ${esc(pairName(a, b))}</label>`).join('')}</div>
    <p class="note" style="margin-bottom:0">El interruptor enlaza o separa todas; cada pareja se puede cambiar por separado.</p></section>`;
}

// ---------------------------------------------------------------------------
// EQ paramétrico (frecuencia y Q de cada banda)
// ---------------------------------------------------------------------------
const EQ_Q_DEFAULT = 4.32;
function selBand() {
  if (EQ.sel == null) return null;
  const ch = EQ.view === 'general' ? eqChannels()[0] : EQ.view;
  return S.state.eq?.[ch]?.[EQ.sel] || null;
}
function defaultQ() {
  const count = {};
  Object.values(S.state.eq || {}).flat().forEach((b) => { count[b.q] = (count[b.q] || 0) + 1; });
  const best = Object.entries(count).sort((x, y) => y[1] - x[1])[0];
  return best ? +best[0] : EQ_Q_DEFAULT;
}
const defaultFc = (i) => S.model?.eqFreqs?.[i] ?? selBand()?.fc;
async function setEqParam(change) {
  const i = EQ.sel;
  if (i == null) return;
  while (EQ.syncing) await sleep(50);
  const chs = EQ.view === 'general' ? Object.keys(S.state.eq).map(Number) : withPartner(EQ.view).filter((c) => S.state.eq[c]);
  for (const ch of chs) {
    const b = S.state.eq[ch][i], nb = { ...b, ...change };
    if (nb.fc === b.fc && nb.q === b.q) continue;
    if (await sendSet(cmd.eqSet(S.proId, ch, i, nb), `EQ salida ${ch + 1} banda ${i + 1}: ${fmtHz(nb.fc)} · Q ${nb.q}`)) S.state.eq[ch][i] = nb;
  }
  EQ.paramKey = null;
  drawEqGraph();
}
function renderEqParam() {
  const el = $('eq-param');
  if (!el) return;
  const b = selBand();
  const key = b ? `${EQ.view}:${EQ.sel}:${b.fc}:${b.q}` : '';
  if (key === EQ.paramKey && el.childElementCount) return;
  if (editingIn(el)) return;
  EQ.paramKey = key;
  if (!b) { el.innerHTML = ''; return; }
  const changed = b.fc !== defaultFc(EQ.sel) || b.q !== defaultQ();
  el.innerHTML = `<div class="ctl-top"><span class="ctl-label">Frecuencia${helpBtn('eqparam')}</span>
      <span class="num-field"><input class="num" id="eq-fc" value="${b.fc}" inputmode="numeric" enterkeyhint="done" autocomplete="off" aria-label="Frecuencia de la banda (Hz)"><span class="unit">Hz</span></span>
      <button id="eq-fc-dn" aria-label="Bajar un tercio de octava">−⅓ oct</button><button id="eq-fc-up" aria-label="Subir un tercio de octava">+⅓ oct</button></div>
    ${ctlHtml('eqq', 'Ancho (Q)', b.q)}
    <div class="row" style="margin-top:6px"><span class="note" style="flex:1;margin:0">${EQ.view === 'general' ? 'Se aplica a esta banda en todas las salidas.' : partnerOf(EQ.view) != null ? `También en la salida ${partnerOf(EQ.view) + 1} (enlazada).` : ''}</span>
      ${changed ? '<button id="eq-param-reset">Restablecer</button>' : ''}</div>`;
  const fcIn = $('eq-fc');
  const setFc = (f) => setEqParam({ fc: Math.round(clamp(f, 20, 20000)) });
  fcIn.addEventListener('change', () => { const f = parseNum(fcIn.value); if (Number.isFinite(f)) setFc(f); else fcIn.value = b.fc; });
  fcIn.addEventListener('keydown', (e) => { if (e.key === 'Enter') fcIn.blur(); });
  $('eq-fc-dn').addEventListener('click', () => setFc(b.fc / 2 ** (1 / 3)));
  $('eq-fc-up').addEventListener('click', () => setFc(b.fc * 2 ** (1 / 3)));
  $('eq-param-reset')?.addEventListener('click', () => setEqParam({ fc: defaultFc(EQ.sel), q: defaultQ() }));
}

// ---------------------------------------------------------------------------
// Comparar con y sin EQ (A/B)
// ---------------------------------------------------------------------------
// Método 'bypass': EQ_BYPASS_SET en todas las bandas (una trama por salida; se verifica la 1.ª vez).
// Método 'flat': si el DSP no lo acepta, se envían ganancias 0 y luego se restauran desde las capas.
const AB = { off: false, busy: false, method: null };
function initAb() {
  const saved = lsGet('abFlat', null);
  const chs = Object.keys(S.state.eq || {});
  const allBypassed = chs.length && chs.every((ch) => S.state.eq[ch].every((b) => b.bypass));
  if (saved && Array.isArray(saved.general)) {
    AB.off = true; AB.method = 'flat';
    EQ.general = saved.general; EQ.own = saved.own || EQ.own;
  } else AB.off = !!allBypassed;
}
async function setEqCompare(off) {
  if (AB.busy || off === AB.off || !S.state.eq) return;
  AB.busy = true; renderAbButtons();
  try {
    while (EQ.syncing) await sleep(50);
    const chs = Object.keys(S.state.eq).map(Number);
    if (AB.method !== 'flat') {
      let ok = true;
      for (const ch of chs) {
        ok = (await sendSet(cmd.eqBypassSet(S.proId, ch, S.state.eq[ch].length, off), `EQ salida ${ch + 1}: ${off ? 'desactivado para comparar' : 'activado'}`)) && ok;
      }
      if (ok && AB.method == null) {
        const r = await transact(cmd.eqMultiGet(S.proId, chs[0], S.bands), 'EQ_MULTI_GET (verificación de Comparar)');
        const good = !!r?.decoded && r.decoded.bands.every((b) => b.bypass === off);
        AB.method = good ? 'bypass' : 'flat';
        log(good ? 'OK' : 'WARN', good ? 'Comparar con/sin EQ: el DSP acepta desactivar el EQ.' : 'El DSP no desactivó el EQ con el comando directo: se comparará enviando una curva plana.');
      }
      if (ok && AB.method === 'bypass') {
        chs.forEach((ch) => S.state.eq[ch].forEach((b) => { b.bypass = off; }));
        AB.off = off;
        if (!off && EQ.dirty.size) await syncEq();
        return;
      }
      if (!ok) return;
      if (!off) { // el bypass no funcionó: se deshace por si acaso
        AB.off = false;
        return;
      }
    }
    if (off) lsSet('abFlat', { general: EQ.general, own: EQ.own });
    let ok = true;
    for (const ch of chs) ok = (await sendEqChannel(ch, off ? Array(S.state.eq[ch].length).fill(0) : targetGains(ch))) && ok;
    if (!off) { EQ.dirty.clear(); lsSet('abFlat', null); }
    AB.off = off;
    if (!ok) log('WARN', 'Algunas bandas no se enviaron; revisa el registro.');
  } finally {
    AB.busy = false;
    renderHome(); renderEq();
  }
}
function abHtml() {
  return `<div class="seg ab" role="group" aria-label="Comparar con y sin EQ">
    <button data-ab="on" class="${AB.off ? '' : 'on'}"${AB.busy ? ' disabled' : ''}>Con EQ</button>
    <button data-ab="off" class="${AB.off ? 'on' : ''}"${AB.busy ? ' disabled' : ''}>Sin EQ</button></div>`;
}
function renderAbButtons() {
  document.querySelectorAll('[data-ab]').forEach((b) => { b.disabled = AB.busy; });
}

// ---------------------------------------------------------------------------
// Pestaña Auto: tipo de vehículo, balance/fader en el mapa y alineación por distancias
// ---------------------------------------------------------------------------
const SCENE = { car: 'sedan', seat: 'driver', wheel: 'left', fade: { x: 0, y: 0 }, mode: 'fade', drag: null, stale: false, result: null };
function initScene() {
  const c = lsGet('car', 'sedan');
  SCENE.car = CARS[c] ? c : 'sedan';
  SCENE.seat = lsGet('seat', 'driver') === 'passenger' ? 'passenger' : 'driver';
  SCENE.wheel = lsGet('wheel', 'left') === 'right' ? 'right' : 'left';
  const f = lsGet('fade', null);
  SCENE.fade = f && Number.isFinite(f.x) && Number.isFinite(f.y) ? { x: f.x, y: f.y } : { x: 0, y: 0 };
}
function setFadeState(f) {
  const r = (v) => (Math.abs(v) < 0.04 ? 0 : Math.round(clamp(v, -1, 1) * 100) / 100);
  SCENE.fade = { x: r(f.x), y: r(f.y) };
  lsSet('fade', SCENE.fade);
}
function setFade(f) {
  setFadeState(f);
  updateMapLive();
  if (S.wChar && S.state.gains) applyGainOffset().catch((e) => log('ERR', e.message));
}
// Siluetas laterales para elegir el vehículo.
const CAR_ICONS = {
  sedan: 'M2 20V15q2-3 10-4l8-1 7-6h14l7 6 12 2q2 1 2 4v4z',
  hatch: 'M4 20v-5q2-3 10-4l8-1 7-6h21l6 7 2 3v6z',
  pickup: 'M2 20v-6q1-3 8-3l8-1 6-6h14l1 7h23v9z',
  suv: 'M3 20v-6q1-3 8-4l6-1 5-6h33l5 7 1 4v6z',
  van: 'M3 20v-8l7-7q2-2 6-2h44q2 0 2 3v14z',
};
const carIcon = (k) => `<svg viewBox="0 0 64 28" aria-hidden="true"><path d="${CAR_ICONS[k]}" fill="currentColor"/><circle cx="15" cy="21" r="4.5" fill="var(--panel)" stroke="currentColor" stroke-width="2"/><circle cx="50" cy="21" r="4.5" fill="var(--panel)" stroke="currentColor" stroke-width="2"/></svg>`;
const SIDE_TXT = ['', 'Izq.', 'Der.', 'Centro'];
// Parlantes en uso con su posición estimada y distancia a la cabeza.
function sceneSpeakers() {
  const head = headPos(SCENE.car, SCENE.seat, SCENE.wheel);
  const placed = [];
  return (S.state.gains || []).map((_, ch) => ch).filter(inUse).map((ch) => {
    const om = S.state.outModes?.[ch], t = typeOf(ch), pos = { ...speakerPos(SCENE.car, om, t) };
    // Dos salidas en el mismo sitio (p. ej. biamplificado): la segunda se corre hacia el centro.
    const mid = CARS[SCENE.car].W / 2;
    while (placed.some((p) => Math.hypot(p.x - pos.x, p.y - pos.y) < 20)) pos.x += pos.x <= mid ? 22 : -22;
    placed.push(pos);
    return { ch, t, om, pos, est: distanceCm(head, pos) };
  });
}
const measured = () => lsGet('dist', {}) || {};
const DIST_MAX = 400;
// Distancia de cada salida en uso: la medida o, si no hay, la estimada para el vehículo.
function sceneDistances() {
  const meas = measured();
  return Object.fromEntries(sceneSpeakers().filter((sp) => S.state.delays?.[sp.ch]).map((sp) => [sp.ch, meas[sp.ch] ?? sp.est]));
}
const distOf = (ch) => sceneDistances()[ch] ?? 0;
async function setDistance(ch, cm) {
  lsSet('dist', { ...measured(), [ch]: cm });
  const target = delaysFromDistances(sceneDistances());
  let fails = 0;
  for (const [c, ms] of Object.entries(target)) {
    const d = S.state.delays[c];
    if (d && (d.ms !== ms || d.bypass)) { if (!(await setDelay(+c, ms, false))) fails++; }
  }
  if (fails) log('WARN', `Retardos: ${fails} errores.`);
  SCENE.result = null;
  renderAll(); renderControl(); renderScene();
}
function mapLabel(sp) {
  if (SCENE.mode === 'dist') {
    const m = measured()[sp.ch];
    return m ? `${Math.round(m)} cm` : `≈${sp.est}`;
  }
  const db = fadeDb(SCENE.fade, sp.om, sp.t);
  return db ? `${db <= -40 ? 'mudo' : fmtDb(db)}` : '';
}
function mapSvg() {
  const c = CARS[SCENE.car], sps = sceneSpeakers(), head = headPos(SCENE.car, SCENE.seat, SCENE.wheel);
  const subY = Math.max(0, ...sps.map((sp) => sp.pos.y));
  const top = c.dash - 80, bottom = Math.min(c.L + 5, Math.max(c.rear + 70, subY + 45));
  const W = c.W, pad = 26, bed = SCENE.car === 'pickup';
  const doorMid = (c.front + c.rear) / 2 + 2;
  const wheel = (y) => [-6, W - 6].map((x) => `<rect x="${x}" y="${y - 32}" width="12" height="64" rx="5" class="cm-wheel"/>`).join('');
  const rearAxle = c.L - (bed ? 115 : 95);
  const seat = (cx, y, w) => `<rect x="${cx - w / 2}" y="${y - 6}" width="${w}" height="52" rx="10" class="cm-seat"/><rect x="${cx - w / 2 + 6}" y="${y + 34}" width="${w - 12}" height="12" rx="5" class="cm-seat back"/>`;
  const bench = SCENE.car === 'van' || SCENE.car === 'suv' || SCENE.car === 'sedan' || SCENE.car === 'hatch' || bed;
  const area = fadeArea(SCENE.car);
  const parts = [
    `<rect x="0" y="0" width="${W}" height="${c.L}" rx="38" class="cm-body"/>`,
    wheel(c.dash - 45), wheel(rearAxle),
    `<ellipse cx="-12" cy="${c.dash - 2}" rx="12" ry="7" class="cm-body"/><ellipse cx="${W + 12}" cy="${c.dash - 2}" rx="12" ry="7" class="cm-body"/>`,
    `<path d="M14 ${c.dash - 38}H${W - 14}L${W - 22} ${c.dash + 6}H22Z" class="cm-glass"/>`,
    bed
      ? `<rect x="10" y="${c.cabinEnd + 8}" width="${W - 20}" height="${c.L - c.cabinEnd - 22}" rx="6" class="cm-bed"/><path d="M18 ${c.cabinEnd - 14}H${W - 18}" class="cm-line"/>`
      : `<path d="M22 ${c.cabinEnd - 40}H${W - 22}L${W - 14} ${c.cabinEnd}H14Z" class="cm-glass"/>`,
    `<path d="M3 ${c.dash + 12}V${c.rear + 35}M${W - 3} ${c.dash + 12}V${c.rear + 35}" class="cm-door"/>`,
    `<path d="M-2 ${doorMid}h8M${W - 6} ${doorMid}h8" class="cm-line"/>`,
    seat(W * 0.29, c.front - 4, 50), seat(W * 0.71, c.front - 4, 50),
    bench ? `<rect x="${W * 0.12}" y="${c.rear - 10}" width="${W * 0.76}" height="52" rx="12" class="cm-seat"/>` : '',
    `<path d="M${W / 2 - 16} ${c.dash + 20}h32v${c.front - c.dash + 10}h-32z" class="cm-console"/>`,
  ];
  if (SCENE.mode === 'fade') parts.push(`<rect x="${area.x0}" y="${area.y0}" width="${area.x1 - area.x0}" height="${area.y1 - area.y0}" rx="16" class="cm-area"/>
    <path d="M${W / 2} ${area.y0}V${area.y1}M${area.x0} ${(area.y0 + area.y1) / 2}H${area.x1}" class="cm-cross"/>`);
  parts.push(`<g class="cm-head"><circle cx="${head.x}" cy="${head.y + 8}" r="12"/><path d="M${head.x - 5} ${head.y - 2}L${head.x} ${head.y - 11}L${head.x + 5} ${head.y - 2}Z"/></g>`);
  for (const sp of sps) {
    const { x, y } = sp.pos, lblY = y + (y > c.rear ? 26 : -15);
    parts.push(`<g class="cm-spk" data-spk="${sp.ch}"><circle cx="${x}" cy="${y}" r="11" fill="var(--c-${sp.t})"/><text x="${x}" y="${y + 4}" class="cm-n">${sp.ch + 1}</text>
      <text x="${clamp(x, 18, W - 18)}" y="${lblY}" class="cm-lbl" id="spk-lbl-${sp.ch}">${esc(mapLabel(sp))}</text></g>`);
  }
  if (SCENE.mode === 'fade') {
    const px = (area.x0 + area.x1) / 2 + SCENE.fade.x * (area.x1 - area.x0) / 2, py = (area.y0 + area.y1) / 2 + SCENE.fade.y * (area.y1 - area.y0) / 2;
    parts.push(`<g id="fade-puck" transform="translate(${px} ${py})"><circle r="22" class="cm-puck-halo"/><circle r="13" class="cm-puck"/></g>`);
  }
  return `<svg id="car-map" class="${SCENE.mode}" viewBox="${-pad} ${top} ${W + 2 * pad} ${bottom - top}" role="img" aria-label="Mapa del vehículo visto desde arriba, frente hacia arriba">${parts.join('')}</svg>`;
}
// Actualiza el punto y las etiquetas sin redibujar el mapa (mientras se arrastra).
function updateMapLive() {
  const svg = $('car-map');
  if (!svg) return;
  const area = fadeArea(SCENE.car);
  const px = (area.x0 + area.x1) / 2 + SCENE.fade.x * (area.x1 - area.x0) / 2, py = (area.y0 + area.y1) / 2 + SCENE.fade.y * (area.y1 - area.y0) / 2;
  $('fade-puck')?.setAttribute('transform', `translate(${px} ${py})`);
  for (const sp of sceneSpeakers()) { const t = $(`spk-lbl-${sp.ch}`); if (t) t.textContent = mapLabel(sp); }
  if ($('fade-text')) $('fade-text').textContent = fadeText(SCENE.fade);
  if ($('fade-center')) $('fade-center').disabled = !SCENE.fade.x && !SCENE.fade.y;
}
function mapPointer(svg) {
  const toFade = (e) => {
    const pt = new DOMPoint(e.clientX, e.clientY).matrixTransform(svg.getScreenCTM().inverse());
    const a = fadeArea(SCENE.car);
    return { x: (pt.x - (a.x0 + a.x1) / 2) / ((a.x1 - a.x0) / 2), y: (pt.y - (a.y0 + a.y1) / 2) / ((a.y1 - a.y0) / 2) };
  };
  const begin = (e) => {
    if (SCENE.mode === 'dist') return false;
    SCENE.drag = e.pointerId;
    setFade(toFade(e));
    return true;
  };
  const move = (e) => { if (SCENE.drag === e.pointerId) setFade(toFade(e)); };
  const end = (e) => {
    if (SCENE.drag !== e.pointerId) return;
    SCENE.drag = null;
    if (SCENE.stale) { SCENE.stale = false; renderScene(); }
  };
  const tap = (e) => {
    if (SCENE.mode === 'dist') {
      const g = e.target.closest?.('[data-spk]') || document.elementFromPoint(e.clientX, e.clientY)?.closest('[data-spk]');
      if (g) { const inp = document.querySelector(`[data-dist="${g.dataset.spk}"]`); inp?.focus(); inp?.scrollIntoView({ block: 'center', behavior: 'smooth' }); }
      return;
    }
    const t = $('fade-text');
    if (t) { t.textContent = 'Mantén presionado o arrastra el punto'; setTimeout(() => { if ($('fade-text')) $('fade-text').textContent = fadeText(SCENE.fade); }, 1600); }
  };
  // El punto se arrastra directamente; en el resto del mapa hay que mantener presionado.
  touchGate(svg, { begin, move, end, tap, immediate: (e) => SCENE.mode === 'fade' && !!e.target.closest?.('#fade-puck') });
}
function distRowsHtml() {
  const st = S.state, dist = measured();
  return sceneSpeakers().filter((sp) => st.delays?.[sp.ch]).map((sp) => {
    const d = st.delays[sp.ch], res = SCENE.result?.[sp.ch];
    const where = [sp.t === 'sub' ? '' : SITE[sp.om?.site], SIDE_TXT[sp.om?.side]].filter(Boolean).join(' ');
    return `<div class="calc-row"><span><span class="dot" style="background:var(--c-${sp.t})"></span>Salida ${sp.ch + 1} <small class="muted">${esc(SPEAKER_TYPES[sp.t].short)} ${esc(where)}</small></span>
      <span class="num-field"><input class="num dist" data-dist="${sp.ch}" value="${dist[sp.ch] ?? ''}" inputmode="decimal" enterkeyhint="next" autocomplete="off" placeholder="${sp.est}" aria-label="Distancia de la salida ${sp.ch + 1} en cm"><span class="unit">cm</span></span>
      <span class="calc-res">retardo<small class="muted">${trimNum((res ?? d.ms).toFixed(2))} ms</small></span></div>`;
  }).join('');
}
function renderScene() {
  const el = $('scene');
  if (!el) return;
  if (SCENE.drag != null) { SCENE.stale = true; return; }
  if (deferRender(el, renderScene)) return;
  const st = S.state, ready = S.wChar && st.gains;
  const seg = (attr, opts, cur) => `<div class="seg" role="group">${opts.map(([v, t]) => `<button data-${attr}="${v}" class="${v === cur ? 'on' : ''}">${t}</button>`).join('')}</div>`;
  const cars = CAR_KEYS.map((k) => `<button class="car-pick${k === SCENE.car ? ' on' : ''}" data-car="${k}" aria-pressed="${k === SCENE.car}">${carIcon(k)}<span>${CARS[k].name}</span></button>`).join('');
  const hasRear = ready && sceneSpeakers().some((sp) => sp.om?.site === 1);
  const fadeBody = `<p class="fade-read"><b id="fade-text">${fadeText(SCENE.fade)}</b><button id="fade-center"${SCENE.fade.x || SCENE.fade.y ? '' : ' disabled'}>Centrar</button></p>
    <p class="note">Arrastra el punto hacia donde quieres que se concentre el sonido: hacia atrás suben (en proporción) los traseros, hacia la derecha los derechos. El subwoofer no cambia.${hasRear ? '' : ' <b>No hay salidas traseras en uso</b>: el adelante/atrás no tendrá efecto.'}</p>`;
  const distBody = `<p class="note">Distancia desde tu cabeza hasta cada parlante, medida con cinta. Si no escribes nada se usa la estimada (en gris) según el vehículo. Toca un parlante en el mapa para ir a su casilla.</p>
    ${distRowsHtml()}
    <div class="row" style="margin-top:10px"><button id="calc-go" class="primary">Calcular y aplicar</button><button id="calc-est">Borrar medidas</button><button id="calc-zero">Todo a 0</button></div>`;
  el.innerHTML = `
  <section class="card">
    <h3>Tu vehículo${helpBtn('car')}</h3>
    <div class="car-picks">${cars}</div>
    <div class="kv wide"><span>Volante</span>${seg('wheel', [['left', 'Izquierda'], ['right', 'Derecha']], SCENE.wheel)}</div>
    <div class="kv wide"><span>Escuchas desde</span>${seg('seat', [['driver', 'Conductor'], ['passenger', 'Copiloto']], SCENE.seat)}</div>
  </section>
  ${ready ? `<div class="seg wide-seg" role="group" aria-label="Qué ajustar">
      <button data-smode="fade" class="${SCENE.mode === 'fade' ? 'on' : ''}">Balance y fader</button><button data-smode="dist" class="${SCENE.mode === 'dist' ? 'on' : ''}">Distancias</button></div>
  <section class="card map-card">
    <div class="map-head"><b>${SCENE.mode === 'fade' ? 'Balance y fader' : 'Alineación temporal'}</b>${helpBtn(SCENE.mode === 'fade' ? 'fade' : 'delaycalc')}</div>
    ${mapSvg()}
    ${SCENE.mode === 'fade' ? fadeBody : distBody}
  </section>` : '<p class="muted">Conecta el DSP para ver tus parlantes en el mapa.</p>'}`;
  el.querySelectorAll('[data-car]').forEach((b) => b.addEventListener('click', () => { SCENE.car = b.dataset.car; lsSet('car', SCENE.car); SCENE.result = null; renderScene(); }));
  el.querySelectorAll('[data-wheel]').forEach((b) => b.addEventListener('click', () => { SCENE.wheel = b.dataset.wheel; lsSet('wheel', SCENE.wheel); renderScene(); }));
  el.querySelectorAll('[data-seat]').forEach((b) => b.addEventListener('click', () => { SCENE.seat = b.dataset.seat; lsSet('seat', SCENE.seat); renderScene(); }));
  el.querySelectorAll('[data-smode]').forEach((b) => b.addEventListener('click', () => { SCENE.mode = b.dataset.smode; renderScene(); }));
  if (!ready) return;
  mapPointer($('car-map'));
  $('fade-center')?.addEventListener('click', () => setFade({ x: 0, y: 0 }));
  $('calc-go')?.addEventListener('click', () => calcAndApply().catch((er) => log('ERR', er.message)));
  $('calc-est')?.addEventListener('click', () => { if (confirm('¿Borrar las distancias medidas y volver a las estimadas?')) { lsSet('dist', {}); renderScene(); } });
  $('calc-zero')?.addEventListener('click', () => applyDelays(Object.fromEntries(st.delays.map((d, ch) => [ch, 0]).filter(([ch]) => inUse(ch))), 'Todos los retardos de las salidas en uso quedarán en 0:').catch((er) => log('ERR', er.message)));
  el.querySelectorAll('[data-dist]').forEach((x) => x.addEventListener('change', () => { readDistances(); updateMapLive(); }));
}
// Distancias medidas (las casillas en blanco usan la estimada).
function readDistances() {
  const dist = {};
  document.querySelectorAll('[data-dist]').forEach((el) => {
    const v = parseNum(el.value);
    if (Number.isFinite(v) && v > 0) dist[el.dataset.dist] = v;
  });
  lsSet('dist', dist);
  return dist;
}
async function applyDelays(map, what) {
  const list = Object.entries(map).map(([ch, ms]) => `salida ${+ch + 1}: ${msToCm(ms)} cm (${trimNum(ms.toFixed(2))} ms)`);
  if (!list.length) { alert('No hay salidas para ajustar.'); return; }
  if (!confirm(`${what}\n\n${list.join('\n')}\n\n¿Aplicar?`)) return;
  let fails = 0;
  for (const [ch, ms] of Object.entries(map)) if (S.state.delays[ch].ms !== ms || S.state.delays[ch].bypass) { if (!(await setDelay(+ch, ms, false))) fails++; }
  log(fails ? 'WARN' : 'OK', `Retardos aplicados${fails ? ` con ${fails} errores` : ''}.`);
  toast(fails ? 'err' : 'ok', fails ? `Retardos: ${fails} errores` : 'Retardos aplicados');
  SCENE.result = null;
  renderAll(); renderControl(); renderScene();
}
async function calcAndApply() {
  const meas = readDistances();
  const sps = sceneSpeakers().filter((sp) => S.state.delays?.[sp.ch]);
  const dist = Object.fromEntries(sps.map((sp) => [sp.ch, meas[sp.ch] ?? sp.est]));
  if (Object.keys(dist).length < 2) { alert('Hacen falta al menos dos parlantes en uso.'); return; }
  const nEst = sps.filter((sp) => meas[sp.ch] == null).length;
  SCENE.result = delaysFromDistances(dist);
  const far = Object.entries(dist).sort((a, b) => b[1] - a[1])[0];
  await applyDelays(SCENE.result, `El más lejano es la salida ${+far[0] + 1} (${Math.round(far[1])} cm) y queda sin retardo.${nEst ? ` ${nEst} distancias son estimadas.` : ''} Retardos:`);
}

// ---------------------------------------------------------------------------
// Tonos de prueba (desde el teléfono) y escuchar una salida sola
// ---------------------------------------------------------------------------
const TONE = { ctx: null, nodes: [], kind: 'pink', freq: 1000, level: -12, playing: false, timer: null };
const TONE_KINDS = { pink: 'Ruido rosa', bass: 'Graves (ruido 40–120 Hz)', sweep: 'Barrido 20 Hz–20 kHz (20 s)', sine: 'Tono fijo' };
function stopTone() {
  clearTimeout(TONE.timer);
  TONE.nodes.forEach((n) => { try { n.stop?.(); } catch { /* ya parado */ } try { n.disconnect(); } catch { /* nada */ } });
  TONE.nodes = [];
  if (TONE.playing) { TONE.playing = false; renderToneButtons(); }
}
function playTone() {
  stopTone();
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) { alert('Este navegador no puede generar sonido.'); return; }
  const ctx = TONE.ctx ||= new AC();
  ctx.resume?.();
  const t0 = ctx.currentTime, out = ctx.createGain();
  out.gain.setValueAtTime(0, t0);
  out.gain.linearRampToValueAtTime(10 ** (TONE.level / 20), t0 + 0.3);
  out.connect(ctx.destination);
  const nodes = [out];
  let src, last = out;
  if (TONE.kind === 'pink' || TONE.kind === 'bass') {
    const buf = ctx.createBuffer(1, Math.round(ctx.sampleRate * 6), ctx.sampleRate);
    buf.getChannelData(0).set(pinkNoise(buf.length, 5));
    src = ctx.createBufferSource(); src.buffer = buf; src.loop = true;
    if (TONE.kind === 'bass') {
      const hp = ctx.createBiquadFilter(), lp = ctx.createBiquadFilter();
      hp.type = 'highpass'; hp.frequency.value = 40; lp.type = 'lowpass'; lp.frequency.value = 120;
      hp.connect(lp); lp.connect(out); last = hp; nodes.push(hp, lp);
      out.gain.linearRampToValueAtTime(10 ** ((TONE.level + 6) / 20), t0 + 0.3); // compensa la energía quitada
    }
  } else {
    src = ctx.createOscillator(); src.type = 'sine';
    if (TONE.kind === 'sweep') {
      src.frequency.setValueAtTime(20, t0);
      src.frequency.exponentialRampToValueAtTime(20000, t0 + 20);
      TONE.timer = setTimeout(stopTone, 20200);
    } else src.frequency.value = clamp(TONE.freq, 20, 20000);
  }
  src.connect(last);
  src.start();
  nodes.push(src);
  TONE.nodes = nodes; TONE.playing = true;
  renderToneButtons();
}
function renderToneButtons() {
  const b = $('tone-play');
  if (b) { b.textContent = TONE.playing ? '■ Detener' : '▶ Reproducir'; b.classList.toggle('primary', !TONE.playing); }
}
function toneHtml() {
  return `<details class="card" id="tones"${TONE.open ? ' open' : ''}>
    <summary><b>Tonos de prueba</b>${helpBtn('tones')}</summary>
    <div class="row" style="margin-top:10px">
      <select id="tone-kind" aria-label="Tipo de sonido">${Object.entries(TONE_KINDS).map(([k, v]) => `<option value="${k}"${k === TONE.kind ? ' selected' : ''}>${v}</option>`).join('')}</select>
      <span class="num-field" id="tone-freq-box"${TONE.kind === 'sine' ? '' : ' hidden'}><input class="num" id="tone-freq" value="${TONE.freq}" inputmode="numeric" enterkeyhint="done" aria-label="Frecuencia del tono"><span class="unit">Hz</span></span>
      <select id="tone-level" aria-label="Nivel">${[-24, -18, -12, -6].map((v) => `<option value="${v}"${v === TONE.level ? ' selected' : ''}>Nivel ${v} dB</option>`).join('')}</select>
    </div>
    <div class="row" style="margin-top:10px"><button id="tone-play" class="${TONE.playing ? '' : 'primary'}">${TONE.playing ? '■ Detener' : '▶ Reproducir'}</button></div>
    <p class="note">Suena en el teléfono: conéctalo al estéreo para que salga por los parlantes. Usa <b>Solo</b> en cada salida para escucharla aislada.</p>
  </details>`;
}
function bindTone(el) {
  el.querySelector('#tones')?.addEventListener('toggle', (e) => { TONE.open = e.target.open; });
  $('tone-kind')?.addEventListener('change', (e) => { TONE.kind = e.target.value; $('tone-freq-box').hidden = TONE.kind !== 'sine'; if (TONE.playing) playTone(); });
  $('tone-level')?.addEventListener('change', (e) => { TONE.level = +e.target.value; if (TONE.playing) playTone(); });
  $('tone-freq')?.addEventListener('change', (e) => { const f = parseNum(e.target.value); if (Number.isFinite(f)) TONE.freq = Math.round(clamp(f, 20, 20000)); e.target.value = TONE.freq; if (TONE.playing) playTone(); });
  $('tone-play')?.addEventListener('click', () => (TONE.playing ? stopTone() : playTone()));
}

// Solo: silencia temporalmente las demás salidas (y lo recuerda por si se cierra la web).
const SOLO = { ch: null, muted: [], busy: false, filter: gGet('soloFilter', true) !== false };
// Tarjeta "Probar parlantes": un botón por salida o por pareja enlazada. Al tocarlo suena solo ese
// grupo (las demás se silencian); al tocarlo otra vez, o en "Todas", vuelven todas.
function soloGroups() {
  const seen = new Set(), out = [];
  for (const ch of (S.state.gains || []).map((_, c) => c).filter(inUse)) {
    if (seen.has(ch)) continue;
    const g = withPartner(ch).sort((a, b) => a - b);
    g.forEach((c) => seen.add(c));
    out.push(g);
  }
  return out;
}
function soloCardHtml() {
  const groups = soloGroups();
  if (!groups.length) return '';
  const active = SOLO.ch != null ? withPartner(SOLO.ch) : [];
  const btn = (g) => {
    const on = g.some((c) => active.includes(c)), t = typeOf(g[0]);
    return `<button class="solo-pick${on ? ' on' : ''}" data-solo-grp="${g[0]}" aria-pressed="${on}"${SOLO.busy ? ' disabled' : ''}><span class="dot" style="background:var(--c-${t})"></span>${g.map((c) => c + 1).join('+')} <small>${esc(SPEAKER_TYPES[t].short)}</small></button>`;
  };
  return `<section class="card" id="solo-card">
    <div class="kv wide"><span>Probar parlantes${helpBtn('solo')}</span><button id="solo-all"${SOLO.ch == null || SOLO.busy ? ' disabled' : ''}>Todas</button></div>
    <div class="solo-picks">${groups.map(btn).join('')}</div>
    <p class="note" style="margin-bottom:0">${SOLO.busy ? 'Cambiando…' : SOLO.ch != null ? `Suena solo ${active.length > 1 ? 'la pareja' : 'la salida'} ${active.map((c) => c + 1).join(' y ')}. Toca otra para cambiar o "Todas" para volver.` : 'Toca una salida (o pareja enlazada) para escucharla sola; las demás se silencian.'}</p>
  </section>`;
}

async function toggleSolo(ch) {
  if (SOLO.busy) return;
  SOLO.busy = true;
  renderControl();
  try {
    const prev = SOLO.ch;
    if (prev != null && withPartner(prev).includes(ch)) { await endSolo(); return; }
    const keep = withPartner(ch);
    const gains = S.state.gains || [];
    // Las que el usuario ya tenía silenciadas (antes de la prueba) no se tocan.
    const userMuted = (c) => gains[c].mute && !SOLO.muted.includes(c);
    const toMute = gains.map((_, c) => c).filter((c) => !keep.includes(c) && !userMuted(c));
    const toUnmute = keep.filter((c) => gains[c].mute && !userMuted(c));
    log('INFO', `Solo salida ${keep.map((c) => c + 1).join(' y ')}: se silencian las demás.`);
    // Al cambiar de una prueba a otra solo se envía la diferencia: primero se silencia lo nuevo y
    // después se activa el grupo elegido, así nunca suenan todas a la vez entre una y otra.
    SOLO.ch = ch; SOLO.muted = toMute;
    lsSet('solo', toMute);
    for (const c of toMute) if (!gains[c].mute) await setGain(c, { mute: true }, false, false);
    for (const c of toUnmute) await setGain(c, { mute: false }, false, false);
  } finally {
    SOLO.busy = false;
    renderAll(); renderUI();
  }
}
async function endSolo(list = SOLO.muted) {
  for (const c of list) if (S.state.gains?.[c]?.mute) await setGain(c, { mute: false }, false, false);
  SOLO.ch = null; SOLO.muted = [];
  lsSet('solo', null);
}

// ---------------------------------------------------------------------------
// Memorias internas del DSP (presets del equipo)
// ---------------------------------------------------------------------------
async function rereadPresets() {
  await transact(cmd.presetInfoGet(S.proId), 'PRESET_INFO_GET');
  await transact(cmd.presetNamesGet(S.proId), 'PRESET_NAME_MULTI_GET');
  renderAll(); renderInputs(); updateHero();
}
const presetName = (i) => (S.state.presets?.find((p) => p.index === i)?.name || '').trim();
const presetUsed = (i) => { const pi = S.state.presetInfo; return !pi || !!(pi.validMask & (1 << i)) || !!presetName(i); };
async function dspPresetLoad(i) {
  if (!confirm(`Se cargará la memoria ${i + 1}${presetName(i) ? ` ("${presetName(i)}")` : ''} del DSP. Todo lo que suena ahora cambia a lo guardado allí (lo no guardado se pierde). Baja el volumen antes. ¿Continuar?`)) return;
  toast('busy', `Cargando la memoria ${i + 1}…`);
  if (await sendSet(cmd.presetLoad(S.proId, i), `Cargar memoria ${i + 1}`)) {
    log('INFO', 'Releyendo la configuración de la memoria cargada…');
    await readAll();
    toast('ok', `Memoria ${i + 1} cargada`);
  } else toast('err', `No se pudo cargar la memoria ${i + 1}`);
}
async function dspPresetSave(i) {
  const cur = presetName(i);
  let name = prompt(`Nombre para la memoria ${i + 1} (máximo 20 letras):`, cur || `Ajuste ${i + 1}`);
  if (name == null) return;
  name = name.trim().slice(0, 20) || `Ajuste ${i + 1}`;
  if (presetUsed(i) && i !== S.state.presetInfo?.current && !confirm(`La memoria ${i + 1}${cur ? ` ("${cur}")` : ''} se sobrescribirá con la configuración actual. ¿Continuar?`)) return;
  toast('busy', `Guardando en la memoria ${i + 1}…`);
  if (await sendSet(cmd.presetSave(S.proId, i, name), `Guardar memoria ${i + 1} "${name}"`)) { await rereadPresets(); toast('ok', `Guardado en la memoria ${i + 1} del DSP ("${name}")`); }
  else toast('err', `No se pudo guardar en la memoria ${i + 1}`);
}
async function dspPresetStartup(i) {
  if (!confirm(`¿Usar la memoria ${i + 1}${presetName(i) ? ` ("${presetName(i)}")` : ''} al encender el DSP?`)) return;
  if (await sendSet(cmd.presetStartupSet(S.proId, i), `Memoria de arranque: ${i + 1}`)) {
    await rereadPresets();
    const ok = S.state.presetInfo?.startUp === i;
    log(ok ? 'OK' : 'WARN', ok ? `Verificado: el DSP arrancará con la memoria ${i + 1}.` : 'El DSP aceptó el comando pero la memoria de arranque no cambió. Avísame para revisarlo.');
    toast(ok ? 'ok' : 'err', ok ? `Al encender se usará la memoria ${i + 1}` : 'La memoria de arranque no cambió');
  } else toast('err', 'No se pudo cambiar la memoria de arranque');
}

// ---------------------------------------------------------------------------
// Pestaña Ajustes: memorias del DSP, entrada, mezclador y opciones del equipo
// ---------------------------------------------------------------------------
const INP = { mixOut: 0, mixOpen: false };
function renderInputs() {
  renderDspMem();
  const el = $('inputs'), st = S.state;
  if (!el || deferRender(el, renderInputs)) return;
  if (!S.wChar || !st.master) { el.innerHTML = ''; return; }
  const parts = [];
  if (st.inSrc) {
    const avail = (S.model?.inSrc || Object.keys(INPUT_SOURCES).map(Number)).filter((v) => v !== 0);
    const opt = (sel, list) => list.map((v) => `<option value="${v}"${v === sel ? ' selected' : ''}>${esc(INPUT_SOURCES[v] ?? v)}</option>`).join('');
    parts.push(`<div class="kv wide"><span>Fuente principal${helpBtn('insrc')}</span><select id="in-main">${opt(st.inSrc.main, avail.includes(st.inSrc.main) ? avail : [st.inSrc.main, ...avail])}</select></div>
      <div class="kv wide"><span>Fuente de mezcla${helpBtn('mixsrc')}</span><select id="in-mix">${opt(st.inSrc.mix, [0, ...avail.filter((v) => v !== st.inSrc.main)])}</select></div>`);
  }
  if (st.srcAtten != null) parts.push(ctlHtml('atten', 'Atenuación de la fuente', st.srcAtten, 'atten'));
  if (st.noiseGate) {
    parts.push(`<div class="sep"></div><div class="kv wide"><span>Puerta de ruido${helpBtn('noisegate')}</span><label><input type="checkbox" id="ng-on"${st.noiseGate.bypass ? '' : ' checked'}> Activa</label></div>
      ${st.noiseGate.bypass ? '' : ctlHtml('ngate', 'Umbral', st.noiseGate.thd)}`);
  }
  if (st.remote) {
    parts.push(`<div class="sep"></div><div class="kv wide"><span>Retardo del remote${helpBtn('remote')}</span><span></span></div>
      <div class="row"><label>Encendido <span class="num-field"><input class="num" id="rem-on" value="${st.remote.on}" inputmode="numeric"><span class="unit">ms</span></span></label>
      <label>Apagado <span class="num-field"><input class="num" id="rem-off" value="${st.remote.off}" inputmode="numeric"><span class="unit">ms</span></span></label></div>`);
  }
  let mixer = '';
  if (st.mix?.length) {
    const o = clamp(INP.mixOut, 0, st.mix.length - 1);
    const outOpts = st.mix.map((m) => `<option value="${m.ch}"${m.ch === o ? ' selected' : ''}>Salida ${m.ch + 1}${inUse(m.ch) ? ` · ${esc(SPEAKER_TYPES[typeOf(m.ch)].short)}` : ' · sin usar'}</option>`).join('');
    const sum = st.mix[o].gains.reduce((a, b) => a + b, 0);
    mixer = `<details class="card" id="mixer"${INP.mixOpen ? ' open' : ''}><summary><b>Mezclador</b>${helpBtn('mixer')}</summary>
      <select id="mix-out" style="width:100%;margin-top:10px" aria-label="Salida del mezclador">${outOpts}</select>
      ${sum ? '' : '<p class="note bad">Esta salida no recibe ninguna entrada: está muda.</p>'}
      ${st.mix[o].gains.map((v, i) => ctlHtml(`mix:${o}:${i}`, esc(inputName(i)), v)).join('')}
    </details>`;
  }
  el.innerHTML = `<div class="section-title">Entrada</div><section class="card">${parts.join('')}</section>${mixer}`;
  $('in-main')?.addEventListener('change', (e) => {
    const main = +e.target.value;
    if (!confirm(`¿Cambiar la fuente principal a ${INPUT_SOURCES[main]}? Si no tiene señal, dejará de sonar.`)) { renderInputs(); return; }
    setSources(main, main === st.inSrc.mix ? 0 : st.inSrc.mix);
  });
  $('in-mix')?.addEventListener('change', (e) => setSources(st.inSrc.main, +e.target.value));
  $('ng-on')?.addEventListener('change', (e) => setNoiseGate({ bypass: !e.target.checked }));
  const rem = () => {
    const on = clampInt($('rem-on').value, 0, 65535, st.remote.on), off = clampInt($('rem-off').value, 0, 65535, st.remote.off);
    if (on !== st.remote.on || off !== st.remote.off) setRemote(on, off); else renderInputs();
  };
  $('rem-on')?.addEventListener('change', rem);
  $('rem-off')?.addEventListener('change', rem);
  $('mix-out')?.addEventListener('change', (e) => { INP.mixOut = +e.target.value; renderInputs(); });
  $('mixer')?.addEventListener('toggle', (e) => { INP.mixOpen = e.target.open; });
}
function renderDspMem() {
  const el = $('dspmem'), st = S.state;
  if (!el) return;
  if (!S.wChar || !st.presets) { el.innerHTML = ''; return; }
  const pi = st.presetInfo;
  const rows = st.presets.map((p) => {
    const i = p.index, cur = pi?.current === i, start = pi?.startUp === i, used = presetUsed(i);
    return `<div class="mem${cur ? ' cur' : ''}"><div class="mem-name"><b>${i + 1}. ${used ? esc(presetName(i) || '(sin nombre)') : '<span class="muted">Vacía</span>'}</b>
        <span>${cur ? '<span class="pill">Actual</span>' : ''}${start ? '<span class="pill gray">Arranque</span>' : ''}</span></div>
      <div class="row">${!cur && used ? `<button data-mem-load="${i}" class="primary">Cargar</button>` : ''}
        <button data-mem-save="${i}">${cur ? 'Guardar / renombrar' : 'Guardar aquí'}</button>
        ${!start && used ? `<button data-mem-start="${i}">Usar al encender</button>` : ''}</div></div>`;
  }).join('');
  el.innerHTML = `<div class="section-title"><span>Memorias del DSP${helpBtn('dspmem')}</span></div><section class="card">${rows}
    <p class="note">Los cambios que haces se aplican al momento y el DSP los conserva al apagarse. Guárdalos en una memoria para poder volver a ellos.</p></section>`;
  el.querySelectorAll('[data-mem-load]').forEach((b) => b.addEventListener('click', () => dspPresetLoad(+b.dataset.memLoad).catch((e) => log('ERR', e.message))));
  el.querySelectorAll('[data-mem-save]').forEach((b) => b.addEventListener('click', () => dspPresetSave(+b.dataset.memSave).catch((e) => log('ERR', e.message))));
  el.querySelectorAll('[data-mem-start]').forEach((b) => b.addEventListener('click', () => dspPresetStartup(+b.dataset.memStart).catch((e) => log('ERR', e.message))));
}

// ---------------------------------------------------------------------------
// Estado y presentación
// ---------------------------------------------------------------------------
function applyState(c, d) {
  const st = S.state;
  switch (c) {
    case CMD.DEV_INFO_GET: st.info = d; break;
    case CMD.PASSWORD_GET: st.password = d.password; break;
    case CMD.PRESET_INFO_GET: st.presetInfo = d; break;
    case CMD.PRESET_NAME_MULTI_GET: st.presets = d.presets; break;
    case CMD.MASTERVOL_GET: st.master = d; break;
    case CMD.GAIN_MULTI_GET: st.gains = d.channels; break;
    case CMD.DELAY_MULTI_GET: st.delays = d.channels; break;
    case CMD.DELAY_MODE_GET: st.delayMode = d; break;
    case CMD.EQ_MULTI_GET: (st.eq ||= {})[d.ch] = d.bands; break;
    case CMD.HPF_MULTI_GET: st.hpf = d.channels; break;
    case CMD.LPF_MULTI_GET: st.lpf = d.channels; break;
    case CMD.OUTMODE_MULTI_GET: st.outModes = d.channels; break;
    case CMD.BOOSTER_MULTI_GET: st.booster = d.bands; break;
    case CMD.INSRC_GET: st.inSrc = d; break;
    case CMD.SRC_ATTEN_GET: st.srcAtten = d.value; break;
    case CMD.MIX_MULTI_GET: st.mix = d.outputs; break;
    case CMD.NOISEGATE_GET: st.noiseGate = d; break;
    case CMD.REMOUT_GET: st.remote = d; break;
    default: break;
  }
}

const SITE = ['Delantero', 'Trasero', 'Central', 'Subwoofer'];
const SIDE = ['—', 'Izq.', 'Der.', 'Centro'];
const SPK = { 0: '—', 1: 'Graves', 2: 'Medios', 3: 'Medio-graves', 4: 'Agudos', 6: 'Medio-agudos', 7: 'Completo', 8: 'Subwoofer' };
const esc = (s) => String(s).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
const trimNum = (s) => (s.includes('.') ? s.replace(/\.?0+$/, '') : s);
const fmtDb = (v) => `${v > 0 ? '+' : ''}${trimNum(v.toFixed(2))} dB`;
const fmtHz = (v) => (v >= 1000 ? `${trimNum((v / 1000).toFixed(2))} kHz` : `${v} Hz`);

function table(head, rows) {
  return `<div class="tbl-wrap"><table><thead><tr>${head.map((h) => `<th>${h}</th>`).join('')}</tr></thead><tbody>${
    rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
}
function card(title, body, note) {
  return `<section class="card"><h3>${title}</h3>${note ? `<p class="note">${note}</p>` : ''}${body}</section>`;
}

function renderAll() {
  renderUndo();
  const st = S.state, out = [];
  // Identificación
  const idRows = [];
  if (S.info) {
    idRows.push(['ProId', `0x${S.info.proId.toString(16).toUpperCase()} (${S.info.proId})`]);
    idRows.push(['Modelo', S.model ? `<b>${esc(S.model.name)}</b>` : '<span class="bad">No está en la tabla de la app</span>']);
    idRows.push(['Firmware', esc(S.info.firmware)], ['Fecha firmware', esc(S.info.date)]);
  }
  if (S.wChar) {
    const p = S.wChar.properties;
    idRows.push(['Escritura (AE01)', [p.write && 'con respuesta', p.writeWithoutResponse && 'sin respuesta'].filter(Boolean).join(' y ') || '?']);
  }
  if (st.password !== undefined) idRows.push(['Contraseña', st.password ? `Sí: <code>${esc(st.password)}</code>` : 'No tiene']);
  $('summary').innerHTML = idRows.length
    ? table(['Dato', 'Valor'], idRows)
    : '<p class="muted">Conecta el DSP para ver su identificación.</p>';

  const warns = [];
  (st.outModes || []).forEach((om, i) => {
    if (om.spk === 4 && st.hpf?.[i]?.bypass) warns.push(`Salida ${i + 1} está configurada como <b>agudos</b> pero su <b>filtro paso alto está desactivado</b>: el tweeter recibe todas las frecuencias. Si no tiene un crossover pasivo, puede dañarse con volumen alto.`);
    if (om.spk === 8 && st.lpf?.[i]?.bypass) warns.push(`Salida ${i + 1} es <b>subwoofer</b> pero su <b>filtro paso bajo está desactivado</b>.`);
  });
  if (warns.length) out.push(`<section class="card warn-card"><h3>Avisos sobre la configuración</h3><ul>${warns.map((w) => `<li>${w}</li>`).join('')}</ul></section>`);
  if (st.master) {
    const rows = [['Volumen maestro', `${fmtDb(st.master.gainDb)}${st.master.mute ? ' <span class="bad">(silenciado)</span>' : ''}`]];
    if (st.inSrc) rows.push(['Fuente principal', esc(INPUT_SOURCES[st.inSrc.main] ?? st.inSrc.main)], ['Fuente de mezcla', esc(INPUT_SOURCES[st.inSrc.mix] ?? st.inSrc.mix)]);
    if (st.srcAtten !== undefined) rows.push(['Atenuación fuente principal', st.srcAtten]);
    if (st.noiseGate) rows.push(['Puerta de ruido', `${st.noiseGate.thd} ${st.noiseGate.bypass ? '(desactivada)' : '(activa)'}`]);
    if (st.remote) rows.push(['Remote on/off', `${st.remote.on} / ${st.remote.off}`]);
    if (st.booster) rows.push(['Booster', st.booster.map((b) => `#${b.index}: ${fmtDb(b.db)}`).join(' · ')]);
    out.push(card('General', table(['Parámetro', 'Valor'], rows)));
  }
  if (st.presetInfo || st.presets) {
    const pi = st.presetInfo;
    const rows = (st.presets || []).map((p) => [p.index + 1, esc(p.name || '—'),
      pi && p.index === pi.current ? '● actual' : '', pi && p.index === pi.startUp ? 'arranque' : '']);
    out.push(card('Presets', table(['#', 'Nombre', '', ''], rows),
      pi ? `Actual: ${pi.current + 1} · Arranque: ${pi.startUp + 1} · Máscara ocupados: 0x${pi.validMask.toString(16)}` : ''));
  }
  if (st.gains || st.hpf || st.lpf || st.delays || st.outModes) {
    const n = Math.max(...[st.gains, st.hpf, st.lpf, st.delays, st.outModes].map((a) => (a ? a.length : 0)));
    const xo = (f) => (f ? (f.bypass ? '<span class="muted">OFF</span>' : `${fmtHz(f.fc)}<br><small>${esc(XOVER_TYPES[f.type] ?? 'tipo ' + f.type)}</small>`) : '');
    const rows = Array.from({ length: n }, (_, i) => {
      const g = st.gains?.[i], om = st.outModes?.[i], d = st.delays?.[i];
      return [
        `<b>${i + 1}</b>`,
        om ? `${SITE[om.site] ?? om.site} ${SIDE[om.side] ?? om.side}<br><small>${SPK[om.spk] ?? 'spk ' + om.spk}</small>` : '',
        g ? `${fmtDb(g.gainDb)}${g.mute ? ' <span class="bad">mute</span>' : ''}${g.phase180 ? ' 180°' : ''}` : '',
        xo(st.hpf?.[i]), xo(st.lpf?.[i]),
        d ? (d.bypass ? '<span class="muted">OFF</span>' : `${d.ms} ms`) : '',
      ];
    });
    out.push(card('Salidas', table(['Salida', 'Modo', 'Ganancia', 'Paso alto', 'Paso bajo', 'Retardo'], rows)));
  }
  if (st.mix) {
    const names = S.model?.inputNames || [];
    const maxIn = Math.max(...st.mix.map((o) => o.gains.length));
    const head = ['Salida', ...Array.from({ length: maxIn }, (_, i) => esc(names[i] || `In${i}`))];
    const rows = st.mix.map((o) => [`<b>${o.ch + 1}</b>`, ...o.gains.map((v) => (v ? `<b>${v}</b>` : '<span class="muted">0</span>'))]);
    out.push(card('Mezclador', table(head, rows), 'Valores en bruto (probablemente %).'));
  }
  $('state').innerHTML = out.join('') || '<p class="muted">Pulsa "Leer todo" para ver la configuración del DSP.</p>';
}

// ---------------------------------------------------------------------------
// UI
// ---------------------------------------------------------------------------
function setStatus(kind, text) {
  const el = $('status');
  el.dataset.kind = kind;
  el.querySelector('span').textContent = text;
}
function updateButtons() {
  const on = !!S.wChar;
  $('btn-connect').hidden = on;
  $('btn-disconnect').hidden = !on;
  for (const id of ['btn-read', 'btn-identify', 'btn-wtest', 'btn-raw', 'btn-save', 'opt-keepalive']) $(id).disabled = !on || (id !== 'opt-keepalive' && id !== 'btn-raw' && S.busy > 0);
}
function errText(e) {
  return (e && (e.message || e.name)) || String(e);
}
function clampInt(v, lo, hi, def) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : def;
}
function showExport() {
  const ta = $('export');
  ta.hidden = false;
  ta.value = exportText();
  ta.focus();
  ta.select();
}
function showNoBluetooth() {
  $('nobt').hidden = false;
  log('ERR', 'Este navegador no permite Web Bluetooth aquí. Usa Chrome o Edge en Windows/Mac/Android (ver aviso arriba).');
}

function init() {
  $('btn-connect').addEventListener('click', connect);
  $('btn-disconnect').addEventListener('click', disconnect);
  $('btn-identify').addEventListener('click', () => identify().catch((e) => log('ERR', e.message)));
  $('btn-read').addEventListener('click', () => readAll().catch((e) => log('ERR', e.message)));
  $('btn-raw').addEventListener('click', sendRaw);
  $('btn-wtest').addEventListener('click', () => writeTest().catch((e) => log('ERR', e.message)));
  $('opt-keepalive').addEventListener('change', (e) => (e.target.checked ? startKeepAlive() : stopKeepAlive()));
  $('opt-write').addEventListener('change', (e) => { S.writeMode = e.target.value; log('INFO', `Modo de escritura: ${e.target.value}`); });
  $('btn-clear').addEventListener('click', () => { $('log').innerHTML = ''; S.log = []; GH.sent = 0; });
  initGh();
  initCloud();
  $('btn-copy').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(exportText()); log('OK', 'Registro copiado al portapapeles.'); }
    catch { showExport(); log('INFO', 'No se pudo copiar automáticamente: el registro aparece en un cuadro de texto bajo el registro para copiarlo a mano.'); }
  });
  $('btn-show').addEventListener('click', showExport);
  $('btn-download').addEventListener('click', () => {
    const blob = new Blob([exportText()], { type: 'text/plain;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `dsp-diagnostico-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.txt`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  });
  $('btn-save').addEventListener('click', () => savePreset().catch((e) => log('ERR', e.message)));
  $('btn-mic').addEventListener('click', () => micTest().catch((e) => log('ERR', e.message)));
  document.querySelectorAll('.tabbar button').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));
  document.addEventListener('click', (e) => { const g = e.target.closest('[data-go]'); if (g) showTab(g.dataset.go); });
  // Recordar las opciones de la pestaña Ajustes
  for (const id of ['opt-autoread', 'opt-autoconn']) {
    try { const v = localStorage.getItem(`dsp-web:${id}`); if (v != null) $(id).checked = v === '1'; } catch { /* nada */ }
    $(id).addEventListener('change', (e) => { try { localStorage.setItem(`dsp-web:${id}`, e.target.checked ? '1' : '0'); } catch { /* nada */ } });
  }
  bindControls();
  $('undo-btn').addEventListener('click', () => undoLast().catch((e) => log('ERR', e.message)));
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'z' && !e.target.matches?.('input, textarea, select')) { e.preventDefault(); undoLast().catch((er) => log('ERR', er.message)); }
  });
  // Ayuda (?) — en captura para que no active la tarjeta o el control que la contiene
  document.addEventListener('click', (e) => {
    const h = e.target.closest?.('[data-help]');
    if (!h) return;
    e.preventDefault(); e.stopPropagation();
    openHelp(h.dataset.help);
  }, true);
  $('help-ok').addEventListener('click', closeHelp);
  $('help').addEventListener('click', (e) => { if (e.target.id === 'help') closeHelp(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('help').hidden) closeHelp(); });
  document.addEventListener('click', (e) => {
    const b = e.target.closest?.('[data-ab]');
    if (b && !b.disabled) setEqCompare(b.dataset.ab === 'off').catch((er) => log('ERR', er.message));
  });
  if (!navigator.bluetooth) $('nobt').hidden = false;
  let tab = 'home';
  try { tab = localStorage.getItem('dsp-web:tab') || 'home'; } catch { /* nada */ }
  showTab(TABS.includes(tab) ? tab : 'home');
  updateButtons();
  renderAll(); renderUI();
  autoReconnect();
  log('INFO', 'Listo. Enciende el DSP, acércate y pulsa "Conectar". Cierra la app del móvil si está conectada al DSP.');
}

init();
