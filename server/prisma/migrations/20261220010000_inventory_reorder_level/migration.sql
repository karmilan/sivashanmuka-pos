ALTER TABLE "inventory_balances"
ADD COLUMN "reorder_level" DECIMAL(14, 3) NOT NULL DEFAULT 5,
ADD CONSTRAINT "inventory_balances_reorder_level_nonnegative" CHECK ("reorder_level" >= 0);
