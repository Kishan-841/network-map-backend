-- Synnefo enquiries mirror (2 Dec 2026, spec 2026-12-02-synnefo-enquiries-design). Additive only.
-- CreateTable
CREATE TABLE "SynnefoEnquiry" (
    "id" TEXT NOT NULL,
    "externalNo" TEXT NOT NULL,
    "stageCode" INTEGER NOT NULL,
    "stageText" TEXT NOT NULL,
    "subCategory" TEXT,
    "customerName" TEXT,
    "mobile" TEXT,
    "pinCode" TEXT,
    "address" TEXT,
    "building" TEXT,
    "connectionsNeeded" TEXT,
    "zoneName" TEXT,
    "leadSource" TEXT,
    "followUpAt" TIMESTAMP(3),
    "lastUpdateAt" TIMESTAMP(3),
    "createdOnAt" TIMESTAMP(3),
    "salesExecutive" TEXT,
    "salesTl" TEXT,
    "seenAt" TIMESTAMP(3) NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

CONSTRAINT "SynnefoEnquiry_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "SynnefoEnquiry_externalNo_key" ON "SynnefoEnquiry"("externalNo");

-- CreateIndex
CREATE INDEX "SynnefoEnquiry_zoneName_idx" ON "SynnefoEnquiry"("zoneName");

-- CreateIndex
CREATE INDEX "SynnefoEnquiry_stageCode_idx" ON "SynnefoEnquiry"("stageCode");

-- CreateIndex
CREATE INDEX "SynnefoEnquiry_lastUpdateAt_idx" ON "SynnefoEnquiry"("lastUpdateAt");
