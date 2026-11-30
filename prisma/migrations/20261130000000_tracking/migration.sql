-- Technician tracking (part 7): additive only.
-- CreateEnum
CREATE TYPE "TrackingEventKind" AS ENUM ('GPS_OFF', 'GPS_ON');

-- CreateTable
CREATE TABLE "LocationPoint" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL,
    "latitude" DOUBLE PRECISION NOT NULL,
    "longitude" DOUBLE PRECISION NOT NULL,
    "accuracy" DOUBLE PRECISION,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LocationPoint_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TrackingEvent" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL,
    "kind" "TrackingEventKind" NOT NULL,

    CONSTRAINT "TrackingEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TrackingDay" (
    "userId" TEXT NOT NULL,
    "day" TEXT NOT NULL,
    "pointCount" INTEGER NOT NULL,
    "distanceMeters" INTEGER NOT NULL,
    "firstAt" TIMESTAMP(3),
    "lastAt" TIMESTAMP(3),
    "places" JSONB NOT NULL DEFAULT '[]',
    "gaps" JSONB NOT NULL DEFAULT '[]',
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TrackingDay_pkey" PRIMARY KEY ("userId","day")
);

-- CreateIndex
CREATE INDEX "LocationPoint_at_idx" ON "LocationPoint"("at");

-- CreateIndex
CREATE UNIQUE INDEX "LocationPoint_userId_at_key" ON "LocationPoint"("userId", "at");

-- CreateIndex
CREATE INDEX "TrackingEvent_at_idx" ON "TrackingEvent"("at");

-- CreateIndex
CREATE UNIQUE INDEX "TrackingEvent_userId_at_kind_key" ON "TrackingEvent"("userId", "at", "kind");

-- CreateIndex
CREATE INDEX "TrackingDay_day_idx" ON "TrackingDay"("day");

-- AddForeignKey
ALTER TABLE "LocationPoint" ADD CONSTRAINT "LocationPoint_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TrackingEvent" ADD CONSTRAINT "TrackingEvent_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TrackingDay" ADD CONSTRAINT "TrackingDay_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
