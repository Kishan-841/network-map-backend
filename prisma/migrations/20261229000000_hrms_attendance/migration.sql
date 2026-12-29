-- Attendance copied from the HRMS (spec 2026-12-29-hrms-attendance). Additive only.
CREATE TABLE "HrmsPerson" (
    "employeeId" TEXT NOT NULL,
    "name" TEXT,
    "found" BOOLEAN NOT NULL DEFAULT false,
    "leftOn" DATE,
    "syncedAt" TIMESTAMP(3),
    CONSTRAINT "HrmsPerson_pkey" PRIMARY KEY ("employeeId")
);

CREATE TABLE "HrmsDay" (
    "id" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "inAt" TIMESTAMP(3),
    "outAt" TIMESTAMP(3),
    "items" TEXT[],
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "HrmsDay_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "HrmsDay_employeeId_date_key" ON "HrmsDay"("employeeId", "date");
CREATE INDEX "HrmsDay_date_idx" ON "HrmsDay"("date");
