-- CreateEnum
CREATE TYPE "StockMovementType" AS ENUM ('OPENING_STOCK', 'STOCK_RECEIPT', 'ADJUSTMENT_INCREASE', 'ADJUSTMENT_DECREASE', 'SALE', 'SALE_RETURN_RESTOCK', 'PURCHASE_RETURN', 'TRANSFER_DISPATCH', 'TRANSFER_RECEIPT', 'DAMAGED_WRITE_OFF', 'EXPIRY_WRITE_OFF', 'CORRECTION', 'REVERSAL');

-- CreateTable
CREATE TABLE "inventory_balances" (
    "id" TEXT NOT NULL,
    "shop_id" TEXT NOT NULL,
    "product_id" TEXT NOT NULL,
    "quantity_on_hand" DECIMAL(14,3) NOT NULL DEFAULT 0,
    "opening_stock_completed" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "inventory_balances_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "batches" (
    "id" TEXT NOT NULL,
    "shop_id" TEXT NOT NULL,
    "product_id" TEXT NOT NULL,
    "batch_code" TEXT NOT NULL,
    "expiry_date" DATE NOT NULL,
    "received_qty" DECIMAL(14,3) NOT NULL,
    "remaining_qty" DECIMAL(14,3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "batches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "stock_movements" (
    "id" TEXT NOT NULL,
    "shop_id" TEXT NOT NULL,
    "product_id" TEXT NOT NULL,
    "batch_id" TEXT,
    "qty_delta" DECIMAL(14,3) NOT NULL,
    "movement_type" "StockMovementType" NOT NULL,
    "source_type" TEXT,
    "source_id" TEXT,
    "actor_id" TEXT NOT NULL,
    "reason" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "stock_movements_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "inventory_balances_product_id_idx" ON "inventory_balances"("product_id");

-- CreateIndex
CREATE UNIQUE INDEX "inventory_balances_shop_id_product_id_key" ON "inventory_balances"("shop_id", "product_id");

-- CreateIndex
CREATE INDEX "batches_shop_id_product_id_expiry_date_idx" ON "batches"("shop_id", "product_id", "expiry_date");

-- CreateIndex
CREATE INDEX "batches_product_id_idx" ON "batches"("product_id");

-- CreateIndex
CREATE UNIQUE INDEX "batches_shop_id_product_id_batch_code_key" ON "batches"("shop_id", "product_id", "batch_code");

-- CreateIndex
CREATE INDEX "stock_movements_shop_id_product_id_created_at_idx" ON "stock_movements"("shop_id", "product_id", "created_at");

-- CreateIndex
CREATE INDEX "stock_movements_shop_id_created_at_idx" ON "stock_movements"("shop_id", "created_at");

-- CreateIndex
CREATE INDEX "stock_movements_batch_id_created_at_idx" ON "stock_movements"("batch_id", "created_at");

-- CreateIndex
CREATE INDEX "stock_movements_actor_id_created_at_idx" ON "stock_movements"("actor_id", "created_at");

-- CreateIndex
CREATE INDEX "stock_movements_source_type_source_id_idx" ON "stock_movements"("source_type", "source_id");

-- AddCheckConstraint
ALTER TABLE "inventory_balances"
    ADD CONSTRAINT "inventory_balances_quantity_on_hand_check" CHECK ("quantity_on_hand" >= 0);

-- AddCheckConstraint
ALTER TABLE "batches"
    ADD CONSTRAINT "batches_quantities_check"
    CHECK ("received_qty" >= 0 AND "remaining_qty" >= 0);

-- AddCheckConstraint
ALTER TABLE "stock_movements"
    ADD CONSTRAINT "stock_movements_qty_delta_check"
    CHECK (
        ("movement_type" IN ('OPENING_STOCK', 'STOCK_RECEIPT', 'ADJUSTMENT_INCREASE', 'SALE_RETURN_RESTOCK', 'TRANSFER_RECEIPT') AND "qty_delta" > 0)
        OR ("movement_type" IN ('ADJUSTMENT_DECREASE', 'SALE', 'PURCHASE_RETURN', 'TRANSFER_DISPATCH', 'DAMAGED_WRITE_OFF', 'EXPIRY_WRITE_OFF') AND "qty_delta" < 0)
        OR ("movement_type" IN ('CORRECTION', 'REVERSAL') AND "qty_delta" <> 0)
    );

-- AddCheckConstraint
ALTER TABLE "stock_movements"
    ADD CONSTRAINT "stock_movements_adjustment_reason_check"
    CHECK (
        "movement_type" NOT IN ('ADJUSTMENT_INCREASE', 'ADJUSTMENT_DECREASE')
        OR ("reason" IS NOT NULL AND length(btrim("reason")) > 0)
    );

-- AddForeignKey
ALTER TABLE "inventory_balances" ADD CONSTRAINT "inventory_balances_shop_id_fkey" FOREIGN KEY ("shop_id") REFERENCES "shops"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "inventory_balances" ADD CONSTRAINT "inventory_balances_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "batches" ADD CONSTRAINT "batches_shop_id_fkey" FOREIGN KEY ("shop_id") REFERENCES "shops"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "batches" ADD CONSTRAINT "batches_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_shop_id_fkey" FOREIGN KEY ("shop_id") REFERENCES "shops"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_batch_id_fkey" FOREIGN KEY ("batch_id") REFERENCES "batches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_actor_id_fkey" FOREIGN KEY ("actor_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Keep the movement ledger append-only; corrections must be recorded as new movements.
CREATE FUNCTION reject_stock_movement_mutation() RETURNS TRIGGER AS $$
BEGIN
    RAISE EXCEPTION 'stock_movements is append-only';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER stock_movements_append_only
    BEFORE UPDATE OR DELETE ON "stock_movements"
    FOR EACH ROW EXECUTE FUNCTION reject_stock_movement_mutation();
