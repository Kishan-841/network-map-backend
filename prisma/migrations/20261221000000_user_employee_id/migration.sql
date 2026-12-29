-- Employee IDs for every user (spec 2026-12-21-employee-ids). Additive only.
ALTER TABLE "User" ADD COLUMN "employeeId" TEXT;

CREATE INDEX "User_employeeId_idx" ON "User"("employeeId");
