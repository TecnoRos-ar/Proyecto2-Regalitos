# Regalitos — backend Express

El servidor activo es Express sobre Node.js 20+ y usa Supabase Auth, Postgres y Storage.
El código C++ queda en el repositorio como legado; Docker y las instrucciones de inicio
ya no lo ejecutan.

## Inicio local (Windows PowerShell)

1. Copia `.env.example` a `.env` y completa `SUPABASE_SECRET_KEY` localmente. El `.env`
   está ignorado por Git. No pegues ni publiques la clave `sb_secret_...`.
2. Desde `backend/`, instala dependencias y levanta Express:

       npm install
       npm start

3. Abre `http://localhost:8080`. `GET /health` confirma que Express está activo.

La URL y publishable key también se mantienen en `public/supabase-config.js` porque el
navegador usa Supabase Auth directamente. La clave secreta solo se lee desde el entorno
del servidor; habilita administración de usuarios y las rutas protegidas.

## Configuración de Supabase

1. Ejecuta en SQL Editor, en orden:
   - `../supabase/migrations/202612150001_shared_app_state.sql`
   - `../supabase/migrations/202612150002_express_backend.sql`
2. Crea el primer administrador desde SQL Editor después de registrar su cuenta:

       UPDATE public.profiles AS p
       SET role = 'admin'
       FROM auth.users AS u
       WHERE p.id = u.id AND lower(u.email) = lower('tu-correo@ejemplo.com');

3. En Authentication → URL Configuration, establece el dominio como Site URL e incluye
   `/reset` entre los redirect URLs.
4. Crea/configura plantillas de correo de Auth para confirmación y recuperación.
5. Configura `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY` y `SUPABASE_SECRET_KEY` en el
   entorno del servicio Express. Nunca expongas la clave secreta en `public/`.
   Si el servicio está detrás de un proxy HTTPS, configura también `TRUST_PROXY=1`.

El cliente del servidor verifica cada bearer token contra Supabase Auth y comprueba el
perfil/estado del usuario. La clave secreta se usa solo desde Express para las tareas
administrativas y operaciones del API. El estado compartido del frontend conserva RLS.

## API

- `GET /health`
- `GET /api/auth/me`, `GET /api/auth/options`, `POST /api/auth/register`
- `POST /api/auth/password/forgot`
- `GET/PUT /api/state`; historial admin en `/api/state/history`
- CRUD de `/api/materials`; lectura/creación de `/api/products`
- `POST /api/production`, `GET /api/movements`
- `POST /api/photos`, `GET /api/photos/:id`
- Administración admin: `/api/admin/users`

Las rutas de administración requieren `Authorization: Bearer <access_token>` y rol admin.
Las fotos usan una cookie HttpOnly de alcance limitado que el cliente sincroniza para
que los elementos `<img>` puedan cargarse con autenticación.

## Docker

Con `backend/.env` configurado, desde esa carpeta:

    docker compose up --build

La imagen solo ejecuta Express; no aplica las migraciones automáticamente. La app usa
Supabase alojado, no el PostgreSQL local del antiguo backend.

## Transición de datos

Las migraciones C++ en `backend/migrations/` no se ejecutan en Supabase. Los usuarios,
hashes de contraseña, materiales, recetas, movimientos y fotos de PostgreSQL antiguo
no se importan automáticamente. Exporta y valida los datos antes de retirar la base
anterior. Las cuentas deben autenticarse con Supabase Auth; configura roles en
`public.profiles`.

## Pruebas

    npm test
    node tests/test_supabase_client.cjs

Los tests locales no requieren credenciales. Para verificar login, RLS, RPCs, correo y
Storage se necesitan las migraciones aplicadas y variables locales válidas.
