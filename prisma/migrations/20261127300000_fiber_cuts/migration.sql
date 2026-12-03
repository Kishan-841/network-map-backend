-- Fibre cut reports (spec 2026-11-27-technicians-04). Additive only: 1 enum, 1 table.
-- (Generated with prisma migrate diff; its unrelated DROP INDEX lines were removed on purpose.)


-- CreateEnum
CREATE TYPE "FiberCutStatus" AS ENUM ('DRAFT', 'REPORTED', 'APPROVED', 'REJECTED', 'CLOSED');

-- CreateTable
CREATE TABLE "FiberCut" (
    "id" TEXT NOT NULL,
    "createdById" TEXT NOT NULL,
    "zoneId" TEXT NOT NULL,
    "operatorId" TEXT,
    "fiberId" TEXT,
    "routeName" TEXT NOT NULL,
    "coreCount" INTEGER NOT NULL,
    "details" TEXT,
    "status" "FiberCutStatus" NOT NULL DEFAULT 'DRAFT',
    "beforePhotoUrl" TEXT,
    "afterPhotoUrl" TEXT,
    "afterNote" TEXT,
    "reportedAt" TIMESTAMP(3),
    "decidedAt" TIMESTAMP(3),
    "decidedById" TEXT,
    "rejectReason" TEXT,
    "closedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FiberCut_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "FiberCut_status_createdAt_idx" ON "FiberCut"("status", "createdAt");

-- CreateIndex
CREATE INDEX "FiberCut_createdById_idx" ON "FiberCut"("createdById");

-- CreateIndex
CREATE INDEX "FiberCut_zoneId_idx" ON "FiberCut"("zoneId");

-- AddForeignKey
ALTER TABLE "FiberCut" ADD CONSTRAINT "FiberCut_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FiberCut" ADD CONSTRAINT "FiberCut_zoneId_fkey" FOREIGN KEY ("zoneId") REFERENCES "Zone"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FiberCut" ADD CONSTRAINT "FiberCut_operatorId_fkey" FOREIGN KEY ("operatorId") REFERENCES "Operator"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FiberCut" ADD CONSTRAINT "FiberCut_fiberId_fkey" FOREIGN KEY ("fiberId") REFERENCES "Fiber"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FiberCut" ADD CONSTRAINT "FiberCut_decidedById_fkey" FOREIGN KEY ("decidedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
