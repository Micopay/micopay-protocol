-- A3 · Operadores de la consola de administración (Micopay/micopay-admin#4).
--
-- Quien entra a admin.micopay.com.mx NO es un usuario de la app: no tiene
-- wallet, ni KYC, ni operaciones. Meterlo en `users` mezclaría dos poblaciones
-- y abriría la puerta a que un usuario de la app terminara con permisos del
-- panel (o un operador con una wallet). Por eso vive en su propia tabla.
--
-- La identidad la pone el proveedor (Cloudflare Access): un operador se
-- reconoce por el par (issuer, subject) que firma ese proveedor, nunca por el
-- correo, que se puede cambiar o reasignar. El correo y el nombre son para
-- mostrar y para encontrar a la persona en el script de alta.
--
-- Un operador dado de baja queda `disabled`, no se borra: el historial del
-- equipo (notas, casos, consultas) apunta a él y tiene que poder seguir
-- diciendo quién hizo qué. El trigger de abajo lo hace cumplir en la base,
-- no solo en el script.

CREATE TABLE IF NOT EXISTS staff_members (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  issuer       TEXT NOT NULL CHECK (btrim(issuer) <> ''),
  subject      TEXT NOT NULL CHECK (btrim(subject) <> ''),
  name         TEXT NOT NULL CHECK (btrim(name) <> ''),
  email        TEXT NOT NULL CHECK (btrim(email) <> ''),
  status       TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  disabled_at  TIMESTAMPTZ,
  CONSTRAINT staff_members_identity_key UNIQUE (issuer, subject),
  -- La fecha de baja existe si y solo si el operador está dado de baja.
  CONSTRAINT staff_members_disabled_at_matches_status
    CHECK ((status = 'disabled') = (disabled_at IS NOT NULL))
);

-- Un correo, un operador, sin importar mayúsculas: el script busca por correo
-- para dar de baja y no puede haber dos candidatos.
CREATE UNIQUE INDEX IF NOT EXISTS staff_members_email_key
  ON staff_members (lower(email));

COMMENT ON TABLE staff_members IS
  'Operadores de la consola de administración. No son usuarios de la app. Se dan de baja con status = disabled, nunca se borran.';
COMMENT ON COLUMN staff_members.issuer IS
  'Emisor del token del proveedor de identidad (Cloudflare Access, p. ej. https://<equipo>.cloudflareaccess.com).';
COMMENT ON COLUMN staff_members.subject IS
  'Identificador estable de la persona en ese proveedor (claim sub). Junto con issuer es la identidad del operador.';

CREATE OR REPLACE FUNCTION prevent_staff_member_delete()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Los operadores no se borran: se dan de baja con status = disabled.';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS staff_members_no_delete ON staff_members;
CREATE TRIGGER staff_members_no_delete
  BEFORE DELETE ON staff_members
  FOR EACH ROW EXECUTE FUNCTION prevent_staff_member_delete();
