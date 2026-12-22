-- Fibre cuts: who fixed it (our team or a vendor, with the vendor's name and phone) and up to 5 photos per phase
-- (spec 2026-12-21-fibre-cut-vendor-photos-design). Additive: one enum, five columns, a backfill. The single photo
-- columns stay (old app builds read them) and keep the first photo of each phase.
-- CreateEnum
CREATE TYPE "FiberCutFixedBy" AS ENUM ('OWN_TEAM', 'VENDOR');

-- AlterTable
ALTER TABLE "FiberCut" ADD COLUMN "fixedBy" "FiberCutFixedBy",
ADD COLUMN "vendorName" TEXT,
ADD COLUMN "vendorPhone" TEXT,
ADD COLUMN "beforePhotoUrls" TEXT[] NOT NULL DEFAULT '{}',
ADD COLUMN "afterPhotoUrls" TEXT[] NOT NULL DEFAULT '{}';

-- Backfill the lists from the single columns
UPDATE "FiberCut" SET "beforePhotoUrls" = ARRAY["beforePhotoUrl"] WHERE "beforePhotoUrl" IS NOT NULL AND cardinality("beforePhotoUrls") = 0;
UPDATE "FiberCut" SET "afterPhotoUrls" = ARRAY["afterPhotoUrl"] WHERE "afterPhotoUrl" IS NOT NULL AND cardinality("afterPhotoUrls") = 0;
