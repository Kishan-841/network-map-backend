-- Sales activation dashboard (spec docs/superpowers/specs/2026-12-09-sales-activation-dashboard-design.md).
-- Additive only: three new tables.

CREATE TABLE "SynnefoActivation" (
    "id" TEXT NOT NULL,
    "username" TEXT NOT NULL,
    "activatedAt" TIMESTAMP(3) NOT NULL,
    "operatorName" TEXT,
    "zone" TEXT,
    "customerName" TEXT,
    "mobile" TEXT,
    "planName" TEXT,
    "sellingPrice" DECIMAL(10,2),
    "planPrice" DECIMAL(10,2),
    "sgst" DECIMAL(10,2),
    "cgst" DECIMAL(10,2),
    "salesPerson" TEXT,
    "salesPersonKey" TEXT,
    "expiresAt" TIMESTAMP(3),
    "activatedBy" TEXT,
    "addedBy" TEXT,
    "productName" TEXT,
    "serialNumber" TEXT,
    "securityDeposit" TEXT,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "syncedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "SynnefoActivation_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "SynnefoActivation_username_activatedAt_key" ON "SynnefoActivation"("username", "activatedAt");
CREATE INDEX "SynnefoActivation_activatedAt_idx" ON "SynnefoActivation"("activatedAt");
CREATE INDEX "SynnefoActivation_salesPersonKey_activatedAt_idx" ON "SynnefoActivation"("salesPersonKey", "activatedAt");

CREATE TABLE "SynnefoNameClaim" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "synnefoName" TEXT NOT NULL,
    "nameKey" TEXT NOT NULL,
    "validFrom" TIMESTAMP(3) NOT NULL,
    "validTo" TIMESTAMP(3),
    "setById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "SynnefoNameClaim_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "SynnefoNameClaim_nameKey_idx" ON "SynnefoNameClaim"("nameKey");
CREATE INDEX "SynnefoNameClaim_userId_idx" ON "SynnefoNameClaim"("userId");
ALTER TABLE "SynnefoNameClaim" ADD CONSTRAINT "SynnefoNameClaim_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SynnefoNameClaim" ADD CONSTRAINT "SynnefoNameClaim_setById_fkey" FOREIGN KEY ("setById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "SalesTarget" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "month" TEXT NOT NULL,
    "activations" INTEGER NOT NULL,
    "setById" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "SalesTarget_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "SalesTarget_userId_month_key" ON "SalesTarget"("userId", "month");
ALTER TABLE "SalesTarget" ADD CONSTRAINT "SalesTarget_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "SalesTarget" ADD CONSTRAINT "SalesTarget_setById_fkey" FOREIGN KEY ("setById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
