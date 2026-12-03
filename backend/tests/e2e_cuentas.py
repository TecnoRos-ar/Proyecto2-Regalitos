#!/usr/bin/env python3
"""Pruebas de punta a punta: registro, login simple, bloqueo por
cuenta y conexión, cambio de contraseña, permisos por rol sobre /api/state, historial y cookie.

Uso (backend recién levantado sobre una base vacía, con COOKIE_SECURE=1, TRUST_PROXY=1 y
MAIL_PROVIDER=log, guardando su salida en SERVER_LOG):
    BASE=http://127.0.0.1:8080 ADMIN_EMAIL=... ADMIN_PASSWORD=... SERVER_LOG=/ruta/salida.log \
      python3 -I tests/e2e_cuentas.py
Sale con código 1 si falla algún paso.
"""
import json, os, re, secrets, sys, time
import urllib.request, urllib.error

BASE = os.environ.get("BASE", "http://127.0.0.1:8080")
ADMIN_EMAIL = os.environ["ADMIN_EMAIL"]
ADMIN_PASSWORD = os.environ["ADMIN_PASSWORD"]
SERVER_LOG = os.environ["SERVER_LOG"]
FALLAS = []


def paso(nombre, ok, detalle=""):
    print(("PASA " if ok else "FALLA") + f" | {nombre}" + (f" | {detalle}" if not ok else ""), flush=True)
    if not ok:
        FALLAS.append(nombre)


def llamar(metodo, ruta, cuerpo=None, cookie=None, headers=None):
    datos = json.dumps(cuerpo).encode() if cuerpo is not None else None
    req = urllib.request.Request(BASE + ruta, data=datos, method=metodo)
    if datos is not None:
        req.add_header("Content-Type", "application/json")
    if cookie:
        req.add_header("Cookie", "session=" + cookie)
    for k, v in (headers or {}).items():
        req.add_header(k, v)
    try:
        r = urllib.request.urlopen(req, timeout=30)
    except urllib.error.HTTPError as e:
        r = e
    texto = r.read().decode("utf-8", "replace")
    try:
        cuerpo = json.loads(texto) if texto else None
    except ValueError:
        cuerpo = texto
    return r.status, cuerpo, r.headers.get("Set-Cookie", "")


def cookie_de(set_cookie):
    return set_cookie.split(";")[0].split("=", 1)[1] if set_cookie.startswith("session=") else ""


def ultimo_enlace(ruta, desde=0):
    """Último enlace /ruta?token=... que el servidor escribió (MAIL_PROVIDER=log)."""
    for _ in range(10):
        with open(SERVER_LOG, encoding="utf-8", errors="replace") as f:
            f.seek(desde)
            hallados = re.findall(r"/" + ruta + r"\?token=([0-9a-f]{64})", f.read())
        if hallados:
            return hallados[-1]
        time.sleep(0.2)
    return None


def tam_log():
    return os.path.getsize(SERVER_LOG)


def entrar(email, clave, ip=None):
    st, b, sc = llamar("POST", "/api/auth/login", {"email": email, "password": clave},
                       headers={"X-Forwarded-For": ip} if ip else None)
    return st, b, cookie_de(sc), sc


# ---------- admin: login simple con correo y contraseña ----------
st, b, ADM, sc = entrar(ADMIN_EMAIL, ADMIN_PASSWORD)
paso("El admin entra solo con correo y contraseña", st == 200 and ADM and b["user"]["role"] == "admin", f"{st} {b}")
paso("En el primer ingreso recibe su código de recuperación", re.fullmatch(r"[A-Z2-9]{4}(-[A-Z2-9]{4}){3}", b.get("recovery_code", "")), b)
st, b, _, _ = entrar(ADMIN_EMAIL, ADMIN_PASSWORD)
paso("En los ingresos siguientes ya no se muestra", st == 200 and "recovery_code" not in b, b)
st, o, _ = llamar("GET", "/api/auth/options")
paso("/api/auth/options dice si hay correo (sin correo real: false)", st == 200 and o == {"mail": False}, o)
paso("Cookie de sesión con HttpOnly, SameSite y Secure (REG-HAL-41)",
     all(a in sc for a in ("HttpOnly", "SameSite=Lax", "Secure")), sc)
for ruta in ("/api/auth/totp/setup", "/api/auth/totp/verify", "/api/auth/totp/enable"):
    paso(f"Ya no existe {ruta} (sin 2FA, REG-HAL-56)", llamar("POST", ruta, {"tmp": "x"})[0] == 404)

# ---------- registro: la cuenta se usa apenas se crea ----------
suf = secrets.token_hex(3)
EMAIL = f"Nueva.{suf}@Ejemplo.com"
CLAVE = "clave-" + secrets.token_hex(4)
for nombre, cuerpo, esperado in [
    ("Registro con correo inválido", {"email": "sin-arroba", "password": CLAVE}, 400),
    ("Registro con contraseña corta", {"email": "a@b.com", "password": "corta"}, 400),
    ("Registro con contraseña de espacios", {"email": "a@b.com", "password": " " * 10}, 400),
    ("Registro con correo numérico", {"email": 5, "password": CLAVE}, 400),
]:
    st, b, _ = llamar("POST", "/api/auth/register", cuerpo)
    paso(nombre + f" → {esperado}", st == esperado, f"{st} {b}")
desde = tam_log()
st, b, _ = llamar("POST", "/api/auth/register", {"email": EMAIL, "password": CLAVE, "name": "Nueva"})
paso("Registro válido → 202", st == 202, f"{st} {b}")
time.sleep(1)
paso("El registro no manda ningún correo de confirmación", ultimo_enlace("verify", desde) is None)
st2, b2, _ = llamar("POST", "/api/auth/register", {"email": EMAIL.lower(), "password": "otra-clave-123"})
paso("Registro repetido responde igual (no revela cuentas)", st2 == 202 and b2 == b, f"{st2} {b2}")
paso("Ya no existe /api/auth/verify", llamar("POST", "/api/auth/verify", {"token": "a" * 64})[0] == 404)

_, usuarios, _ = llamar("GET", "/api/admin/users", cookie=ADM)
nueva = [u for u in usuarios if u["email"] == EMAIL.lower()]
paso("El admin ve una sola cuenta nueva, activa y employee",
     len(nueva) == 1 and nueva[0]["active"] and nueva[0]["role"] == "employee", nueva)
st, b, EMP, _ = entrar(EMAIL.upper(), CLAVE)
paso("La cuenta nueva entra enseguida (sin confirmar el correo)", st == 200 and EMP, f"{st} {b}")
CODIGO = b.get("recovery_code")
paso("La cuenta nueva recibe su código de recuperación al entrar", bool(CODIGO), b)
paso("El registro repetido no cambió la contraseña", entrar(EMAIL, "otra-clave-123")[0] == 401)
st, me, _ = llamar("GET", "/api/auth/me", cookie=EMP)
paso("/api/auth/me de la cuenta nueva", st == 200 and me["role"] == "employee", f"{st} {me}")

# ---------- intentos fallidos por cuenta y conexión (REG-HAL-58) ----------
ATACANTE, DUENO = "203.0.113.7", "198.51.100.20"
for _ in range(5):
    entrar(EMAIL, "probando-claves", ip=ATACANTE)
st, b, _, _ = entrar(EMAIL, CLAVE, ip=ATACANTE)
paso("Tras 5 fallos, esa conexión queda frenada aunque acierte (429)", st == 429, f"{st} {b}")
st, b, ck, _ = entrar(EMAIL, CLAVE, ip=DUENO)
paso("El dueño entra desde su conexión: un tercero no le bloquea la cuenta", st == 200 and ck, f"{st} {b}")
st, b, _, _ = entrar(ADMIN_EMAIL, ADMIN_PASSWORD, ip=ATACANTE)
paso("La conexión frenada para una cuenta puede entrar a la suya", st == 200, f"{st} {b}")

# ---------- cambio de contraseña ----------
_, _, EMP_OTRA, _ = entrar(EMAIL, CLAVE)  # otra sesión abierta de la misma cuenta
NUEVA = "nueva-" + secrets.token_hex(4)
casos = [
    ("Cambio sin sesión → 401", None, {"current_password": CLAVE, "new_password": NUEVA}, 401),
    ("Cambio con contraseña actual errónea → 401", EMP, {"current_password": "mala-mala", "new_password": NUEVA}, 401),
    ("Cambio con contraseña nueva corta → 400", EMP, {"current_password": CLAVE, "new_password": "corta"}, 400),
    ("Cambio con contraseña nueva igual → 400", EMP, {"current_password": CLAVE, "new_password": CLAVE}, 400),
    ("Cambio con tipo inválido → 400", EMP, {"current_password": CLAVE, "new_password": 12345678}, 400),
]
for nombre, ck, cuerpo, esp in casos:
    st, b, _ = llamar("POST", "/api/auth/password/change", cuerpo, cookie=ck)
    paso(nombre, st == esp, f"{st} {b}")
st, b, sc = llamar("POST", "/api/auth/password/change", {"current_password": CLAVE, "new_password": NUEVA}, cookie=EMP)
EMP2 = cookie_de(sc)
paso("Cambio de contraseña válido → 200 con cookie nueva", st == 200 and EMP2, f"{st} {b}")
paso("La sesión nueva sigue funcionando", llamar("GET", "/api/auth/me", cookie=EMP2)[0] == 200)
paso("La sesión vieja de este navegador queda cerrada", llamar("GET", "/api/auth/me", cookie=EMP)[0] == 401)
paso("La sesión en otro dispositivo queda cerrada", llamar("GET", "/api/auth/me", cookie=EMP_OTRA)[0] == 401)
paso("Login con la contraseña vieja → 401", entrar(EMAIL, CLAVE)[0] == 401)
paso("Login con la contraseña nueva → 200", entrar(EMAIL, NUEVA)[0] == 200)
EMP = EMP2

# ---------- recuperar la contraseña ----------
desde = tam_log()
st, b, _ = llamar("POST", "/api/auth/password/forgot", {"email": EMAIL})
paso("Pedir el enlace de recuperación → 200", st == 200, f"{st} {b}")
RT = ultimo_enlace("reset", desde)
paso("Llega el enlace de recuperación", bool(RT))
OTRA = "otra-" + secrets.token_hex(4)
st, b, _ = llamar("POST", "/api/auth/password/reset", {"token": RT, "password": OTRA})
paso("Elegir la contraseña nueva con el enlace → 200", st == 200, f"{st} {b}")
paso("El enlace de recuperación no sirve dos veces", llamar("POST", "/api/auth/password/reset", {"token": RT, "password": OTRA + "x"})[0] == 400)
paso("Entra con la contraseña recuperada", entrar(EMAIL, OTRA)[0] == 200)
paso("La sesión anterior a la recuperación quedó cerrada", llamar("GET", "/api/auth/me", cookie=EMP)[0] == 401)
_, _, EMP, _ = entrar(EMAIL, OTRA)
NUEVA = OTRA

# ---------- recuperar con el código personal (sin correo) ----------
REC = "/api/auth/password/recover"
CON_CODIGO = "concodigo-" + secrets.token_hex(3)
paso("Código equivocado → 400", llamar("POST", REC, {"email": EMAIL, "code": "AAAA-BBBB-CCCC-DDDD", "password": CON_CODIGO})[0] == 400)
paso("Correo inexistente → 400 con el mismo mensaje",
     llamar("POST", REC, {"email": "nadie@ejemplo.com", "code": CODIGO, "password": CON_CODIGO})[1] ==
     llamar("POST", REC, {"email": EMAIL, "code": "AAAA-BBBB-CCCC-DDDD", "password": CON_CODIGO})[1])
paso("Contraseña nueva corta → 400", llamar("POST", REC, {"email": EMAIL, "code": CODIGO, "password": "corta"})[0] == 400)
st, b, _ = llamar("POST", REC, {"email": EMAIL.upper(), "code": CODIGO.lower().replace("-", " "), "password": CON_CODIGO})
paso("Con el código correcto (minúsculas, espacios) cambia la contraseña", st == 200, f"{st} {b}")
paso("La sesión anterior queda cerrada", llamar("GET", "/api/auth/me", cookie=EMP)[0] == 401)
paso("El código sirve una sola vez", llamar("POST", REC, {"email": EMAIL, "code": CODIGO, "password": CON_CODIGO + "x"})[0] == 400)
st, b, EMP, _ = entrar(EMAIL, CON_CODIGO)
paso("Entra con la contraseña nueva y recibe un código nuevo", st == 200 and b.get("recovery_code") and b["recovery_code"] != CODIGO, b)
CODIGO = b.get("recovery_code")
NUEVA = CON_CODIGO

# ---------- generar un código nuevo desde la cuenta ----------
paso("Generar código sin sesión → 401", llamar("POST", "/api/auth/recovery-code", {"current_password": NUEVA})[0] == 401)
paso("Generar código con contraseña errónea → 401", llamar("POST", "/api/auth/recovery-code", {"current_password": "mala-mala"}, cookie=EMP)[0] == 401)
st, b, _ = llamar("POST", "/api/auth/recovery-code", {"current_password": NUEVA}, cookie=EMP)
paso("Generar código nuevo → 200", st == 200 and b.get("recovery_code") and b["recovery_code"] != CODIGO, b)
paso("El código anterior deja de servir", llamar("POST", REC, {"email": EMAIL, "code": CODIGO, "password": "otra-mas-123"})[0] == 400)
CODIGO = b["recovery_code"]

# ---------- intentos con el código: por cuenta y conexión ----------
for _ in range(5):
    llamar("POST", REC, {"email": EMAIL, "code": "AAAA-BBBB-CCCC-DDDD", "password": "otra-mas-123"}, headers={"X-Forwarded-For": "203.0.113.9"})
st, _, _ = llamar("POST", REC, {"email": EMAIL, "code": CODIGO, "password": "otra-mas-123"}, headers={"X-Forwarded-For": "203.0.113.9"})
paso("Tras 5 códigos erróneos esa conexión espera (429)", st == 429, st)

# ---------- enlace del admin (sin correo) ----------
_, usuarios, _ = llamar("GET", "/api/admin/users", cookie=ADM)
uid = [u for u in usuarios if u["email"] == EMAIL.lower()][0]["id"]
paso("Un employee no puede crear enlaces → 403", llamar("POST", f"/api/admin/users/{uid}/reset-link", cookie=EMP)[0] == 403)
st, b, _ = llamar("POST", f"/api/admin/users/{uid}/reset-link", cookie=ADM)
paso("El admin crea el enlace (24 h)", st == 200 and "/reset?token=" in b.get("link", "") and b.get("hours") == 24, b)
TOK = b["link"].split("token=")[1]
DEL_ADMIN = "deladmin-" + secrets.token_hex(3)
paso("Con el enlace del admin se elige la contraseña", llamar("POST", "/api/auth/password/reset", {"token": TOK, "password": DEL_ADMIN})[0] == 200)
paso("El enlace del admin sirve una sola vez", llamar("POST", "/api/auth/password/reset", {"token": TOK, "password": DEL_ADMIN + "x"})[0] == 400)
st, b, EMP, _ = entrar(EMAIL, DEL_ADMIN)
paso("Entra con la contraseña elegida", st == 200, st)
NUEVA = DEL_ADMIN

# ---------- permisos por rol sobre el estado (REG-HAL-43) ----------
base_estado = {"materiales": [{"id": "m1", "nombre": "Hilo"}, {"id": "m2", "nombre": "Dije"}],
               "productos": [{"id": "p1", "nombre": "Pulsera", "receta": []}], "config": {}, "ejemplo": False}
paso("Admin guarda el estado", llamar("PUT", "/api/state", base_estado, cookie=ADM)[0] == 200)
agregado = json.loads(json.dumps(base_estado)); agregado["materiales"].append({"id": "m3", "nombre": "Cuenta"})
paso("Employee puede agregar un material", llamar("PUT", "/api/state", agregado, cookie=EMP)[0] == 200)
sin_prod = json.loads(json.dumps(agregado)); sin_prod["productos"] = []
paso("Employee puede borrar un producto", llamar("PUT", "/api/state", sin_prod, cookie=EMP)[0] == 200)
_, actual, _ = llamar("GET", "/api/state", cookie=EMP)
paso("El borrado quedó guardado", len(actual["data"]["materiales"]) == 3 and len(actual["data"]["productos"]) == 0, actual)
vacio = {"materiales": [], "productos": [], "config": {}}
paso("Admin puede vaciar el estado", llamar("PUT", "/api/state", vacio, cookie=ADM)[0] == 200)

# ---------- historial y restauración ----------
st, hist, _ = llamar("GET", "/api/state/history", cookie=EMP)
paso("Employee no ve el historial → 403", st == 403, st)
st, hist, _ = llamar("GET", "/api/state/history", cookie=ADM)
paso("Admin ve el historial", st == 200 and len(hist) >= 2, f"{st} {hist}")
v3 = next((h for h in hist if h["materiales"] == 3), None)
st, _, _ = llamar("POST", f"/api/state/history/{v3['id']}/restore", cookie=ADM)
_, actual, _ = llamar("GET", "/api/state", cookie=ADM)
paso("Restaurar devuelve los 3 materiales", st == 200 and len(actual["data"]["materiales"]) == 3, actual)
paso("Restaurar una versión inexistente → 404", llamar("POST", "/api/state/history/99999999/restore", cookie=ADM)[0] == 404)

# ---------- materiales por API: cualquier cuenta borra ----------
st, m, _ = llamar("POST", "/api/materials", {"name": "Hilo API", "unit": "m"}, cookie=EMP)
paso("Employee crea material por API", st == 201, f"{st} {m}")
paso("Employee borra material por API → 204", llamar("DELETE", f"/api/materials/{m['id']}", cookie=EMP)[0] == 204)

# ---------- páginas ----------
for ruta, texto in [("/register", "Crear cuenta"), ("/account", "Cambiar contraseña"), ("/login", 'href="/register"')]:
    html = urllib.request.urlopen(BASE + ruta, timeout=30).read().decode()
    paso(f"Página {ruta}", texto in html)

# ---------- logout ----------
st, _, sc = llamar("POST", "/api/auth/logout", cookie=EMP)
paso("Logout borra la cookie con Secure", st == 200 and "Max-Age=0" in sc and "Secure" in sc, sc)
paso("Tras logout la sesión no vale", llamar("GET", "/api/auth/me", cookie=EMP)[0] == 401)

print(f"\n{'OK' if not FALLAS else 'FALLAS: ' + str(len(FALLAS))}")
sys.exit(1 if FALLAS else 0)
