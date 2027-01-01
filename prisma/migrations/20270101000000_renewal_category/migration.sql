-- Deactivation category (owner, 1 Jan 2027): which of Synnefo's "Deactivation categories" the customer is in.
-- Additive: one nullable column. Null = not in a category we call, so not listed.
ALTER TABLE "RenewalLead" ADD COLUMN "category" TEXT;
