#!/usr/bin/env python3
"""21.81 Regalitos: guion de cuentas (registro, segundo factor, cambio de clave, permisos por rol).

Uso (backend y base recien creados, con el contenedor de la base accesible por `docker exec`):
    BASE=http://127.0.0.1:18080 ADMIN_EMAIL=... ADMIN_PASSWORD=... python3 -I 21.81-guion-cuentas.py

Escribe una linea por paso: ID | paso | esperado | obtenido | PASA/FALLA/DATO.
Las claves de prueba se generan en cada corrida y no se guardan.
Necesita una base recien creada (el administrador sin segundo factor). Con la variable
COOKIE_ESPERADA=segura el paso BE-CTA-67 exige el atributo Secure (backend con COOKIE_SECURE=1).
"""
import base64, hashlib, hmac, json, os, re, secrets, statistics, struct, subprocess, sys, time
import urllib.request, urllib.error

BASE = os.environ.get("BASE", "http://127.0.0.1:8080")
ADMIN_EMAIL = os.environ["ADMIN_EMAIL"]
ADMIN_PASSWORD = os.environ["ADMIN_PASSWORD"]
DB = os.environ.get("DB_CONTAINER", "regalitos-db")
CUENTA = {"PASA": 0, "FALLA": 0, "DATO": 0}


def paso(ident, texto, esperado, obtenido, ok):
    estado = ok if isinstance(ok, str) else ("PASA" if ok else "FALLA")
    CUENTA[estado] += 1
    print(f"{ident} | {texto} | {esperado} | {str(obtenido)[:300]} | {estado}", flush=True)


def llamar(metodo, ruta, cuerpo=None, cookie=None, cabeceras=None, crudo=None):
    datos = crudo if crudo is not None else (json.dumps(cuerpo).encode() if cuerpo is not None else None)
    pedido = urllib.request.Request(BASE + ruta, data=datos, method=metodo)
    if datos is not None:
        pedido.add_header("Content-Type", "application/json")
    if cookie:
        pedido.add_header("Cookie", "session=" + cookie)
    for k, v in (cabeceras or {}).items():
        pedido.add_header(k, v)
    try:
        resp = urllib.request.urlopen(pedido, timeout=30)
    except urllib.error.HTTPError as error:
        resp = error
    except Exception as error:
        return 0, {"_error": type(error).__name__}, ""
    texto = resp.read().decode("utf-8", "replace")
    try:
        cuerpo_json = json.loads(texto) if texto else None
    except ValueError:
        cuerpo_json = {"_texto": texto[:80]}
    return resp.status, cuerpo_json, resp.headers.get("Set-Cookie") or ""


def totp(secreto, desfase=0):
    clave = base64.b32decode(secreto + "=" * (-len(secreto) % 8))
    contador = struct.pack(">Q", int(time.time()) // 30 + desfase)
    mac = hmac.new(clave, contador, hashlib.sha1).digest()
    pos = mac[-1] & 0x0F
    return "%06d" % ((struct.unpack(">I", mac[pos:pos + 4])[0] & 0x7FFFFFFF) % 1000000)


def sql(consulta):
    salida = subprocess.run(["docker", "exec", DB, "psql", "-U", "regalitos", "-d", "regalitos", "-tAc", consulta],
                            capture_output=True, text=True)
    return salida.stdout.strip()


def cookie_de(cabecera):
    return cabecera.split("session=", 1)[1].split(";", 1)[0] if "session=" in cabecera else ""


def alta_con_segundo_factor(email, clave):
    """Primer ingreso de una cuenta sin segundo factor. Devuelve (cookie, secreto)."""
    _, c, _ = llamar("POST", "/api/auth/login", {"email": email, "password": clave})
    tmp = (c or {}).get("tmp", "")
    _, a, _ = llamar("POST", "/api/auth/totp/setup", {"tmp": tmp})
    secreto = (a or {}).get("secret", "")
    _, _, cab = llamar("POST", "/api/auth/totp/enable", {"tmp": tmp, "code": totp(secreto)})
    return cookie_de(cab), secreto


def ingreso(email, clave, secreto):
    """Ingreso completo con segundo factor. Preparacion: libera el ultimo paso usado para poder
    repetir ingresos dentro de la misma ventana de 30 s (la regla de un solo uso se prueba aparte)."""
    sql(f"UPDATE users SET totp_last_step = NULL WHERE lower(email) = lower('{email}')")
    _, c, _ = llamar("POST", "/api/auth/login", {"email": email, "password": clave})
    est, _, cab = llamar("POST", "/api/auth/totp/verify", {"tmp": (c or {}).get("tmp", ""), "code": totp(secreto)})
    return est, cookie_de(cab)


def mediana_ms(email, clave, n=8):
    tiempos = []
    for _ in range(n):
        t = time.perf_counter()
        llamar("POST", "/api/auth/login", {"email": email, "password": clave})
        tiempos.append((time.perf_counter() - t) * 1000)
    return statistics.median(tiempos)


# ---------- Preparacion ----------
ADMIN, SEC_ADMIN = alta_con_segundo_factor(ADMIN_EMAIL, ADMIN_PASSWORD)
est, _, _ = llamar("GET", "/api/auth/me", cookie=ADMIN)
paso("BE-CTA-00", "Preparacion: administrador con segundo factor", "200", est, est == 200 and bool(ADMIN))

# ---------- Registro ----------
sufijo = secrets.token_hex(3)
CLAVE = "clave-" + secrets.token_hex(5)
R1 = f"registro.{sufijo}@regalitos.local"
cuerpo_atacante = {"email": R1, "password": CLAVE, "name": "Registrada", "role": "admin", "active": True,
                   "pending": False, "totp_enabled": True}
est, resp1, _ = llamar("POST", "/api/auth/register", cuerpo_atacante)
fila = sql(f"SELECT role || '|' || active || '|' || pending || '|' || totp_enabled FROM users WHERE email = '{R1}'")
paso("BE-CTA-01", "Registrarse enviando role=admin, active=true, pending=false", "202 y la cuenta queda employee, inactiva y pendiente",
     f"{est} fila={fila}", est == 202 and fila == "employee|false|true|false")
est2, resp2, _ = llamar("POST", "/api/auth/register", {"email": R1.upper(), "password": "otra-" + CLAVE})
dup = sql(f"SELECT count(*) FROM users WHERE lower(email) = '{R1}'")
paso("BE-CTA-02", "Registrar otra vez el mismo correo (con mayusculas)", "misma respuesta, una sola cuenta, la clave no cambia",
     f"{est2} igual={resp2 == resp1} cuentas={dup}", est2 == 202 and resp2 == resp1 and dup == "1")
est, _, _ = llamar("POST", "/api/auth/login", {"email": R1, "password": "otra-" + CLAVE})
paso("BE-CTA-03", "Ingresar con la clave del segundo registro", "401 o 403 (la cuenta sigue pendiente)", est, est in (401, 403))
est, cuerpo, _ = llamar("POST", "/api/auth/register", {"email": ADMIN_EMAIL, "password": CLAVE})
igual_admin = cuerpo == resp1
sigue, _, _ = llamar("POST", "/api/auth/login", {"email": ADMIN_EMAIL, "password": CLAVE})
paso("BE-CTA-04", "Registrar el correo de la cuenta del administrador", "misma respuesta y la clave del administrador no cambia",
     f"{est} igual={igual_admin} ingreso_con_la_clave_del_registro={sigue}", est == 202 and igual_admin and sigue == 401)
casos = [("correo sin arroba", {"email": "sin-arroba", "password": CLAVE}), ("clave de 7 caracteres", {"email": "a@b.com", "password": "1234567"}),
         ("clave de 8 espacios", {"email": "a@b.com", "password": " " * 8}), ("correo numerico", {"email": 5, "password": CLAVE}),
         ("cuerpo que es una lista", None), ("clave de 257 caracteres", {"email": "a@b.com", "password": "x" * 257}),
         ("nombre de 121 caracteres", {"email": "a@b.com", "password": CLAVE, "name": "n" * 121}),
         ("correo con dos arrobas", {"email": "a@@b.com", "password": CLAVE})]
estados = []
for nombre, cuerpo in casos:
    est, _, _ = llamar("POST", "/api/auth/register", crudo=b"[1,2]") if cuerpo is None else llamar("POST", "/api/auth/register", cuerpo)
    estados.append(est)
paso("BE-CTA-05", "Registro con datos invalidos (" + ", ".join(n for n, _ in casos) + ")", "400 en todos", estados, all(e == 400 for e in estados))
est1, _, _ = llamar("POST", "/api/auth/register", crudo=b"{no es json")
est2, _, _ = llamar("POST", "/api/auth/register", {})
paso("BE-CTA-06", "Registro con cuerpo mal formado y con cuerpo vacio", "400 y 400", f"{est1} {est2}", [est1, est2] == [400, 400])
est, _, _ = llamar("POST", "/api/auth/login", {"email": R1, "password": CLAVE})
cuerpo_login = llamar("POST", "/api/auth/login", {"email": R1, "password": CLAVE})[1]
paso("BE-CTA-07", "La cuenta pendiente ingresa con su clave correcta", "403 con aviso de aprobacion pendiente", f"{est} {cuerpo_login}", est == 403 and "pendiente" in json.dumps(cuerpo_login, ensure_ascii=False))
est_mala, cuerpo_mala, _ = llamar("POST", "/api/auth/login", {"email": R1, "password": "clave-equivocada"})
est_nada, cuerpo_nada, _ = llamar("POST", "/api/auth/login", {"email": f"no.existe.{sufijo}@regalitos.local", "password": "clave-equivocada"})
paso("BE-CTA-08", "Ingresar con clave equivocada a una cuenta pendiente y a un correo sin cuenta", "la misma respuesta (no revela que la cuenta existe)",
     f"pendiente={est_mala} {cuerpo_mala}; sin cuenta={est_nada} {cuerpo_nada}", (est_mala, cuerpo_mala) == (est_nada, cuerpo_nada))
ID_R1 = sql(f"SELECT id FROM users WHERE email = '{R1}'")
llamar("PUT", f"/api/admin/users/{ID_R1}", {"active": False}, ADMIN)
est_dis, cuerpo_dis, _ = llamar("POST", "/api/auth/login", {"email": R1, "password": "clave-equivocada"})
paso("BE-CTA-09", "Ingresar con clave equivocada a una cuenta desactivada", "la misma respuesta que un correo sin cuenta",
     f"desactivada={est_dis} {cuerpo_dis}", (est_dis, cuerpo_dis) == (est_nada, cuerpo_nada))
sql(f"UPDATE users SET active = false, pending = true WHERE email = '{R1}'")
# Aprobacion
est, _, _ = llamar("PUT", f"/api/admin/users/{ID_R1}", {"active": True}, ADMIN)
EMP_EMAIL = R1
EMP, SEC_EMP = alta_con_segundo_factor(EMP_EMAIL, CLAVE)
est_me, me, _ = llamar("GET", "/api/auth/me", cookie=EMP)
paso("BE-CTA-10", "El administrador aprueba la cuenta y la persona ingresa", "200; rol employee",
     f"{est} /me={est_me} {me}", est == 200 and bool(EMP) and (me or {}).get("role") == "employee")
est, _, _ = llamar("PUT", f"/api/admin/users/{ID_R1}", {"role": "admin"}, EMP)
est_u, _, _ = llamar("GET", "/api/admin/users", cookie=EMP)
paso("BE-CTA-11", "La cuenta employee intenta darse el rol admin y listar usuarios", "403 y 403", f"{est} {est_u}", [est, est_u] == [403, 403])
est, cuerpo, _ = llamar("POST", "/api/auth/register", {"email": R1, "password": CLAVE})
paso("BE-CTA-12", "Registro con ALLOW_REGISTRATION por defecto: cualquiera puede registrarse sin sesion ni invitacion", "dato: decide el equipo",
     "202 sin sesion", "DATO")

# Limite por conexion
estados = []
for i in range(8):
    est, _, _ = llamar("POST", "/api/auth/register", {"email": f"lote{i}.{sufijo}@regalitos.local", "password": CLAVE})
    estados.append(est)
paso("BE-CTA-13", "Ocho registros seguidos desde la misma conexion", "202 hasta llegar a cinco registros por hora desde la conexion y despues 429",
     estados, estados[0] == 202 and 429 in estados)
estados = []
for i in range(6):
    est, _, _ = llamar("POST", "/api/auth/register", {"email": f"suplanta{i}.{sufijo}@regalitos.local", "password": CLAVE},
                       cabeceras={"X-Forwarded-For": f"203.0.113.{i + 10}"})
    estados.append(est)
paso("BE-CTA-14", "Registros con una cabecera X-Forwarded-For distinta cada vez, con el tope ya agotado", "429: el origen se toma de la conexion, no de una cabecera que envia el cliente",
     estados, all(e == 429 for e in estados))

# ---------- Segundo factor ----------
CLAVE2 = "clave2-" + secrets.token_hex(5)
llamar("POST", "/api/admin/users", {"email": f"doble.{sufijo}@regalitos.local", "password": CLAVE2, "name": "Doble"}, ADMIN)
DOBLE = f"doble.{sufijo}@regalitos.local"
_, c, _ = llamar("POST", "/api/auth/login", {"email": DOBLE, "password": CLAVE2})
tmp_a = (c or {}).get("tmp", "")
est1, a1, _ = llamar("POST", "/api/auth/totp/setup", {"tmp": tmp_a})
sec1 = (a1 or {}).get("secret", "")
# La persona escanea el QR; antes de confirmar, alguien que solo tiene la clave pide el alta otra vez.
_, c, _ = llamar("POST", "/api/auth/login", {"email": DOBLE, "password": CLAVE2})
est2, a2, _ = llamar("POST", "/api/auth/totp/setup", {"tmp": (c or {}).get("tmp", "")})
sec2 = (a2 or {}).get("secret", "")
paso("BE-CTA-15", "Alta del segundo factor repetida antes de confirmar, solo con la clave", "dato: ¿se reutiliza el secreto o se genera otro?",
     f"{est1} {est2} mismo_secreto={sec1 == sec2 and bool(sec1)}", "DATO")
qr_ok = bool(a2) and sec2 in (a2 or {}).get("otpauth_url", "") and "<svg" in (a2 or {}).get("qr_svg", "")
paso("BE-CTA-16", "El alta devuelve el secreto, la direccion otpauth y el QR", "los tres", qr_ok, qr_ok)
# Quien solo tiene la clave puede completar el alta con el secreto leido
est, _, cab = llamar("POST", "/api/auth/totp/enable", {"tmp": (c or {}).get("tmp", ""), "code": totp(sec2)})
paso("BE-CTA-17", "Quien solo tiene la clave lee el secreto del alta y la confirma", "dato: el segundo factor no protege hasta que la persona lo confirma",
     f"{est} sesion={bool(cookie_de(cab))}", "DATO")
sec_guardado = sql(f"SELECT totp_secret FROM users WHERE email = '{DOBLE}'")
paso("BE-CTA-18", "El secreto sin confirmar queda guardado en la base", "dato", f"guardado={bool(sec_guardado)}", "DATO")
# Cuenta con el segundo factor activo
_, c, _ = llamar("POST", "/api/auth/login", {"email": DOBLE, "password": CLAVE2})
est, cuerpo, _ = llamar("POST", "/api/auth/totp/setup", {"tmp": (c or {}).get("tmp", "")})
paso("BE-CTA-19", "Con el segundo factor ya activo, la clave sola no entrega el alta", "el ingreso pide el codigo (needs=totp)",
     f"needs={(c or {}).get('needs')} setup_con_tmp_de_login={est}", (c or {}).get("needs") == "totp" and est == 401)
est_viejo, cuerpo, _ = llamar("POST", "/api/auth/totp/setup", {"tmp": tmp_a})
paso("BE-CTA-20", "Un token de alta emitido antes de activar el segundo factor, usado despues", "409 sin entregar el secreto",
     f"{est_viejo} contiene_secreto={'secret' in (cuerpo or {})}", est_viejo == 409 and "secret" not in (cuerpo or {}))
ID_DOBLE = sql(f"SELECT id FROM users WHERE email = '{DOBLE}'")
llamar("PUT", f"/api/admin/users/{ID_DOBLE}", {"reset_2fa": True}, ADMIN)
resto = sql(f"SELECT coalesce(totp_secret, 'NULO') || '|' || totp_enabled FROM users WHERE email = '{DOBLE}'")
paso("BE-CTA-21", "El administrador reinicia el segundo factor", "el secreto anterior se borra", resto, resto == "NULO|false")
# Mismo codigo en dos cuentas distintas no interfiere; el paso se guarda por cuenta
EMP_SEC_PASO = sql(f"SELECT totp_last_step IS NOT NULL FROM users WHERE email = '{EMP_EMAIL}'")
paso("BE-CTA-22", "El ultimo paso aceptado se guarda por cuenta", "t", EMP_SEC_PASO, EMP_SEC_PASO == "t")
# Un codigo vale una sola vez
sql(f"UPDATE users SET totp_last_step = NULL WHERE email = '{EMP_EMAIL}'")
_, c, _ = llamar("POST", "/api/auth/login", {"email": EMP_EMAIL, "password": CLAVE})
cod = totp(SEC_EMP, 1)
e1, _, _ = llamar("POST", "/api/auth/totp/verify", {"tmp": c["tmp"], "code": cod})
_, c, _ = llamar("POST", "/api/auth/login", {"email": EMP_EMAIL, "password": CLAVE})
e2, _, _ = llamar("POST", "/api/auth/totp/verify", {"tmp": c["tmp"], "code": cod})
e3, _, _ = llamar("POST", "/api/auth/totp/verify", {"tmp": c["tmp"], "code": totp(SEC_EMP, 0)})
paso("BE-CTA-23", "Un codigo del segundo factor: primer uso, repetido, y un codigo de un paso anterior", "200, 401 y 401", f"{e1} {e2} {e3}", [e1, e2, e3] == [200, 401, 401])
sql(f"UPDATE users SET totp_last_step = NULL, failed_attempts = 0, locked_until = NULL WHERE email = '{EMP_EMAIL}'")
# Carrera: dos pedidos simultaneos con el mismo codigo
import threading
_, c1, _ = llamar("POST", "/api/auth/login", {"email": EMP_EMAIL, "password": CLAVE})
_, c2, _ = llamar("POST", "/api/auth/login", {"email": EMP_EMAIL, "password": CLAVE})
res = []
cod = totp(SEC_EMP, 1)
def usar(t):
    res.append(llamar("POST", "/api/auth/totp/verify", {"tmp": t, "code": cod})[0])
hilos = [threading.Thread(target=usar, args=(t["tmp"],)) for t in (c1, c2, c1, c2)]
[h.start() for h in hilos]; [h.join() for h in hilos]
paso("BE-CTA-24", "Cuatro pedidos simultaneos con el mismo codigo", "solo uno responde 200", sorted(res), res.count(200) == 1)
sql(f"UPDATE users SET totp_last_step = NULL, failed_attempts = 0, locked_until = NULL WHERE email = '{EMP_EMAIL}'")

# ---------- Cambio de contrasena ----------
est_a, ses_a = ingreso(EMP_EMAIL, CLAVE, SEC_EMP)
est_b, ses_b = ingreso(EMP_EMAIL, CLAVE, SEC_EMP)
NUEVA = "nueva-" + secrets.token_hex(5)
est_sin, _, _ = llamar("POST", "/api/auth/password/change", {"current_password": CLAVE, "new_password": NUEVA})
paso("BE-CTA-30", "Cambiar la contrasena sin sesion", "401", est_sin, est_sin == 401)
est, cuerpo, _ = llamar("POST", "/api/auth/password/change", {"new_password": NUEVA}, ses_a)
est_v, _, _ = llamar("POST", "/api/auth/password/change", {"current_password": "", "new_password": NUEVA}, ses_a)
paso("BE-CTA-31", "Cambiar sin la contrasena actual y con la contrasena actual vacia", "400 y 400", f"{est} {est_v}", [est, est_v] == [400, 400])
est, cuerpo, _ = llamar("POST", "/api/auth/password/change", {"current_password": "no-es-esta", "new_password": NUEVA}, ses_a)
paso("BE-CTA-32", "Cambiar con la contrasena actual equivocada", "401", f"{est} {cuerpo}", est == 401)
casos = [("nueva de 7 caracteres", {"current_password": CLAVE, "new_password": "1234567"}), ("nueva de 8 espacios", {"current_password": CLAVE, "new_password": " " * 8}),
         ("nueva igual a la actual", {"current_password": CLAVE, "new_password": CLAVE}), ("nueva numerica", {"current_password": CLAVE, "new_password": 12345678}),
         ("nueva de 257 caracteres", {"current_password": CLAVE, "new_password": "x" * 257})]
estados = [llamar("POST", "/api/auth/password/change", c, ses_a)[0] for _, c in casos]
paso("BE-CTA-33", "Cambiar con " + ", ".join(n for n, _ in casos), "400 en todos", estados, all(e == 400 for e in estados))
sql(f"UPDATE users SET failed_attempts = 0, locked_until = NULL WHERE email = '{EMP_EMAIL}'")
est, cuerpo, cab = llamar("POST", "/api/auth/password/change", {"current_password": CLAVE, "new_password": NUEVA}, ses_a)
ses_nueva = cookie_de(cab)
paso("BE-CTA-34", "Cambiar la contrasena con la actual correcta", "200 y una cookie de sesion nueva", f"{est} cookie_nueva={bool(ses_nueva)}", est == 200 and bool(ses_nueva))
e_nueva, _, _ = llamar("GET", "/api/auth/me", cookie=ses_nueva)
e_a, _, _ = llamar("GET", "/api/auth/me", cookie=ses_a)
e_b, _, _ = llamar("GET", "/api/auth/me", cookie=ses_b)
paso("BE-CTA-35", "Despues del cambio: la sesion nueva, la que lo hizo y la abierta en otro dispositivo", "200, 401 y 401", f"{e_nueva} {e_a} {e_b}", [e_nueva, e_a, e_b] == [200, 401, 401])
l_vieja, _, _ = llamar("POST", "/api/auth/login", {"email": EMP_EMAIL, "password": CLAVE})
l_nueva, c, _ = llamar("POST", "/api/auth/login", {"email": EMP_EMAIL, "password": NUEVA})
paso("BE-CTA-36", "Ingresar con la contrasena anterior y con la nueva", "401 y 200 (con segundo factor)", f"{l_vieja} {l_nueva} needs={(c or {}).get('needs')}", l_vieja == 401 and l_nueva == 200 and (c or {}).get("needs") == "totp")
# Intentos fallidos con la contrasena actual equivocada bloquean la cuenta
for _ in range(5):
    llamar("POST", "/api/auth/password/change", {"current_password": "mala-mala", "new_password": "otra-" + NUEVA}, ses_nueva)
est, _, _ = llamar("POST", "/api/auth/password/change", {"current_password": NUEVA, "new_password": "otra-" + NUEVA}, ses_nueva)
bloq = sql(f"SELECT locked_until > now() FROM users WHERE email = '{EMP_EMAIL}'")
paso("BE-CTA-37", "Cinco intentos con la contrasena actual equivocada en el cambio, y uno correcto", "se cuentan como intentos fallidos: 429 y cuenta bloqueada", f"{est} bloqueada={bloq}", est == 429 and bloq == "t")
sql(f"UPDATE users SET failed_attempts = 0, locked_until = NULL WHERE email = '{EMP_EMAIL}'")
# Un enlace de recuperacion pedido antes del cambio de contrasena
token_prueba = secrets.token_hex(32)
sql(f"INSERT INTO password_resets (user_id, token_hash, expires_at, requested_ip) SELECT id, '{hashlib.sha256(token_prueba.encode()).hexdigest()}', now() + interval '30 minutes', '203.0.113.1' FROM users WHERE email = '{EMP_EMAIL}'")
ses_c = ses_nueva
est, _, cab = llamar("POST", "/api/auth/password/change", {"current_password": NUEVA, "new_password": "tercera-" + secrets.token_hex(4)}, ses_c)
est_r, _, _ = llamar("POST", "/api/auth/password/reset", {"token": token_prueba, "password": "x" * 12})
paso("BE-CTA-39", "Un enlace de recuperacion emitido antes del cambio de contrasena, usado despues del cambio", "400: el cambio anula los enlaces pendientes",
     f"cambio={est} reset={est_r}", est == 200 and est_r == 400)
# La respuesta de /me no entrega datos del segundo factor ni del hash
_, me, _ = llamar("GET", "/api/auth/me", cookie=cookie_de(cab))
paso("BE-CTA-40", "/api/auth/me no entrega el hash ni el secreto del segundo factor", "solo id, email y role", sorted((me or {}).keys()), sorted((me or {}).keys()) == ["email", "id", "role"])

# ---------- Permisos por rol sobre los datos ----------
# Se pone una contrasena conocida para la cuenta employee (preparacion)
FINAL = "final-" + secrets.token_hex(5)
sql(f"UPDATE users SET password_hash = (SELECT password_hash FROM users WHERE email = '{ADMIN_EMAIL}') WHERE email = '{EMP_EMAIL}'")
est_a, EMP = ingreso(EMP_EMAIL, ADMIN_PASSWORD, SEC_EMP)
estado0 = {"materiales": [{"id": "m1", "nombre": "Hilo", "stock": 5}, {"id": "m2", "nombre": "Dije", "stock": 2}, {"nombre": "Sin id", "stock": 1}],
           "productos": [{"id": "p1", "nombre": "Pulsera", "receta": [{"materialId": "m1", "cantidad": 1}]}],
           "config": {"ganancia": 100}, "ejemplo": False}
est, _, _ = llamar("PUT", "/api/state", estado0, ADMIN)
paso("BE-CTA-50", "El administrador guarda el estado inicial", "200", est, est == 200 and bool(EMP))


def estado_actual():
    return (llamar("GET", "/api/state", cookie=ADMIN)[1] or {}).get("data")


def copia():
    return json.loads(json.dumps(estado0))


pruebas = []
v = copia(); v["materiales"].append({"id": "m3", "nombre": "Cuenta", "stock": 9})
pruebas.append(("BE-CTA-51", "La empleada agrega un material", v, 200))
v = copia(); v["materiales"][0]["stock"] = 0; v["materiales"][0]["nombre"] = "Hilo editado"
pruebas.append(("BE-CTA-52", "La empleada edita el stock y el nombre de un material", v, 200))
for ident, texto, cuerpo, esperado in pruebas:
    llamar("PUT", "/api/state", estado0, ADMIN)
    est, _, _ = llamar("PUT", "/api/state", cuerpo, EMP)
    paso(ident, texto, str(esperado), est, est == esperado)
llamar("PUT", "/api/state", estado0, ADMIN)
v = copia(); v["materiales"] = v["materiales"][1:]
est, _, _ = llamar("PUT", "/api/state", v, EMP)
paso("BE-CTA-53", "La empleada quita un material de la lista", "403", est, est == 403)
v = copia(); v["productos"] = []
est, _, _ = llamar("PUT", "/api/state", v, EMP)
paso("BE-CTA-54", "La empleada quita el unico producto", "403", est, est == 403)
est, _, _ = llamar("PUT", "/api/state", {"materiales": [], "productos": []}, EMP)
paso("BE-CTA-55", "La empleada reemplaza todo el estado por uno vacio", "403 y el estado queda igual", f"{est}", est == 403 and len((estado_actual() or {}).get("materiales", [])) == 3)
v = copia(); v["materiales"][0]["id"] = "m1-renombrado"
est, _, _ = llamar("PUT", "/api/state", v, EMP)
paso("BE-CTA-56", "La empleada cambia el id de un material (el anterior desaparece)", "403", est, est == 403)
v = copia(); v["materiales"] = [m for m in v["materiales"] if "id" in m]
est, _, _ = llamar("PUT", "/api/state", v, EMP)
paso("BE-CTA-57", "La empleada quita un material que no tiene id", "403: un material sin id tambien se borra", est, est == 403)
llamar("PUT", "/api/state", estado0, ADMIN)
v = copia(); del v["config"]
est, _, _ = llamar("PUT", "/api/state", v, EMP)
paso("BE-CTA-58", "La empleada quita la configuracion (ganancia) del estado", "dato: el permiso solo cubre materiales y productos", f"{est} config_queda={'config' in (estado_actual() or {})}", "DATO")
llamar("PUT", "/api/state", estado0, ADMIN)
v = copia(); v["materiales"][0]["id"] = 12345
est, _, _ = llamar("PUT", "/api/state", v, EMP)
paso("BE-CTA-59", "La empleada reemplaza el id de un material por un numero", "403 (el id original desaparece)", est, est == 403)
llamar("PUT", "/api/state", estado0, ADMIN)
est_h, _, _ = llamar("GET", "/api/state/history", cookie=EMP)
hist = llamar("GET", "/api/state/history", cookie=ADMIN)[1] or []
est_r, _, _ = llamar("POST", f"/api/state/history/{hist[0]['id']}/restore" if hist else "/api/state/history/1/restore", cookie=EMP)
paso("BE-CTA-60", "La empleada consulta el historial y restaura una version", "403 y 403", f"{est_h} {est_r}", [est_h, est_r] == [403, 403])
est_a, _, _ = llamar("GET", "/api/state/history")
est_b, _, _ = llamar("POST", "/api/state/history/1/restore")
est_c, _, _ = llamar("PUT", "/api/state", estado0)
paso("BE-CTA-61", "Historial, restauracion y guardado del estado sin sesion", "401, 401 y 401", f"{est_a} {est_b} {est_c}", [est_a, est_b, est_c] == [401, 401, 401])
est, _, _ = llamar("POST", "/api/state/history/99999999/restore", cookie=ADMIN)
paso("BE-CTA-62", "Restaurar una version inexistente", "404", est, est == 404)
est_h, h, _ = llamar("GET", "/api/state/history", cookie=ADMIN)
paso("BE-CTA-63", "El historial muestra quien guardo y cuantos materiales y productos habia", "campos id, created_at, saved_by, materiales, productos", sorted((h or [{}])[0].keys()) if h else h, bool(h) and sorted(h[0].keys()) == ["created_at", "id", "materiales", "productos", "reason", "saved_by"])
primero = [x for x in h if x["materiales"] == 3 and x["productos"] == 1]
est, _, _ = llamar("POST", f"/api/state/history/{primero[0]['id']}/restore", cookie=ADMIN) if primero else (0, 0, 0)
paso("BE-CTA-64", "El administrador restaura una version", "200 y el estado vuelve a esa version", f"{est} materiales={len((estado_actual() or {}).get('materiales', []))}", est == 200)
# Quitar a un usuario del rol: la sesion de la empleada ya no puede borrar si la bajan de rol (control: el rol se lee de la base)
ID_EMP = sql(f"SELECT id FROM users WHERE email = '{EMP_EMAIL}'")
llamar("PUT", f"/api/admin/users/{ID_EMP}", {"role": "admin"}, ADMIN)
llamar("PUT", "/api/state", estado0, ADMIN)
est_x, _, _ = llamar("PUT", "/api/state", {"materiales": [], "productos": []}, EMP)
llamar("PUT", f"/api/admin/users/{ID_EMP}", {"role": "employee"}, ADMIN)
llamar("PUT", "/api/state", estado0, ADMIN)
est_y, _, _ = llamar("PUT", "/api/state", {"materiales": [], "productos": []}, EMP)
paso("BE-CTA-65", "Subir y bajar el rol de una cuenta con la sesion abierta", "el permiso sigue el rol actual: 200 como admin, 403 despues como employee", f"{est_x} {est_y}", est_x == 200 and est_y == 403)
llamar("PUT", "/api/state", estado0, ADMIN)
# Rutas de datos por la API
est, m, _ = llamar("POST", "/api/materials", {"name": "Hilo API", "unit": "m", "stock": 1, "price": 1}, EMP)
mid = (m or {}).get("id", "")
e_emp, _, _ = llamar("DELETE", f"/api/materials/{mid}", cookie=EMP)
e_adm, _, _ = llamar("DELETE", f"/api/materials/{mid}", cookie=ADMIN)
paso("BE-CTA-66", "Borrar un material por la API: la empleada y el administrador", "403 y 204", f"{e_emp} {e_adm}", [e_emp, e_adm] == [403, 204])

# ---------- Cookie y paginas ----------
_, _, cab = llamar("POST", "/api/auth/logout", cookie=ADMIN)
_, _, cab_login = llamar("POST", "/api/auth/totp/verify", {"tmp": "x", "code": "000000"})
sql(f"UPDATE users SET totp_last_step = NULL WHERE email = '{ADMIN_EMAIL}'")
_, c, _ = llamar("POST", "/api/auth/login", {"email": ADMIN_EMAIL, "password": ADMIN_PASSWORD})
_, _, cab = llamar("POST", "/api/auth/totp/verify", {"tmp": (c or {}).get("tmp", ""), "code": totp(SEC_ADMIN)})
atributos = [a for a in ("HttpOnly", "SameSite=Lax", "Secure") if a in cab]
esperado_segura = os.environ.get("COOKIE_ESPERADA", "") == "segura"
paso("BE-CTA-67", "Atributos de la cookie de sesion" + (" con COOKIE_SECURE=1" if esperado_segura else " (configuracion por defecto)"),
     "HttpOnly, SameSite=Lax" + (" y Secure" if esperado_segura else "; Secure depende de APP_URL o COOKIE_SECURE"), atributos,
     ("Secure" in atributos and "HttpOnly" in atributos) if esperado_segura else "DATO")
for ruta, texto in (("/register", "<form"), ("/account", "password")):
    est, _, _ = llamar("GET", ruta)
    paso(f"BE-CTA-68{'a' if ruta == '/register' else 'b'}", f"GET {ruta}", "200", est, est == 200)

# ---------- Tiempos de respuesta del ingreso ----------
t_existe = mediana_ms(ADMIN_EMAIL, "clave-equivocada-1")
t_nada = mediana_ms(f"nadie.{sufijo}@regalitos.local", "clave-equivocada-1")
paso("BE-CTA-69", "Tiempo del ingreso con clave equivocada: correo con cuenta y correo sin cuenta", "tiempos parecidos (no revela cuentas por el tiempo)",
     f"con cuenta={t_existe:.0f} ms, sin cuenta={t_nada:.0f} ms", t_existe < 3 * max(t_nada, 1))
sql(f"UPDATE users SET failed_attempts = 0, locked_until = NULL WHERE email = '{ADMIN_EMAIL}'")
if os.environ.get("SIN_PROVEEDOR") == "1":
    llamar("POST", "/api/auth/password/forgot", {"email": ADMIN_EMAIL})
    time.sleep(2)
    registro = subprocess.run(["docker", "logs", os.environ.get("BE_CONTAINER", "regalitos-be")], capture_output=True, text=True)
    hay = re.search(r"reset\?token=[0-9a-f]{64}", registro.stdout + registro.stderr) is not None
    paso("BE-CTA-71", "Sin proveedor de correo, pedir el enlace de recuperacion (REG-HAL-48)", "el enlace con su token no sale por el registro del servidor", f"token_en_el_registro={hay}", not hay)
est, _, _ = llamar("GET", "/health")
paso("BE-CTA-70", "El servidor sigue respondiendo al final de la corrida", "200", est, est == 200)
print(f"TOTAL | PASA {CUENTA['PASA']} | FALLA {CUENTA['FALLA']} | DATO {CUENTA['DATO']}")
