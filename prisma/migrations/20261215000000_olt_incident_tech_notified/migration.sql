-- Network alerts for technicians (spec 2026-12-15-network-alerts-push-all): when the zone's technicians and area
-- heads were told about a new alert. Additive, nullable.
ALTER TABLE "OltIncident" ADD COLUMN "techNotifiedAt" TIMESTAMP(3);
