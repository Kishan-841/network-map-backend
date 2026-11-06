-- Each fibre stores the box its points cover, so "fibres crossing this area"
-- (GET /fibers?bbox=) is one indexed query instead of loading every fibre.
-- Additive: four nullable columns + an index, back-filled from FiberPoint.
-- A fibre with no points keeps NULLs. Kept current by fiberRepository.refreshBox.
ALTER TABLE "Fiber" ADD COLUMN "minLat" DOUBLE PRECISION;
ALTER TABLE "Fiber" ADD COLUMN "maxLat" DOUBLE PRECISION;
ALTER TABLE "Fiber" ADD COLUMN "minLng" DOUBLE PRECISION;
ALTER TABLE "Fiber" ADD COLUMN "maxLng" DOUBLE PRECISION;

CREATE INDEX "Fiber_minLat_maxLat_minLng_maxLng_idx" ON "Fiber"("minLat", "maxLat", "minLng", "maxLng");

UPDATE "Fiber" f
SET "minLat" = b."minLat", "maxLat" = b."maxLat", "minLng" = b."minLng", "maxLng" = b."maxLng"
FROM (
  SELECT "fiberId", MIN("latitude") AS "minLat", MAX("latitude") AS "maxLat",
         MIN("longitude") AS "minLng", MAX("longitude") AS "maxLng"
  FROM "FiberPoint"
  GROUP BY "fiberId"
) b
WHERE b."fiberId" = f."id";
