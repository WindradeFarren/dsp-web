// Cuenta en la nube con Firebase simulado: un "teléfono" crea la cuenta y guarda, otro (instalación
// nueva) entra y recupera los ajustes. Uso: node test/e2e-cloud.cjs (requiere Playwright).
const path = require('path');
const { chromium } = require('playwright');

(async () => {
  // Por HTTP local (con file:// el navegador de pruebas a veces pierde localStorage al recargar)
  const html = require('fs').readFileSync(path.resolve(__dirname, '../dist/dsp-diagnostico.html'));
  const server = require('http').createServer((q, r) => { r.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); r.end(html); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const appUrl = `http://127.0.0.1:${server.address().port}/`;
  const browser = await chromium.launch();
  const errors = [];
  const users = new Map(), docs = new Map(), calls = [];
  let tok = 0;
  const json = (route, status, obj) => route.fulfill({ status, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify(obj) });
  async function firebase(route) {
    const r = route.request(), u = new URL(r.url()), m = r.method();
    if (m === 'OPTIONS') return route.fulfill({ status: 204, headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': '*' } });
    calls.push(`${m} ${u.host}${u.pathname.replace(/^.*documents/, '…')}`);
    if (u.host === 'identitytoolkit.googleapis.com') {
      const b = JSON.parse(r.postData() || '{}'), op = u.pathname.split(':')[1];
      if (op === 'signUp' && b.password.length < 6) return json(route, 400, { error: { message: 'WEAK_PASSWORD : Password should be at least 6 characters' } });
      if (op === 'signUp') { if (users.has(b.email)) return json(route, 400, { error: { message: 'EMAIL_EXISTS' } }); users.set(b.email, { pw: b.password, uid: `uid${users.size + 1}` }); }
      const us = users.get(b.email);
      if (!us || us.pw !== b.password) return json(route, 400, { error: { message: 'INVALID_LOGIN_CREDENTIALS' } });
      return json(route, 200, { localId: us.uid, email: b.email, idToken: `id:${us.uid}:${++tok}`, refreshToken: `rt:${us.uid}`, expiresIn: '3600' });
    }
    if (u.host === 'firestore.googleapis.com') {
      const uid = decodeURIComponent(u.pathname.split('/').pop());
      if (!(r.headers().authorization || '').startsWith(`Bearer id:${uid}:`)) return json(route, 403, { error: { message: 'PERMISSION_DENIED' } });
      if (m === 'GET') return docs.has(uid) ? json(route, 200, { fields: docs.get(uid) }) : json(route, 404, { error: { message: 'NOT_FOUND' } });
      if (m === 'PATCH') { docs.set(uid, JSON.parse(r.postData()).fields); return json(route, 200, {}); }
    }
    return json(route, 500, {});
  }
  async function phone(name) {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    await ctx.addInitScript(() => { if (!localStorage.getItem('dsp-web:cloudCfg')) localStorage.setItem('dsp-web:cloudCfg', '{"apiKey":"AK","projectId":"PID"}'); });
    await ctx.route(/googleapis\.com/, firebase);
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(`${name}: ${e.message}`));
    page.on('console', (m) => m.type() === 'error' && !/status of 40[034]/.test(m.text()) && errors.push(`${name}: ${m.text()}`));
    page.on('dialog', (d) => d.accept());
    await page.goto(appUrl);
    await page.click('.tabbar [data-tab="set"]');
    return page;
  }
  const cloudHas = async (key, val) => {
    for (let i = 0; i < 100; i++) { if (JSON.parse(docs.get('uid1')?.data?.stringValue || '{}')[key] === val) return true; await new Promise((r) => setTimeout(r, 150)); }
    return false;
  };
  const status = (page, re) => page.waitForFunction((s) => new RegExp(s).test(document.querySelector('#cloud-status').textContent), re.source, { timeout: 15000 })
    .catch(async () => { throw new Error(`Esperaba ${re} y dice: "${await page.textContent('#cloud-status').catch(() => '?')}" · sesión: ${await page.evaluate(() => !!localStorage.getItem('dsp-web:cloudSession')).catch(() => '?')}`); });

  // Teléfono 1: crea la cuenta y cambia un ajuste
  const p1 = await phone('teléfono 1');
  if (await p1.isVisible('#cloud-logged-in')) errors.push('Sin sesión debería verse el formulario de entrada');
  await p1.fill('#cloud-email', 'prueba@ejemplo.com');
  await p1.fill('#cloud-pass', '123');
  await p1.click('#cloud-signup');
  await status(p1, /6 caracteres/);
  await p1.fill('#cloud-pass', 'secreto123');
  await p1.click('#cloud-signup');
  await status(p1, /Guardado en la nube/);
  if (!(await p1.isVisible('#cloud-logged-in')) || !/prueba@ejemplo\.com/.test(await p1.textContent('#cloud-who'))) errors.push('No muestra la sesión iniciada');
  await p1.fill('#log-key', 'mi-clave-7'); await p1.press('#log-key', 'Tab');
  await cloudHas('logKey', '"mi-clave-7"');
  const saved = JSON.parse(docs.get('uid1')?.data?.stringValue || '{}');
  console.log('En la nube:', Object.keys(saved).join(', '));
  if (saved.logKey !== '"mi-clave-7"') errors.push('El cambio no llegó a la nube');
  if (Object.keys(saved).some((k) => /^(cloud|ghToken|lastDevice|tab|opt-)/.test(k))) errors.push('Se subió algo que no debía');
  await p1.screenshot({ path: path.resolve(__dirname, '../dist/iphone-cuenta.png') });

  // Teléfono 2: instalación nueva, entra con la misma cuenta y recupera
  const p2 = await phone('teléfono 2');
  await p2.fill('#cloud-email', 'prueba@ejemplo.com');
  await p2.fill('#cloud-pass', 'mala');
  await p2.click('#cloud-login');
  await status(p2, /incorrectos/);
  await p2.fill('#cloud-pass', 'secreto123');
  await Promise.all([p2.waitForEvent('load', { timeout: 15000 }), p2.click('#cloud-login')]);
  await p2.click('.tabbar [data-tab="set"]');
  await status(p2, /Al día|Guardado en la nube/);
  const key2 = await p2.inputValue('#log-key');
  console.log('Clave recuperada en el teléfono 2:', key2);
  if (key2 !== 'mi-clave-7') errors.push('El teléfono 2 no recuperó los ajustes');

  // Teléfono 2 cambia algo; el teléfono 1, al sincronizar, lo recibe
  await p2.fill('#log-key', 'otra-clave'); await p2.press('#log-key', 'Tab');
  if (!(await cloudHas('logKey', '"otra-clave"'))) errors.push('El cambio del teléfono 2 no llegó a la nube');
  await p1.waitForTimeout(300);
  await Promise.all([p1.waitForEvent('load', { timeout: 15000 }), p1.click('#cloud-sync')]);
  await p1.click('.tabbar [data-tab="set"]');
  if (await p1.inputValue('#log-key') !== 'otra-clave') errors.push('El teléfono 1 no recibió el cambio del teléfono 2');

  // Cerrar sesión deja los ajustes
  await p1.waitForSelector('#cloud-logout', { state: 'visible', timeout: 15000 }).catch(async () => { throw new Error(`Sin botón de cerrar sesión; estado: "${await p1.textContent('#cloud-status')}"`); });
  await p1.click('#cloud-logout');
  if (!(await p1.isVisible('#cloud-logged-out')) || await p1.inputValue('#log-key') !== 'otra-clave') errors.push('Cerrar sesión no funcionó bien');
  console.log('Llamadas:', calls.length, calls.slice(0, 6).join(' · '), '…');
  await browser.close();
  server.close();
  console.log('Errores:', errors.length ? errors : 'ninguno');
  process.exit(errors.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
