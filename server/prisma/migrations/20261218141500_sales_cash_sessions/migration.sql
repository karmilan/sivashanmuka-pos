CREATE TYPE "SaleStatus" AS ENUM ('PENDING', 'COMPLETED');
CREATE TYPE "PaymentMethod" AS ENUM ('CASH', 'CARD', 'BANK_TRANSFER', 'QR');
CREATE TYPE "CashMovementType" AS ENUM (
    'CASH_RECEIVED', 'CHANGE_RETURNED', 'EXPENSE', 'ADDITION', 'REMOVAL'
);

CREATE TABLE "shop_receipt_counters" (
    "shop_id" TEXT NOT NULL,
    "last_number" INTEGER NOT NULL DEFAULT 0,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "shop_receipt_counters_pkey" PRIMARY KEY ("shop_id"),
    CONSTRAINT "shop_receipt_counters_last_number_check" CHECK ("last_number" >= 0)
);

CREATE TABLE "cash_sessions" (
    "id" TEXT NOT NULL,
    "shop_id" TEXT NOT NULL,
    "cashier_id" TEXT NOT NULL,
    "opened_by_id" TEXT NOT NULL,
    "opening_float" DECIMAL(12,2) NOT NULL,
    "opening_reason" TEXT,
    "opened_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "closed_by_id" TEXT,
    "closing_expected_cash" DECIMAL(12,2),
    "closing_counted_cash" DECIMAL(12,2),
    "closing_variance" DECIMAL(12,2),
    "closing_reason" TEXT,
    "variance_reason" TEXT,
    "closed_at" TIMESTAMP(3),
    CONSTRAINT "cash_sessions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "cash_sessions_opening_float_check" CHECK ("opening_float" >= 0),
    CONSTRAINT "cash_sessions_opening_reason_check" CHECK (
        ("opening_reason" IS NULL OR length(btrim("opening_reason")) > 0)
        AND ("opened_by_id" = "cashier_id"
             OR length(btrim(COALESCE("opening_reason", ''))) > 0)
    ),
    CONSTRAINT "cash_sessions_closing_state_check" CHECK (
        (
            "closed_at" IS NULL AND "closed_by_id" IS NULL
            AND "closing_expected_cash" IS NULL AND "closing_counted_cash" IS NULL
            AND "closing_variance" IS NULL AND "closing_reason" IS NULL
            AND "variance_reason" IS NULL
        )
        OR
        (
            "closed_at" IS NOT NULL AND "closed_by_id" IS NOT NULL
            AND "closing_expected_cash" IS NOT NULL AND "closing_counted_cash" IS NOT NULL
            AND "closing_variance" IS NOT NULL
            AND "closing_expected_cash" >= 0 AND "closing_counted_cash" >= 0
            AND "closing_variance" = "closing_counted_cash" - "closing_expected_cash"
            AND ("closed_by_id" = "cashier_id"
                 OR length(btrim(COALESCE("closing_reason", ''))) > 0)
            AND ("closing_reason" IS NULL OR length(btrim("closing_reason")) > 0)
            AND ("closing_variance" = 0
                 OR length(btrim(COALESCE("variance_reason", ''))) > 0)
            AND ("variance_reason" IS NULL OR length(btrim("variance_reason")) > 0)
        )
    )
);

CREATE TABLE "sales" (
    "id" TEXT NOT NULL,
    "shop_id" TEXT NOT NULL,
    "created_by_id" TEXT NOT NULL,
    "cash_session_id" TEXT,
    "receipt_number" INTEGER NOT NULL,
    "idempotency_key" VARCHAR(128) NOT NULL,
    "request_hash" CHAR(64) NOT NULL,
    "subtotal" DECIMAL(12,2) NOT NULL,
    "total" DECIMAL(12,2) NOT NULL,
    "status" "SaleStatus" NOT NULL DEFAULT 'PENDING',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "sales_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "sales_receipt_number_check" CHECK ("receipt_number" > 0),
    CONSTRAINT "sales_idempotency_key_check"
        CHECK ("idempotency_key" ~ '[^[:space:]]'),
    CONSTRAINT "sales_request_hash_check"
        CHECK ("request_hash" ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "sales_amounts_check" CHECK (
        "subtotal" >= 0 AND "total" >= 0 AND "subtotal" = "total"
    )
);

CREATE TABLE "sale_lines" (
    "id" TEXT NOT NULL,
    "sale_id" TEXT NOT NULL,
    "product_id" TEXT NOT NULL,
    "product_name" TEXT NOT NULL,
    "sku" TEXT,
    "base_unit" "ProductUnit" NOT NULL,
    "quantity_precision" INTEGER NOT NULL,
    "unit_price" DECIMAL(12,2) NOT NULL,
    "quantity" DECIMAL(14,3) NOT NULL,
    "line_total" DECIMAL(12,2) NOT NULL,
    CONSTRAINT "sale_lines_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "sale_lines_values_check" CHECK (
        "quantity" > 0
        AND "quantity_precision" BETWEEN 0 AND 3
        AND "quantity" = trunc("quantity", "quantity_precision")
        AND "unit_price" >= 0
        AND "line_total" = round("unit_price" * "quantity", 2)
    )
);

CREATE TABLE "payments" (
    "id" TEXT NOT NULL,
    "sale_id" TEXT NOT NULL,
    "method" "PaymentMethod" NOT NULL,
    "paid_amount" DECIMAL(12,2) NOT NULL,
    "cash_received" DECIMAL(12,2),
    "change_given" DECIMAL(12,2),
    "reference" TEXT,
    "confirmed_by_id" TEXT NOT NULL,
    "confirmed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "payments_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "payments_amount_check" CHECK ("paid_amount" >= 0),
    CONSTRAINT "payments_cash_values_check" CHECK (
        (
            "method" = 'CASH'
            AND "cash_received" IS NOT NULL AND "change_given" IS NOT NULL
            AND "cash_received" >= "paid_amount"
            AND "change_given" = "cash_received" - "paid_amount"
        )
        OR
        (
            "method" <> 'CASH'
            AND "cash_received" IS NULL AND "change_given" IS NULL
        )
    )
);

CREATE TABLE "cash_movements" (
    "id" TEXT NOT NULL,
    "shop_id" TEXT NOT NULL,
    "cash_session_id" TEXT NOT NULL,
    "sale_id" TEXT,
    "actor_id" TEXT NOT NULL,
    "type" "CashMovementType" NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "reason" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "cash_movements_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "cash_movements_amount_check" CHECK (
        ("type" IN ('CASH_RECEIVED', 'CHANGE_RETURNED') AND "amount" >= 0)
        OR ("type" IN ('EXPENSE', 'ADDITION', 'REMOVAL') AND "amount" > 0)
    ),
    CONSTRAINT "cash_movements_sale_link_check" CHECK (
        ("type" IN ('CASH_RECEIVED', 'CHANGE_RETURNED') AND "sale_id" IS NOT NULL)
        OR ("type" IN ('EXPENSE', 'ADDITION', 'REMOVAL') AND "sale_id" IS NULL)
    ),
    CONSTRAINT "cash_movements_reason_check" CHECK (
        "type" NOT IN ('EXPENSE', 'ADDITION', 'REMOVAL')
        OR length(btrim(COALESCE("reason", ''))) > 0
    )
);

CREATE UNIQUE INDEX "cash_sessions_id_shop_id_key"
    ON "cash_sessions" ("id", "shop_id");
CREATE UNIQUE INDEX "cash_sessions_id_shop_id_cashier_id_key"
    ON "cash_sessions" ("id", "shop_id", "cashier_id");
CREATE INDEX "cash_sessions_shop_id_cashier_id_closed_at_idx"
    ON "cash_sessions" ("shop_id", "cashier_id", "closed_at");
-- SQL-only partial unique index enforcing one open cash session per cashier per shop; preserve in future migrations.
CREATE UNIQUE INDEX "cash_sessions_one_open_per_cashier_shop_key"
    ON "cash_sessions" ("shop_id", "cashier_id")
    WHERE "closed_at" IS NULL;

CREATE UNIQUE INDEX "sales_id_shop_id_cash_session_id_created_by_id_key"
    ON "sales" ("id", "shop_id", "cash_session_id", "created_by_id");
CREATE UNIQUE INDEX "sales_shop_id_receipt_number_key"
    ON "sales" ("shop_id", "receipt_number");
CREATE UNIQUE INDEX "sales_shop_id_idempotency_key_key"
    ON "sales" ("shop_id", "idempotency_key");
CREATE INDEX "sales_shop_id_created_at_idx"
    ON "sales" ("shop_id", "created_at");

CREATE UNIQUE INDEX "sale_lines_sale_id_product_id_key"
    ON "sale_lines" ("sale_id", "product_id");
CREATE INDEX "sale_lines_product_id_idx" ON "sale_lines" ("product_id");
CREATE UNIQUE INDEX "payments_sale_id_key" ON "payments" ("sale_id");
CREATE INDEX "payments_confirmed_by_id_idx" ON "payments" ("confirmed_by_id");
CREATE UNIQUE INDEX "cash_movements_sale_id_type_key"
    ON "cash_movements" ("sale_id", "type");
CREATE INDEX "cash_movements_cash_session_id_created_at_idx"
    ON "cash_movements" ("cash_session_id", "created_at");
CREATE INDEX "cash_movements_shop_id_created_at_idx"
    ON "cash_movements" ("shop_id", "created_at");
CREATE INDEX "cash_movements_actor_id_created_at_idx"
    ON "cash_movements" ("actor_id", "created_at");

ALTER TABLE "shop_receipt_counters"
    ADD CONSTRAINT "shop_receipt_counters_shop_id_fkey"
    FOREIGN KEY ("shop_id") REFERENCES "shops" ("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "cash_sessions"
    ADD CONSTRAINT "cash_sessions_shop_id_fkey"
    FOREIGN KEY ("shop_id") REFERENCES "shops" ("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "cash_sessions"
    ADD CONSTRAINT "cash_sessions_cashier_id_fkey"
    FOREIGN KEY ("cashier_id") REFERENCES "users" ("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "cash_sessions"
    ADD CONSTRAINT "cash_sessions_opened_by_id_fkey"
    FOREIGN KEY ("opened_by_id") REFERENCES "users" ("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "cash_sessions"
    ADD CONSTRAINT "cash_sessions_closed_by_id_fkey"
    FOREIGN KEY ("closed_by_id") REFERENCES "users" ("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "sales"
    ADD CONSTRAINT "sales_shop_id_fkey"
    FOREIGN KEY ("shop_id") REFERENCES "shops" ("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "sales"
    ADD CONSTRAINT "sales_created_by_id_fkey"
    FOREIGN KEY ("created_by_id") REFERENCES "users" ("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "sales"
    ADD CONSTRAINT "sales_cash_session_owner_shop_fkey"
    FOREIGN KEY ("cash_session_id", "shop_id", "created_by_id")
    REFERENCES "cash_sessions" ("id", "shop_id", "cashier_id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "sale_lines"
    ADD CONSTRAINT "sale_lines_sale_id_fkey"
    FOREIGN KEY ("sale_id") REFERENCES "sales" ("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "sale_lines"
    ADD CONSTRAINT "sale_lines_product_id_fkey"
    FOREIGN KEY ("product_id") REFERENCES "products" ("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "payments"
    ADD CONSTRAINT "payments_sale_id_fkey"
    FOREIGN KEY ("sale_id") REFERENCES "sales" ("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "payments"
    ADD CONSTRAINT "payments_confirmed_by_id_fkey"
    FOREIGN KEY ("confirmed_by_id") REFERENCES "users" ("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "cash_movements"
    ADD CONSTRAINT "cash_movements_shop_id_fkey"
    FOREIGN KEY ("shop_id") REFERENCES "shops" ("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "cash_movements"
    ADD CONSTRAINT "cash_movements_session_shop_fkey"
    FOREIGN KEY ("cash_session_id", "shop_id")
    REFERENCES "cash_sessions" ("id", "shop_id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "cash_movements"
    ADD CONSTRAINT "cash_movements_sale_exact_session_actor_fkey"
    FOREIGN KEY ("sale_id", "shop_id", "cash_session_id", "actor_id")
    REFERENCES "sales" ("id", "shop_id", "cash_session_id", "created_by_id")
    ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "cash_movements"
    ADD CONSTRAINT "cash_movements_actor_id_fkey"
    FOREIGN KEY ("actor_id") REFERENCES "users" ("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE FUNCTION guard_cash_session_write() RETURNS TRIGGER AS $$
DECLARE
    expected_ledger NUMERIC;
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'cash sessions cannot be deleted';
    END IF;

    IF TG_OP = 'INSERT' THEN
        IF NEW."opened_by_id" <> NEW."cashier_id"
           AND length(btrim(COALESCE(NEW."opening_reason", ''))) = 0 THEN
            RAISE EXCEPTION 'a reason is required when opening a session on behalf';
        END IF;
        IF NEW."closed_at" IS NOT NULL THEN
            RAISE EXCEPTION 'cash sessions must be opened before they can be closed';
        END IF;
        RETURN NEW;
    END IF;

    IF OLD."closed_at" IS NOT NULL THEN
        RAISE EXCEPTION 'closed cash sessions cannot be changed or reopened';
    END IF;
    IF NEW."closed_at" IS NULL THEN
        RAISE EXCEPTION 'only the open-to-closed transition is allowed';
    END IF;

    IF NEW."id" IS DISTINCT FROM OLD."id"
       OR NEW."shop_id" IS DISTINCT FROM OLD."shop_id"
       OR NEW."cashier_id" IS DISTINCT FROM OLD."cashier_id"
       OR NEW."opened_by_id" IS DISTINCT FROM OLD."opened_by_id"
       OR NEW."opening_float" IS DISTINCT FROM OLD."opening_float"
       OR NEW."opening_reason" IS DISTINCT FROM OLD."opening_reason"
       OR NEW."opened_at" IS DISTINCT FROM OLD."opened_at" THEN
        RAISE EXCEPTION 'cash session opening details are immutable';
    END IF;

    IF NEW."closed_by_id" IS NULL
       OR NEW."closing_expected_cash" IS NULL
       OR NEW."closing_counted_cash" IS NULL
       OR NEW."closing_variance" IS NULL THEN
        RAISE EXCEPTION 'closing details are required';
    END IF;
    IF NEW."closed_by_id" <> NEW."cashier_id"
       AND length(btrim(COALESCE(NEW."closing_reason", ''))) = 0 THEN
        RAISE EXCEPTION 'a reason is required when closing a session on behalf';
    END IF;

    SELECT
        NEW."opening_float"
        + COALESCE(SUM(
            CASE "type"
                WHEN 'CASH_RECEIVED' THEN "amount"
                WHEN 'CHANGE_RETURNED' THEN -"amount"
                WHEN 'EXPENSE' THEN -"amount"
                WHEN 'ADDITION' THEN "amount"
                WHEN 'REMOVAL' THEN -"amount"
                ELSE 0::NUMERIC
            END
        ), 0::NUMERIC)
      INTO expected_ledger
      FROM "cash_movements"
     WHERE "cash_session_id" = NEW."id"
       AND "shop_id" = NEW."shop_id";

    IF NEW."closing_expected_cash" <> expected_ledger THEN
        RAISE EXCEPTION 'closing expected cash does not match the cash movement ledger';
    END IF;
    IF NEW."closing_counted_cash" < 0
       OR NEW."closing_variance" <>
          NEW."closing_counted_cash" - expected_ledger THEN
        RAISE EXCEPTION 'closing variance does not match counted and expected cash';
    END IF;
    IF NEW."closing_variance" <> 0
       AND length(btrim(COALESCE(NEW."variance_reason", ''))) = 0 THEN
        RAISE EXCEPTION 'a reason is required for a cash variance';
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "cash_sessions_write_guard"
    BEFORE INSERT OR UPDATE OR DELETE ON "cash_sessions"
    FOR EACH ROW EXECUTE FUNCTION guard_cash_session_write();

CREATE FUNCTION guard_cash_movement_insert() RETURNS TRIGGER AS $$
DECLARE
    session_closed_at TIMESTAMP(3);
    parent_status "SaleStatus";
BEGIN
    SELECT "closed_at" INTO session_closed_at
      FROM "cash_sessions"
     WHERE "id" = NEW."cash_session_id"
       AND "shop_id" = NEW."shop_id"
       FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'cash session does not exist for this shop';
    END IF;
    IF session_closed_at IS NOT NULL THEN
        RAISE EXCEPTION 'cannot add movements to a closed cash session';
    END IF;

    IF NEW."sale_id" IS NOT NULL THEN
        SELECT "status" INTO parent_status
          FROM "sales"
         WHERE "id" = NEW."sale_id"
           AND "shop_id" = NEW."shop_id"
           AND "cash_session_id" = NEW."cash_session_id"
           AND "created_by_id" = NEW."actor_id"
           FOR UPDATE;

        IF parent_status IS DISTINCT FROM 'PENDING' THEN
            RAISE EXCEPTION 'sale-linked cash movement must belong to a pending sale by this cashier';
        END IF;
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "cash_movements_insert_guard"
    BEFORE INSERT ON "cash_movements"
    FOR EACH ROW EXECUTE FUNCTION guard_cash_movement_insert();

CREATE FUNCTION enforce_completed_sale() RETURNS TRIGGER AS $$
DECLARE
    current_status "SaleStatus";
    current_cash_session_id TEXT;
    current_shop_id TEXT;
    current_created_by_id TEXT;
    current_subtotal NUMERIC;
    current_total NUMERIC;
    line_count BIGINT;
    lines_total NUMERIC;
    payment_count BIGINT;
    payment_amount NUMERIC;
    payment_method "PaymentMethod";
    payment_cash_received NUMERIC;
    payment_change_given NUMERIC;
    session_closed_at TIMESTAMP(3);
    received_count BIGINT;
    received_total NUMERIC;
    change_count BIGINT;
    change_total NUMERIC;
BEGIN
    SELECT "status", "cash_session_id", "shop_id", "created_by_id", "subtotal", "total"
      INTO current_status, current_cash_session_id, current_shop_id,
           current_created_by_id, current_subtotal, current_total
      FROM "sales" WHERE "id" = NEW."id";

    IF current_status IS DISTINCT FROM 'COMPLETED' THEN
        RAISE EXCEPTION 'sale % must be completed before commit', NEW."id";
    END IF;

    SELECT COUNT(*), COALESCE(SUM("line_total"), 0)
      INTO line_count, lines_total
      FROM "sale_lines" WHERE "sale_id" = NEW."id";
    IF line_count < 1 THEN
        RAISE EXCEPTION 'sale % must have at least one line', NEW."id";
    END IF;
    IF lines_total <> current_subtotal OR current_subtotal <> current_total THEN
        RAISE EXCEPTION 'sale % totals do not match its lines', NEW."id";
    END IF;

    SELECT COUNT(*) INTO payment_count
      FROM "payments" WHERE "sale_id" = NEW."id";
    IF payment_count <> 1 THEN
        RAISE EXCEPTION 'sale % must have exactly one payment', NEW."id";
    END IF;

    SELECT "paid_amount", "method", "cash_received", "change_given"
      INTO payment_amount, payment_method, payment_cash_received, payment_change_given
      FROM "payments" WHERE "sale_id" = NEW."id";
    IF payment_amount <> current_total THEN
        RAISE EXCEPTION 'sale % payment does not match its total', NEW."id";
    END IF;

    IF payment_method = 'CASH' THEN
        IF current_cash_session_id IS NULL THEN
            RAISE EXCEPTION 'cash sale % requires a cash session', NEW."id";
        END IF;

        SELECT "closed_at" INTO session_closed_at
          FROM "cash_sessions"
         WHERE "id" = current_cash_session_id
           AND "shop_id" = current_shop_id
           AND "cashier_id" = current_created_by_id;
        IF NOT FOUND OR session_closed_at IS NOT NULL THEN
            RAISE EXCEPTION 'cash sale % requires the creator''s open session', NEW."id";
        END IF;

        SELECT
            COUNT(*) FILTER (WHERE "type" = 'CASH_RECEIVED'),
            COALESCE(SUM("amount") FILTER (WHERE "type" = 'CASH_RECEIVED'), 0),
            COUNT(*) FILTER (WHERE "type" = 'CHANGE_RETURNED'),
            COALESCE(SUM("amount") FILTER (WHERE "type" = 'CHANGE_RETURNED'), 0)
          INTO received_count, received_total, change_count, change_total
          FROM "cash_movements" WHERE "sale_id" = NEW."id";

        IF received_count <> 1 OR received_total <> payment_cash_received THEN
            RAISE EXCEPTION 'sale % cash-received movement does not match payment', NEW."id";
        END IF;
        IF change_count <> 1 OR change_total <> payment_change_given THEN
            RAISE EXCEPTION 'sale % change movement does not match payment', NEW."id";
        END IF;
    ELSE
        IF current_cash_session_id IS NOT NULL THEN
            RAISE EXCEPTION 'non-cash sale % must not have a cash session', NEW."id";
        END IF;
        IF EXISTS (SELECT 1 FROM "cash_movements" WHERE "sale_id" = NEW."id") THEN
            RAISE EXCEPTION 'non-cash sale % must not have sale-linked cash movements', NEW."id";
        END IF;
    END IF;

    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER "sales_require_complete_after_insert"
    AFTER INSERT ON "sales"
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION enforce_completed_sale();
CREATE CONSTRAINT TRIGGER "sales_require_complete_after_update"
    AFTER UPDATE ON "sales"
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION enforce_completed_sale();

CREATE FUNCTION guard_sale_write() RETURNS TRIGGER AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW."status" <> 'PENDING' THEN
            RAISE EXCEPTION 'sales must be created as PENDING';
        END IF;
        RETURN NEW;
    ELSIF TG_OP = 'UPDATE' THEN
        IF OLD."status" = 'PENDING'
           AND NEW."status" = 'COMPLETED'
           AND (to_jsonb(NEW) - 'status') = (to_jsonb(OLD) - 'status') THEN
            RETURN NEW;
        END IF;
        RAISE EXCEPTION 'only PENDING-to-COMPLETED sale transition is allowed';
    END IF;

    RAISE EXCEPTION 'sales cannot be deleted';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "sales_write_guard"
    BEFORE INSERT OR UPDATE OR DELETE ON "sales"
    FOR EACH ROW EXECUTE FUNCTION guard_sale_write();

CREATE FUNCTION guard_sale_child_insert() RETURNS TRIGGER AS $$
DECLARE
    parent_status "SaleStatus";
BEGIN
    SELECT "status" INTO parent_status
      FROM "sales"
     WHERE "id" = NEW."sale_id"
       FOR UPDATE;

    IF parent_status IS NULL THEN
        RAISE EXCEPTION 'sale % does not exist', NEW."sale_id";
    END IF;
    IF parent_status <> 'PENDING' THEN
        RAISE EXCEPTION 'cannot add records to a completed sale';
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "sale_lines_insert_guard"
    BEFORE INSERT ON "sale_lines"
    FOR EACH ROW EXECUTE FUNCTION guard_sale_child_insert();
CREATE TRIGGER "payments_insert_guard"
    BEFORE INSERT ON "payments"
    FOR EACH ROW EXECUTE FUNCTION guard_sale_child_insert();

CREATE FUNCTION reject_append_only_mutation() RETURNS TRIGGER AS $$
BEGIN
    RAISE EXCEPTION '% records are immutable; record a correction instead', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "sale_lines_append_only"
    BEFORE UPDATE OR DELETE ON "sale_lines"
    FOR EACH ROW EXECUTE FUNCTION reject_append_only_mutation();
CREATE TRIGGER "payments_append_only"
    BEFORE UPDATE OR DELETE ON "payments"
    FOR EACH ROW EXECUTE FUNCTION reject_append_only_mutation();
CREATE TRIGGER "cash_movements_append_only"
    BEFORE UPDATE OR DELETE ON "cash_movements"
    FOR EACH ROW EXECUTE FUNCTION reject_append_only_mutation();
