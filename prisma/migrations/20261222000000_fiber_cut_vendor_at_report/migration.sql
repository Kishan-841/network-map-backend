-- Fibre cuts: who will fix it is now asked when the cut is reported (owner, 22 Dec 2026). A vendor also has a number of
-- workers, and closing a vendor's cut needs a photo of the vendor's invoice. Additive: two nullable columns.
ALTER TABLE "FiberCut" ADD COLUMN "vendorWorkers" INTEGER,
ADD COLUMN "vendorInvoiceUrl" TEXT;
