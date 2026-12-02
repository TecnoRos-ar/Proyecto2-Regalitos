BEGIN;

-- El registro ya no pide confirmar el correo: la cuenta se puede usar apenas se crea.
-- Las cuentas que esperaban la confirmación quedan habilitadas.
DROP TABLE IF EXISTS email_verifications;
ALTER TABLE users DROP COLUMN IF EXISTS email_verified;

COMMIT;
