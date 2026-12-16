-- Revierte 20261205120000_staff_members.up.sql.
-- Los eventos de actividad de altas y bajas (platform_risk_events) se quedan:
-- esa tabla es de solo inserción y el historial no se reescribe.
DROP TRIGGER IF EXISTS staff_members_no_delete ON staff_members;
DROP TABLE IF EXISTS staff_members;
DROP FUNCTION IF EXISTS prevent_staff_member_delete();
