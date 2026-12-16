// LEGACY: prueba en el navegador el login propio del backend C++ y sus endpoints.
// No valida el cliente Supabase que ahora usa backend/public/.
// Prueba en el navegador: registro, login simple, guardado con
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
  paso('La pantalla de ingreso no pide código 2FA', (await page.locator('input[autocomplete="one-time-code"]').count()) === 0);
  await page.click('a[href="/register"]');
  await page.fill('#name', 'Prueba Navegador');
  await page.fill('#email', email);
  await page.fill('#p1', clave);
  await page.fill('#p2', clave + 'x');
  await page.click('#b');
  paso('Registro avisa si las contraseñas no coinciden', (await page.textContent('#err')).includes('no coinciden'));
  await page.fill('#p2', clave);
  await page.click('#b');
  await page.waitForURL(/\/login\?registered=ok/);
  await page.waitForSelector('#registered_ok:not(.hidden)');
  paso('Registro lleva al ingreso con el aviso y el correo cargado', (await page.inputValue('#email')) === email);

  // 2) Login simple: correo y contraseña. La primera vez muestra el código de recuperación.
  await page.fill('#password', clave);
  await page.click('#b1');
  await page.waitForSelector('#codebox:not(.hidden)');
  const codigo = (await page.textContent('#code')).trim();
  paso('El primer ingreso muestra el código de recuperación', /^[A-Z2-9]{4}(-[A-Z2-9]{4}){3}$/.test(codigo), codigo);
  paso('No deja seguir sin marcar que lo guardó', await page.isDisabled('#go'));
  await page.check('#saved');
  await Promise.all([page.waitForURL(BASE + '/'), page.click('#go')]);
  paso('La cuenta nueva entra a la app', true);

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

  // 6) Employee borra un material: queda guardado
  const borrar = page.locator('[data-a="del-m"]').first();
  await borrar.click();
  await borrar.click(); // confirmación: segundo toque
  await page.waitForFunction(() => document.getElementById('status').textContent.trim() === 'Guardado', null, { timeout: 8000 }).catch(() => {});
  const despues = (await api('GET', '/api/state', null, ADM)).json.data;
  paso('Employee puede borrar: el material ya no está', despues.materiales.length === 1,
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

  // 8) Recuperar la contraseña con el código, desde la pantalla (sin correo)
  await page.context().clearCookies();
  await page.goto(BASE + '/login');
  await page.click('a[href="/forgot"]');
  paso('Sin correo configurado no ofrece el envío por mail', await page.isHidden('#fm'));
  await page.fill('#email', email);
  await page.fill('#code', codigo.toLowerCase());
  await page.fill('#p1', 'recuperada-123');
  await page.fill('#p2', 'recuperada-123');
  await Promise.all([page.waitForURL(/\/login\?reset=ok/), page.click('#b')]);
  paso('Con el código cambia la contraseña y vuelve al ingreso', (await page.inputValue('#email')) === email);
  await page.fill('#password', 'recuperada-123');
  await page.click('#b1');
  await page.waitForSelector('#codebox:not(.hidden)');
  const codigo2 = (await page.textContent('#code')).trim();
  paso('Entra con la contraseña nueva y recibe un código nuevo', codigo2 !== codigo);
  await page.check('#saved');
  await Promise.all([page.waitForURL(BASE + '/'), page.click('#go')]);

  // 9) Generar un código nuevo desde "Cuenta"
  await page.goto(BASE + '/account');
  await page.fill('#cur_c', 'recuperada-123');
  await page.click('#bc');
  await page.waitForFunction(() => document.getElementById('newcode').textContent.length > 0);
  paso('Desde la cuenta genera un código nuevo', (await page.textContent('#newcode')).trim() !== codigo2);

  // 10) Enlace del admin desde /admin
  await page.context().clearCookies();
  await page.context().addCookies([{ name: 'session', value: ADM, url: BASE }]);
  await page.goto(BASE + '/admin');
  const fila = page.locator('#users tr', { hasText: email });
  await fila.waitFor();
  let enlaceAdmin = null;
  // Primero la confirmación (confirm) y después el enlace (prompt).
  const alDialogo = d => { if (d.type() === 'prompt') enlaceAdmin = d.defaultValue(); d.accept(); };
  page.on('dialog', alDialogo);
  await fila.locator('button[data-action="reset"]').click();
  for (let i = 0; i < 20 && !enlaceAdmin; i++) await page.waitForTimeout(250);
  page.off('dialog', alDialogo);
  paso('El admin obtiene el enlace para cambiar la contraseña', /\/reset\?token=[0-9a-f]{64}$/.test(enlaceAdmin || ''), enlaceAdmin);
  await page.context().clearCookies();
  await page.goto(enlaceAdmin);
  await page.fill('#p1', 'del-admin-123');
  await page.fill('#p2', 'del-admin-123');
  await Promise.all([page.waitForURL(/\/login/), page.click('#b')]);
  const r2 = await api('POST', '/api/auth/login', { email, password: 'del-admin-123' });
  paso('Con el enlace del admin queda la contraseña nueva', r2.status === 200, r2.status);

  await browser.close();
  console.log(fallas.length ? 'FALLAS: ' + fallas.length : '\nOK');
  process.exit(fallas.length ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
