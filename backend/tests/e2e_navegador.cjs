// Prueba en el navegador: registro con confirmación de correo, login simple, guardado con
// reintento ante una caída de red (REG-HAL-09), rechazo por permisos, cambio y recuperación
// de contraseña.
// Uso (backend sobre una base vacía con MAIL_PROVIDER=log y su salida en SERVER_LOG):
//   PLAYWRIGHT=/ruta/node_modules/playwright BASE=http://127.0.0.1:8080 SERVER_LOG=/ruta/salida.log \
//   ADMIN_EMAIL=... ADMIN_PASSWORD=... node tests/e2e_navegador.cjs
const { chromium } = require(process.env.PLAYWRIGHT || 'playwright');
const crypto = require('crypto');
const fs = require('fs');

const BASE = process.env.BASE || 'http://127.0.0.1:8080';
const fallas = [];
const paso = (nombre, ok, det = '') => {
  console.log((ok ? 'PASA ' : 'FALLA') + ' | ' + nombre + (ok ? '' : ' | ' + det));
  if (!ok) fallas.push(nombre);
};

const tamLog = () => fs.statSync(process.env.SERVER_LOG).size;
async function enlace(ruta, desde) {
  for (let i = 0; i < 30; i++) {
    const texto = fs.readFileSync(process.env.SERVER_LOG, 'utf8').slice(desde);
    const m = [...texto.matchAll(new RegExp('(/' + ruta + '\\?token=[0-9a-f]{64})', 'g'))];
    if (m.length) return m[m.length - 1][1];
    await new Promise((r) => setTimeout(r, 200));
  }
  return null;
}

async function api(method, path, body, cookie) {
  const r = await fetch(BASE + path, {
    method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie: 'session=' + cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  const sc = r.headers.get('set-cookie') || '';
  return { status: r.status, json: await r.json().catch(() => null), cookie: (sc.match(/^session=([^;]*)/) || [])[1] };
}

(async () => {
  // Admin por API: entra solo con correo y contraseña.
  let r = await api('POST', '/api/auth/login', { email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD });
  const ADM = r.cookie;
  paso('Admin entra por API', r.status === 200 && !!ADM, r.status);
  await api('PUT', '/api/state', { materiales: [{ id: 'base1', nombre: 'Hilo base', unidad: 'm' }], productos: [], config: {} }, ADM);

  const browser = await chromium.launch(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {});
  const page = await browser.newPage();
  const email = 'nav' + crypto.randomBytes(3).toString('hex') + '@ejemplo.com';
  const clave = 'clave-' + crypto.randomBytes(4).toString('hex');

  // 1) Registro por la pantalla
  await page.goto(BASE + '/login');
  paso('La pantalla de ingreso no pide código 2FA', (await page.locator('#code').count()) === 0);
  await page.click('a[href="/register"]');
  await page.fill('#name', 'Prueba Navegador');
  await page.fill('#email', email);
  await page.fill('#p1', clave);
  await page.fill('#p2', clave + 'x');
  await page.click('#b');
  paso('Registro avisa si las contraseñas no coinciden', (await page.textContent('#err')).includes('no coinciden'));
  await page.fill('#p2', clave);
  let desde = tamLog();
  await page.click('#b');
  await page.waitForSelector('#done:not(.hidden)');
  paso('Registro pide confirmar el correo', (await page.textContent('#done')).includes('confirmar'));
  const verificar = await enlace('verify', desde);
  paso('Llega el enlace de confirmación', !!verificar);

  // 2) Sin confirmar: el login avisa
  await page.goto(BASE + '/login');
  await page.fill('#email', email);
  await page.fill('#password', clave);
  await page.click('#b1');
  await page.waitForFunction(() => document.getElementById('err').textContent.length > 0);
  paso('Login sin confirmar el correo muestra el aviso', (await page.textContent('#err')).includes('confirmaste'));

  // 3) Abrir el enlace del correo confirma y lleva a ingresar
  await page.goto(BASE + verificar);
  await page.waitForURL(BASE + '/login');
  await page.waitForSelector('#verify_ok:not(.hidden)');
  paso('El enlace confirma el correo y vuelve al ingreso con aviso', true);

  // 4) Login simple: correo y contraseña, directo a la app
  await page.fill('#email', email);
  await page.fill('#password', clave);
  await Promise.all([page.waitForURL(BASE + '/'), page.click('#b1')]);
  paso('Con el correo confirmado entra directo a la app', true);

  // 5) Guardado con caída de red: se reintenta y no se pierde el cambio (REG-HAL-09)
  await page.goto(BASE + '/#materia-prima');
  await page.waitForFunction(() => document.getElementById('status').textContent.includes('Guardado'));
  let fallos = 2;
  await page.route('**/api/state', route => {
    if (route.request().method() === 'PUT' && fallos > 0) { fallos--; return route.abort('failed'); }
    return route.continue();
  });
  await page.click('[data-a="add-m"]');
  await page.waitForFunction(() => document.getElementById('status').textContent.includes('Reintentando'), null, { timeout: 10000 });
  paso('Con la red caída avisa que reintenta', true);
  await page.waitForFunction(() => document.getElementById('status').textContent.trim() === 'Guardado', null, { timeout: 20000 });
  const estado = (await api('GET', '/api/state', null, ADM)).json.data;
  paso('Tras reintentar, el material nuevo quedó guardado', estado.materiales.length === 2, JSON.stringify(estado.materiales));
  await page.unroute('**/api/state');

  // 6) Employee intenta borrar: el servidor lo rechaza y la pantalla vuelve a lo guardado
  const borrar = page.locator('[data-a="del-m"]').first();
  await borrar.click();
  await borrar.click(); // confirmación: segundo toque
  const rechazo = await page.waitForFunction(() => document.getElementById('status').textContent.includes('No se guardó'), null, { timeout: 8000 }).then(() => true, () => false);
  const despues = (await api('GET', '/api/state', null, ADM)).json.data;
  paso('Employee no puede borrar: aviso en pantalla y datos intactos', rechazo && despues.materiales.length === 2,
       (await page.textContent('#status')) + ' / ' + despues.materiales.length);

  // 7) Cambio de contraseña desde la pantalla
  await page.goto(BASE + '/');
  await page.click('a[href="/account"]');
  await page.fill('#cur', 'mala-clave-1');
  await page.fill('#p1', 'nueva-clave-123');
  await page.fill('#p2', 'nueva-clave-123');
  await page.click('#b');
  await page.waitForFunction(() => document.getElementById('err').textContent.length > 0);
  paso('Cambio con contraseña actual errónea muestra error', (await page.textContent('#err')).includes('actual'));
  await page.fill('#cur', clave);
  await page.click('#b');
  await page.waitForSelector('#done:not(.hidden)');
  paso('Cambio de contraseña exitoso', true);
  await page.goto(BASE + '/');
  await page.waitForFunction(() => !document.getElementById('auth-gate'));
  paso('Sigue con sesión después del cambio', page.url() === BASE + '/');
  r = await api('POST', '/api/auth/login', { email, password: 'nueva-clave-123' });
  paso('La contraseña nueva sirve para entrar', r.status === 200, r.status);

  // 8) Recuperar la contraseña desde la pantalla
  await page.context().clearCookies();
  await page.goto(BASE + '/login');
  await page.click('a[href="/forgot"]');
  await page.fill('#email', email);
  desde = tamLog();
  await page.click('#b');
  await page.waitForSelector('#done:not(.hidden)');
  const reset = await enlace('reset', desde);
  paso('Llega el enlace de recuperación', !!reset);
  await page.goto(BASE + reset);
  await page.fill('#p1', 'recuperada-123');
  await page.fill('#p2', 'recuperada-123');
  await Promise.all([page.waitForURL(/\/login/), page.click('#b')]);
  await page.fill('#email', email);
  await page.fill('#password', 'recuperada-123');
  await Promise.all([page.waitForURL(BASE + '/'), page.click('#b1')]);
  paso('Entra con la contraseña recuperada', true);

  await browser.close();
  console.log(fallas.length ? 'FALLAS: ' + fallas.length : '\nOK');
  process.exit(fallas.length ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
