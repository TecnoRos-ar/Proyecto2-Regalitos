CREATE TABLE public.app_state (
  id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  data JSONB NOT NULL CHECK (
    jsonb_typeof(data) = 'object'
    AND jsonb_typeof(data->'materiales') = 'array'
    AND jsonb_typeof(data->'productos') = 'array'
  ),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID REFERENCES auth.users(id) ON DELETE SET NULL
);

ALTER TABLE public.app_state ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE ON public.app_state TO authenticated;

CREATE POLICY "Authenticated users can read shared workshop state"
  ON public.app_state
  FOR SELECT
  TO authenticated
  USING (true);

CREATE POLICY "Authenticated users can create shared workshop state"
  ON public.app_state
  FOR INSERT
  TO authenticated
  WITH CHECK (id = 1 AND updated_by = auth.uid());

CREATE POLICY "Authenticated users can update shared workshop state"
  ON public.app_state
  FOR UPDATE
  TO authenticated
  USING (id = 1)
  WITH CHECK (id = 1 AND updated_by = auth.uid());
