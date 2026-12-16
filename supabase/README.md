# Supabase

El frontend vive en `backend/public/` y el servidor activo es Express en `backend/`.
Auth y el estado compartido se usan desde el cliente web; Express valida bearer tokens
y resuelve operaciones administrativas, inventario, producción y fotos.

## Preparación

1. Ejecuta en Supabase SQL Editor y en este orden:
   - `migrations/202612150001_shared_app_state.sql`
   - `migrations/202612150002_express_backend.sql`
2. En `backend/.env` establece `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY` y
   `SUPABASE_SECRET_KEY`. La última es la clave secreta `sb_secret_...`; solo va en el
   entorno privado del servidor. El `.env` local está ignorado por Git.
3. La URL y la publishable key del navegador también se configuran en
   `backend/public/supabase-config.js`. Una publishable key puede ser visible; la
   seguridad depende de RLS y nunca de ocultar esa clave.
4. En Authentication → URL Configuration, establece la URL pública como Site URL y
   permite la raíz y `/reset` como redirect URLs. Configura los correos de Auth.
5. Registra la cuenta inicial y promuévela a administradora desde SQL Editor:

       UPDATE public.profiles AS p
       SET role = 'admin'
       FROM auth.users AS u
       WHERE p.id = u.id AND lower(u.email) = lower('tu-correo@ejemplo.com');

## Alcance y datos existentes

- `app_state` continúa siendo el documento compartido de la app; la política RLS admite
  únicamente usuarios activos.
- La segunda migración crea perfiles/roles, tablas relacionales, historial, Storage
  privado y RPCs transaccionales.
- Las migraciones de `backend/migrations/` son del backend PostgreSQL anterior; no las
  ejecutes en el proyecto Supabase.
- Datos del PostgreSQL antiguo, hashes de contraseñas y fotos no se importan solos.
  Exporta, importa y valida cada conjunto antes de retirar la base anterior.
- No copies una clave `sb_secret_...` a JavaScript, HTML, repositorios ni mensajes.

Pruebas locales sin credenciales: desde `backend/`, `npm test` y
`node tests/test_supabase_client.cjs`. La validación real de Auth, SQL, RLS y Storage
requiere ejecutar las migraciones y completar el secreto local del servidor.
