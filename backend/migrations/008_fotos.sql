BEGIN;

-- Fotos de las pulseras. El estado de la app guarda solo el id: la imagen va aparte para
-- no agrandar cada guardado ni cada versión del historial.
CREATE TABLE IF NOT EXISTS photos (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  data        BYTEA NOT NULL,
  uploaded_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMIT;
