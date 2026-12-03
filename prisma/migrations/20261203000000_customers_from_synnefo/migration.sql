-- Spec 2026-12-03-synnefo-all-customers: Synnefo becomes the only source of customers.
-- A customer may have no building (its Synnefo building isn't one of ours); username is the identity.

-- 1. A blank username is no username.
UPDATE "Customer" SET "username" = NULL WHERE btrim("username") = '';

-- 2. One row per username: keep the newest, move the others' complaints onto it, drop the others.
WITH ranked AS (
  SELECT "id", "username",
         first_value("id") OVER (PARTITION BY "username" ORDER BY "updatedAt" DESC, "id" DESC) AS keep_id
  FROM "Customer"
  WHERE "username" IS NOT NULL
)
UPDATE "Complaint" c SET "customerId" = r.keep_id
FROM ranked r
WHERE c."customerId" = r."id" AND r."id" <> r.keep_id;

WITH ranked AS (
  SELECT "id",
         first_value("id") OVER (PARTITION BY "username" ORDER BY "updatedAt" DESC, "id" DESC) AS keep_id
  FROM "Customer"
  WHERE "username" IS NOT NULL
)
DELETE FROM "Customer" c USING ranked r WHERE c."id" = r."id" AND r."id" <> r.keep_id;

-- 3. Building optional; deleting a building keeps its customers (building-less).
ALTER TABLE "Customer" ALTER COLUMN "buildingId" DROP NOT NULL;
ALTER TABLE "Customer" DROP CONSTRAINT "Customer_buildingId_fkey";
ALTER TABLE "Customer" ADD CONSTRAINT "Customer_buildingId_fkey" FOREIGN KEY ("buildingId") REFERENCES "Building"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- 4. Username unique (NULLs allowed, many).
DROP INDEX IF EXISTS "Customer_username_idx";
CREATE UNIQUE INDEX "Customer_username_key" ON "Customer"("username");
