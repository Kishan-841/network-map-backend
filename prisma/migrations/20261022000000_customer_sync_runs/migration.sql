-- Background zone fetches from the billing admin (additive: one new table).
CREATE TABLE "CustomerSyncRun" (
    "id" TEXT NOT NULL,
    "zoneName" TEXT NOT NULL,
    "dryRun" BOOLEAN NOT NULL DEFAULT false,
    "status" TEXT NOT NULL,
    "pagesDone" INTEGER NOT NULL DEFAULT 0,
    "pagesTotal" INTEGER,
    "rowsTotal" INTEGER,
    "rowsRead" INTEGER NOT NULL DEFAULT 0,
    "createdCount" INTEGER,
    "updatedCount" INTEGER,
    "unchangedCount" INTEGER,
    "skippedCount" INTEGER,
    "report" JSONB,
    "error" TEXT,
    "startedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "CustomerSyncRun_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "CustomerSyncRun_zoneName_createdAt_idx" ON "CustomerSyncRun"("zoneName", "createdAt");

ALTER TABLE "CustomerSyncRun" ADD CONSTRAINT "CustomerSyncRun_startedById_fkey" FOREIGN KEY ("startedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
