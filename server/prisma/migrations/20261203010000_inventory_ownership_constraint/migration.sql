CREATE UNIQUE INDEX "batches_id_shop_id_product_id_key"
    ON "batches"("id", "shop_id", "product_id");

ALTER TABLE "stock_movements"
    ADD CONSTRAINT "stock_movements_batch_shop_product_fkey"
    FOREIGN KEY ("batch_id", "shop_id", "product_id")
    REFERENCES "batches"("id", "shop_id", "product_id")
    ON DELETE RESTRICT
    ON UPDATE RESTRICT;
