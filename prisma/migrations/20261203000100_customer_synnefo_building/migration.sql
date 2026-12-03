-- Synnefo's own building name for a customer (spec 2026-12-03): the hint for putting a building-less customer under
-- one of our buildings. Written by every pull; never used as the link itself.
ALTER TABLE "Customer" ADD COLUMN "synnefoBuilding" TEXT;
