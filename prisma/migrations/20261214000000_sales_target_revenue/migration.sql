-- Revenue target (₹, plan price before GST) beside the activation target (owner, 14 Dec 2026). Nullable: existing targets keep working.
ALTER TABLE "SalesTarget" ADD COLUMN "revenue" DECIMAL(12,2);
