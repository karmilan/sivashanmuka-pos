BEGIN;

CREATE TYPE "PurchaseStatus" AS ENUM ('DRAFT', 'RECEIVED', 'CANCELLED');
CREATE TYPE "PurchasePaymentStatus" AS ENUM ('UNPAID', 'PARTIALLY_PAID', 'PAID');
CREATE TYPE "DealerPaymentMethod" AS ENUM ('CASH', 'BANK_TRANSFER', 'CHEQUE');
CREATE TYPE "DealerChequeStatus" AS ENUM ('PENDING', 'CLEARED', 'BOUNCED', 'CANCELLED');
CREATE TYPE "DealerLedgerEntryType" AS ENUM ('PURCHASE', 'PAYMENT', 'CHEQUE_CLEAR', 'CHEQUE_BOUNCE', 'CHEQUE_CANCEL', 'PURCHASE_RETURN', 'CREDIT_NOTE', 'ADJUSTMENT');

CREATE TABLE "dealers" (
  "id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "contact_person" TEXT,
  "phone" TEXT NOT NULL,
  "address" TEXT,
  "email" TEXT,
  "notes" TEXT,
  "active" BOOLEAN NOT NULL DEFAULT true,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "dealers_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "dealers_name_idx" ON "dealers"("name");
CREATE INDEX "dealers_phone_idx" ON "dealers"("phone");

CREATE TABLE "purchases" (
  "id" TEXT NOT NULL,
  "shop_id" TEXT NOT NULL,
  "dealer_id" TEXT NOT NULL,
  "created_by_id" TEXT NOT NULL,
  "invoice_number" TEXT NOT NULL,
  "purchase_date" DATE NOT NULL,
  "status" "PurchaseStatus" NOT NULL DEFAULT 'DRAFT',
  "payment_status" "PurchasePaymentStatus" NOT NULL DEFAULT 'UNPAID',
  "subtotal" DECIMAL(12,2) NOT NULL,
  "grand_total" DECIMAL(12,2) NOT NULL,
  "amount_paid" DECIMAL(12,2) NOT NULL DEFAULT 0,
  "outstanding_amount" DECIMAL(12,2) NOT NULL,
  "notes" TEXT,
  "idempotency_key" VARCHAR(128) NOT NULL,
  "received_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "purchases_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "purchases_shop_id_fkey" FOREIGN KEY ("shop_id") REFERENCES "shops"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "purchases_dealer_id_fkey" FOREIGN KEY ("dealer_id") REFERENCES "dealers"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "purchases_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "purchases_amounts_check" CHECK (
    "subtotal" >= 0
    AND "grand_total" >= 0
    AND "amount_paid" >= 0
    AND "amount_paid" <= "grand_total"
    AND "outstanding_amount" >= 0
    AND "outstanding_amount" <= "grand_total"
  )
);
CREATE UNIQUE INDEX "purchases_shop_id_idempotency_key_key" ON "purchases"("shop_id", "idempotency_key");
CREATE UNIQUE INDEX "purchases_shop_id_invoice_number_key" ON "purchases"("shop_id", "invoice_number");
CREATE INDEX "purchases_dealer_id_purchase_date_idx" ON "purchases"("dealer_id", "purchase_date");
CREATE INDEX "purchases_shop_id_purchase_date_idx" ON "purchases"("shop_id", "purchase_date");

CREATE TABLE "purchase_lines" (
  "id" TEXT NOT NULL,
  "purchase_id" TEXT NOT NULL,
  "product_id" TEXT NOT NULL,
  "batch_id" TEXT,
  "product_name" TEXT NOT NULL,
  "sku" TEXT,
  "base_unit" "ProductUnit" NOT NULL,
  "quantity" DECIMAL(14,3) NOT NULL,
  "unit_cost" DECIMAL(12,2) NOT NULL,
  "line_total" DECIMAL(12,2) NOT NULL,
  "returned_qty" DECIMAL(14,3) NOT NULL DEFAULT 0,
  "expiry_date" DATE,
  "batch_code" TEXT,
  CONSTRAINT "purchase_lines_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "purchase_lines_purchase_id_fkey" FOREIGN KEY ("purchase_id") REFERENCES "purchases"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "purchase_lines_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "purchase_lines_batch_id_fkey" FOREIGN KEY ("batch_id") REFERENCES "batches"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "purchase_lines_values_check" CHECK ("quantity" > 0 AND "unit_cost" >= 0 AND "line_total" >= 0 AND "returned_qty" >= 0 AND "returned_qty" <= "quantity")
);
CREATE UNIQUE INDEX "purchase_lines_purchase_id_product_id_key" ON "purchase_lines"("purchase_id", "product_id");
CREATE INDEX "purchase_lines_product_id_idx" ON "purchase_lines"("product_id");

CREATE TABLE "dealer_payments" (
  "id" TEXT NOT NULL,
  "shop_id" TEXT NOT NULL,
  "dealer_id" TEXT NOT NULL,
  "purchase_id" TEXT,
  "created_by_id" TEXT NOT NULL,
  "payment_date" DATE NOT NULL,
  "amount" DECIMAL(12,2) NOT NULL,
  "method" "DealerPaymentMethod" NOT NULL,
  "reference" TEXT,
  "notes" TEXT,
  "idempotency_key" VARCHAR(128) NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "dealer_payments_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "dealer_payments_shop_id_fkey" FOREIGN KEY ("shop_id") REFERENCES "shops"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "dealer_payments_dealer_id_fkey" FOREIGN KEY ("dealer_id") REFERENCES "dealers"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "dealer_payments_purchase_id_fkey" FOREIGN KEY ("purchase_id") REFERENCES "purchases"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "dealer_payments_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "dealer_payments_amount_check" CHECK ("amount" > 0)
);
CREATE UNIQUE INDEX "dealer_payments_shop_id_idempotency_key_key" ON "dealer_payments"("shop_id", "idempotency_key");
CREATE INDEX "dealer_payments_dealer_id_payment_date_idx" ON "dealer_payments"("dealer_id", "payment_date");
CREATE INDEX "dealer_payments_shop_id_payment_date_idx" ON "dealer_payments"("shop_id", "payment_date");

CREATE TABLE "dealer_cheques" (
  "id" TEXT NOT NULL,
  "shop_id" TEXT NOT NULL,
  "dealer_id" TEXT NOT NULL,
  "purchase_id" TEXT,
  "created_by_id" TEXT NOT NULL,
  "idempotency_key" VARCHAR(128) NOT NULL,
  "cheque_number" TEXT NOT NULL,
  "bank_name" TEXT NOT NULL,
  "cheque_date" DATE NOT NULL,
  "recorded_date" DATE NOT NULL,
  "amount" DECIMAL(12,2) NOT NULL,
  "status" "DealerChequeStatus" NOT NULL DEFAULT 'PENDING',
  "notes" TEXT,
  "status_changed_at" TIMESTAMP(3),
  "status_changed_by_id" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "dealer_cheques_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "dealer_cheques_shop_id_fkey" FOREIGN KEY ("shop_id") REFERENCES "shops"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "dealer_cheques_dealer_id_fkey" FOREIGN KEY ("dealer_id") REFERENCES "dealers"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "dealer_cheques_purchase_id_fkey" FOREIGN KEY ("purchase_id") REFERENCES "purchases"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "dealer_cheques_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "dealer_cheques_status_changed_by_id_fkey" FOREIGN KEY ("status_changed_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "dealer_cheques_amount_check" CHECK ("amount" > 0)
);
CREATE UNIQUE INDEX "dealer_cheques_shop_id_cheque_number_key" ON "dealer_cheques"("shop_id", "cheque_number");
CREATE UNIQUE INDEX "dealer_cheques_shop_id_idempotency_key_key" ON "dealer_cheques"("shop_id", "idempotency_key");
CREATE INDEX "dealer_cheques_dealer_id_status_idx" ON "dealer_cheques"("dealer_id", "status");
CREATE INDEX "dealer_cheques_shop_id_recorded_date_idx" ON "dealer_cheques"("shop_id", "recorded_date");

CREATE TABLE "purchase_returns" (
  "id" TEXT NOT NULL,
  "shop_id" TEXT NOT NULL,
  "dealer_id" TEXT NOT NULL,
  "purchase_id" TEXT NOT NULL,
  "created_by_id" TEXT NOT NULL,
  "return_date" DATE NOT NULL,
  "reason" TEXT NOT NULL,
  "disposition" TEXT NOT NULL,
  "credit_note_number" TEXT,
  "total_value" DECIMAL(12,2) NOT NULL,
  "idempotency_key" VARCHAR(128) NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "purchase_returns_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "purchase_returns_shop_id_fkey" FOREIGN KEY ("shop_id") REFERENCES "shops"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "purchase_returns_dealer_id_fkey" FOREIGN KEY ("dealer_id") REFERENCES "dealers"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "purchase_returns_purchase_id_fkey" FOREIGN KEY ("purchase_id") REFERENCES "purchases"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "purchase_returns_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "purchase_returns_value_check" CHECK ("total_value" >= 0),
  CONSTRAINT "purchase_returns_disposition_check" CHECK ("disposition" IN ('CASH_REFUND', 'CREDIT_NOTE'))
);
CREATE UNIQUE INDEX "purchase_returns_shop_id_idempotency_key_key" ON "purchase_returns"("shop_id", "idempotency_key");
CREATE INDEX "purchase_returns_dealer_id_return_date_idx" ON "purchase_returns"("dealer_id", "return_date");
CREATE INDEX "purchase_returns_purchase_id_idx" ON "purchase_returns"("purchase_id");

CREATE TABLE "purchase_return_lines" (
  "id" TEXT NOT NULL,
  "return_id" TEXT NOT NULL,
  "purchase_line_id" TEXT NOT NULL,
  "product_id" TEXT NOT NULL,
  "batch_id" TEXT,
  "quantity" DECIMAL(14,3) NOT NULL,
  "unit_cost" DECIMAL(12,2) NOT NULL,
  "line_total" DECIMAL(12,2) NOT NULL,
  CONSTRAINT "purchase_return_lines_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "purchase_return_lines_return_id_fkey" FOREIGN KEY ("return_id") REFERENCES "purchase_returns"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "purchase_return_lines_purchase_line_id_fkey" FOREIGN KEY ("purchase_line_id") REFERENCES "purchase_lines"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "purchase_return_lines_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "purchase_return_lines_batch_id_fkey" FOREIGN KEY ("batch_id") REFERENCES "batches"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "purchase_return_lines_values_check" CHECK ("quantity" > 0 AND "unit_cost" >= 0 AND "line_total" >= 0)
);
CREATE INDEX "purchase_return_lines_purchase_line_id_idx" ON "purchase_return_lines"("purchase_line_id");

CREATE TABLE "dealer_ledger_entries" (
  "id" TEXT NOT NULL,
  "shop_id" TEXT NOT NULL,
  "dealer_id" TEXT NOT NULL,
  "entry_type" "DealerLedgerEntryType" NOT NULL,
  "reference_id" TEXT NOT NULL,
  "reference_no" TEXT NOT NULL,
  "description" TEXT NOT NULL,
  "debit" DECIMAL(12,2) NOT NULL DEFAULT 0,
  "credit" DECIMAL(12,2) NOT NULL DEFAULT 0,
  "running_balance" DECIMAL(12,2) NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "dealer_ledger_entries_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "dealer_ledger_entries_shop_id_fkey" FOREIGN KEY ("shop_id") REFERENCES "shops"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "dealer_ledger_entries_dealer_id_fkey" FOREIGN KEY ("dealer_id") REFERENCES "dealers"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "dealer_ledger_entries_values_check" CHECK ("debit" >= 0 AND "credit" >= 0)
);
CREATE INDEX "dealer_ledger_entries_dealer_id_created_at_idx" ON "dealer_ledger_entries"("dealer_id", "created_at");
CREATE INDEX "dealer_ledger_entries_shop_id_created_at_idx" ON "dealer_ledger_entries"("shop_id", "created_at");
CREATE INDEX "dealer_ledger_entries_reference_id_idx" ON "dealer_ledger_entries"("reference_id");

COMMIT;
