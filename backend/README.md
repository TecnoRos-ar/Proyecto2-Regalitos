# Regalitos Argentinos — Backend

Backend C++20 (Crow + libpqxx) + PostgreSQL 16.

## Requisitos
- CMake >= 3.20
- vcpkg (exportá VCPKG_ROOT)
- Docker + Docker Compose
- g++ >= 11 (o clang >= 14)

## Arranque rápido

    docker compose up -d
    cmake -B build -S . -DCMAKE_TOOLCHAIN_FILE=$VCPKG_ROOT/scripts/buildsystems/vcpkg.cmake
    cmake --build build -j
    cp .env.example .env   # y completá JWT_SECRET, ADMIN_EMAIL, ADMIN_PASSWORD
    set -a; . ./.env; set +a
    ./build/regalitos

Prueba:   curl -s http://localhost:8080/health

`docker compose up` aplica las migraciones solo al crear la base. En una base ya creada,
las migraciones nuevas se aplican a mano, por ejemplo:

    psql "$DATABASE_URL" -f migrations/003_session_version.sql
    psql "$DATABASE_URL" -f migrations/004_password_reset.sql

La imagen (`Dockerfile`) las aplica sola al arrancar.

## Endpoints
- GET    /health
- GET    /api/materials
- POST   /api/materials
- PUT    /api/materials/:id
- GET    /api/products
- POST   /api/products
- POST   /api/production    { product_id, quantity }
- GET    /api/movements
- GET    /api/state, PUT /api/state   (estado de la app web)
- POST   /api/photos (cuerpo: JPEG de hasta 600 KB) → { id }; GET /api/photos/:id. Fotos de las pulseras;
  el estado guarda solo el id. La página achica la imagen antes de subirla.
- Auth (correo y contraseña): /api/auth/login, /api/auth/logout, /api/auth/me
- Recuperación de contraseña **sin servicios externos**:
  - Código personal: al primer ingreso, POST /api/auth/login devuelve `recovery_code` (se muestra una sola vez;
    se guarda solo su hash). En /forgot: POST /api/auth/password/recover { email, code, password }. El código
    sirve una vez (al próximo ingreso se entrega otro). En /account: POST /api/auth/recovery-code
    { current_password } genera uno nuevo. Intentos fallidos: mismo tope por cuenta y conexión que el login.
  - Enlace del admin: en /admin, "Enlace de contraseña" → POST /api/admin/users/:id/reset-link (24 h, un uso).
  - Opcional, con correo configurado: POST /api/auth/password/forgot { email } manda el enlace por mail
    (GET /api/auth/options dice si hay correo). Página /reset para los dos enlaces.
- Admin: /api/admin/users (GET/POST), /api/admin/users/:id (PUT/DELETE)
- Registro: POST /api/auth/register { email, password, name? } → la cuenta (employee) se puede usar
  enseguida, sin confirmar el correo. Página /register. `ALLOW_REGISTRATION=false` lo apaga.
- Cambio de contraseña: POST /api/auth/password/change { current_password, new_password }
  (con sesión). Cierra las demás sesiones. Página /account.
- Historial del estado (admin): GET /api/state/history, POST /api/state/history/:id/restore

## La página
- Abre en Materia prima. En cada material, "Compré más" suma al stock (y actualiza el costo si se pone lo pagado);
  armar pulseras lo resta.
- Redondeo del precio: hacia arriba o hacia abajo, de a $50, o sin redondear. Cuando el redondeo cambia el
  precio, debajo se muestra el valor sin redondear.
- Los campos de contraseña tienen un ojito para ver lo que se escribe.
- Cada pulsera puede llevar una foto y tiene su cantidad de terminadas. "Descontar del stock"
  baja la materia prima y suma las pulseras armadas; la pestaña **Stock** las lista con su cantidad.
- Golondrina (botón con forma de pulsera): avisa lo pendiente y anota por el usuario las pulseras
  armadas, las vendidas, las compras de material y las altas. No usa servicios externos.

## Permisos
| Acción | admin | employee |
|---|---|---|
| Ver y editar materiales/productos, producir | sí | sí |
| Borrar materiales o productos (en /api/state o DELETE /api/materials/:id) | sí | sí |
| Usuarios, aprobar registros, historial y restaurar | sí | no |

## Producción
- `APP_ENV=production`: el servidor no arranca si `JWT_SECRET` es de ejemplo o corto, si la
  base usa la clave de ejemplo, si `APP_URL` no es `https://`, o si al crear el admin
  `ADMIN_PASSWORD` es la de ejemplo o tiene menos de 12 caracteres.
- HTTPS: lo da la plataforma (Render) o un proxy delante (Caddy/Nginx). Con `APP_URL=https://…`
  la cookie de sesión lleva `Secure`.
- Proxy: los topes por conexión (registro, recuperación) usan la IP de la conexión. Detrás de un
  proxy de confianza hay que poner `TRUST_PROXY=1`: entonces se toma la última dirección de
  `X-Forwarded-For` (la que agrega el proxy). En Render se activa solo.
- Correo: `MAIL_PROVIDER` (resend|brevo|smtp), `MAIL_API_KEY`, `MAIL_FROM`. Con Gmail: `MAIL_PROVIDER=smtp`,
  `MAIL_FROM=Regalitos <cuenta@gmail.com>` y en `MAIL_API_KEY` la contraseña de aplicación de esa cuenta.
  `MAIL_PROVIDER=log` escribe el enlace de recuperación en la salida (solo pruebas locales).
- Migraciones: la imagen las aplica al arrancar. Sin imagen: `DATABASE_URL=… scripts/migrate.sh`.
- Respaldo: `scripts/backup.sh` (pg_dump, guarda 14 días). Ejemplo de cron en el script.
  Además, cada guardado del estado deja la versión anterior en `state_history` (últimas 500).

## Pruebas
- Unitarias: `./build/tests`
- De punta a punta (backend levantado sobre una base vacía, con `COOKIE_SECURE=1`):
  servidor con `TRUST_PROXY=1 MAIL_PROVIDER=log` y su salida en un archivo:
  `BASE=http://127.0.0.1:8080 ADMIN_EMAIL=… ADMIN_PASSWORD=… SERVER_LOG=salida.log python3 -I tests/e2e_cuentas.py`
- En el navegador: `PLAYWRIGHT=… SERVER_LOG=salida.log BASE=… ADMIN_EMAIL=… ADMIN_PASSWORD=… node tests/e2e_navegador.cjs`

Todas las rutas /api/* (salvo login, register y password) requieren sesión.
La recuperación de contraseña usa APP_URL y, para enviar el correo, MAIL_PROVIDER (resend, brevo o smtp para Gmail), MAIL_API_KEY y MAIL_FROM. Sin esas tres no se envía correo y el enlace no se escribe en ningún lado
(solo con `MAIL_PROVIDER=log` sale por la salida del servidor, para pruebas).
Tras 5 contraseñas erróneas para una cuenta desde una misma conexión, esa conexión espera 15 minutos
(el dueño sigue entrando desde la suya); una conexión con 30 fallos en 15 minutos también espera.
