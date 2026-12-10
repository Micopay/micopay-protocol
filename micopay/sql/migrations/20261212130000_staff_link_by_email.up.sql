-- Migration 20261212130000 — alta de operadores por correo.
--
-- Antes, para dar de alta a un operador había que conocer su `subject` de
-- Cloudflare Access, y ese dato solo aparece después de que la persona intenta
-- entrar (en el log del 403). Ahora el alta puede ser solo con el correo:
--
-- 1. `subject` NULL = operador dado de alta y pendiente de su primer acceso.
-- 2. En ese primer acceso, `console_link_staff` guarda el `subject` del token
--    de Access, cuyo correo ya validó Cloudflare. Solo toca operadores
--    activos, pendientes, del mismo emisor y con ese correo: nunca cambia un
--    `subject` que ya existe. Corre con los permisos de su dueño, así que el
--    login de escritura de la consola no recibe UPDATE sobre staff_members.
--
-- La identidad sigue siendo (issuer, subject): el correo solo sirve una vez,
-- para el vínculo.

ALTER TABLE staff_members ALTER COLUMN subject DROP NOT NULL;

COMMENT ON COLUMN staff_members.subject IS
  'Identificador estable de la persona en ese proveedor (claim sub). Junto con issuer es la identidad del operador. NULL = dado de alta por correo, pendiente de su primer acceso.';

CREATE OR REPLACE FUNCTION console_link_staff(p_issuer TEXT, p_subject TEXT, p_email TEXT)
RETURNS TABLE (id UUID, issuer TEXT, subject TEXT, name TEXT, email TEXT, status TEXT,
               created_at TIMESTAMPTZ, updated_at TIMESTAMPTZ, disabled_at TIMESTAMPTZ)
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  UPDATE staff_members s
     SET subject = p_subject, updated_at = NOW()
   WHERE s.subject IS NULL
     AND s.status = 'active'
     AND s.issuer = p_issuer
     AND lower(s.email) = lower(p_email)
     AND btrim(COALESCE(p_subject, '')) <> ''
  RETURNING s.id, s.issuer, s.subject, s.name, s.email, s.status, s.created_at, s.updated_at, s.disabled_at
$$;

REVOKE ALL ON FUNCTION console_link_staff(TEXT, TEXT, TEXT) FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'micopay_console_writer') THEN
    GRANT EXECUTE ON FUNCTION console_link_staff(TEXT, TEXT, TEXT) TO micopay_console_writer;
  END IF;
END $$;
