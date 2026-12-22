BEGIN;

ALTER TABLE "purchases" ADD COLUMN "due_date" DATE;
ALTER TABLE "purchase_returns" ADD COLUMN "allocation_managed" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "dealer_allocations" (
  "id" TEXT NOT NULL,
  "shop_id" TEXT NOT NULL,
  "dealer_id" TEXT NOT NULL,
  "purchase_id" TEXT NOT NULL,
  "payment_id" TEXT,
  "return_id" TEXT,
  "amount" DECIMAL(12,2) NOT NULL,
  "created_by_id" TEXT NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "reversed_at" TIMESTAMP(3),
  "reversed_by_id" TEXT,
  "reversal_reason" TEXT,
  "request_key" VARCHAR(128) NOT NULL,
  CONSTRAINT "dealer_allocations_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "dealer_allocations_amount_check" CHECK ("amount" > 0),
  CONSTRAINT "dealer_allocations_source_check" CHECK (("payment_id" IS NULL) <> ("return_id" IS NULL)),
  CONSTRAINT "dealer_allocations_reversal_check" CHECK (
    ("reversed_at" IS NULL AND "reversed_by_id" IS NULL AND "reversal_reason" IS NULL)
    OR ("reversed_at" IS NOT NULL AND "reversed_by_id" IS NOT NULL AND "reversal_reason" IS NOT NULL)
  ),
  CONSTRAINT "dealer_allocations_shop_id_fkey" FOREIGN KEY ("shop_id") REFERENCES "shops"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "dealer_allocations_dealer_id_fkey" FOREIGN KEY ("dealer_id") REFERENCES "dealers"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "dealer_allocations_purchase_id_fkey" FOREIGN KEY ("purchase_id") REFERENCES "purchases"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "dealer_allocations_payment_id_fkey" FOREIGN KEY ("payment_id") REFERENCES "dealer_payments"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "dealer_allocations_return_id_fkey" FOREIGN KEY ("return_id") REFERENCES "purchase_returns"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "dealer_allocations_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "dealer_allocations_reversed_by_id_fkey" FOREIGN KEY ("reversed_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "dealer_allocations_shop_id_request_key_purchase_id_key" ON "dealer_allocations"("shop_id", "request_key", "purchase_id");
CREATE INDEX "dealer_allocations_payment_id_idx" ON "dealer_allocations"("payment_id");
CREATE INDEX "dealer_allocations_return_id_idx" ON "dealer_allocations"("return_id");
CREATE INDEX "dealer_allocations_purchase_id_idx" ON "dealer_allocations"("purchase_id");
CREATE INDEX "dealer_allocations_shop_id_dealer_id_idx" ON "dealer_allocations"("shop_id", "dealer_id");

CREATE TABLE "return_cash_reviews" (
  "return_id" TEXT NOT NULL,
  "cash_amount" DECIMAL(12,2) NOT NULL,
  "reviewed_by_id" TEXT NOT NULL,
  "reviewed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "return_cash_reviews_pkey" PRIMARY KEY ("return_id"),
  CONSTRAINT "return_cash_reviews_amount_check" CHECK ("cash_amount" >= 0),
  CONSTRAINT "return_cash_reviews_return_id_fkey" FOREIGN KEY ("return_id") REFERENCES "purchase_returns"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "return_cash_reviews_reviewed_by_id_fkey" FOREIGN KEY ("reviewed_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE TABLE "dealer_payment_cheque_reviews" (
  "payment_id" TEXT NOT NULL,
  "status" "DealerChequeStatus" NOT NULL,
  "reviewed_by_id" TEXT NOT NULL,
  "reviewed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "dealer_payment_cheque_reviews_pkey" PRIMARY KEY ("payment_id"),
  CONSTRAINT "dealer_payment_cheque_reviews_status_check" CHECK ("status" IN ('CLEARED', 'BOUNCED', 'CANCELLED')),
  CONSTRAINT "dealer_payment_cheque_reviews_payment_id_fkey" FOREIGN KEY ("payment_id") REFERENCES "dealer_payments"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "dealer_payment_cheque_reviews_reviewed_by_id_fkey" FOREIGN KEY ("reviewed_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

COMMIT;
