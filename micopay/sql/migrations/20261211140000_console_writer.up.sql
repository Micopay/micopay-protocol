-- Migration 20261211140000 — lo que escribe la consola: notas (A6), actividad
-- del equipo (A7) y seguimiento de casos (A10).
--
-- `micopay_console` sigue siendo de solo lectura. Las escrituras de la consola
-- van por otro login, `micopay_console_writer` (db/consoleDb.ts), que solo
-- puede escribir en estas tres tablas: nunca en operaciones, cuentas ni fondos.
--
-- 1. `user_admin_notes`: notas del equipo sobre una persona. Solo se agregan.
-- 2. `staff_activity`: qué hizo cada operador, incluidas sus lecturas
--    sensibles (abrir una ficha, buscar; plan de la consola §7.6). Solo se
--    agregan. Es tabla propia y no `platform_risk_events`: después del corte
--    1C esa tabla solo admite filas con la red del login que escribe, y un
--    operador actúa sobre personas, que no tienen red.
-- 3. Permisos de lectura de la consola sobre las tres y sobre las disputas
--    (para la lista de casos, B5).
-- 4. Con los logins de producción presentes: RLS con FORCE y políticas solo
--    para la consola. Los logins de la app no las ven aunque tuvieran permiso.
--
-- Los roles los crea el usuario maestro antes (no hay CREATEROLE aquí). Donde
-- no existen (desarrollo, CI) la app escribe con su conexión de siempre.

CREATE TABLE IF NOT EXISTS user_admin_notes (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          UUID NOT NULL REFERENCES users(id),
  author_staff_id  UUID NOT NULL REFERENCES staff_members(id),
  body             TEXT NOT NULL CHECK (char_length(btrim(body)) BETWEEN 1 AND 2000),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS user_admin_notes_user_idx ON user_admin_notes (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS staff_activity (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  staff_id     UUID NOT NULL REFERENCES staff_members(id),
  -- p. ej. note.created, user.viewed, search.performed, case.taken
  action       TEXT NOT NULL CHECK (action ~ '^[a-z_]+\.[a-z_]+$'),
  entity_type  TEXT CHECK (entity_type IN ('user', 'trade', 'case')),
  entity_id    TEXT,
  -- La persona de la que trata, para la actividad de su ficha.
  user_id      UUID REFERENCES users(id),
  -- Red de lo consultado; NULL = de la persona, que no tiene red.
  network      micopay_network CHECK (network IN ('public', 'testnet')),
  -- Sin datos personales ni el texto buscado: tipo de búsqueda y resultados.
  detail       JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT staff_activity_entity CHECK ((entity_type IS NULL) = (entity_id IS NULL))
);
CREATE INDEX IF NOT EXISTS staff_activity_time_idx ON staff_activity (created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS staff_activity_user_idx ON staff_activity (user_id, created_at DESC, id DESC);

DROP TRIGGER IF EXISTS user_admin_notes_append_only ON user_admin_notes;
CREATE TRIGGER user_admin_notes_append_only BEFORE UPDATE OR DELETE ON user_admin_notes
  FOR EACH ROW EXECUTE FUNCTION prevent_update_or_delete();
DROP TRIGGER IF EXISTS staff_activity_append_only ON staff_activity;
CREATE TRIGGER staff_activity_append_only BEFORE UPDATE OR DELETE ON staff_activity
  FOR EACH ROW EXECUTE FUNCTION prevent_update_or_delete();

DO $$
DECLARE
  t TEXT;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'micopay_console') THEN
    GRANT SELECT ON user_admin_notes, staff_activity, support_cases TO micopay_console;
    GRANT SELECT (id, trade_id, network, status, reason, created_at) ON trade_disputes TO micopay_console;
    DROP POLICY IF EXISTS trade_disputes_console ON trade_disputes;
    CREATE POLICY trade_disputes_console ON trade_disputes FOR SELECT TO micopay_console USING (true);
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'micopay_console_writer') THEN
    GRANT USAGE ON SCHEMA public TO micopay_console_writer;
    -- SELECT para RETURNING y ON CONFLICT; sin UPDATE ni DELETE en las de solo inserción.
    GRANT SELECT, INSERT ON user_admin_notes, staff_activity TO micopay_console_writer;
    GRANT SELECT, INSERT ON support_cases TO micopay_console_writer;
    GRANT UPDATE (status, assignee_staff_id, taken_at, closed_by_staff_id, closed_at,
                  close_reason, close_note, updated_at)
      ON support_cases TO micopay_console_writer;

    FOREACH t IN ARRAY ARRAY['user_admin_notes', 'staff_activity', 'support_cases'] LOOP
      EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
      EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
      EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_writer', t);
      EXECUTE format('CREATE POLICY %I ON %I TO micopay_console_writer USING (true) WITH CHECK (true)',
                     t || '_writer', t);
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'micopay_console') THEN
        EXECUTE format('DROP POLICY IF EXISTS %I ON %I', t || '_console', t);
        EXECUTE format('CREATE POLICY %I ON %I FOR SELECT TO micopay_console USING (true)', t || '_console', t);
      END IF;
    END LOOP;
  END IF;
END $$;
