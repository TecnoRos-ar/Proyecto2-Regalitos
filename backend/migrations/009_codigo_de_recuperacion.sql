BEGIN;

-- Recuperación sin servicios externos: cada cuenta tiene un código personal (se guarda solo su
-- hash). Se muestra una vez al ingresar y con él se elige una contraseña nueva sin correo.
ALTER TABLE users ADD COLUMN IF NOT EXISTS recovery_code_hash TEXT;

COMMIT;
