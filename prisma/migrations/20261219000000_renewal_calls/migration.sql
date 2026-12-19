-- Renewal calls (spec 2026-12-19-renewal-calls-design): deactivated Synnefo customers to call, one caller per
-- customer. Additive: two enums, two tables.
-- CreateEnum
CREATE TYPE "RenewalCallStatus" AS ENUM ('NOT_REACHABLE', 'CALL_LATER', 'NOT_RENEWING', 'READY_TO_RENEW');

-- CreateEnum
CREATE TYPE "RenewalLeadEventKind" AS ENUM ('CLAIMED', 'STATUS', 'RELEASED', 'RENEWED', 'RELAPSED');

-- CreateTable
CREATE TABLE "RenewalLead" (
    "id" TEXT NOT NULL,
    "username" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "mobile" TEXT NOT NULL,
    "address" TEXT,
    "zoneName" TEXT,
    "zoneId" TEXT,
    "buildingText" TEXT,
    "buildingId" TEXT,
    "planName" TEXT,
    "planAmount" DECIMAL(10,2),
    "planExpiresAt" TIMESTAMP(3) NOT NULL,
    "synnefoStatus" TEXT NOT NULL,
    "ownerId" TEXT,
    "claimedAt" TIMESTAMP(3),
    "callStatus" "RenewalCallStatus",
    "callbackAt" TIMESTAMP(3),
    "note" TEXT,
    "statusUpdatedAt" TIMESTAMP(3),
    "statusUpdatedById" TEXT,
    "renewedAt" TIMESTAMP(3),
    "lastSyncedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RenewalLead_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RenewalLeadEvent" (
    "id" TEXT NOT NULL,
    "leadId" TEXT NOT NULL,
    "userId" TEXT,
    "kind" "RenewalLeadEventKind" NOT NULL,
    "callStatus" "RenewalCallStatus",
    "note" TEXT,
    "callbackAt" TIMESTAMP(3),
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RenewalLeadEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "RenewalLead_username_key" ON "RenewalLead"("username");

-- CreateIndex
CREATE INDEX "RenewalLead_zoneId_idx" ON "RenewalLead"("zoneId");

-- CreateIndex
CREATE INDEX "RenewalLead_ownerId_idx" ON "RenewalLead"("ownerId");

-- CreateIndex
CREATE INDEX "RenewalLead_planExpiresAt_idx" ON "RenewalLead"("planExpiresAt");

-- CreateIndex
CREATE INDEX "RenewalLead_callStatus_idx" ON "RenewalLead"("callStatus");

-- CreateIndex
CREATE INDEX "RenewalLeadEvent_leadId_at_idx" ON "RenewalLeadEvent"("leadId", "at");

-- AddForeignKey
ALTER TABLE "RenewalLead" ADD CONSTRAINT "RenewalLead_zoneId_fkey" FOREIGN KEY ("zoneId") REFERENCES "Zone"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RenewalLead" ADD CONSTRAINT "RenewalLead_buildingId_fkey" FOREIGN KEY ("buildingId") REFERENCES "Building"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RenewalLead" ADD CONSTRAINT "RenewalLead_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RenewalLead" ADD CONSTRAINT "RenewalLead_statusUpdatedById_fkey" FOREIGN KEY ("statusUpdatedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RenewalLeadEvent" ADD CONSTRAINT "RenewalLeadEvent_leadId_fkey" FOREIGN KEY ("leadId") REFERENCES "RenewalLead"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RenewalLeadEvent" ADD CONSTRAINT "RenewalLeadEvent_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

