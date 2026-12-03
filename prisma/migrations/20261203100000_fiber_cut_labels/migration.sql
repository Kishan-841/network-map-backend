-- Fibre cuts (owner, 3 Dec 2026): the cut fibre's ID as printed on the cable (needed to report), and
-- the one new fibre used for the repair — its ID and core count (needed to close). Additive.
ALTER TABLE "FiberCut" ADD COLUMN "cutFiberLabel" TEXT;
ALTER TABLE "FiberCut" ADD COLUMN "repairFiberLabel" TEXT;
ALTER TABLE "FiberCut" ADD COLUMN "repairCoreCount" INTEGER;
