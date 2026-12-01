// 21.81 Regalitos: pantallas de registro, cambio de contraseña y guardado con reintento (REG-HAL-09, 43).
// Se corre aislado (bwrap, sin directorio personal) con el Chrome del equipo:
//   BASE=http://127.0.0.1:18080 ADMIN_EMAIL=... ADMIN_PASSWORD=... PLAYWRIGHT=<ruta a playwright-core> SALIDA=<carpeta> node 21.81-guion-cuentas-navegador.cjs
// Requiere una base recién creada (administrador sin segundo factor). Las claves llegan por
// variable de entorno o se generan en cada corrida; no se guardan.
const { chromium } = require(process.env.PLAYWRIGHT);
const crypto = require('crypto');
const path = require('path');

const BASE = process.env.BASE || 'http://127.0.0.1:18080';
const SALIDA = process.env.SALIDA;
const cuenta = { PASA: 0, FALLA: 0, DATO: 0 };
const ver = (caso, paso, esperado, obtenido, ok) => {
  const estado = ok === null ? 'DATO' : ok ? 'PASA' : 'FALLA';
  cuenta[estado] += 1;
  console.log(`${caso} | ${paso} | ${esperado} | ${String(obtenido).replace(/\s+/g, ' ').slice(0, 300)} | ${estado}`);
};
const totp = (secreto, desfase = 0) => {
  const alfabeto = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bits = [...secreto.replace(/=+$/, '')].map((c) => alfabeto.indexOf(c).toString(2).padStart(5, '0')).join('');
  const clave = Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)));
  const contador = Buffer.alloc(8);
  contador.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000) + desfase));
  const mac = crypto.createHmac('sha1', clave).update(contador).digest();
  const pos = mac[mac.length - 1] & 15;
  return String((mac.readUInt32BE(pos) & 0x7fffffff) % 1000000).padStart(6, '0');
};
const api = async (metodo, ruta, cuerpo, sesion) => {
  const r = await fetch(BASE + ruta, {
    method: metodo,
    headers: { 'content-type': 'application/json', ...(sesion ? { cookie: 'session=' + sesion } : {}) },
    body: cuerpo ? JSON.stringify(cuerpo) : undefined,
  });
  const set = r.headers.get('set-cookie') || '';
  const texto = await r.text();
  let json = null;
  try { json = JSON.parse(texto); } catch (_) { /* sin cuerpo */ }
  return { estado: r.status, json, sesion: set.includes('session=') ? set.split('session=')[1].split(';')[0] : '' };
};
// Alta del segundo factor por la API; devuelve { sesion, secreto }.
const alta = async (email, clave) => {
  const l = await api('POST', '/api/auth/login', { email, password: clave });
  const s = await api('POST', '/api/auth/totp/setup', { tmp: l.json.tmp });
  const e = await api('POST', '/api/auth/totp/enable', { tmp: l.json.tmp, code: totp(s.json.secret) });
  return { sesion: e.sesion, secreto: s.json.secret };
};

(async () => {
  const sufijo = crypto.randomBytes(3).toString('hex');
  const admin = await alta(process.env.ADMIN_EMAIL, process.env.ADMIN_PASSWORD);
  const navegador = await chromium.launch({ channel: 'chrome', chromiumSandbox: false, headless: true });
  const nuevoContexto = async (sesion) => {
    const c = await navegador.newContext({ locale: 'es-AR', viewport: { width: 1366, height: 768 } });
    if (sesion) await c.addCookies([{ name: 'session', value: sesion, url: BASE }]);
    const p = await c.newPage();
    p.setDefaultTimeout(8000);
    return p;
  };
  const foto = (p, nombre) => p.screenshot({ path: path.join(SALIDA, nombre + '.png'), fullPage: true });

  // ---------- Registro ----------
  const correo = `pantalla.${sufijo}@regalitos.local`;
  const clave = 'clave-' + crypto.randomBytes(5).toString('hex');
  let p = await nuevoContexto();
  await p.goto(BASE + '/login');
  const enlace = await p.locator('a[href="/register"]').count();
  ver('BE-CTN-01', 'La pantalla de ingreso enlaza al registro', '1 enlace "Crear cuenta"', enlace, enlace === 1);
  await p.goto(BASE + '/register');
  await p.fill('#email', correo);
  await p.fill('#p1', clave);
  await p.fill('#p2', clave + 'x');
  await p.click('#b');
  const noCoincide = await p.textContent('#err');
  ver('BE-CTN-02', 'Registro con las dos contraseñas distintas', 'aviso de que no coinciden', noCoincide, /no coinciden/i.test(noCoincide));
  await p.fill('#p2', clave);
  await p.click('#b');
  await p.waitForSelector('#done:not(.hidden)');
  const hecho = await p.textContent('#done');
  ver('BE-CTN-03', 'Registro válido', 'aviso general: queda pendiente de aprobación', hecho, /aprob/i.test(hecho));
  await foto(p, 'ctn-03-registro');
  await p.goto(BASE + '/register');
  await p.fill('#email', correo);
  await p.fill('#p1', 'otra-' + clave);
  await p.fill('#p2', 'otra-' + clave);
  await p.click('#b');
  await p.waitForSelector('#done:not(.hidden)');
  const hecho2 = await p.textContent('#done');
  ver('BE-CTN-04', 'Registrar de nuevo el mismo correo', 'el mismo aviso (no revela que existe)', hecho2 === hecho ? 'igual' : hecho2, hecho2 === hecho);

  await p.goto(BASE + '/login');
  await p.fill('#email', correo);
  await p.fill('#password', clave);
  await p.click('#b1');
  await p.waitForFunction(() => document.getElementById('err').textContent !== '');
  const pendiente = await p.textContent('#err');
  ver('BE-CTN-05', 'Ingresar con la cuenta pendiente y su clave', 'aviso de aprobación pendiente', pendiente, /pendiente/i.test(pendiente));

  // Aprobación y primer ingreso de la empleada
  const lista = (await api('GET', '/api/admin/users', null, admin.sesion)).json;
  const idEmp = lista.find((u) => u.email === correo).id;
  await api('PUT', `/api/admin/users/${idEmp}`, { active: true }, admin.sesion);
  let emp = await alta(correo, clave);

  // ---------- Cambio de contraseña ----------
  p = await nuevoContexto(emp.sesion);
  await p.goto(BASE + '/');
  await p.waitForSelector('#auth-gate', { state: 'detached' });
  const accesoCuenta = await p.locator('a[href="/account"]').count();
  ver('BE-CTN-06', 'La aplicación enlaza a "Contraseña"', '1 enlace', accesoCuenta, accesoCuenta === 1);
  await p.goto(BASE + '/account');
  await p.fill('#cur', 'no-es-esta');
  await p.fill('#p1', 'nueva-' + clave);
  await p.fill('#p2', 'nueva-' + clave);
  await p.click('#b');
  await p.waitForFunction(() => document.getElementById('err').textContent !== '');
  const mala = await p.textContent('#err');
  ver('BE-CTN-07', 'Cambiar con la contraseña actual equivocada', 'mensaje claro y la sesión sigue abierta', `${mala} | ${new URL(p.url()).pathname}`, /actual/i.test(mala) && p.url().endsWith('/account'));
  await p.fill('#cur', clave);
  await p.fill('#p2', 'distinta-' + clave);
  await p.click('#b');
  const difieren = await p.textContent('#err');
  ver('BE-CTN-08', 'Cambiar con las dos nuevas distintas', 'aviso de que no coinciden', difieren, /no coinciden/i.test(difieren));
  await p.fill('#p2', 'nueva-' + clave);
  await p.click('#b');
  await p.waitForSelector('#done:not(.hidden)');
  ver('BE-CTN-09', 'Cambiar la contraseña', 'aviso "Listo" y la sesión de este navegador sigue válida', await p.textContent('#done'), true);
  await foto(p, 'ctn-09-cambio');
  const sigue = await p.evaluate(async () => (await fetch('/api/auth/me')).status);
  ver('BE-CTN-10', 'La sesión de este navegador después del cambio', '200', sigue, sigue === 200);
  const otra = await api('GET', '/api/auth/me', null, emp.sesion);
  ver('BE-CTN-11', 'La cookie anterior después del cambio', '401', otra.estado, otra.estado === 401);

  // ---------- Guardado con reintento (REG-HAL-09) ----------
  p = await nuevoContexto(admin.sesion);
  await p.goto(BASE + '/#materia-prima');
  await p.waitForSelector('#auth-gate', { state: 'detached' });
  await p.waitForSelector('[data-a="add-m"]');
  let rechazos = 0;
  await p.route('**/api/state', (ruta) => {
    if (ruta.request().method() === 'PUT' && rechazos < 2) { rechazos += 1; return ruta.abort('failed'); }
    return ruta.continue();
  });
  await p.locator('[data-a="add-m"]').first().click();
  await p.locator('[data-f="nombre"]').first().fill('Hilo con red caida');
  await p.locator('[data-f="nombre"]').first().press('Tab');
  await p.waitForFunction(() => /Reintentando/.test(document.getElementById('status').textContent), null, { timeout: 8000 }).catch(() => {});
  const aviso = await p.textContent('#status');
  ver('BE-CTN-12', 'Falla la red al guardar', 'el estado avisa que reintenta (no descarta el cambio)', aviso, /Reintentando/.test(aviso));
  await foto(p, 'ctn-12-reintento');
  await p.waitForFunction(() => /^Guardado$/.test(document.getElementById('status').textContent.trim()), null, { timeout: 20000 }).catch(() => {});
  const final = await p.textContent('#status');
  const servidor = (await api('GET', '/api/state', null, admin.sesion)).json.data || { materiales: [] };
  const guardado = servidor.materiales.some((m) => m.nombre === 'Hilo con red caida');
  ver('BE-CTN-13', 'Vuelve la red', 'el cambio se guarda solo en el servidor', `estado=${final} servidor=${guardado} rechazos=${rechazos}`, /^Guardado$/.test(final.trim()) && guardado);

  // ---------- Permiso por rol en la pantalla (REG-HAL-43) ----------
  await api('PUT', '/api/state', { materiales: [{ id: 'm1', nombre: 'Hilo', unidad: 'm', stock: 1, precio: 1, cantidad: 1 }, { id: 'm2', nombre: 'Dije', unidad: 'u', stock: 1, precio: 1, cantidad: 1 }], productos: [] }, admin.sesion);
  const l2 = await api('POST', '/api/auth/login', { email: correo, password: 'nueva-' + clave });
  // La cuenta ya tiene segundo factor: se usa el siguiente paso del código (el del alta ya se usó).
  const v = await api('POST', '/api/auth/totp/verify', { tmp: l2.json.tmp, code: totp(emp.secreto, 1) });
  p = await nuevoContexto(v.sesion);
  await p.goto(BASE + '/#materia-prima');
  await p.waitForSelector('[data-f="nombre"]');
  const antes = await p.locator('[data-f="nombre"]').count();
  const borrar = p.locator('[data-a="del-m"], [data-a="del"]').first();
  const hayBorrar = await borrar.count();
  if (hayBorrar) {
    await borrar.click();
    await borrar.click().catch(() => {});
    await p.waitForTimeout(1500);
  }
  const estadoSrv = (await api('GET', '/api/state', null, admin.sesion)).json.data.materiales.length;
  const despues = await p.locator('[data-f="nombre"]').count();
  const msj = await p.textContent('#status');
  ver('BE-CTN-14', 'La empleada borra un material desde la pantalla', 'el servidor lo rechaza, la pantalla avisa y vuelve a los datos guardados',
    `botón=${hayBorrar} antes=${antes} despues=${despues} servidor=${estadoSrv} aviso=${msj}`, hayBorrar > 0 && estadoSrv === 2 && despues === 2 && /administrador|No se guardó/i.test(msj));
  await foto(p, 'ctn-14-empleada-borra');

  console.log(`TOTAL | PASA ${cuenta.PASA} | FALLA ${cuenta.FALLA} | DATO ${cuenta.DATO}`);
  await navegador.close();
})().catch((e) => { console.log('ERROR | ' + String(e).slice(0, 300)); process.exit(1); });
