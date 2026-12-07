-- Network alerts (spec 2026-12-04-olt-network-alerts-design): a copy of the OLT portal's incidents. Additive only.
CREATE TABLE "OltIncident" (
    "id" TEXT NOT NULL,
    "externalId" INTEGER NOT NULL,
    "oltExternalId" INTEGER,
    "oltName" TEXT,
    "oltIp" TEXT,
    "pon" TEXT,
    "kind" TEXT NOT NULL,
    "cause" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "onuCount" INTEGER NOT NULL DEFAULT 0,
    "customerCount" INTEGER NOT NULL DEFAULT 0,
    "customerUsernames" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "message" TEXT NOT NULL DEFAULT '',
    "distMinM" INTEGER,
    "distMaxM" INTEGER,
    "openedAt" TIMESTAMP(3) NOT NULL,
    "resolvedAt" TIMESTAMP(3),
    "firstSeenAt" TIMESTAMP(3) NOT NULL,
    "lastSeenAt" TIMESTAMP(3) NOT NULL,
    "notifiedAt" TIMESTAMP(3),
    "restoredNotifiedAt" TIMESTAMP(3),

    CONSTRAINT "OltIncident_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "OltIncident_externalId_key" ON "OltIncident"("externalId");
CREATE INDEX "OltIncident_state_cause_idx" ON "OltIncident"("state", "cause");
CREATE INDEX "OltIncident_openedAt_idx" ON "OltIncident"("openedAt");
CREATE INDEX "OltIncident_resolvedAt_idx" ON "OltIncident"("resolvedAt");
