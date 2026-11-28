-- Power jobs (technicians part 6): additive only.
-- CreateEnum
CREATE TYPE "PowerJobStatus" AS ENUM ('OPEN', 'DONE');

-- CreateTable
CREATE TABLE "PowerJob" (
    "id" TEXT NOT NULL,
    "createdById" TEXT NOT NULL,
    "buildingId" TEXT,
    "buildingName" TEXT NOT NULL,
    "zoneId" TEXT NOT NULL,
    "operatorId" TEXT,
    "status" "PowerJobStatus" NOT NULL DEFAULT 'OPEN',
    "beforePhotoUrl" TEXT NOT NULL,
    "beforeMaterials" JSONB NOT NULL DEFAULT '[]',
    "beforeCustomers" INTEGER NOT NULL,
    "beforeAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "afterPhotoUrl" TEXT,
    "afterMaterials" JSONB NOT NULL DEFAULT '[]',
    "afterCustomers" INTEGER,
    "afterAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PowerJob_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PowerJob_status_beforeAt_idx" ON "PowerJob"("status", "beforeAt");

-- CreateIndex
CREATE INDEX "PowerJob_beforeAt_idx" ON "PowerJob"("beforeAt");

-- CreateIndex
CREATE INDEX "PowerJob_createdById_idx" ON "PowerJob"("createdById");

-- CreateIndex
CREATE INDEX "PowerJob_zoneId_idx" ON "PowerJob"("zoneId");

-- AddForeignKey
ALTER TABLE "PowerJob" ADD CONSTRAINT "PowerJob_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PowerJob" ADD CONSTRAINT "PowerJob_buildingId_fkey" FOREIGN KEY ("buildingId") REFERENCES "Building"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PowerJob" ADD CONSTRAINT "PowerJob_zoneId_fkey" FOREIGN KEY ("zoneId") REFERENCES "Zone"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PowerJob" ADD CONSTRAINT "PowerJob_operatorId_fkey" FOREIGN KEY ("operatorId") REFERENCES "Operator"("id") ON DELETE SET NULL ON UPDATE CASCADE;
