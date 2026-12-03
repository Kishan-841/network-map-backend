-- POP maintenance (spec 2026-11-27-technicians-03). Additive only: 3 enums, 2 tables.
-- (Generated with prisma migrate diff; its unrelated DROP INDEX lines were removed on purpose.)

-- CreateEnum
CREATE TYPE "PopMaintenanceStatus" AS ENUM ('DRAFT', 'SUBMITTED', 'APPROVED', 'REJECTED');

-- CreateEnum
CREATE TYPE "PopMaintenanceItem" AS ENUM ('RACK', 'SWITCH', 'MIKROTIK', 'OLT', 'FMS', 'PATCH_CORD_LABELS', 'CASSETTE_SPLITTER');

-- CreateEnum
CREATE TYPE "PhotoPhase" AS ENUM ('BEFORE', 'AFTER');

-- CreateTable
CREATE TABLE "PopMaintenance" (
    "id" TEXT NOT NULL,
    "popId" TEXT NOT NULL,
    "month" TEXT NOT NULL,
    "createdById" TEXT NOT NULL,
    "status" "PopMaintenanceStatus" NOT NULL DEFAULT 'DRAFT',
    "rackSizeU" INTEGER,
    "submittedAt" TIMESTAMP(3),
    "decidedAt" TIMESTAMP(3),
    "decidedById" TEXT,
    "rejectReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PopMaintenance_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PopMaintenancePhoto" (
    "id" TEXT NOT NULL,
    "maintenanceId" TEXT NOT NULL,
    "item" "PopMaintenanceItem" NOT NULL,
    "phase" "PhotoPhase" NOT NULL,
    "url" TEXT,
    "latitude" DOUBLE PRECISION,
    "longitude" DOUBLE PRECISION,
    "takenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deletedAt" TIMESTAMP(3),

    CONSTRAINT "PopMaintenancePhoto_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PopMaintenance_month_status_idx" ON "PopMaintenance"("month", "status");

-- CreateIndex
CREATE INDEX "PopMaintenance_createdById_idx" ON "PopMaintenance"("createdById");

-- CreateIndex
CREATE UNIQUE INDEX "PopMaintenance_popId_month_key" ON "PopMaintenance"("popId", "month");

-- CreateIndex
CREATE INDEX "PopMaintenancePhoto_takenAt_idx" ON "PopMaintenancePhoto"("takenAt");

-- CreateIndex
CREATE UNIQUE INDEX "PopMaintenancePhoto_maintenanceId_item_phase_key" ON "PopMaintenancePhoto"("maintenanceId", "item", "phase");

-- AddForeignKey
ALTER TABLE "PopMaintenance" ADD CONSTRAINT "PopMaintenance_popId_fkey" FOREIGN KEY ("popId") REFERENCES "Pop"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PopMaintenance" ADD CONSTRAINT "PopMaintenance_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PopMaintenance" ADD CONSTRAINT "PopMaintenance_decidedById_fkey" FOREIGN KEY ("decidedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PopMaintenancePhoto" ADD CONSTRAINT "PopMaintenancePhoto_maintenanceId_fkey" FOREIGN KEY ("maintenanceId") REFERENCES "PopMaintenance"("id") ON DELETE CASCADE ON UPDATE CASCADE;
