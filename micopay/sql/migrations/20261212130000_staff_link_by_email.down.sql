-- Rollback de 20261212130000_staff_link_by_email.
--
-- Los operadores que sigan pendientes (sin `subject`) reciben uno de relleno
-- que ningún token de Access trae, para volver a NOT NULL sin borrar a nadie
-- (staff_members no admite DELETE). Para que puedan entrar hay que darlos de
-- baja y volver a darlos de alta con su `subject` real.

DROP FUNCTION IF EXISTS console_link_staff(TEXT, TEXT, TEXT);

UPDATE staff_members SET subject = 'pendiente-sin-vincular:' || id::text, updated_at = NOW()
 WHERE subject IS NULL;

ALTER TABLE staff_members ALTER COLUMN subject SET NOT NULL;

COMMENT ON COLUMN staff_members.subject IS
  'Identificador estable de la persona en ese proveedor (claim sub). Junto con issuer es la identidad del operador.';
