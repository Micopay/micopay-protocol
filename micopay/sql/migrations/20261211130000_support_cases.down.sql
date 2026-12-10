-- Revierte 20261208150000_support_cases.up.sql. Los eventos de actividad de
-- tomar y cerrar casos (platform_risk_events) se quedan: esa tabla es de solo
-- inserción y el historial no se reescribe.
DROP TABLE IF EXISTS support_cases;
