-- Technicians & area heads (spec 2026-11-27-technicians-01-roles). Additive only:
-- two new role values; the technician -> area head link reuses User.managerId.
ALTER TYPE "Role" ADD VALUE IF NOT EXISTS 'AREA_HEAD';
ALTER TYPE "Role" ADD VALUE IF NOT EXISTS 'TECHNICIAN';
