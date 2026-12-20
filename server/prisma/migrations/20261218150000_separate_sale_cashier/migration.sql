BEGIN;

ALTER TABLE "sales"
    ADD COLUMN "cashier_id" TEXT;

-- The previous composite foreign key guaranteed this identity matched the cash-session owner.
UPDATE "sales"
   SET "cashier_id" = "created_by_id"
 WHERE "cash_session_id" IS NOT NULL;

ALTER TABLE "sales"
    ADD CONSTRAINT "sales_cash_session_identity_check"
    CHECK (("cash_session_id" IS NULL) = ("cashier_id" IS NULL));

ALTER TABLE "sales"
    ADD CONSTRAINT "sales_cashier_id_fkey"
    FOREIGN KEY ("cashier_id") REFERENCES "users" ("id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "sales"
    DROP CONSTRAINT "sales_cash_session_owner_shop_fkey";

ALTER TABLE "sales"
    ADD CONSTRAINT "sales_cash_session_owner_shop_fkey"
    FOREIGN KEY ("cash_session_id", "shop_id", "cashier_id")
    REFERENCES "cash_sessions" ("id", "shop_id", "cashier_id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE OR REPLACE FUNCTION guard_cash_movement_insert() RETURNS TRIGGER AS $$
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
            RAISE EXCEPTION 'sale-linked cash movement must belong to a pending sale by this actor';
        END IF;
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION enforce_completed_sale() RETURNS TRIGGER AS $$
DECLARE
    current_status "SaleStatus";
    current_cash_session_id TEXT;
    current_cashier_id TEXT;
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
    SELECT "status", "cash_session_id", "cashier_id", "shop_id", "created_by_id", "subtotal", "total"
      INTO current_status, current_cash_session_id, current_cashier_id, current_shop_id,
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
        IF current_cash_session_id IS NULL OR current_cashier_id IS NULL THEN
            RAISE EXCEPTION 'cash sale % requires a cash session and cashier', NEW."id";
        END IF;

        SELECT "closed_at" INTO session_closed_at
          FROM "cash_sessions"
         WHERE "id" = current_cash_session_id
           AND "shop_id" = current_shop_id
           AND "cashier_id" = current_cashier_id;
        IF NOT FOUND OR session_closed_at IS NOT NULL THEN
            RAISE EXCEPTION 'cash sale % requires its cashier''s open session', NEW."id";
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
        IF current_cash_session_id IS NOT NULL OR current_cashier_id IS NOT NULL THEN
            RAISE EXCEPTION 'non-cash sale % must not have a cash session or cashier', NEW."id";
        END IF;
        IF EXISTS (SELECT 1 FROM "cash_movements" WHERE "sale_id" = NEW."id") THEN
            RAISE EXCEPTION 'non-cash sale % must not have sale-linked cash movements', NEW."id";
        END IF;
    END IF;

    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

COMMIT;
