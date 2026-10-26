-- Complaints read from the billing admin (Synnefo), their change events, remarks, and the poller's state.
-- Additive only: four new tables; nothing existing changes.
-- CreateTable
CREATE TABLE "Complaint" (
    "id" TEXT NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'SYNNEFO',
    "externalNo" TEXT NOT NULL,
    "externalId" TEXT,
    "customerId" TEXT NOT NULL,
    "username" TEXT NOT NULL,
    "customerName" TEXT,
    "mobile" TEXT,
    "flatNo" TEXT,
    "address" TEXT,
    "buildingText" TEXT,
    "networkZone" TEXT,
    "operatorName" TEXT,
    "description" TEXT NOT NULL,
    "type" TEXT,
    "channel" TEXT,
    "assignedTo" TEXT,
    "addedBy" TEXT,
    "raisedAt" TIMESTAMP(3) NOT NULL,
    "modifiedBy" TEXT,
    "modifiedAt" TIMESTAMP(3) NOT NULL,
    "status" TEXT NOT NULL,
    "statusText" TEXT NOT NULL,
    "openFor" TEXT,
    "remarksFetchedAt" TIMESTAMP(3),
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Complaint_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ComplaintEvent" (
    "id" TEXT NOT NULL,
    "complaintId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "fromStatus" TEXT,
    "toStatus" TEXT,
    "fromAssignee" TEXT,
    "toAssignee" TEXT,
    "at" TIMESTAMP(3) NOT NULL,
    "detectedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "notifiedAt" TIMESTAMP(3),

    CONSTRAINT "ComplaintEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ComplaintRemark" (
    "id" TEXT NOT NULL,
    "complaintId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "by" TEXT,
    "at" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ComplaintRemark_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ComplaintSyncState" (
    "id" TEXT NOT NULL,
    "watermark" TIMESTAMP(3),
    "state" TEXT NOT NULL DEFAULT 'OK',
    "consecutiveFailures" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "lastRunAt" TIMESTAMP(3),
    "lastOkAt" TIMESTAMP(3),
    "lastReconcileAt" TIMESTAMP(3),
    "backfilledAt" TIMESTAMP(3),
    "skippedUnmatched" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ComplaintSyncState_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Complaint_externalNo_key" ON "Complaint"("externalNo");

-- CreateIndex
CREATE INDEX "Complaint_customerId_idx" ON "Complaint"("customerId");

-- CreateIndex
CREATE INDEX "Complaint_status_modifiedAt_idx" ON "Complaint"("status", "modifiedAt");

-- CreateIndex
CREATE INDEX "Complaint_modifiedAt_idx" ON "Complaint"("modifiedAt");

-- CreateIndex
CREATE INDEX "Complaint_raisedAt_idx" ON "Complaint"("raisedAt");

-- CreateIndex
CREATE INDEX "ComplaintEvent_complaintId_at_idx" ON "ComplaintEvent"("complaintId", "at");

-- CreateIndex
CREATE INDEX "ComplaintEvent_detectedAt_idx" ON "ComplaintEvent"("detectedAt");

-- CreateIndex
CREATE UNIQUE INDEX "ComplaintRemark_complaintId_position_key" ON "ComplaintRemark"("complaintId", "position");

-- AddForeignKey
ALTER TABLE "Complaint" ADD CONSTRAINT "Complaint_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ComplaintEvent" ADD CONSTRAINT "ComplaintEvent_complaintId_fkey" FOREIGN KEY ("complaintId") REFERENCES "Complaint"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ComplaintRemark" ADD CONSTRAINT "ComplaintRemark_complaintId_fkey" FOREIGN KEY ("complaintId") REFERENCES "Complaint"("id") ON DELETE CASCADE ON UPDATE CASCADE;

