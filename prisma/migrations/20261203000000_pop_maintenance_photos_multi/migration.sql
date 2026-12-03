-- POP maintenance: up to 3 photos per item and phase (owner, 3 Dec 2026), so the
-- one-photo-per-slot rule goes. Additive in effect: existing rows stay as they are.
DROP INDEX "PopMaintenancePhoto_maintenanceId_item_phase_key";

-- Still looked up by report + item + phase (counting a slot), just not unique.
CREATE INDEX "PopMaintenancePhoto_maintenanceId_item_phase_idx" ON "PopMaintenancePhoto"("maintenanceId", "item", "phase");
