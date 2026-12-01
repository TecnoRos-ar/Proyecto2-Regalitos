BEGIN;

-- Ingreso simple: correo y contraseña. Se quitan el 2FA y la aprobación de cuentas.
-- REG-HAL-57: una cuenta creada desde /register no entra hasta confirmar su correo.
ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified BOOLEAN NOT NULL DEFAULT true;

-- Las cuentas que esperaban aprobación quedan activas pero sin correo confirmado:
-- al intentar entrar reciben el enlace de confirmación.
-- (Se puede correr dos veces: docker-compose la aplica al crear la base y migrate.sh otra vez.)
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'pending') THEN
    UPDATE users SET active = true, email_verified = false WHERE pending;
  END IF;
END $$;

ALTER TABLE users
  DROP COLUMN IF EXISTS totp_secret,
  DROP COLUMN IF EXISTS totp_enabled,
  DROP COLUMN IF EXISTS totp_last_step,
  DROP COLUMN IF EXISTS pending;

CREATE TABLE IF NOT EXISTS email_verifications (
  token_hash TEXT PRIMARY KEY,
  user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at    TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_email_verifications_user ON email_verifications(user_id, created_at DESC);

-- REG-HAL-58: los intentos fallidos se cuentan por cuenta Y conexión. Quien no es el dueño
-- solo se bloquea a sí mismo; el dueño sigue entrando desde su conexión.
CREATE TABLE IF NOT EXISTS login_failures (
  id         BIGSERIAL PRIMARY KEY,
  user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  ip         TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_login_failures_user_ip ON login_failures(user_id, ip, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_login_failures_ip ON login_failures(ip, created_at DESC);

-- El bloqueo por cuenta (cualquier conexión) ya no se usa.
UPDATE users SET failed_attempts = 0, locked_until = NULL;

COMMIT;
