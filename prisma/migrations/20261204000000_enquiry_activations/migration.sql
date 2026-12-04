-- Enquiry → activation (owner, 4 Dec 2026). Additive only.
-- The customer's Synnefo username, once Synnefo has one: how an activated customer finds its enquiry.
ALTER TABLE "SynnefoEnquiry" ADD COLUMN "username" TEXT;
-- When the enquiry left Synnefo's open list (activated, dropped or deleted). Null = open. Kept 90 days.
ALTER TABLE "SynnefoEnquiry" ADD COLUMN "closedAt" TIMESTAMP(3);
CREATE INDEX "SynnefoEnquiry_username_idx" ON "SynnefoEnquiry"("username");
CREATE INDEX "SynnefoEnquiry_closedAt_idx" ON "SynnefoEnquiry"("closedAt");
-- Activations are read by activation date.
CREATE INDEX "Customer_planActivatedAt_idx" ON "Customer"("planActivatedAt");
