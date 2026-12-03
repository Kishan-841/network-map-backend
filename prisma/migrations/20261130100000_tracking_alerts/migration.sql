-- Staff push tokens + tracking alerts: additive only.
-- CreateTable
CREATE TABLE "StaffPushToken" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "token" TEXT NOT NULL,
    "platform" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "StaffPushToken_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TrackingAlert" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "since" TIMESTAMP(3) NOT NULL,
    "gpsOff" BOOLEAN NOT NULL DEFAULT false,
    "techCount" INTEGER NOT NULL DEFAULT 0,
    "techAt" TIMESTAMP(3),
    "headAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TrackingAlert_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "StaffPushToken_token_key" ON "StaffPushToken"("token");

-- CreateIndex
CREATE INDEX "StaffPushToken_userId_idx" ON "StaffPushToken"("userId");

-- CreateIndex
CREATE INDEX "TrackingAlert_createdAt_idx" ON "TrackingAlert"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "TrackingAlert_userId_since_key" ON "TrackingAlert"("userId", "since");

-- AddForeignKey
ALTER TABLE "StaffPushToken" ADD CONSTRAINT "StaffPushToken_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TrackingAlert" ADD CONSTRAINT "TrackingAlert_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
